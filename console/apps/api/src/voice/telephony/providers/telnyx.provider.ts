// Telnyx (E64.7, #1510; epic E64 #1503, decision record `docs/decisions/voice-calls.md`): the first telephony provider.
//
// What it does: tells the call engine how to reach the phone network through Telnyx for one call (`dialConfig`), and checks its own
// set-up (`diagnose`). It places no call and makes no write to the Telnyx account: buying or configuring numbers is out of scope.
//
//   SIP trunk     sip.telnyx.com (or the address the administrator set), the trunk the call engine dials through
//   REST API v2   https://api.telnyx.com/v2/..., header `Authorization: Bearer <API key>` (the key in this header ONLY, never a URL)
//
// THE KEY. A Telnyx API v2 key, stored as the service credential `voice.telephony_telnyx` (`voiceCredentialRef('telephony',
// 'telnyx')`) and resolved by the caller at the moment of the call (`VoiceCredentials.resolve`). `dialConfig` returns its stored NAME
// (`loginRef`), never the value; the engine receives the value from the caller. It never enters a diagnostic, a log or a span.
//
// THE SETTINGS this provider reads (through `VoiceSettingsReader`; E64.15, #1518, stores and validates them under these keys):
//   voice.telephony.telnyx.callerNumber   the number calls come from, E.164 (`+1...`), a number on the Telnyx account   (required)
//   voice.telephony.telnyx.sipAddress     the SIP trunk's host, no scheme; default `sip.telnyx.com`                      (optional)
//   voice.telephony.telnyx.connectionId   the Telnyx SIP connection the number must be assigned to (digits)              (optional)
//   voice.telephony.telnyx.region         a point of presence passed to the engine as is (`us-east`)                     (optional)
//   voice.telephony.telnyx.sipUsername    the user name of a Telnyx credentials connection (#1608)                       (optional)
//
// THE SIP LOGIN (#1608). LiveKit Cloud has no fixed addresses for Telnyx to accept by IP, so the call engine logs in to the trunk
// with the user name and password of the SIP connection's Outbound Calls Authentication. The password is the provider's second credential,
// `voice.telephony_telnyx_sip`; the caller resolves it and hands it to the engine only, never this provider.
//
// DIAGNOSE makes READ calls only, and returns codes, counts and timings: never the key, the number, an address or Telnyx's text.
//   credential   a key is held                                                       NOT_CONFIGURED
//   network      api.telnyx.com resolves and connects (a GET of its root, no key)    PROVIDER_UNREACHABLE (data.reason: the transport's code)
//   number       one GET /v2/phone_numbers?filter[phone_number]=<caller number>       CALLER_NUMBER_MISSING, AUTH_REFUSED, NUMBER_NOT_FOUND,
//                the number is on the account, active, and on the connection if set  NUMBER_INACTIVE, NUMBER_NOT_ON_CONNECTION, RATE_LIMITED,
//                                                                                    PROVIDER_UNREACHABLE
// A stage after a failed one is `skipped`; after Stop every remaining stage is `skipped` with `ABORTED`. A Telnyx error body is read
// for nothing at all: only its HTTP status decides.
import { Injectable, Optional } from '@nestjs/common';

import { OutboundHttp, OutboundHttpError, type OutboundResponse } from '../../../oauth-client/outbound-http';
import type { VoiceAuth } from '../../voice.auth';
import { voiceCredentialRef } from '../../voice.auth';
import { VoiceError } from '../../voice.errors';
import type { DiagnosticStage, VoiceSettingField } from '../../voice.provider';
import { VoiceSettingsReader } from '../../voice-settings';
import { E164_PATTERN, type TelephonyDialConfig, type TelephonyProvider } from '../telephony-provider';

export const TELNYX_API_HOST = 'api.telnyx.com';
export const TELNYX_SIP_HOST = 'sip.telnyx.com';
export const TELNYX_API_BASE = `https://${TELNYX_API_HOST}/v2`;
export const TELNYX_TIMEOUT_MS = 10_000;
export const TELNYX_MAX_BYTES = 256 * 1024;
const TELNYX_PROBE_MAX_BYTES = 4 * 1024;
/**
 * About USD 0.007 per minute of an outgoing United States call on Telnyx's pay-as-you-go price list (2026-12-14), before the
 * measurements of E64.3: a DEFAULT estimate the administrator overrides, never shown as a fact.
 */
export const TELNYX_ESTIMATED_COST_PER_MINUTE_USD = 0.007;

/** The settings keys (see the header). Permanent: E64.15 stores them under these names. */
export const TELNYX_SETTING_KEYS = {
  callerNumber: 'voice.telephony.telnyx.callerNumber',
  sipAddress: 'voice.telephony.telnyx.sipAddress',
  connectionId: 'voice.telephony.telnyx.connectionId',
  region: 'voice.telephony.telnyx.region',
  sipUsername: 'voice.telephony.telnyx.sipUsername',
} as const;

/** A SIP user name as Telnyx accepts it: letters, digits and `._-`, 1 to 64. */
export const SIP_USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Every code `diagnose` can return. */
export const TELNYX_DIAGNOSTIC_CODES = [
  'NOT_CONFIGURED',
  'PROVIDER_UNREACHABLE',
  'CALLER_NUMBER_MISSING',
  'AUTH_REFUSED',
  'NUMBER_NOT_FOUND',
  'NUMBER_INACTIVE',
  'NUMBER_NOT_ON_CONNECTION',
  'RATE_LIMITED',
  'ABORTED',
  // The `sip_login` stage the diagnostics service adds after these (#1608).
  'SIP_LOGIN_MISSING',
  'SIP_PASSWORD_MISSING',
  'SIP_USERNAME_MISSING',
] as const;
export type TelnyxDiagnosticCode = (typeof TELNYX_DIAGNOSTIC_CODES)[number];

/**
 * The settings the administrator's Voice page offers (E64.15, #1518): the caller number and the connection. The SIP address and the
 * region keep their defaults (`sip.telnyx.com`, none) unless set through the system settings route.
 */
export const TELNYX_SETTING_FIELDS: readonly VoiceSettingField[] = [
  { name: 'callerNumber', label: 'Caller number', help: 'The number calls come from: a number on your Telnyx account, in the +1 form.', pattern: E164_PATTERN, maxLength: 16, required: true, placeholder: '+15550100199' },
  { name: 'connectionId', label: 'SIP connection id', help: 'The Telnyx SIP connection the number is assigned to (digits). Empty: not checked.', pattern: /^\d{1,30}$/, maxLength: 30, required: false },
  { name: 'sipUsername', label: 'SIP user name', help: 'The user name of the SIP connection\'s Outbound Calls Authentication (Credentials) in Telnyx. Set its password below.', pattern: SIP_USERNAME_PATTERN, maxLength: 64, required: false },
];

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CONNECTION_ID = /^\d{1,30}$/;
const REGION = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The address of the one read of `diagnose`: the caller number on the account. Never holds the key. */
export function telnyxNumberUrl(callerNumber: string): string {
  const params = new URLSearchParams({ 'filter[phone_number]': callerNumber, 'page[size]': '1' });
  return `${TELNYX_API_BASE}/phone_numbers?${params.toString()}`;
}

/** A transport failure's closed reason (the `OutboundHttpError` code), never its message. */
function transportReason(e: unknown): string {
  return e instanceof OutboundHttpError ? e.code : 'network';
}

type StageResult = Omit<DiagnosticStage, 'id' | 'ms'>;
const pass = (data?: DiagnosticStage['data']): StageResult => ({ status: 'pass', code: null, remedy: null, ...(data ? { data } : {}) });
const fail = (code: TelnyxDiagnosticCode, data?: DiagnosticStage['data'], status: 'fail' | 'warn' = 'fail'): StageResult => ({ status, code, remedy: code, ...(data ? { data } : {}) });

/** What one read of the number answered, as a stage. The body is parsed for the documented fields only; nothing of it is copied out. */
export function numberOutcome(res: OutboundResponse, connectionId: string | null): StageResult {
  const http = res.status;
  if (http === 401 || http === 403) return fail('AUTH_REFUSED', { http });
  if (http === 429) return fail('RATE_LIMITED', { http }, 'warn');
  if (http < 200 || http >= 300) return fail('PROVIDER_UNREACHABLE', { http, reason: http >= 500 ? 'server_error' : 'bad_request' });
  let data: unknown;
  try {
    data = (JSON.parse(res.body) as { data?: unknown })?.data;
  } catch {
    return fail('PROVIDER_UNREACHABLE', { http, reason: 'bad_answer' });
  }
  if (!Array.isArray(data)) return fail('PROVIDER_UNREACHABLE', { http, reason: 'bad_answer' });
  const number = data[0] as { status?: unknown; connection_id?: unknown } | undefined;
  if (!number || typeof number !== 'object') return fail('NUMBER_NOT_FOUND', { http });
  if (number.status !== 'active') return fail('NUMBER_INACTIVE', { http });
  if (connectionId !== null && String(number.connection_id ?? '') !== connectionId) return fail('NUMBER_NOT_ON_CONNECTION', { http });
  return pass({ http });
}

/** The settings, read once per call. A malformed value is treated as absent. */
interface TelnyxSettings {
  callerNumber: string | null;
  sipAddress: string;
  connectionId: string | null;
  region: string | null;
  sipUsername: string | null;
}

@Injectable()
export class TelnyxTelephonyProvider implements TelephonyProvider {
  readonly id = 'telnyx';
  readonly label = 'Telnyx';
  readonly credential = 'api_key' as const;
  readonly hosts = [TELNYX_API_HOST, TELNYX_SIP_HOST] as const;
  readonly estimatedCostPerMinuteUsd = TELNYX_ESTIMATED_COST_PER_MINUTE_USD;
  readonly diagnosticCodes = TELNYX_DIAGNOSTIC_CODES;
  readonly settingFields = TELNYX_SETTING_FIELDS;
  readonly sipPassword = {
    label: 'The SIP password',
    help: 'The password of the SIP connection\'s Outbound Calls Authentication in Telnyx. LiveKit logs in with it to place calls.',
  };

  constructor(
    private readonly http: OutboundHttp,
    @Optional() private readonly settings?: VoiceSettingsReader,
  ) {}

  private async readSettings(): Promise<TelnyxSettings> {
    const get = async (key: string): Promise<string | null> => {
      try {
        return (await this.settings?.get(key)) ?? null;
      } catch {
        return null;
      }
    };
    const [callerNumber, sipAddress, connectionId, region, sipUsername] = await Promise.all([get(TELNYX_SETTING_KEYS.callerNumber), get(TELNYX_SETTING_KEYS.sipAddress), get(TELNYX_SETTING_KEYS.connectionId), get(TELNYX_SETTING_KEYS.region), get(TELNYX_SETTING_KEYS.sipUsername)]);
    const sip = sipAddress?.toLowerCase() ?? null;
    return {
      callerNumber: callerNumber && E164_PATTERN.test(callerNumber) ? callerNumber : null,
      sipAddress: sip && HOST.test(sip) ? sip : TELNYX_SIP_HOST,
      connectionId: connectionId && CONNECTION_ID.test(connectionId) ? connectionId : null,
      region: region && REGION.test(region.toLowerCase()) ? region.toLowerCase() : null,
      sipUsername: sipUsername && SIP_USERNAME_PATTERN.test(sipUsername.trim()) ? sipUsername.trim() : null,
    };
  }

  async sipUsername(): Promise<string | null> {
    try {
      return (await this.readSettings()).sipUsername;
    } catch {
      return null;
    }
  }

  /** Data only: the trunk, the stored NAME of the key, the caller number and the region. `NOT_CONFIGURED` without a key or a number. */
  async dialConfig(auth: VoiceAuth): Promise<TelephonyDialConfig> {
    if (auth.kind !== 'api_key') throw new VoiceError('NOT_CONFIGURED', { reason: 'key_missing' });
    const s = await this.readSettings();
    if (!s.callerNumber) throw new VoiceError('NOT_CONFIGURED', { reason: 'caller_number_missing' });
    const ref = voiceCredentialRef('telephony', this.id);
    return { trunkAddress: s.sipAddress, loginRef: `${ref.service}.${ref.name}`, callerNumber: s.callerNumber, region: s.region, sipUsername: s.sipUsername };
  }

  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    const stages: DiagnosticStage[] = [];
    const run = async (id: string, fn: () => Promise<StageResult>): Promise<void> => {
      const previous = stages[stages.length - 1];
      if (signal.aborted) {
        stages.push({ id, status: 'skipped', code: 'ABORTED', remedy: 'ABORTED', ms: null });
        return;
      }
      if (previous && (previous.status === 'fail' || previous.status === 'skipped')) {
        stages.push({ id, status: 'skipped', code: null, remedy: null, ms: null });
        return;
      }
      const started = Date.now();
      let r: StageResult;
      try {
        r = await fn();
      } catch {
        r = signal.aborted ? { status: 'skipped', code: 'ABORTED', remedy: 'ABORTED' } : fail('PROVIDER_UNREACHABLE', { reason: 'unexpected' });
      }
      stages.push({ id, ...r, ms: r.status === 'skipped' ? null : Math.max(0, Math.round(Date.now() - started)) });
    };

    await run('credential', async () => (auth.kind === 'api_key' && !auth.key.wiped && auth.key.expose((b) => b.length > 0) ? pass() : fail('NOT_CONFIGURED')));
    await run('network', () => this.probe(signal));
    await run('number', () => this.checkNumber(auth, signal));
    return stages;
  }

  /** `network`: a GET of the API host's root with no key; any HTTP answer means it resolved and connected. */
  private async probe(signal: AbortSignal): Promise<StageResult> {
    try {
      await this.http.send({ method: 'GET', url: `https://${TELNYX_API_HOST}/`, headers: { accept: '*/*' }, timeoutMs: TELNYX_TIMEOUT_MS, maxBytes: TELNYX_PROBE_MAX_BYTES, signal });
      return pass({ host: TELNYX_API_HOST });
    } catch (e) {
      if (e instanceof OutboundHttpError && e.code === 'too_large') return pass({ host: TELNYX_API_HOST });
      if (signal.aborted || (e instanceof OutboundHttpError && e.code === 'aborted')) return { status: 'skipped', code: 'ABORTED', remedy: 'ABORTED' };
      return fail('PROVIDER_UNREACHABLE', { host: TELNYX_API_HOST, reason: transportReason(e) });
    }
  }

  /** `number`: ONE read-only GET of the caller number on the account. */
  private async checkNumber(auth: VoiceAuth, signal: AbortSignal): Promise<StageResult> {
    if (auth.kind !== 'api_key') return fail('NOT_CONFIGURED');
    const s = await this.readSettings();
    if (!s.callerNumber) return fail('CALLER_NUMBER_MISSING');
    const url = telnyxNumberUrl(s.callerNumber);
    let res: OutboundResponse;
    try {
      // The key is read into the header at the last moment; the header object is not kept.
      res = await auth.key.expose((bytes) =>
        this.http.send({ method: 'GET', url, headers: { accept: 'application/json', authorization: `Bearer ${bytes.toString('utf8')}` }, timeoutMs: TELNYX_TIMEOUT_MS, maxBytes: TELNYX_MAX_BYTES, signal }),
      );
    } catch (e) {
      if (signal.aborted || (e instanceof OutboundHttpError && e.code === 'aborted')) return { status: 'skipped', code: 'ABORTED', remedy: 'ABORTED' };
      return fail('PROVIDER_UNREACHABLE', { reason: transportReason(e) });
    }
    return numberOutcome(res, s.connectionId);
  }
}
