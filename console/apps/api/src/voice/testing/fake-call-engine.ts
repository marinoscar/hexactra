// A scriptable fake call engine (E64.4, #1507). `script(events, end)` sets what the NEXT placed call emits: the events in order, then
// either the line stays open until `hangUp` or Stop (`'open'`, the default) or the connection drops (`'drop'`). Calls without a
// script ring and stay open. Its events pass through `guardCallEvents`, like a real engine's. INVENTED data. It passes
// `runCallEngineConformance`.
import type { CallBrief, CallEngineDeps, CallEngineProvider, CallHandle } from '../engine/call-engine-provider';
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
}

const at = () => new Date().toISOString();

export class FakeCallEngine implements CallEngineProvider {
  readonly hosts: readonly string[];
  readonly capabilities: EngineCapabilities;
  readonly calls: FakePlacedCall[] = [];
  private scripts: FakeCallScript[] = [];
  private failures: VoiceErrorCode[] = [];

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
    const call: FakePlacedCall = { brief, telephony: deps.telephony.provider, voiceModel: deps.voiceModel.provider, hungUp: null, joined: [], secrets: [] };
    const reported: Record<string, string> = {};
    this.calls.push(call);

    let wake: (() => void) | null = null;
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
        if (script.end === 'drop' && !call.hungUp) return;
        if (!call.hungUp) await new Promise<void>((resolve) => (wake = resolve));
        yield { type: 'status', status: 'ended', at: at() };
        yield { type: 'ended', outcome: call.hungUp === 'stopped' ? 'stopped' : 'completed', at: at() };
      } finally {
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
        call.joined.push(number);
      },
      listenLink: () => (caps.listen ? `https://${this.hosts[0]!}/listen/${encodeURIComponent(brief.callId)}` : null),
      reported: () => ({ ...reported }),
    };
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
