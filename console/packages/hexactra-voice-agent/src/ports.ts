// The phone as one port (E64.5, epic E64 #1503): the host binds it to the voice service (E64.10), which hands the brief to the voice worker and
// its providers. This package never places a call of its own. The whole call is one port call: inside it the worker enforces its own small
// tool list and the hard rules, and hangs up when the owner's Stop fires the signal.
import type { CallBrief } from './brief';
import type { CallResult } from './results';

/** Places one call under a brief and returns how it ended. Hangs up when `signal` fires (the owner's Stop) and answers `stopped`. */
export interface VoicePort {
  placeCall(brief: CallBrief, signal: AbortSignal): Promise<CallResult>;
}

/**
 * The codes a port throws when it placed **no** call: nothing was dialled, so the model may be told so. Any other error (or an error after
 * the call may have been dialled) is an `unknown` outcome: the call may have happened, and it is never placed again in the run.
 */
export const VOICE_TOOL_ERROR_CODES = ['NOT_CONFIGURED', 'UNAVAILABLE', 'LIMIT_REACHED'] as const;
export type VoiceToolErrorCode = (typeof VOICE_TOOL_ERROR_CODES)[number];

/** What a port throws before it dialled. The message is the code itself, on purpose: no provider text reaches the model. */
export class VoiceToolError extends Error {
  readonly code: VoiceToolErrorCode;

  constructor(code: VoiceToolErrorCode) {
    super(code);
    this.name = 'VoiceToolError';
    this.code = code;
  }
}

export function isVoiceToolError(e: unknown): e is VoiceToolError {
  return e instanceof VoiceToolError || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'VoiceToolError' && VOICE_TOOL_ERROR_CODES.includes((e as { code?: unknown }).code as VoiceToolErrorCode));
}
