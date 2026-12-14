// The closed vocabularies of a call row (E64.6, #1509). Defined here, not in the provider layer (src/voice/, E64.4), so the data layer
// stands alone; the strings match E64.4's `CallEvent` and E64.5's `CallResult`. Permanent strings: they are stored.

/** Where a call is. `ended` is final. */
export const CALL_STATUSES = ['dialing', 'ringing', 'answered', 'menu', 'on_hold', 'talking', 'voicemail', 'transferring', 'ended'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

/** How a call ended. `unknown`: it may or may not have gone through, and it is never redialled without the owner. */
export const CALL_OUTCOMES = ['completed', 'no_answer', 'busy', 'voicemail', 'failed', 'transferred', 'stopped', 'unknown'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

/** Who spoke a call transcript turn. `system` marks a point in the call (the owner joined), never a person's words. */
export const CALL_SPEAKERS = ['agent', 'other', 'owner', 'system'] as const;
export type CallSpeaker = (typeof CALL_SPEAKERS)[number];

/** The statuses that mean somebody (or a menu, or voicemail) answered: the first one sets `answeredAt`. */
export const ANSWERED_STATUSES: ReadonlySet<CallStatus> = new Set(['answered', 'menu', 'on_hold', 'talking', 'voicemail', 'transferring']);

/** Column limits (the schema's), applied after masking. */
export const CALL_LIMITS = {
  turnText: 2000,
  summary: 1000,
  reportedEntries: 20,
  reportedKey: 64,
  reportedValue: 500,
} as const;
