// The OpenAI Decisions wire format (E62.5, #1400; white paper §5.3 and §7.4; decision record console/docs/decisions/decision-model.md).
// Pure functions, no I/O: the request body built from the port's questions, the reply read back into the port's answers, and a status
// read as a closed code. Shapes as the live API answered them on 2026-12-06 (synthetic page only; the recorded pair is
// `test/fixtures/openai-decisions.recorded.json`):
//
//   POST https://api.openai.com/v1/decisions
//   { model, input: <state>, questions: [
//       { type: 'choice',    name, instructions, choices: [{ value, description }] },
//       { type: 'predicate', name, instructions },
//       { type: 'score',     name, instructions, levels: [{ label }] } ] }
//   → { model, answers: [
//       { type: 'choice',    name, choice, probabilities: [{ value, probability }], confidence },
//       { type: 'predicate', name, probability },
//       { type: 'score',     name, score, probabilities: [{ value: <level index>, label, probability }], confidence } ],
//     usage: { input_tokens, input_tokens_details: { cached_tokens }, output_tokens } }
//
// A question is named `q<index>` on the wire, never by its port id: the reply is matched back by that index only. A value outside the
// offered set, a probability that is not a number in [0, 1], an answer for a name we did not send: each is dropped, never trusted.
// Nothing the provider wrote (an error message, a refusal text) is copied out of this file: only a closed code leaves it.
import { optionsWithNone, type DecisionAnswer, type DecisionQuestion } from '@marinoscar/hexactra-agent';

/** The closed codes of a call that did not give answers. Never a provider's text. */
export const DECISION_CALL_CODES = ['timeout', 'rate_limited', 'unavailable', 'bad_response', 'refused', 'no_key', 'auth'] as const;
export type DecisionCallCode = (typeof DECISION_CALL_CODES)[number];

export const isDecisionCallCode = (v: unknown): v is DecisionCallCode => typeof v === 'string' && (DECISION_CALL_CODES as readonly string[]).includes(v);

/** One question as the API takes it. */
export type OpenAIDecisionsWireQuestion =
  | { type: 'choice'; name: string; instructions: string; choices: { value: string; description: string }[] }
  | { type: 'predicate'; name: string; instructions: string }
  | { type: 'score'; name: string; instructions: string; levels: { label: string }[] };

export interface OpenAIDecisionsRequestBody {
  model: string;
  input: string;
  questions: OpenAIDecisionsWireQuestion[];
}

/** The wire name of the question at `index`. */
export const wireName = (index: number): string => `q${index}`;

/** One port question on the wire. `allowNone` adds "None of these" as a last choice whose value is `none` (the port's `NONE_OPTION_ID`). */
export function toWireQuestion(q: DecisionQuestion, index: number): OpenAIDecisionsWireQuestion {
  const name = wireName(index);
  switch (q.kind) {
    case 'choice':
      return { type: 'choice', name, instructions: q.prompt, choices: optionsWithNone(q).map((o) => ({ value: o.id, description: o.label })) };
    case 'yesno':
      return { type: 'predicate', name, instructions: q.prompt };
    case 'score':
      return { type: 'score', name, instructions: q.prompt, levels: q.levels.map((label) => ({ label })) };
  }
}

/** The request body: the model, the state as `input`, and the questions in order. The state and prompts are sent as given. */
export function toOpenAIDecisionsRequest(model: string, state: string, questions: readonly DecisionQuestion[]): OpenAIDecisionsRequestBody {
  return { model, input: state, questions: questions.map(toWireQuestion) };
}

/** What a reply gives the adapter: the answers, the model the API named, and the token counts. */
export interface OpenAIDecisionsReply {
  answers: DecisionAnswer[];
  /** The model (and version, when the API names one) the reply came from; null when it named none. */
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
}

const isProbability = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonNegativeInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/**
 * A probabilities field read as `value → probability`, in either form the API has used: a list of `{ value, probability }` (with `label`
 * for a score level), or an object keyed by value. `keyOf` turns one entry into the value it stands for (null drops it).
 */
function probabilities(raw: unknown, keyOf: (entry: Record<string, unknown>) => string | null): Map<string, number> | null {
  const out = new Map<string, number>();
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (!isRecord(e) || !isProbability(e.probability)) return null;
      const key = keyOf(e);
      if (key !== null && !out.has(key)) out.set(key, e.probability);
    }
    return out;
  }
  if (isRecord(raw)) {
    for (const [k, p] of Object.entries(raw)) {
      if (!isProbability(p)) return null;
      out.set(k, p);
    }
    return out;
  }
  return null;
}

/** The offered value with the highest probability (the first on a tie, in offered order), or null when none has one. */
function argmax(offered: readonly string[], dist: Map<string, number>): string | null {
  let best: string | null = null;
  let bestP = -1;
  for (const v of offered) {
    const p = dist.get(v);
    if (p !== undefined && p > bestP) {
      best = v;
      bestP = p;
    }
  }
  return best;
}

/** The distribution restricted to the offered values, as the port's `dist`. */
function distOf(offered: readonly string[], dist: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of offered) {
    const p = dist.get(v);
    if (p !== undefined) out[v] = p;
  }
  return out;
}

/** One wire answer read against the question it answers; null when it is not a usable answer. */
export function fromWireAnswer(q: DecisionQuestion, raw: Record<string, unknown>): DecisionAnswer | null {
  switch (q.kind) {
    case 'yesno': {
      if (raw.type !== undefined && raw.type !== 'predicate') return null;
      const p = raw.probability;
      if (!isProbability(p)) return null;
      const yes = p >= 0.5;
      return { id: q.id, value: yes ? 'yes' : 'no', p: yes ? p : 1 - p, dist: { yes: p, no: 1 - p } };
    }
    case 'choice': {
      if (raw.type !== undefined && raw.type !== 'choice') return null;
      const offered = optionsWithNone(q).map((o) => o.id);
      const dist = probabilities(raw.probabilities ?? raw.choices, (e) => (typeof e.value === 'string' ? e.value : typeof e.value === 'number' ? String(e.value) : null));
      if (!dist) return null;
      const chosen = typeof raw.choice === 'string' ? raw.choice : argmax(offered, dist);
      if (chosen === null || !offered.includes(chosen)) return null;
      const p = dist.get(chosen);
      if (p === undefined) return null;
      return { id: q.id, value: chosen, p, dist: distOf(offered, dist) };
    }
    case 'score': {
      if (raw.type !== undefined && raw.type !== 'score') return null;
      const levels = q.levels;
      // A level is named by its label; a bare index (the API's `value`) is read as the level at that position.
      const dist = probabilities(raw.probabilities, (e) => {
        if (typeof e.label === 'string' && levels.includes(e.label)) return e.label;
        if (typeof e.value === 'number' && Number.isInteger(e.value) && e.value >= 0 && e.value < levels.length) return levels[e.value]!;
        if (typeof e.value === 'string' && levels.includes(e.value)) return e.value;
        return null;
      });
      if (!dist) return null;
      const chosen = argmax(levels, dist);
      if (chosen === null) return null;
      return { id: q.id, value: chosen, p: dist.get(chosen)!, dist: distOf(levels, dist) };
    }
  }
}

/**
 * The reply of a 200, read against the questions sent: `bad_response` when it is not the documented shape or answers nothing, `refused`
 * when the API declined (a `refusal` on the reply or on every answer). Answers it cannot read are dropped one by one.
 */
export function fromOpenAIDecisionsResponse(body: string, questions: readonly DecisionQuestion[]): OpenAIDecisionsReply | DecisionCallCode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 'bad_response';
  }
  if (!isRecord(parsed)) return 'bad_response';
  if (parsed.refusal !== undefined && parsed.refusal !== null) return 'refused';
  if (!Array.isArray(parsed.answers)) return 'bad_response';
  const answers: DecisionAnswer[] = [];
  const seen = new Set<number>();
  let refusals = 0;
  for (const raw of parsed.answers) {
    if (!isRecord(raw) || typeof raw.name !== 'string') continue;
    const m = /^q(\d{1,4})$/.exec(raw.name);
    if (!m) continue;
    const index = Number(m[1]);
    const q = questions[index];
    if (!q || seen.has(index)) continue;
    if (raw.refusal !== undefined && raw.refusal !== null) {
      refusals++;
      continue;
    }
    const a = fromWireAnswer(q, raw);
    if (!a) continue;
    seen.add(index);
    answers.push(a);
  }
  if (answers.length === 0) return refusals > 0 ? 'refused' : 'bad_response';
  const usage = isRecord(parsed.usage) ? parsed.usage : {};
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const model = typeof parsed.model === 'string' && parsed.model.length > 0 && parsed.model.length <= 80 && /^[\w.:-]+$/.test(parsed.model) ? parsed.model : null;
  return { answers, model, inputTokens: nonNegativeInt(usage.input_tokens), cachedInputTokens: nonNegativeInt(details.cached_tokens) };
}

/** The provider's error `code`/`type`, read to tell a refusal from a bad request. Never copied out. */
function errorWords(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } };
    const e = parsed?.error;
    return [e?.code, e?.type].filter((x): x is string => typeof x === 'string').join(' ').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * A status that is not a success, as a closed code: 401/403 `auth`; 429 `rate_limited` (a spent quota too); 408 and 5xx `unavailable`;
 * 404 (the model is not available to this key) `unavailable`; any other 4xx `refused` (the API declined the request: a policy or content
 * refusal, or a request it would not take).
 */
export function openAIDecisionsStatusCode(status: number, body: string): DecisionCallCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'unavailable';
  if (status === 404) return 'unavailable';
  if (status >= 400 && status < 500) {
    // The code is read only to keep an expired or invalid key out of `refused`.
    return /invalid_api_key|unauthori[sz]ed|authentication/.test(errorWords(body)) ? 'auth' : 'refused';
  }
  return 'bad_response';
}

/** The estimated cost of a call, in USD, at a price per million input tokens (output is free). An estimate, never a bill. */
export function estimatedCostUsd(inputTokens: number, usdPerMillionInputTokens: number): number {
  if (!Number.isFinite(inputTokens) || inputTokens <= 0 || !Number.isFinite(usdPerMillionInputTokens) || usdPerMillionInputTokens <= 0) return 0;
  return (inputTokens * usdPerMillionInputTokens) / 1_000_000;
}
