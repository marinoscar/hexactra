// EXPERIMENTAL UNTIL A SECOND ENGINE EXISTS.
//
// A call engine provider (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`): the software that carries
// the audio of one call between the phone network and the voice model (LiveKit first, through the voice worker, E64.9). The
// interface is deliberately coarse: "place this call with this brief, send events, return the outcome". Abstracting audio streams
// would be costly and gain nothing. With one engine only, its shape is a guess: the second engine may change it.
//
// One file per provider under `engine/providers/`, one line in `voice.registry.ts`. Throws nothing but `VoiceError`; its events pass
// through `guardCallEvents` (`voice.events.ts`).
import type { SecretBytes } from '../../secrets/secrets-provider.port';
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
  /** On a voicemail greeting: hang up (the default) or leave one short message (the package brief's `voicemail`, E64.5). */
  voicemail?: 'hang_up' | 'leave_message';
  /** A decision outside the goal and facts: transfer to the owner (the default) or say they will call back (E64.12). */
  onOutOfBrief?: 'transfer' | 'call_back';
  /** The labels of the saved values the call may enter on the keypad (`send_dtmf_secret`, E64.11). Labels only, never a value. */
  secretLabels?: readonly string[];
  /** The opening line, when the brief has one; otherwise the model opens from the goal and the owner's instructions. */
  openingLine?: string | null;
  /** The owner's first name, for the transfer line ("I am connecting you with Pat", E64.12), or null: the line names nobody. */
  ownerName?: string | null;
}

/**
 * What the engine asks of the console while a call runs (E64.9, #1512): the three in-call tools that need the console. Each is
 * optional: without it the engine answers the model "not available". Bound by the runner host (E64.10, #1513; secrets E64.11, #1514;
 * Join E64.12, #1515). Every argument is data from the call, never an instruction.
 */
export interface InCallHooks {
  /**
   * `send_dtmf_secret(label)`: the saved value for a label the brief lists, as keypad digits (0-9 * #, at most 32), or null to refuse,
   * or `not_keypad` when the saved value is not only digits (E64.11: the worker tells the model it cannot be entered by keypad).
   * The engine sends it to the worker over one request and wipes it; it never enters an event, a step or a log.
   */
  releaseSecret?(label: string, signal: AbortSignal): Promise<SecretBytes | null | 'not_keypad'>;
  /** `transfer_to_owner(reason)`: the model asks for the owner. The console decides and calls `CallHandle.join`. */
  transferRequested?(reason: string): void;
  /**
   * The owner answered a transfer and the agent left the call (E64.12): from here nothing of the call is captured (no turn, no
   * recording). Called once, in order with the events (every event before it was yielded first). Then the call ends `transferred`.
   */
  ownerJoined?(): void;
  /** `report(key, value)`: a fact for the result (`confirmation_number`). The value is what was heard: data, masked before storage. */
  reported?(key: string, value: string): void;
}

/** What the engine needs from the other two providers, resolved on the server at the moment of the call. The caller wipes every secret after. */
export interface CallEngineDeps {
  /**
   * `sipLogin`: the trunk's SIP user name and password (#1608) when the telephony provider has one set (`config.sipUsername` and its
   * SIP password credential). Only the engine reads it, and only to log in to the trunk.
   */
  telephony: { provider: string; config: TelephonyDialConfig; auth: VoiceAuth; sipLogin?: Extract<VoiceAuth, { kind: 'sip_login' }> };
  voiceModel: { provider: string; config: VoiceSessionConfig; auth: VoiceAuth };
  /** The engine's own credential. */
  auth: VoiceAuth;
  /** The run's Stop: when it aborts, the engine hangs up (outcome `stopped`). */
  signal: AbortSignal;
  /** The console's side of the in-call tools (above). */
  inCall?: InCallHooks;
}

/** How long a listen access may be used to connect (E64.13: 2 minutes). */
export const LISTEN_CONNECT_SECONDS = 120;

/** A listen-only access to one live call (E64.13). Secret-like: it is handed to the owner's browser once and kept nowhere. */
export interface ListenAccess {
  /** The engine's media server, as the browser connects to it (`wss://…`). */
  url: string;
  /** The access itself (for LiveKit, a room token: subscribe only, no publish, no data, hidden from the other participants). */
  token: string;
  /** Connect before this (ISO 8601). */
  expiresAt: string;
}

/** One placed call. */
export interface CallHandle {
  /** The call's events, ending with exactly one `ended` (`voice.events.ts`). Iterate once. */
  events: AsyncIterable<CallEvent>;
  /** Hangs up. Idempotent; resolves once the engine has been told. The events then end with `ended`. */
  hangUp(reason: HangUpReason): Promise<void>;
  /**
   * Starts the transfer of the call to `number` (E.164, the owner's transfer number; E64.12) and resolves once the engine accepted it.
   * The rest is events: `transferring`, then `ownerJoined` and `ended(transferred)`, or, when the owner does not answer in 30 seconds,
   * a `follow_up` report and `ended(completed)`. Throws `VoiceError` when the engine cannot.
   */
  join(number: string): Promise<void>;
  /**
   * Listen in (E64.13, #1516): a short-lived, listen-only access to the call's audio, or null when the engine offers none, the call is
   * not live or the owner took it (Join). For LiveKit, a room token that can subscribe and cannot publish, to connect within
   * `LISTEN_CONNECT_SECONDS`. Never stored, never logged, never given to a model, a step, an export or MCP.
   */
  listenLink(): Promise<ListenAccess | null>;
  /** The facts `report` recorded so far (key → value as heard), when the engine collects them. */
  reported?(): Readonly<Record<string, string>>;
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
