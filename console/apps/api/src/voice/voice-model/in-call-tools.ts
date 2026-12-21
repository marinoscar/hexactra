// The fixed in-call tool list (E64.8, #1511; epic E64 #1503, decision record `docs/decisions/voice-calls.md` §4): the five tools the
// voice model on a call is given, and nothing else. No in-call tool dials a number, reads a page, sends a message or reaches any other
// Hexactra tool. The worker (E64.9, #1512) runs them; a voice model provider only passes their definitions to its session
// (`VoiceSessionConfig.tools`) and refuses any tool outside this list.
//
// DATA ONLY: a name, a fixed description and a JSON Schema for the arguments. A description is ours, never text a page, a model or a
// person on the line wrote. Adding a tool here is a product decision (the decision record §4 lists the five), not an implementation one.

/** A JSON Schema for a tool's arguments: plain data. */
export type InCallToolParameters = Readonly<Record<string, unknown>>;

export interface InCallToolDefinition {
  name: InCallToolName;
  description: string;
  parameters: InCallToolParameters;
}

export const IN_CALL_TOOL_NAMES = ['send_dtmf', 'send_dtmf_secret', 'transfer_to_owner', 'end_call', 'report'] as const;
export type InCallToolName = (typeof IN_CALL_TOOL_NAMES)[number];

/** The outcomes the model on the line may end a call with; the rest (`stopped`, `transferred`, `unknown`, …) are the engine's. */
export const END_CALL_OUTCOMES = ['completed', 'voicemail', 'failed'] as const;

/** The most keypad digits one `send_dtmf` sends. */
export const DTMF_MAX_DIGITS = 32;

export const IN_CALL_TOOLS: readonly InCallToolDefinition[] = [
  {
    name: 'send_dtmf',
    description: 'Press keys on the phone keypad, for a phone menu. Digits 0-9, * and # only.',
    parameters: {
      type: 'object',
      properties: { digits: { type: 'string', pattern: `^[0-9*#]{1,${DTMF_MAX_DIGITS}}$`, description: 'The keys to press, in order.' } },
      required: ['digits'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_dtmf_secret',
    description: 'Enter a saved value (for example an account PIN) on the keypad by its label. You never see or say the value.',
    parameters: {
      type: 'object',
      properties: { label: { type: 'string', minLength: 1, maxLength: 80, description: 'The label of the saved value named in the brief.' } },
      required: ['label'],
      additionalProperties: false,
    },
  },
  {
    name: 'transfer_to_owner',
    description: 'Bring the owner onto the call, when a decision is outside the goal and facts you were given.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', minLength: 1, maxLength: 200, description: 'Why the owner is needed, in a few words.' } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'end_call',
    description: 'Hang up and end the call. Call it yourself, right after your goodbye, as soon as the goal is done or cannot be done, or when the other party says goodbye. Never wait for them to hang up.',
    parameters: {
      type: 'object',
      properties: { outcome: { type: 'string', enum: [...END_CALL_OUTCOMES], description: 'How the call went.' } },
      required: ['outcome'],
      additionalProperties: false,
    },
  },
  {
    name: 'report',
    description: 'Record a fact for the result, for example a confirmation number or the answer you were sent to get. Call it for each thing you learned, before end_call.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$', description: 'A short snake_case name, for example confirmation_number.' },
        value: { type: 'string', minLength: 1, maxLength: 200, description: 'The fact as heard.' },
      },
      required: ['key', 'value'],
      additionalProperties: false,
    },
  },
];

const NAMES: ReadonlySet<string> = new Set(IN_CALL_TOOL_NAMES);

export const isInCallToolName = (name: unknown): name is InCallToolName => typeof name === 'string' && NAMES.has(name);
