// LiveKit, the first call engine provider (E64.9, #1512; epic E64 #1503, decision record `docs/decisions/voice-calls.md`, "The worker
// and the console"). The call itself runs in the voice worker (`apps/voice-worker/`, LiveKit Agents with the OpenAI Live model and
// LiveKit SIP over the telephony provider's trunk); this provider is the console's side of it:
//
//   placeCall   checks the worker is up (`GET /status`: nothing is dialled yet), then ONE `POST /calls` with the brief, the trunk, the
//               voice model's session and key, the address of the console's event route and a per-call token. It never retries:
//               a POST whose answer is lost is `OUTCOME_UNKNOWN` (hard rule 5).
//   events      the worker's deliveries to `POST /api/internal/voice-calls/v1/<id>/events` (`VoiceWorkerLink`), through
//               `guardCallEvents`. The in-call asks go to `deps.inCall` (a secret by label, a transfer request, a reported fact).
//   hangUp      `POST /calls/<id>/hangup`, and the same hang-up piggybacked on every acknowledgement (in case that POST is lost).
//   join        `POST /calls/<id>/join` with the owner's transfer number (the worker accepts only the brief's): 200 once the transfer
//               started; the worker rings the owner 30 s and reports `owner_joined` (to `deps.inCall.ownerJoined`) or closes the call.
//   listenLink  `POST /calls/<id>/listen` (E64.13): the worker, which holds the call's LiveKit project, mints a room token that
//               can subscribe and cannot publish, hidden from the other participants, to connect within 2 minutes; the worker drops
//               every listener at the transfer point of a Join and the room goes when the call ends. Returned once, kept nowhere.
//   recording   when the brief says `record` (E64.19, #1522), the console's call recordings service decides (the run's `record_calls`)
//               and gives a short-lived upload handle for that call's audio; the worker uploads the audio by it, never on the event line.
//
// THE KEYS (#1591: everything is set on the Voice page, nothing in .env).
//   - `voice.engine_livekit` (the card's secret) is the LiveKit project's API SECRET, an encrypted service credential like every
//     other provider key. With the project's URL and API key (settings below) it is sent to the worker in each signed `POST /calls`
//     body, for that call only (the same way as the voice model's key), and in the diagnostics' `POST /check`.
//   - The worker signing key is `HEXACTRA_VOICE_WORKER_KEY` when the deployment has it, otherwise a key the API creates once in the
//     private volume it shares with the worker (`../worker-key.ts`, #1593): the owner never sees, pastes or sets it. Every request is signed with it (`signWorkerRequest`) and it never crosses the wire.
// The telephony trunk's SIP login (when it has one) and the voice model's key are resolved by the caller at the moment of the call and
// sent in that one POST too; a Telnyx API key is never sent (the worker dials SIP, it does not call Telnyx's API).
//
// THE SETTINGS (Administration → Voice, LiveKit):
//   voice.engine.livekit.livekitUrl     the LiveKit project's address (`wss://<project>.livekit.cloud`)                     (required)
//   voice.engine.livekit.livekitApiKey  the LiveKit project's API key (not secret: an id that goes with the secret)          (required)
//   voice.engine.livekit.workerUrl      the worker as the console reaches it; default `http://voice-worker:8080`             (optional)
//   voice.engine.livekit.callbackUrl    the console as the worker reaches it; default `http://api:3000`                      (optional)
//
// CAPABILITIES are PROVISIONAL: what the worker implements against the documented LiveKit API, not yet what a real call proved
// (the spike E64.3, #1506, and the owner's first calls confirm or lower them). Listen (E64.13) is on: a subscribe-only room token is the
// documented way (the decision record's §11), not yet heard on a real call.
import { randomBytes } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiKeyResolver } from '@marinoscar/platform-api/ai';

import { OutboundHttp, OutboundHttpError, type OutboundResponse } from '../../../oauth-client/outbound-http';
import { CallRecordingsService } from '../../../recordings/call-recordings.service';
import { E164_PATTERN } from '../../telephony/telephony-provider';
import { IN_CALL_TOOLS } from '../../voice-model/in-call-tools';
import type { VoiceAuth } from '../../voice.auth';
import type { EngineCapabilities } from '../../voice.capabilities';
import { VoiceError } from '../../voice.errors';
import { guardCallEvents, type CallEvent, type HangUpReason } from '../../voice.events';
import type { DiagnosticStage, VoiceSettingField } from '../../voice.provider';
import { VoiceSettingsReader } from '../../voice-settings';
import { LISTEN_CONNECT_SECONDS, type CallBrief, type CallEngineDeps, type CallEngineProvider, type CallHandle, type ListenAccess } from '../call-engine-provider';
import { workerKeySource as makeWorkerKeySource } from '../worker-key';
import { signWorkerRequest, VOICE_WORKER_EVENTS_PATH, VoiceWorkerLink, type WorkerCallChannel, type WorkerItem } from '../voice-worker-link';

export const LIVEKIT_ENGINE_ID = 'livekit';
/** LiveKit Cloud: what the worker reaches (the console reaches only the worker, at the address the administrator sets). */
export const LIVEKIT_HOST = 'livekit.cloud';
/** The console's address on the bundled compose network, as the worker reaches it. */
export const LIVEKIT_DEFAULT_CALLBACK_URL = 'http://api:3000';
/** The worker on the bundled compose network (it publishes no host port: 8080 is inside its container only). */
export const LIVEKIT_DEFAULT_WORKER_URL = 'http://voice-worker:8080';

/** One key source for the process: the file is read (or created) once. */
const sharedWorkerKey = makeWorkerKeySource();

export const LIVEKIT_SETTING_KEYS = {
  livekitUrl: 'voice.engine.livekit.livekitUrl',
  livekitApiKey: 'voice.engine.livekit.livekitApiKey',
  workerUrl: 'voice.engine.livekit.workerUrl',
  callbackUrl: 'voice.engine.livekit.callbackUrl',
} as const;

/** An address with a scheme, a host and an optional port; no path, no user. */
const BASE_URL = /^https?:\/\/[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:\d{1,5})?\/?$/;

/** A LiveKit server address: `wss://` (LiveKit Cloud shows this one) or `https://`; no path, no user. */
const LIVEKIT_URL = /^(wss?|https?):\/\/[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:\d{1,5})?\/?$/;
/** A LiveKit API key: an id such as `APIxxxxxxxx`. */
const LIVEKIT_API_KEY = /^[A-Za-z0-9_-]{4,200}$/;

export const LIVEKIT_SETTING_FIELDS: readonly VoiceSettingField[] = [
  { name: 'livekitUrl', label: 'LiveKit URL', help: 'Your LiveKit project\'s address, as LiveKit shows it (Settings → Project, or the API key dialog), for example wss://my-project.livekit.cloud.', pattern: LIVEKIT_URL, maxLength: 260, required: true, placeholder: 'wss://my-project.livekit.cloud' },
  { name: 'livekitApiKey', label: 'LiveKit API key', help: 'The API key from the same dialog (it starts with API). Its secret goes in the LiveKit API secret field below.', pattern: LIVEKIT_API_KEY, maxLength: 200, required: true, placeholder: 'APIxxxxxxxxxxxx' },
  { name: 'workerUrl', label: 'Voice worker address (advanced)', help: 'Leave empty: the console reaches the bundled voice worker at http://voice-worker:8080 on its own internal network (no port is opened on your server). Change it only for a worker you run elsewhere.', pattern: BASE_URL, maxLength: 260, required: false, placeholder: LIVEKIT_DEFAULT_WORKER_URL },
  { name: 'callbackUrl', label: 'Console address for the worker (advanced)', help: 'Leave empty: the worker reaches the console at http://api:3000. Change it only for a worker you run elsewhere.', pattern: BASE_URL, maxLength: 260, required: false, placeholder: LIVEKIT_DEFAULT_CALLBACK_URL },
];

export const LIVEKIT_KEY_LABEL = 'LiveKit API secret';
export const LIVEKIT_KEY_HELP = 'The API secret LiveKit showed with the API key. It is stored encrypted and sent to the voice worker only for a call or a diagnostic.';

/** PROVISIONAL until the spike and the owner's first calls (see the header). */
export const LIVEKIT_CAPABILITIES: EngineCapabilities = { telephony: ['telnyx'], voiceModels: ['openai'], transfer: true, dtmf: true, voicemailDetection: true, listen: true };

export const LIVEKIT_DIAGNOSTIC_CODES = [
  'NOT_CONFIGURED',
  'LIVEKIT_NOT_CONFIGURED',
  'WORKER_KEY_MISSING',
  'WORKER_UNREACHABLE',
  'WORKER_KEY_REFUSED',
  'WORKER_OUTDATED',
  'LIVEKIT_KEY_REFUSED',
  'LIVEKIT_UNREACHABLE',
  'LIVEKIT_JOIN_FAILED',
  'WORKER_NO_CERTIFICATES',
] as const;
type DiagnosticCode = (typeof LIVEKIT_DIAGNOSTIC_CODES)[number];

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 16 * 1024;
const DTMF = /^[0-9*#]{1,32}$/;
/** A LiveKit server address the browser connects to. */
const MEDIA_URL = /^wss?:\/\/[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:\d{1,5})?\/?$/;
/** A room token: a JWT. */
const JWT = /^[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,1024}$/;

/** The worker's answer to `/listen`, checked: a media server address, a JWT and a time at most 2 minutes ahead; otherwise null. */
export function parseListenAccess(body: string, now = Date.now()): ListenAccess | null {
  let v: { url?: unknown; token?: unknown; expiresAt?: unknown };
  try {
    v = JSON.parse(body) as typeof v;
  } catch {
    return null;
  }
  if (typeof v?.url !== 'string' || !MEDIA_URL.test(v.url) || typeof v.token !== 'string' || !JWT.test(v.token) || typeof v.expiresAt !== 'string') return null;
  const exp = Date.parse(v.expiresAt);
  if (Number.isNaN(exp) || exp <= now || exp - now > (LISTEN_CONNECT_SECONDS + 5) * 1000) return null;
  return { url: v.url, token: v.token, expiresAt: new Date(exp).toISOString() };
}

export interface LiveKitSettings {
  livekitUrl: string | null;
  livekitApiKey: string | null;
  workerUrl: string;
  callbackUrl: string;
}

export type LiveKitKeyResolver = Pick<AiKeyResolver, 'resolve'>;
/** Who gives a call's recording handle (`CallRecordingsService.handle`). */
export type CallRecordingHandles = Pick<CallRecordingsService, 'handle'>;

const stage = (id: string, status: DiagnosticStage['status'], code: DiagnosticCode | null, ms: number | null, data?: DiagnosticStage['data']): DiagnosticStage => ({ id, status, code, remedy: code, ms, ...(data ? { data } : {}) });
const skipped = (id: string): DiagnosticStage => stage(id, 'skipped', null, null);
const trimBase = (u: string) => u.replace(/\/+$/, '');

/** The LiveKit API secret (the card's credential), or null. Lives as a string only for the request body it goes in. */
function secretOf(auth: VoiceAuth | undefined): string | null {
  if (auth?.kind !== 'api_key') return null;
  try {
    const v = auth.key.expose((bytes) => bytes.toString('utf8')).trim();
    return v || null;
  } catch {
    return null;
  }
}

/** The worker's own id for one POST: the call's id with a random suffix, so a second placeCall is a second worker call. */
const workerCallId = (callId: string) => `${callId.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100) || 'call'}.${randomBytes(6).toString('hex')}`;

/** The SIP login the worker sends to the trunk (#1608): the provider's own SIP login, else the one set beside its API key, else none. */
export function sipLoginOf(tel: CallEngineDeps['telephony']): { kind: 'none' } | { kind: 'sip_login'; username: string; password: string } {
  const login = tel.auth.kind === 'sip_login' ? tel.auth : tel.sipLogin;
  if (!login || login.username === '' || login.password.wiped) return { kind: 'none' };
  return { kind: 'sip_login', username: login.username, password: login.password.expose((b) => b.toString('utf8')) };
}

@Injectable()
export class LiveKitCallEngineProvider implements CallEngineProvider {
  readonly id = LIVEKIT_ENGINE_ID;
  readonly label = 'LiveKit';
  readonly credential = 'api_key' as const;
  readonly hosts: readonly string[] = [LIVEKIT_HOST];
  readonly capabilities = LIVEKIT_CAPABILITIES;
  readonly diagnosticCodes = LIVEKIT_DIAGNOSTIC_CODES;
  readonly settingFields = LIVEKIT_SETTING_FIELDS;
  /** The card's secret is the LiveKit project's API secret (#1591); the worker signing key is never pasted. */
  readonly keyLabel = LIVEKIT_KEY_LABEL;
  readonly keyHelp = LIVEKIT_KEY_HELP;

  /** How long the worker may send nothing at all (pings included) before the call's outcome is not known. A test shortens it. */
  workerSilenceMs = 60_000;
  /** Set by a test; otherwise the AI slice's resolver, looked up when first needed. */
  keys: LiveKitKeyResolver | null = null;
  /** Set by a test; otherwise the console's call recordings service, looked up when first needed. */
  recordings: CallRecordingHandles | null = null;
  now: () => number = () => performance.now();
  /** The worker signing key: `HEXACTRA_VOICE_WORKER_KEY`, or the shared volume's key file, created once (#1593). A test sets it. */
  workerKeySource: () => string | undefined = sharedWorkerKey;
  private readonly link: VoiceWorkerLink;

  constructor(
    @Optional() private readonly http?: OutboundHttp,
    @Optional() private readonly settingsReader?: VoiceSettingsReader,
    @Optional() link?: VoiceWorkerLink,
    @Optional() private readonly modules?: ModuleRef,
  ) {
    this.link = link ?? new VoiceWorkerLink();
  }

  async settings(): Promise<LiveKitSettings> {
    const get = async (key: string, pattern: RegExp) => {
      try {
        const v = ((await this.settingsReader?.get(key)) ?? '').trim();
        return v && pattern.test(v) ? trimBase(v) : null;
      } catch {
        return null;
      }
    };
    const [livekitUrl, livekitApiKey, workerUrl, callbackUrl] = await Promise.all([
      get(LIVEKIT_SETTING_KEYS.livekitUrl, LIVEKIT_URL),
      get(LIVEKIT_SETTING_KEYS.livekitApiKey, LIVEKIT_API_KEY),
      get(LIVEKIT_SETTING_KEYS.workerUrl, BASE_URL),
      get(LIVEKIT_SETTING_KEYS.callbackUrl, BASE_URL),
    ]);
    return { livekitUrl, livekitApiKey, workerUrl: workerUrl ?? LIVEKIT_DEFAULT_WORKER_URL, callbackUrl: callbackUrl ?? LIVEKIT_DEFAULT_CALLBACK_URL };
  }

  /** The worker signing key as bytes of its own (wiped after use), or null when the deployment has none. */
  private workerKey(): Buffer | null {
    try {
      const v = (this.workerKeySource() ?? '').trim();
      return v.length >= 16 ? Buffer.from(v, 'utf8') : null;
    } catch {
      return null;
    }
  }

  /** The LiveKit project for a call or a check: the page's URL and API key with the card's secret; null when one is missing. */
  private project(s: LiveKitSettings, auth: VoiceAuth | undefined): { url: string; apiKey: string; apiSecret: string } | null {
    const apiSecret = secretOf(auth);
    return s.livekitUrl && s.livekitApiKey && apiSecret ? { url: s.livekitUrl, apiKey: s.livekitApiKey, apiSecret } : null;
  }

  /** One signed request to the worker. Rejects with the transport's error; any HTTP status resolves. */
  private request(key: Buffer, workerUrl: string, method: 'GET' | 'POST', path: string, payload: unknown, signal?: AbortSignal, timeoutMs = REQUEST_TIMEOUT_MS): Promise<OutboundResponse> {
    if (!this.http) return Promise.reject(new OutboundHttpError('network', 'no transport'));
    const body = method === 'GET' ? '' : JSON.stringify(payload);
    return this.http.send({
      method,
      url: `${workerUrl}${path}`,
      headers: { ...signWorkerRequest(key, method, path, body), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), accept: 'application/json' },
      ...(method === 'POST' ? { body } : {}),
      timeoutMs,
      maxBytes: MAX_BYTES,
      // The worker is on the deployment's own network: its exact host is allowed, over http too.
      allowedHosts: [new URL(workerUrl).hostname],
      allowInsecureHttp: true,
      ...(signal ? { signal } : {}),
    });
  }

  private resolver(): LiveKitKeyResolver | null {
    if (this.keys) return this.keys;
    try {
      this.keys = this.modules?.get(AiKeyResolver, { strict: false }) ?? null;
    } catch {
      this.keys = null;
    }
    return this.keys;
  }

  /** The upload handle of this call's audio (E64.19): only when the brief says `record` and the console agrees; otherwise null. */
  private async recordingHandle(brief: CallBrief, callbackUrl: string): Promise<{ url: string; token: string } | null> {
    if (!brief.record) return null;
    try {
      this.recordings ??= this.modules?.get(CallRecordingsService, { strict: false }) ?? null;
      return (await this.recordings?.handle(brief.callId, callbackUrl, brief.limits.maxMinutes)) ?? null;
    } catch {
      return null;
    }
  }

  /** The voice model's key for this call (the service credential, or the AI slice's key for the owner). */
  private async modelKey(auth: VoiceAuth): Promise<string | null> {
    if (auth?.kind === 'api_key') {
      try {
        const k = auth.key.expose((b) => b.toString('utf8'));
        return k || null;
      } catch {
        return null;
      }
    }
    if (auth?.kind === 'ai_service') {
      try {
        const r = this.resolver();
        const { apiKey } = (await r?.resolve(auth.userId, 'openai', auth.orgId ? { orgId: auth.orgId } : {})) ?? { apiKey: null };
        return typeof apiKey === 'string' && apiKey ? apiKey : null;
      } catch {
        return null;
      }
    }
    return null;
  }

  async placeCall(brief: CallBrief, deps: CallEngineDeps): Promise<CallHandle> {
    if (deps?.auth?.kind !== 'api_key') throw new VoiceError('NOT_CONFIGURED', { reason: 'no_key' });
    if (deps.signal.aborted) throw new VoiceError('STOPPED');
    if (!E164_PATTERN.test(brief?.to ?? '')) throw new VoiceError('NUMBER_REFUSED');
    if (!this.capabilities.telephony.includes(deps.telephony.provider) || !this.capabilities.voiceModels.includes(deps.voiceModel.provider)) throw new VoiceError('NOT_CONFIGURED', { reason: 'combination' });
    const s = await this.settings();
    const workerUrl = s.workerUrl;
    const livekit = this.project(s, deps.auth);
    if (!livekit) throw new VoiceError('NOT_CONFIGURED', { reason: 'livekit' });
    const key = this.workerKey();
    if (!key) throw new VoiceError('NOT_CONFIGURED', { reason: 'worker_key' });
    const fail = (e: VoiceError): never => {
      key.fill(0);
      throw e;
    };
    const modelKey = await this.modelKey(deps.voiceModel.auth);
    if (!modelKey) return fail(new VoiceError('NOT_CONFIGURED', { reason: 'model_key' }));

    // Is the worker up and does it accept the signing key? Nothing is dialled by this. Its own LiveKit setup does not matter: the
    // project goes with the call.
    let status: OutboundResponse | null = null;
    try {
      status = await this.request(key, workerUrl, 'GET', '/status', null, deps.signal);
    } catch {
      if (deps.signal.aborted) fail(new VoiceError('STOPPED'));
      fail(new VoiceError('PROVIDER_UNREACHABLE', { reason: 'worker' }));
    }
    if (status!.status === 401) fail(new VoiceError('NOT_CONFIGURED', { reason: 'key_refused', httpStatus: 401 }));
    if (status!.status !== 200) fail(new VoiceError('PROVIDER_UNREACHABLE', { reason: 'worker', httpStatus: status!.status }));

    // Recording happens only with a handle: without one the worker records nothing (and says no announcement).
    const recording = await this.recordingHandle(brief, s.callbackUrl);
    const id = workerCallId(brief.callId);
    const ch = this.link.open(id);
    if (!ch) return fail(new VoiceError('OUTCOME_UNKNOWN'));
    const tel = deps.telephony;
    const request = {
      callId: id,
      livekit,
      brief: {
        to: brief.to,
        language: brief.language,
        goal: brief.goal,
        facts: { ...brief.facts },
        instructions: brief.instructions,
        limits: { maxMinutes: brief.limits.maxMinutes, maxHoldMinutes: brief.limits.maxHoldMinutes },
        transferNumber: brief.transferNumber,
        record: brief.record && !!recording,
        voicemail: brief.voicemail ?? 'hang_up',
        onOutOfBrief: brief.onOutOfBrief ?? 'transfer',
        secretLabels: [...(brief.secretLabels ?? [])],
        openingLine: brief.openingLine ?? null,
        ownerName: brief.ownerName ?? null,
      },
      telephony: {
        provider: tel.provider,
        trunkAddress: tel.config.trunkAddress,
        callerNumber: tel.config.callerNumber,
        region: tel.config.region,
        // Only a SIP login is the worker's business; an API key of the telephony provider never leaves the console.
        // A SIP login set for the provider (#1608) comes first: Telnyx authenticates LiveKit Cloud only by a credentials connection.
        auth: sipLoginOf(tel),
      },
      model: {
        provider: deps.voiceModel.config.provider,
        kind: deps.voiceModel.config.kind,
        model: deps.voiceModel.config.model,
        voice: deps.voiceModel.config.voice,
        language: deps.voiceModel.config.language,
        ...(deps.voiceModel.config.turnDetection ? { turnDetection: deps.voiceModel.config.turnDetection } : {}),
        tools: deps.voiceModel.config.tools ?? IN_CALL_TOOLS,
        ...(deps.voiceModel.config.options ? { options: deps.voiceModel.config.options } : {}),
        apiKey: modelKey,
      },
      console: { eventsUrl: `${s.callbackUrl}/api/${VOICE_WORKER_EVENTS_PATH}/${encodeURIComponent(id)}/events`, token: ch.token, recording },
    };

    // THE one POST that may dial. Never retried.
    let res: OutboundResponse;
    try {
      res = await this.request(key, workerUrl, 'POST', '/calls', request, undefined);
    } catch (e) {
      ch.close();
      const code = e instanceof OutboundHttpError ? e.code : 'network';
      // Refused before anything was sent: nothing was dialled. Otherwise the POST may have reached the worker.
      if (['invalid_url', 'scheme_not_allowed', 'userinfo_not_allowed', 'port_not_allowed', 'private_target', 'unresolvable'].includes(code)) return fail(new VoiceError('NOT_CONFIGURED', { reason: 'worker_url' }));
      return fail(new VoiceError('OUTCOME_UNKNOWN'));
    }
    if (res.status !== 202) {
      ch.close();
      if (res.status === 400 || res.status === 401) return fail(new VoiceError('NOT_CONFIGURED', { reason: 'worker_refused', httpStatus: res.status }));
      if (res.status === 503) return fail(new VoiceError('PROVIDER_UNREACHABLE', { reason: 'worker_busy', httpStatus: res.status }));
      return fail(new VoiceError('OUTCOME_UNKNOWN', { httpStatus: res.status }));
    }
    return this.handle(id, ch, key, workerUrl, deps);
  }

  private handle(id: string, ch: WorkerCallChannel, key: Buffer, workerUrl: string, deps: CallEngineDeps): CallHandle {
    let hungUp: HangUpReason | null = null;
    const reported: Record<string, string> = {};
    const path = (what: string) => `/calls/${encodeURIComponent(id)}/${what}`;
    const post = (what: string, payload: unknown) => this.request(key, workerUrl, 'POST', path(what), payload, undefined, 5_000).catch(() => null);

    const hangUp = async (reason: HangUpReason): Promise<void> => {
      if (hungUp) return;
      hungUp = reason;
      ch.requestHangup(reason);
      await post('hangup', { reason });
    };
    const onStop = () => void hangUp('stopped');
    deps.signal.addEventListener('abort', onStop, { once: true });

    const answerSecret = async (item: Extract<WorkerItem, { kind: 'secret_request' }>) => {
      let digits: string | null = null;
      let notKeypad = false;
      try {
        const value = (await deps.inCall?.releaseSecret?.(item.label, deps.signal)) ?? null;
        if (value === 'not_keypad') notKeypad = true;
        else if (value) {
          // The value lives as a string only for this one request body.
          digits = value.expose((b) => b.toString('utf8'));
          value.wipe();
        }
      } catch {
        digits = null;
      }
      // A value that is not only digits is refused with its reason (E64.11): the worker tells the model it cannot be entered by keypad.
      if (digits !== null && !DTMF.test(digits)) notKeypad = true;
      await post('secret', digits !== null && DTMF.test(digits) ? { requestId: item.requestId, digits } : { requestId: item.requestId, refused: true, ...(notKeypad ? { reason: 'not_keypad' } : {}) });
      digits = null;
    };

    const silenceMs = this.workerSilenceMs;
    async function* source(): AsyncGenerator<CallEvent> {
      try {
        for await (const item of ch.items(silenceMs)) {
          if (item.kind === 'event') {
            yield item.event;
            continue;
          }
          try {
            if (item.kind === 'report') {
              reported[item.key] = item.value;
              deps.inCall?.reported?.(item.key, item.value);
            } else if (item.kind === 'transfer_request') deps.inCall?.transferRequested?.(item.reason);
            else if (item.kind === 'owner_joined') deps.inCall?.ownerJoined?.();
            else void answerSecret(item);
          } catch {
            // A hook's error never ends the call.
          }
        }
      } finally {
        deps.signal.removeEventListener('abort', onStop);
        ch.close();
        // The call is over: the shared key's copy is wiped (a later hang-up is harmless).
        setTimeout(() => key.fill(0), 10_000).unref();
      }
    }

    return {
      events: guardCallEvents(source(), { hungUp: () => hungUp }),
      hangUp,
      join: async (number: string) => {
        if (!this.capabilities.transfer) throw new VoiceError('CALL_FAILED', { reason: 'no_transfer' });
        if (!E164_PATTERN.test(number)) throw new VoiceError('NUMBER_REFUSED');
        const res = await post('join', { number });
        if (res?.status !== 200) throw new VoiceError('CALL_FAILED', { reason: 'transfer_refused' });
      },
      listenLink: async () => {
        if (!this.capabilities.listen || hungUp) return null;
        const res = await post('listen', {});
        return res?.status === 200 ? parseListenAccess(res.body) : null;
      },
      reported: () => ({ ...reported }),
    };
  }

  /**
   * Every part of the call engine, from the Voice page (#1591). Read calls only; codes, statuses and timings; never a key. Never throws.
   *   credential  the LiveKit API secret is saved (the card's key)
   *   settings    the LiveKit URL and API key are set
   *   worker_key  the deployment gave the console the worker signing key
   *   worker      the worker answers a signed `GET /status` at its address (and accepts the key)
   *   livekit     the worker reaches LiveKit with the page's project (`POST /check`: it lists rooms; nothing is dialled)
   *   livekit_join the worker joins a short test room, as a call's agent does (#1600: the API can answer while joining fails)
   */
  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    const ids = ['credential', 'settings', 'worker_key', 'worker', 'livekit', 'livekit_join'] as const;
    const out: DiagnosticStage[] = [];
    const finish = () => [...out, ...ids.slice(out.length).map(skipped)];
    const s = await this.settings();
    const hasSecret = !!secretOf(auth);
    out.push(hasSecret ? stage('credential', 'pass', null, 0) : stage('credential', 'fail', 'NOT_CONFIGURED', 0));
    out.push(s.livekitUrl && s.livekitApiKey ? stage('settings', 'pass', null, 0) : stage('settings', 'fail', 'LIVEKIT_NOT_CONFIGURED', 0));
    const key = this.workerKey();
    // The worker is checked even when LiveKit is not set up yet: it tells the owner the rest of the path works.
    out.push(key ? stage('worker_key', 'pass', null, 0) : stage('worker_key', 'fail', 'WORKER_KEY_MISSING', 0));
    if (signal.aborted) return finish();
    if (!key) {
      // Still say whether the worker runs at all: its unsigned /health (#1593).
      const t0 = this.now();
      try {
        if (!this.http) throw new Error('no transport');
        const res = await this.http.send({ method: 'GET', url: `${s.workerUrl}/health`, headers: { accept: 'application/json' }, timeoutMs: 5_000, maxBytes: MAX_BYTES, allowedHosts: [new URL(s.workerUrl).hostname], allowInsecureHttp: true, signal });
        const ms = Math.max(0, Math.round(this.now() - t0));
        out.push(res.status === 200 ? stage('worker', 'pass', null, ms, { signed: false }) : stage('worker', 'fail', 'WORKER_UNREACHABLE', ms, { http: res.status }));
      } catch {
        if (!signal.aborted) out.push(stage('worker', 'fail', 'WORKER_UNREACHABLE', Math.max(0, Math.round(this.now() - t0))));
      }
      return finish();
    }
    try {
      const t0 = this.now();
      let res: OutboundResponse;
      try {
        res = await this.request(key, s.workerUrl, 'GET', '/status', null, signal, 5_000);
      } catch {
        if (signal.aborted) return finish();
        out.push(stage('worker', 'fail', 'WORKER_UNREACHABLE', Math.max(0, Math.round(this.now() - t0))));
        return finish();
      }
      const ms = Math.max(0, Math.round(this.now() - t0));
      if (res.status === 401) {
        out.push(stage('worker', 'fail', 'WORKER_KEY_REFUSED', ms, { http: 401 }));
        return finish();
      }
      if (res.status !== 200) {
        out.push(stage('worker', 'fail', 'WORKER_UNREACHABLE', ms, { http: res.status }));
        return finish();
      }
      out.push(stage('worker', 'pass', null, ms));
      const livekit = this.project(s, auth);
      if (!livekit || signal.aborted) return finish();
      const t1 = this.now();
      let check: OutboundResponse;
      try {
        // LiveKit may take a few seconds; the worker gives up after 8.
        check = await this.request(key, s.workerUrl, 'POST', '/check', { livekit }, signal, 12_000);
      } catch {
        if (signal.aborted) return finish();
        out.push(stage('livekit', 'fail', 'WORKER_UNREACHABLE', Math.max(0, Math.round(this.now() - t1))));
        return finish();
      }
      const ms1 = Math.max(0, Math.round(this.now() - t1));
      // A worker older than #1591 has no /check (404): it must be updated with the console.
      if (check.status === 404) {
        out.push(stage('livekit', 'fail', 'WORKER_OUTDATED', ms1, { http: 404 }));
        return finish();
      }
      let result: unknown = null;
      try {
        result = (JSON.parse(check.body) as { livekit?: unknown }).livekit;
      } catch {
        result = null;
      }
      if (check.status !== 200) out.push(stage('livekit', 'fail', 'WORKER_UNREACHABLE', ms1, { http: check.status }));
      else if (result === 'ok') out.push(stage('livekit', 'pass', null, ms1), stage('livekit_join', 'pass', null, ms1));
      else if (result === 'join_failed') out.push(stage('livekit', 'pass', null, ms1), stage('livekit_join', 'fail', 'LIVEKIT_JOIN_FAILED', ms1));
      else if (result === 'no_certificates') out.push(stage('livekit', 'pass', null, ms1), stage('livekit_join', 'fail', 'WORKER_NO_CERTIFICATES', ms1));
      else if (result === 'auth_refused') out.push(stage('livekit', 'fail', 'LIVEKIT_KEY_REFUSED', ms1));
      else if (result === 'bad_url') out.push(stage('livekit', 'fail', 'LIVEKIT_NOT_CONFIGURED', ms1));
      else if (result === 'not_supported') out.push(stage('livekit', 'fail', 'WORKER_OUTDATED', ms1));
      else out.push(stage('livekit', 'fail', 'LIVEKIT_UNREACHABLE', ms1));
      return finish();
    } finally {
      key.fill(0);
    }
  }
}
