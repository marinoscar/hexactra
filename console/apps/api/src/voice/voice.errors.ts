// The closed error codes of voice (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// Every voice provider (telephony, voice model, call engine) and every voice service throws nothing but a `VoiceError`, whose code is
// one of `VOICE_ERROR_CODES` and whose message IS that code: never a provider's own message, a number, a key, a URL or a transcript.
// `toVoiceError` turns anything else (a library error, a bug) into a closed code without reading its message.
//
// These are not HTTP codes yet: no voice route exists. The issue that adds the first voice route (E64.15) registers the `VOICE_*`
// HTTP codes with `registerErrorCode`, next to the code that throws them (console `AGENTS.md`, "An error code is registered").

/** The closed list. Add a code only with a remedy for the owner; never remove one. */
export const VOICE_ERROR_CODES = [
  /** Voice is switched off (the deployment, the owner, or a benchmark trial). */
  'VOICE_OFF',
  /** No provider of a needed kind is set up, or its key is missing. */
  'NOT_CONFIGURED',
  /** A provider could not be reached, refused the key, or answered with something it does not document. */
  'PROVIDER_UNREACHABLE',
  /** The number is not one that may be dialled (not E.164, not a United States number, emergency, premium rate, not given by the owner). */
  'NUMBER_REFUSED',
  /** The call was placed and failed (the network refused it, the engine lost it) with a known outcome. */
  'CALL_FAILED',
  /** Whether the call was placed is not known: it is never redialled automatically (hard rule 5). */
  'OUTCOME_UNKNOWN',
  /** The owner's Stop ended it. */
  'STOPPED',
  /** A limit (longest call, longest hold, a budget) was reached. */
  'LIMIT_REACHED',
] as const;

export type VoiceErrorCode = (typeof VOICE_ERROR_CODES)[number];

const CODES: ReadonlySet<string> = new Set(VOICE_ERROR_CODES);

/** A closed reason a provider may add: lower-case snake case (`invalid_key`, `bad_answer`), never text from the provider. */
export const VOICE_ERROR_REASON_PATTERN = /^[a-z][a-z_]{0,39}$/;

export interface VoiceErrorDetails {
  /** The provider's HTTP status, for diagnostics. */
  httpStatus?: number;
  /** A closed reason (`VOICE_ERROR_REASON_PATTERN`); anything else is dropped. */
  reason?: string;
}

export const isVoiceErrorCode = (code: unknown): code is VoiceErrorCode => typeof code === 'string' && CODES.has(code);

export class VoiceError extends Error {
  readonly code: VoiceErrorCode;
  readonly httpStatus?: number;
  readonly reason?: string;

  constructor(code: VoiceErrorCode, details: VoiceErrorDetails = {}) {
    const closed: VoiceErrorCode = isVoiceErrorCode(code) ? code : 'PROVIDER_UNREACHABLE';
    super(closed);
    this.name = 'VoiceError';
    this.code = closed;
    if (typeof details.httpStatus === 'number' && Number.isInteger(details.httpStatus) && details.httpStatus >= 100 && details.httpStatus <= 599) this.httpStatus = details.httpStatus;
    if (typeof details.reason === 'string' && VOICE_ERROR_REASON_PATTERN.test(details.reason)) this.reason = details.reason;
  }
}

export const isVoiceError = (e: unknown): e is VoiceError => e instanceof VoiceError && isVoiceErrorCode(e.code) && e.message === e.code;

/**
 * Anything thrown, as a `VoiceError`. A `VoiceError` passes unchanged; anything else becomes `fallback` (by default
 * `PROVIDER_UNREACHABLE`) and its message is never read.
 */
export function toVoiceError(e: unknown, fallback: VoiceErrorCode = 'PROVIDER_UNREACHABLE'): VoiceError {
  return isVoiceError(e) ? e : new VoiceError(fallback);
}
