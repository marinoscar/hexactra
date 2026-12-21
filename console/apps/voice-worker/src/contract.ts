// The contract between the console and the voice worker (E64.9, #1512; epic E64 #1503; decision record
// `console/docs/decisions/voice-calls.md`, "The worker and the console"). The console side is `apps/api/src/voice/engine/` (the LiveKit
// call engine provider and `VoiceWorkerLink`); keep the two in step.
//
//   console -> worker   POST /calls                  StartCallRequest, signed with the shared worker key       -> 202 { callId }
//                       POST /calls/{id}/hangup      { reason }                                                 -> 200
//                       POST /calls/{id}/join        { number }  (the brief's transfer number only)             -> 200 | 409
//                                                    200: the transfer started (the outcome follows as events: `owner_joined`, or the
//                                                    call closed with the call-back line when the owner did not answer in 30 s)
//                       POST /calls/{id}/listen      {}  (E64.13)                                               -> 200 ListenGrant | 409
//                                                    a listen-only access (subscribe, never publish), valid 2 minutes to connect; 409
//                                                    once the call ended or the owner joined it (every listener is dropped then)
//                       POST /calls/{id}/secret      { requestId, digits } | { requestId, refused: true, reason? } -> 200 | 404 | 409
//                       GET  /status                 signed                                                     -> 200 { ready, calls }
//                       GET  /health                 not signed, liveness only                                  -> 200 { status: 'ok' }
//   worker -> console   POST <console.eventsUrl>     Envelope, `Authorization: Bearer <the per-call token>`     -> 200 { ack, hangup? }
//                       POST <recording.url>/parts/<n>   multipart, one file part `part` (call audio, `CALL_AUDIO`), Bearer <the handle>
//                       POST <recording.url>/complete    { note }                                                -> 200
//
// CALL AUDIO (E64.19, #1522) goes only by its own handle: a short-lived signed token for one call's recording, given in `console.recording`
// only when the owner switched recording on. The bytes never ride on an envelope (a control message) and never pass through the model.
//
// Every request of the console is signed with HMAC-SHA256 over the time, the method, the path and the body's SHA-256, with the key the
// console holds as the service credential `voice.engine_livekit` and the worker as `HEXACTRA_VOICE_WORKER_KEY` (`signing.ts`): the key
// never crosses the wire. The per-call token is random, names one call, and authenticates only that call's events.
import { z } from 'zod';

/** E.164: `+` and 8 to 15 digits, the first not 0. */
export const E164 = /^\+[1-9]\d{7,14}$/;
/** A first name the transfer line may say: letters (any script), a space, an apostrophe or a hyphen, at most 40. */
export const OWNER_NAME = /^[\p{L}][\p{L}' -]{0,39}$/u;
/** Keypad digits one `send_dtmf` (or one released secret) may hold. */
export const DTMF_DIGITS = /^[0-9*#]{1,32}$/;
/** A call id on the wire: the console's `run_calls` id with a suffix of its own (one POST, one id). */
export const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/;

export const VOICE_LANGUAGES = ['en', 'es'] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

// ---------------------------------------------------------------------------------------------------------------------------------
// The call events (the console's `voice.events.ts`, E64.4): the same closed lists.

export const CALL_STATUSES = ['dialing', 'ringing', 'answered', 'menu', 'on_hold', 'talking', 'voicemail', 'transferring', 'ended'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];
export const CALL_SPEAKERS = ['agent', 'other', 'owner'] as const;
export type CallSpeaker = (typeof CALL_SPEAKERS)[number];
export const CALL_OUTCOMES = ['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'transferred', 'stopped', 'unknown'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];
export const HANG_UP_REASONS = ['stopped', 'limit_reached', 'owner'] as const;
export type HangUpReason = (typeof HANG_UP_REASONS)[number];
/** The closed codes an `ended` may carry (a subset of the console's `VOICE_ERROR_CODES`). */
export const END_ERRORS = ['CALL_FAILED', 'OUTCOME_UNKNOWN', 'LIMIT_REACHED', 'PROVIDER_UNREACHABLE', 'NOT_CONFIGURED'] as const;
export type EndError = (typeof END_ERRORS)[number];
/**
 * Where a call that was not placed, or was refused, failed (#1595): a closed list the console shows the owner, with the SIP status the
 * phone network answered when there is one. Never a provider's message.
 *   livekit_room   LiveKit refused to create the call's room        livekit_join  the agent could not join the room
 *   voice_model    the voice model session did not start           sip_refused   the phone network answered the dial with an error
 *   not_configured no LiveKit project
 */
export const END_FAILURES = ['livekit_room', 'livekit_join', 'voice_model', 'sip_refused', 'not_configured'] as const;
export type EndFailure = (typeof END_FAILURES)[number];
export interface EndDetail {
  failure: EndFailure;
  /** The SIP status (100-699) for `sip_refused`. */
  sipStatus?: number;
}
export const TURN_TEXT_MAX = 2000;

export type CallEvent =
  | { type: 'status'; status: CallStatus; at: string }
  | { type: 'turn'; speaker: CallSpeaker; text: string; at: string }
  /** Usage so far (cumulative). `usd` null: the adapter has no price, and the console prices the seconds (E64.25); never sent as 0. */
  | { type: 'cost'; usd: number | null; seconds: number }
  | { type: 'ended'; outcome: CallOutcome; at: string; error?: EndError; failure?: EndFailure; sipStatus?: number };

// ---------------------------------------------------------------------------------------------------------------------------------
// The fixed in-call tool list (the console's `voice-model/in-call-tools.ts`, E64.8): the model gets these five and nothing else.

export const IN_CALL_TOOL_NAMES = ['send_dtmf', 'send_dtmf_secret', 'transfer_to_owner', 'end_call', 'report'] as const;
export type InCallToolName = (typeof IN_CALL_TOOL_NAMES)[number];
export const END_CALL_OUTCOMES = ['completed', 'voicemail', 'failed'] as const;
export const REPORT_KEY = /^[a-z][a-z0-9_]{0,39}$/;
export const REPORT_VALUE_MAX = 200;
export const REPORTS_MAX = 20;
export const TRANSFER_REASON_MAX = 200;

export interface InCallToolDefinition {
  name: InCallToolName;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// POST /calls

const text = (max: number) => z.string().max(max);
const toolDefinition = z.object({ name: z.enum(IN_CALL_TOOL_NAMES), description: z.string().min(1).max(500), parameters: z.record(z.string(), z.unknown()) }).strict();

/**
 * The LiveKit project a call runs on (#1591): set on the console's Voice page and sent with each call, in the signed body, the same way
 * as the voice model's key. Held in memory for that call only; never logged. Optional: without it the worker uses its own environment.
 */
export const LIVEKIT_URL = /^(wss?|https?):\/\/[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:\d{1,5})?\/?$/;
export const livekitSchema = z.object({ url: z.string().regex(LIVEKIT_URL), apiKey: z.string().min(1).max(200), apiSecret: z.string().min(1).max(500) }).strict();
export type LiveKitProject = z.output<typeof livekitSchema>;

/** POST /check: does this LiveKit project answer? A read call only (it lists rooms); nothing is dialled. */
export const checkSchema = z.object({ livekit: livekitSchema }).strict();
/** The answer of /check: a closed list, never LiveKit's own text. */
// `ok`: LiveKit answered AND a short test room was joined (#1600). `join_failed`: the API answered but joining a room failed;
// `no_certificates`: it failed because the worker has no system root certificates (an outdated worker image).
export const CHECK_RESULTS = ['ok', 'auth_refused', 'unreachable', 'bad_url', 'not_supported', 'join_failed', 'no_certificates'] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export const startCallSchema = z
  .object({
    callId: z.string().regex(CALL_ID),
    livekit: livekitSchema.optional(),
    brief: z
      .object({
        to: z.string().regex(E164),
        language: z.enum(VOICE_LANGUAGES),
        goal: z.string().min(1).max(1000),
        facts: z.record(z.string().min(1).max(100), text(300)).refine((f) => Object.keys(f).length <= 20),
        instructions: text(2000),
        limits: z.object({ maxMinutes: z.number().int().min(1).max(240), maxHoldMinutes: z.number().int().min(0).max(240) }).strict(),
        transferNumber: z.string().regex(E164).nullable(),
        record: z.boolean(),
        voicemail: z.enum(['hang_up', 'leave_message']).default('hang_up'),
        onOutOfBrief: z.enum(['transfer', 'call_back']).default('transfer'),
        secretLabels: z.array(z.string().min(1).max(100)).max(20).default([]),
        openingLine: text(500).nullable().default(null),
        /** The owner's first name, for the transfer line ("I am connecting you with Pat"), or null: the line then names nobody (E64.12). */
        ownerName: z.string().regex(OWNER_NAME).nullable().default(null),
      })
      .strict(),
    telephony: z
      .object({
        provider: z.string().min(1).max(28),
        trunkAddress: z.string().min(1).max(253),
        callerNumber: z.string().regex(E164),
        region: z.string().max(40).nullable(),
        /** SIP digest credentials when the trunk needs them; `none` for a trunk that authenticates the engine by address. */
        auth: z.discriminatedUnion('kind', [z.object({ kind: z.literal('none') }).strict(), z.object({ kind: z.literal('sip_login'), username: z.string().min(1).max(200), password: z.string().min(1).max(500) }).strict()]),
      })
      .strict(),
    model: z
      .object({
        provider: z.string().min(1).max(28),
        kind: z.enum(['speech_to_speech', 'chained']),
        model: z.string().min(1).max(100),
        voice: z.string().max(40).nullable(),
        language: z.enum(VOICE_LANGUAGES),
        turnDetection: z.object({ mode: z.enum(['model', 'server_vad', 'semantic_vad']), interruptions: z.boolean(), silenceMs: z.number().int().min(0).max(10_000).nullable() }).strict().optional(),
        tools: z.array(toolDefinition).max(IN_CALL_TOOL_NAMES.length).optional(),
        options: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
        /** The model's key, resolved by the console at the moment of the call. Held in memory for this call only. */
        apiKey: z.string().min(1).max(500),
      })
      .strict(),
    console: z
      .object({
        eventsUrl: z.string().url().max(500).refine((u) => /^https?:\/\//.test(u)),
        token: z.string().min(32).max(200),
        /** Where the call's audio goes, by its own handle (E64.19): only when the brief's `record` is true. */
        recording: z
          .object({ url: z.string().url().max(500).refine((u) => /^https?:\/\//.test(u)), token: z.string().min(32).max(1000) })
          .strict()
          .nullable()
          .default(null),
      })
      .strict(),
  })
  .strict();

export type StartCallRequest = z.output<typeof startCallSchema>;
export type WorkerBrief = StartCallRequest['brief'];

export const hangupSchema = z.object({ reason: z.enum(HANG_UP_REASONS) }).strict();
export const listenSchema = z.object({}).strict();
/** How long a listen access may be used to connect (E64.13: 2 minutes). */
export const LISTEN_TTL_SECONDS = 120;
export const joinSchema = z.object({ number: z.string().regex(E164) }).strict();
export const secretSchema = z.union([z.object({ requestId: z.string().min(1).max(64), digits: z.string().regex(DTMF_DIGITS) }).strict(), z.object({ requestId: z.string().min(1).max(64), refused: z.literal(true), reason: z.enum(['not_keypad', 'unavailable']).optional() }).strict()]);

// ---------------------------------------------------------------------------------------------------------------------------------
// Worker -> console

/**
 * What one envelope carries besides a call event: the three in-call asks of the console, and `owner_joined` (E64.12): the owner answered
 * the transfer, the agent left, and from here nothing of the call is captured. Never a secret's value.
 */
export type EnvelopeItem =
  | { kind: 'event'; event: CallEvent }
  | { kind: 'secret_request'; requestId: string; label: string }
  | { kind: 'transfer_request'; reason: string }
  | { kind: 'report'; key: string; value: string }
  | { kind: 'owner_joined' };

/** One delivery: a numbered item (in order, from 1), or a ping that carries only the last number sent. */
export type Envelope = { callId: string; seq: number; item: EnvelopeItem } | { callId: string; ping: true; lastSeq: number };

/** The console's answer: the highest number it holds, and a hang-up it could not deliver by `/hangup` (piggybacked). */
export interface EnvelopeAck {
  ack: number;
  hangup?: HangUpReason;
  /** On 409: the number the console expects next. */
  expected?: number;
}

/** The console is unreachable this long during a call: the worker says a closing line and hangs up. */
export const CONSOLE_UNREACHABLE_MS = 30_000;

// ---------------------------------------------------------------------------------------------------------------------------------
// Call audio (E64.19, #1522): the format both sides agree on, the size of one part, and the closed notes a recording may end with.

/** Raw PCM, signed 16-bit little-endian, 16 kHz, mono: the console wraps it in a WAV header when the call ends. */
export const CALL_AUDIO = { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1, bytesPerSecond: 32_000 } as const;
/** Every part is exactly this long (10 seconds), except the last one, which may be shorter. */
export const RECORDING_PART_BYTES = 320_000;
/** Why a recording ended early or holds nothing: short codes, never call content. */
export const RECORDING_NOTES = ['announcement_failed', 'not_available', 'recorder_error', 'upload_failed', 'max_length', 'joined'] as const;
export type RecordingNote = (typeof RECORDING_NOTES)[number];
