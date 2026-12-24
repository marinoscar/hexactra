// The media seam (E64.9, #1512): what the call core (`call.ts`) needs from the layer that carries the audio. The real implementation
// is LiveKit (`livekit/livekit-media.ts`: SIP outbound through `livekit-server-sdk`, the voice model session through `@livekit/agents`
// and its OpenAI plugin); the tests and the console's conformance run use `testing/fake-media.ts`. The core holds every rule; an
// adapter only carries audio and reports what it saw.
import type { CheckResult, EndDetail, InCallToolDefinition, LiveKitProject, StartCallRequest } from './contract';
import type { RecordingSink } from './recording';

/** What one dial is given. The instructions were assembled by the core (the fixed rules first); the adapter passes them on unchanged. */
export interface DialRequest {
  callId: string;
  to: string;
  language: StartCallRequest['brief']['language'];
  telephony: StartCallRequest['telephony'];
  model: StartCallRequest['model'];
  instructions: string;
  /** The fixed in-call tools, as the console's voice model provider defined them; the adapter registers exactly these. */
  tools: readonly InCallToolDefinition[];
  /** Longest ringing before no answer, in ms. */
  ringTimeoutMs: number;
  /** The LiveKit project sent with this call (#1591), or absent: the adapter's own configuration. */
  livekit?: LiveKitProject;
}

/** How a call's media ended, as the adapter saw it. `lost`: the media connection dropped and the outcome is not known. */
export type MediaClose = 'remote_hangup' | 'no_answer' | 'busy' | 'failed' | 'lost';

/** What the adapter reports to the core. Every method is safe to call at any time; the core ignores what comes after the end. */
export interface MediaEvents {
  ringing(): void;
  answered(): void;
  /** The other party started (`true`) or stopped (`false`) talking, as the adapter's voice activity detector heard it (#1628). */
  speaking(on: boolean): void;
  /** A phone menu was recognised (optional). */
  menu(): void;
  turn(speaker: 'agent' | 'other', text: string): void;
  /** An adapter's own detection said voicemail (optional: the LiveKit adapter has none, #1632; the phrase lists in `detect.ts` apply). */
  voicemail(): void;
  /** The adapter's own hold detection (the phrase lists in `detect.ts` also apply). */
  hold(on: boolean): void;
  /** Usage so far (cumulative): the seconds billed, and an estimate in USD when the adapter knows one. */
  usage(seconds: number, usd: number | null): void;
  /** The model called an in-call tool. The returned text is what the model reads back. */
  toolCall(name: string, args: unknown): Promise<string>;
  closed(how: MediaClose, detail?: EndDetail): void;
}

/**
 * A listen-only access to one call's audio (Listen in, E64.13, #1516), for the owner's browser: it can hear, it cannot speak or send
 * data, and the other participants do not see it. Valid `ttlSeconds` to connect. Handed to the console once; never logged, never kept.
 */
export interface ListenGrant {
  /** The media server as the browser connects to it (`wss://…`). */
  url: string;
  token: string;
  /** Connect before this (ISO 8601). */
  expiresAt: string;
}

/** One live call's media. */
export interface MediaCall {
  /** Says a fixed line (a closing line). Resolves when it was spoken, or rejects. */
  say(text: string): Promise<void>;
  /** Asks the model for one reply under an instruction of the worker (leave a voicemail message). */
  reply(instruction: string): Promise<void>;
  /** Resolves when the agent finished what it is saying (#1622), or at once when it says nothing. */
  spoken(): Promise<void>;
  sendDtmf(digits: string): Promise<void>;
  /**
   * Dials the owner's number into the call (Join, E64.12) and resolves once the owner answered; rejects when they did not answer within
   * `timeoutMs`, declined, or the dial failed. A warm transfer: the agent stays on the line until the owner answers.
   */
  transfer(number: string, timeoutMs: number): Promise<void>;
  /**
   * After a transfer the owner answered: the agent leaves the call (the voice model's session ends: no transcript, no model cost) and the
   * other party and the owner stay connected. The adapter still reports `closed` when the call ends.
   */
  leave(): Promise<void>;
  /** On hold: the model is idle (no replies, lowest cost) but the line is still heard, to notice the end of the hold. */
  setIdle(idle: boolean): void;
  /**
   * The start of a call (#1628): while held, the model's replies wait (the line is still heard and nothing is dropped); released, a
   * waiting reply is said. Independent of `setIdle`: the model speaks only when neither holds it.
   */
  holdReplies(on: boolean): void;
  /** Mints a listen-only access to the call (E64.13). Nothing is recorded by a listener. */
  listen(ttlSeconds: number): Promise<ListenGrant>;
  /** Drops every listener (the transfer point of a Join: the call is the owner's). Later listeners are the core's to refuse. */
  dropListeners(): Promise<void>;
  /**
   * Starts recording the call audio into `sink` (E64.19: only when the brief's `record` is true): both parties mixed, as `CALL_AUDIO` says. May wait a moment for the other party's audio; a
   * `stopRecording` meanwhile ends the wait. Rejects when the adapter cannot record; the call goes on either way.
   */
  startRecording(sink: RecordingSink): Promise<void>;
  /** Stops writing into the sink (the transfer point of a Join, or the end of the call). Idempotent. */
  stopRecording(): Promise<void>;
  /** Ends the call at once, for every party. Idempotent. */
  hangUp(): Promise<void>;
}

/** Why a dial did not start a call. `known: false`: it may have reached the network (never redialled: outcome `unknown`). */
export class DialError extends Error {
  constructor(
    readonly known: boolean,
    readonly how: 'no_answer' | 'busy' | 'failed' | 'not_configured' = 'failed',
    /** Where it failed (#1595), when known. */
    readonly detail?: EndDetail,
  ) {
    super(known ? `dial_${how}` : 'dial_unknown');
    this.name = 'DialError';
  }
}

export interface MediaAdapter {
  /** Whether the adapter is configured (the worker's status route). */
  ready(): boolean;
  /**
   * Places ONE call and resolves once dialling has started. Never retries. Throws `DialError` when it did not start (known) or cannot
   * tell (unknown); every later result is a `MediaEvents` call.
   */
  dial(req: DialRequest, events: MediaEvents): Promise<MediaCall>;
  /** Whether this LiveKit project answers with these credentials (a read call; nothing is dialled). */
  check?(project: LiveKitProject): Promise<CheckResult>;
}
