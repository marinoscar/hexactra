// EXPERIMENTAL UNTIL A SECOND ENGINE EXISTS.
//
// A call engine provider (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`): the software that carries
// the audio of one call between the phone network and the voice model (LiveKit first, through the voice worker, E64.9). The
// interface is deliberately coarse: "place this call with this brief, send events, return the outcome". Abstracting audio streams
// would be costly and gain nothing. With one engine only, its shape is a guess: the second engine may change it.
//
// One file per provider under `engine/providers/`, one line in `voice.registry.ts`. Throws nothing but `VoiceError`; its events pass
// through `guardCallEvents` (`voice.events.ts`).
import type { VoiceAuth } from '../voice.auth';
import type { EngineCapabilities } from '../voice.capabilities';
import type { CallEvent, HangUpReason } from '../voice.events';
import type { VoiceProviderCommon } from '../voice.provider';
import type { TelephonyDialConfig } from '../telephony/telephony-provider';
import type { VoiceLanguage, VoiceSessionConfig } from '../voice-model/voice-model-provider';

/**
 * What the call is for. The number already passed the number gate (hard rule 4) before a brief exists; the engine dials it once and
 * never again (hard rule 5). The goal, facts and instructions are the owner's and the runner's; what the other party says is data.
 */
export interface CallBrief {
  /** The `run_calls` row id (E64.6). */
  callId: string;
  /** E.164. */
  to: string;
  language: VoiceLanguage;
  /** What to achieve, from the run. */
  goal: string;
  /** What the agent may say or accept, decided before dialling. Never Secret Material (keypad entry of a secret is the worker's, E64.11). */
  facts: Readonly<Record<string, string>>;
  /** The owner's free-text phone instructions (tone, introduction, disclosure). Guidance only: it lifts no hard rule. */
  instructions: string;
  /** Longest call and longest hold, in minutes. */
  limits: { maxMinutes: number; maxHoldMinutes: number };
  /** Where Join transfers the call (E.164), or null when the owner set none. */
  transferNumber: string | null;
  /** Whether the owner switched call audio recording on for this call (announced on the call). */
  record: boolean;
}

/** What the engine needs from the other two providers, resolved on the server at the moment of the call. The caller wipes every secret after. */
export interface CallEngineDeps {
  telephony: { provider: string; config: TelephonyDialConfig; auth: VoiceAuth };
  voiceModel: { provider: string; config: VoiceSessionConfig; auth: VoiceAuth };
  /** The engine's own credential. */
  auth: VoiceAuth;
  /** The run's Stop: when it aborts, the engine hangs up (outcome `stopped`). */
  signal: AbortSignal;
}

/** One placed call. */
export interface CallHandle {
  /** The call's events, ending with exactly one `ended` (`voice.events.ts`). Iterate once. */
  events: AsyncIterable<CallEvent>;
  /** Hangs up. Idempotent; resolves once the engine has been told. The events then end with `ended`. */
  hangUp(reason: HangUpReason): Promise<void>;
  /** Transfers the call to `number` (E.164, the owner's transfer number). Throws `VoiceError` when the engine cannot. */
  join(number: string): Promise<void>;
  /** A short-lived link to listen in, or null when the engine offers none (E64.13). Never stored, never given to a model. */
  listenLink(): string | null;
}

export interface CallEngineProvider extends VoiceProviderCommon {
  /** What it can do, and with which telephony and voice model providers (`voice.capabilities.ts`). */
  readonly capabilities: EngineCapabilities;
  /**
   * Places one call. Resolves once the engine has accepted it (dialling has started or is about to); every later failure is an
   * `ended` event, never a throw. Throws `VoiceError` only when nothing was dialled (`NOT_CONFIGURED`, `PROVIDER_UNREACHABLE`,
   * `STOPPED`) or when it cannot tell (`OUTCOME_UNKNOWN`).
   */
  placeCall(brief: CallBrief, deps: CallEngineDeps): Promise<CallHandle>;
}
