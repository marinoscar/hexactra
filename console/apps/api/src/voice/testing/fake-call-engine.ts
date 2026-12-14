// A scriptable fake call engine (E64.4, #1507). `script(events, end)` sets what the NEXT placed call emits: the events in order, then
// either the line stays open until `hangUp` or Stop (`'open'`, the default) or the connection drops (`'drop'`). Calls without a
// script ring and stay open. Its events pass through `guardCallEvents`, like a real engine's. INVENTED data. It passes
// `runCallEngineConformance`.
//
// Join (E64.12) plays what the worker does: `transferring`, then, as `ownerAnswers` says, the owner answers (`inCall.ownerJoined`, then the
// call ends `transferred`: the owner's own conversation is not modelled) or does not (`inCall.reported('follow_up', 'owner to call back')`,
// then the call ends `completed`). `ownerAnswers = 'hold'` leaves the owner's phone ringing until `answerJoin(true|false)`.
//
// Listen in (E64.13) plays what the worker does with LiveKit: `listenLink` mints a subscribe-only grant for the call's room, valid 2
// minutes to connect; `connectListener(token)` is the media server's side of a connect: it refuses a token after the call ended, after
// the owner joined (the worker drops every listener at the transfer point) and after it expired, and a listener can never publish.
import { randomBytes } from 'node:crypto';

import { LISTEN_CONNECT_SECONDS, type CallBrief, type CallEngineDeps, type CallEngineProvider, type CallHandle, type ListenAccess } from '../engine/call-engine-provider';
import type { VoiceAuth } from '../voice.auth';
import type { EngineCapabilities } from '../voice.capabilities';
import { guardCallEvents, type CallEvent, type HangUpReason } from '../voice.events';
import { VoiceError, type VoiceErrorCode } from '../voice.errors';
import type { DiagnosticStage } from '../voice.provider';
import { E164_PATTERN } from '../telephony/telephony-provider';

/**
 * A step of a script that is not an event: what the in-call model does through the console's hooks (E64.11). `fake_secret` is the model
 * calling `send_dtmf_secret(label)`: the fake asks `releaseSecret`, "sends the tones" (keeps nothing of the value: its length only) and
 * wipes it, as the worker does. It does NOT scrub later turns: the console's own second pass is what a test proves. `fake_report` is
 * `report(key, value)`.
 */
export type FakeCallStep = CallEvent | { type: 'fake_secret'; label: string } | { type: 'fake_report'; key: string; value: string } | { type: 'fake_transfer'; reason: string };

export interface FakeCallScript {
  events: readonly FakeCallStep[];
  end: 'open' | 'drop';
}

/** What a `fake_secret` step got: `entered` (with how many digits), `refused` or `not_keypad`. Never the value. */
export interface FakeSecretAnswer {
  label: string;
  outcome: 'entered' | 'refused' | 'not_keypad';
  digits: number;
}

/** What the fake saw of one placed call (test memory). */
export interface FakePlacedCall {
  brief: CallBrief;
  telephony: string;
  voiceModel: string;
  hungUp: HangUpReason | null;
  joined: string[];
  secrets: FakeSecretAnswer[];
  /** The console's in-call hooks, as the engine was given them (a test plays the model's `transfer_to_owner`). */
  inCall: CallEngineDeps['inCall'];
  /** The listen grants minted for this call (E64.13). */
  listens: FakeListenGrant[];
  /** The call ended (its `ended` event was yielded). */
  ended: boolean;
  /** The owner answered a Join. */
  ownerJoined: boolean;
}

/** What one fake listen access grants: the LiveKit video grant the worker mints (`listenGrant`, apps/voice-worker). */
export interface FakeListenGrant {
  token: string;
  room: string;
  roomJoin: true;
  canSubscribe: true;
  canPublish: false;
  canPublishData: false;
  hidden: true;
  expiresAtMs: number;
}

/** The media server's answer to one listener's connect (`connectListener`). */
export type FakeListenConnect = { ok: true; canPublish: false } | { ok: false; reason: 'unknown' | 'expired' | 'ended' | 'owner_joined' };

const at = () => new Date().toISOString();

export class FakeCallEngine implements CallEngineProvider {
  readonly hosts: readonly string[];
  readonly capabilities: EngineCapabilities;
  readonly calls: FakePlacedCall[] = [];
  private scripts: FakeCallScript[] = [];
  private failures: VoiceErrorCode[] = [];
  /** How the owner's phone answers a Join: at once, never (`no_answer`), or when a test says (`hold`, then `answerJoin`). */
  ownerAnswers: 'answer' | 'no_answer' | 'hold' = 'answer';
  /** Events a careless engine sends after the owner joined (a test proves the console keeps none of them). */
  afterJoin: CallEvent[] = [];
  /** The next `join` throws this (the engine refused the transfer). */
  joinFailure: VoiceErrorCode | null = null;
  private ringing: ((answered: boolean) => void) | null = null;
  /** The clock of the listen grants (a test moves it). */
  now: () => number = () => Date.now();

  /** A held Join: the owner answers (`true`) or the ring times out (`false`). */
  answerJoin(answered: boolean): void {
    const r = this.ringing;
    this.ringing = null;
    r?.(answered);
  }

  constructor(
    readonly id = 'fake_engine',
    capabilities: Partial<EngineCapabilities> = {},
    readonly credential: 'api_key' | 'none' = 'api_key',
    readonly label = `Fake call engine ${id}`,
  ) {
    this.hosts = [`${id.replace(/_/g, '-')}.voice.example.test`];
    this.capabilities = { telephony: ['fake_telephony'], voiceModels: ['fake_voice_model'], transfer: true, dtmf: true, voicemailDetection: true, listen: true, ...capabilities };
  }

  /** The next placed call emits `events`, then stays open (`'open'`) or drops (`'drop'`). */
  script(events: readonly FakeCallStep[], end: 'open' | 'drop' = 'open'): this {
    this.scripts.push({ events: [...events], end });
    return this;
  }

  /** The next `placeCall` throws this code, once (nothing is dialled). */
  failNext(code: VoiceErrorCode): this {
    this.failures.push(code);
    return this;
  }

  async placeCall(brief: CallBrief, deps: CallEngineDeps): Promise<CallHandle> {
    if (this.credential !== 'none' && deps.auth.kind !== this.credential) throw new VoiceError('NOT_CONFIGURED');
    if (deps.signal.aborted) throw new VoiceError('STOPPED');
    if (!E164_PATTERN.test(brief.to)) throw new VoiceError('NUMBER_REFUSED');
    const fail = this.failures.shift();
    if (fail) throw new VoiceError(fail);
    const script = this.scripts.shift() ?? { events: [{ type: 'status', status: 'dialing', at: at() }, { type: 'status', status: 'ringing', at: at() }], end: 'open' };
    const call: FakePlacedCall = { brief, telephony: deps.telephony.provider, voiceModel: deps.voiceModel.provider, hungUp: null, joined: [], secrets: [], inCall: deps.inCall, listens: [], ended: false, ownerJoined: false };
    const reported: Record<string, string> = {};
    this.calls.push(call);

    let wake: (() => void) | null = null;
    /** Events of a Join, played after the script; `end` closes the call with that outcome. */
    const injected: CallEvent[] = [];
    let endWith: 'transferred' | 'completed' | null = null;
    const inject = (evs: CallEvent[], end: 'transferred' | 'completed' | null = null) => {
      injected.push(...evs);
      endWith ??= end;
      wake?.();
    };
    const hangUp = async (reason: HangUpReason) => {
      if (call.hungUp) return;
      call.hungUp = reason;
      wake?.();
    };
    const onStop = () => void hangUp('stopped');
    deps.signal.addEventListener('abort', onStop, { once: true });

    async function* source(): AsyncGenerator<CallEvent> {
      try {
        for (const ev of script.events) {
          if (call.hungUp) break;
          await Promise.resolve();
          if (ev.type === 'fake_secret') {
            const value = (await deps.inCall?.releaseSecret?.(ev.label, deps.signal)) ?? null;
            if (value === 'not_keypad' || value === null) call.secrets.push({ label: ev.label, outcome: value ?? 'refused', digits: 0 });
            else {
              call.secrets.push({ label: ev.label, outcome: 'entered', digits: value.expose((b) => b.length) });
              value.wipe();
            }
            continue;
          }
          if (ev.type === 'fake_report') {
            reported[ev.key] = ev.value;
            deps.inCall?.reported?.(ev.key, ev.value);
            continue;
          }
          if (ev.type === 'fake_transfer') {
            deps.inCall?.transferRequested?.(ev.reason);
            continue;
          }
          yield ev;
        }
        if (script.end === 'drop' && !call.hungUp && !injected.length) return;
        for (;;) {
          while (injected.length && !call.hungUp) {
            await Promise.resolve();
            yield injected.shift()!;
          }
          if (call.hungUp || endWith) break;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = null;
        }
        yield { type: 'status', status: 'ended', at: at() };
        const outcome = call.hungUp === 'stopped' ? 'stopped' : (endWith ?? 'completed');
        call.ended = true;
        yield { type: 'ended', outcome, at: at() };
      } finally {
        call.ended = true;
        deps.signal.removeEventListener('abort', onStop);
      }
    }

    const caps = this.capabilities;
    return {
      events: guardCallEvents(source(), { hungUp: () => call.hungUp }),
      hangUp,
      join: async (number: string) => {
        if (!caps.transfer) throw new VoiceError('CALL_FAILED', { reason: 'no_transfer' });
        if (!E164_PATTERN.test(number)) throw new VoiceError('NUMBER_REFUSED');
        const refused = this.joinFailure;
        this.joinFailure = null;
        if (refused) throw new VoiceError(refused);
        call.joined.push(number);
        inject([{ type: 'status', status: 'transferring', at: at() }]);
        const settle = (answered: boolean) => {
          if (call.hungUp) return;
          // In order with the events: the owner joins once `transferring` was yielded.
          void (async () => {
            while (injected.length) await new Promise((r) => setImmediate(r));
            if (answered) {
              // The transfer point: the call is the owner's; every listener is dropped (E64.13).
              call.ownerJoined = true;
              deps.inCall?.ownerJoined?.();
              inject([...this.afterJoin], 'transferred');
            } else {
              deps.inCall?.reported?.('follow_up', 'owner to call back');
              inject([], 'completed');
            }
          })();
        };
        if (this.ownerAnswers === 'answer') settle(true);
        else if (this.ownerAnswers === 'no_answer') settle(false);
        else this.ringing = settle;
      },
      listenLink: async (): Promise<ListenAccess | null> => {
        if (!caps.listen || call.ended || call.hungUp || call.ownerJoined) return null;
        const expiresAtMs = this.now() + LISTEN_CONNECT_SECONDS * 1000;
        const grant: FakeListenGrant = { token: `fake-listen.${randomBytes(12).toString('hex')}`, room: `fake-call-${brief.callId}`, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false, hidden: true, expiresAtMs };
        call.listens.push(grant);
        return { url: `wss://${this.hosts[0]!}`, token: grant.token, expiresAt: new Date(expiresAtMs).toISOString() };
      },
      reported: () => ({ ...reported }),
    };
  }

  /** The media server's side of a listener's connect with `token` (E64.13). A listener never publishes. */
  connectListener(token: string): FakeListenConnect {
    for (const call of this.calls) {
      const g = call.listens.find((l) => l.token === token);
      if (!g) continue;
      if (call.ended || call.hungUp) return { ok: false, reason: 'ended' };
      if (call.ownerJoined) return { ok: false, reason: 'owner_joined' };
      if (this.now() > g.expiresAtMs) return { ok: false, reason: 'expired' };
      return { ok: true, canPublish: false };
    }
    return { ok: false, reason: 'unknown' };
  }

  async diagnose(auth: VoiceAuth, signal: AbortSignal): Promise<DiagnosticStage[]> {
    const keyed = this.credential === 'none' || auth.kind === this.credential;
    return [
      keyed ? { id: 'credential', status: 'pass', code: null, remedy: null, ms: 0 } : { id: 'credential', status: 'fail', code: 'NOT_CONFIGURED', remedy: 'NOT_CONFIGURED', ms: 0 },
      !keyed || signal.aborted ? { id: 'network', status: 'skipped', code: null, remedy: null, ms: null } : { id: 'network', status: 'pass', code: null, remedy: null, ms: 1, data: { host: this.hosts[0]! } },
    ];
  }
}

export const fakeCallEngine = (id?: string, capabilities?: Partial<EngineCapabilities>): FakeCallEngine => new FakeCallEngine(id, capabilities);
