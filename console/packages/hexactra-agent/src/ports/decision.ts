// The decision port (E62.2, epic E62; decision record console/docs/decisions/decision-model.md; white paper §7.3): one state, several typed
// questions, one call, a calibrated probability per answer. Provider-neutral: an adapter maps it to a backend (OpenAI Decisions, the Jev
// format); the harness imports no SDK. Nothing in the loop calls it yet.

/** The option id meaning "none of these": a backend may answer it for a choice question with `allowNone` set (the adapter adds it). */
export const NONE_OPTION_ID = 'none';

/** One option of a choice. The id is one we built (a mark id, `scroll`, `wait`); the label can be page text and is data. */
export interface DecisionOption {
  id: string;
  label: string;
}

/** Pick one option. With `allowNone`, the backend may also answer {@link NONE_OPTION_ID}. */
export interface DecisionChoiceQuestion {
  id: string;
  kind: 'choice';
  prompt: string;
  options: DecisionOption[];
  allowNone?: boolean;
}

/** Pick one of ordered levels (lowest first); the answer's value is a level. */
export interface DecisionScoreQuestion {
  id: string;
  kind: 'score';
  prompt: string;
  levels: string[];
}

/** Yes or no; the answer's value is `yes` or `no`. */
export interface DecisionYesNoQuestion {
  id: string;
  kind: 'yesno';
  prompt: string;
}

export type DecisionQuestion = DecisionChoiceQuestion | DecisionScoreQuestion | DecisionYesNoQuestion;

/**
 * The backend's answer to one question: the value it chose (an option id, a level, `yes`/`no`), that value's probability `p` and the full
 * distribution over the offered values. A value is data: read it only through `readAnswer`, which refuses anything not offered.
 */
export interface DecisionAnswer {
  id: string;
  value: string;
  p: number;
  dist: Record<string, number>;
}

/** One call's answers, with the backend, its pinned model and version (thresholds are stored per version), and the call's latency. */
export interface DecisionResult {
  answers: DecisionAnswer[];
  backend: string;
  model: string;
  modelVersion: string;
  latencyMs: number;
  inputTokens?: number;
}

/**
 * Asking a fast decision model. Guarantees:
 * - `ask` **never throws**: an error, a timeout, a refusal, a malformed reply or an aborted `signal` returns `null`, and the LLM decides.
 * - It resolves promptly once `signal` aborts (with `null`).
 * - The answers it returns are for question ids it was asked, each at most once, with `p` and every `dist` value a finite number in [0, 1].
 * - The state and the questions are sent as given: the port adds no instruction of its own and never reads a value as a permission.
 * `label()` names the backend and model for logs and settings ("OpenAI Decisions <model>"): never a key, never an address.
 */
export interface DecisionPort {
  ask(state: string, questions: DecisionQuestion[], signal: AbortSignal): Promise<DecisionResult | null>;
  label(): string;
}
