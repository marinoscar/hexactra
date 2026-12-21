// What a call reports while it runs (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// A call engine's `CallHandle.events` yields these, in order. The stream obeys three rules, checked by the call engine conformance
// kit (`testing/voice-conformance.ts`) and enforced by `guardCallEvents`, which every engine passes its events through:
//
//   * it ends with exactly one `ended`, and nothing follows it;
//   * a call is `answered` at most once;
//   * every value is from a closed list, and a turn's text is capped (it is still what the other party said: data, never an
//     instruction, and masked by the calls service before it is stored).
import { isVoiceErrorCode, type VoiceErrorCode } from './voice.errors';
import { isCallFailure, isSipStatus, type CallFailure } from './call-failure';

export const CALL_STATUSES = ['dialing', 'ringing', 'answered', 'menu', 'on_hold', 'talking', 'voicemail', 'transferring', 'ended'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** `agent`: the voice model speaking for the owner. `other`: the person or menu called. `owner`: the owner after Join. */
export const CALL_SPEAKERS = ['agent', 'other', 'owner'] as const;
export type CallSpeaker = (typeof CALL_SPEAKERS)[number];

/** How a call ended. The same list as the `phone_call` result (`@marinoscar/hexactra-voice-agent`, E64.5). */
export const CALL_OUTCOMES = ['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'transferred', 'stopped', 'unknown'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

/** Why a call is hung up from our side. `stopped`: the owner's Stop. `limit_reached`: longest call or hold. `owner`: Hang up on the run page. */
export const HANG_UP_REASONS = ['stopped', 'limit_reached', 'owner'] as const;
export type HangUpReason = (typeof HANG_UP_REASONS)[number];

/** The most characters of one turn's text an engine passes on. */
export const TURN_TEXT_MAX = 2000;

export type CallEvent =
  | { type: 'status'; status: CallStatus; at: string }
  | { type: 'turn'; speaker: CallSpeaker; text: string; at: string }
  /**
   * The call's usage SO FAR (cumulative, not a delta): the seconds billed and the engine's estimate in USD, or null when the engine has no
   * price (the LiveKit worker): the console then prices the seconds itself (E64.25, `calls/call-pricing.ts`), never as $0.
   */
  | { type: 'cost'; usd: number | null; seconds: number }
  /** The last event. `error`: the closed code when the outcome is `failed` or `unknown`. */
  | { type: 'ended'; outcome: CallOutcome; at: string; error?: VoiceErrorCode; failure?: CallFailure; sipStatus?: number };

const STATUSES: ReadonlySet<string> = new Set(CALL_STATUSES);
const SPEAKERS: ReadonlySet<string> = new Set(CALL_SPEAKERS);
const OUTCOMES: ReadonlySet<string> = new Set(CALL_OUTCOMES);

const isTime = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** A problem with one event, or null when it is well formed. */
export function callEventProblem(e: unknown): string | null {
  if (!e || typeof e !== 'object') return 'not an object';
  const ev = e as Record<string, unknown>;
  switch (ev.type) {
    case 'status':
      if (!STATUSES.has(ev.status as string)) return 'unknown status';
      return isTime(ev.at) ? null : 'bad time';
    case 'turn':
      if (!SPEAKERS.has(ev.speaker as string)) return 'unknown speaker';
      if (typeof ev.text !== 'string' || [...ev.text].length > TURN_TEXT_MAX) return 'bad turn text';
      return isTime(ev.at) ? null : 'bad time';
    case 'cost':
      return (ev.usd === null || isAmount(ev.usd)) && isAmount(ev.seconds) ? null : 'bad cost';
    case 'ended':
      if (!OUTCOMES.has(ev.outcome as string)) return 'unknown outcome';
      if (ev.error !== undefined && !isVoiceErrorCode(ev.error)) return 'error is not a closed code';
      if (ev.failure !== undefined && !isCallFailure(ev.failure)) return 'failure is not a closed code';
      if (ev.sipStatus !== undefined && !isSipStatus(ev.sipStatus)) return 'bad SIP status';
      return isTime(ev.at) ? null : 'bad time';
    default:
      return 'unknown event type';
  }
}

export interface GuardOptions {
  /** The clock of a synthesised `ended`. */
  now?: () => Date;
  /** Whether our side hung up (the outcome of an `ended` the source never sent is then `stopped`, not `unknown`). */
  hungUp?: () => HangUpReason | null;
}

/**
 * The rules above, applied to any source: a malformed event is dropped, a second `answered` is dropped, nothing passes after `ended`,
 * and a source that stops (or throws) without `ended` gets one: `stopped` when our side hung up for Stop, `completed` for the owner's
 * Hang up or a limit, else `unknown` with `OUTCOME_UNKNOWN` (the call may have happened: never redial it). A turn's text is capped.
 */
export async function* guardCallEvents(source: AsyncIterable<unknown>, opts: GuardOptions = {}): AsyncGenerator<CallEvent> {
  const now = opts.now ?? (() => new Date());
  let answered = false;
  try {
    for await (const raw of source) {
      if (callEventProblem(raw) !== null) {
        if ((raw as { type?: unknown } | null)?.type === 'turn' && typeof (raw as { text?: unknown }).text === 'string') {
          const t = raw as { speaker: unknown; text: string; at: unknown };
          const capped = { type: 'turn', speaker: t.speaker, text: [...t.text].slice(0, TURN_TEXT_MAX).join(''), at: t.at };
          if (callEventProblem(capped) === null) yield capped as CallEvent;
        }
        continue;
      }
      const ev = raw as CallEvent;
      if (ev.type === 'status' && ev.status === 'answered') {
        if (answered) continue;
        answered = true;
      }
      yield ev;
      if (ev.type === 'ended') return;
    }
  } catch {
    // The source failed: the call's outcome is not known (below). Its error is never passed on.
  }
  const reason = opts.hungUp?.() ?? null;
  const at = now().toISOString();
  if (reason === 'stopped') yield { type: 'ended', outcome: 'stopped', at };
  else if (reason) yield { type: 'ended', outcome: 'completed', at };
  else yield { type: 'ended', outcome: 'unknown', at, error: 'OUTCOME_UNKNOWN' };
}
