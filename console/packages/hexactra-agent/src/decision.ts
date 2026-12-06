// Pure helpers around the decision port (E62.2; decision record console/docs/decisions/decision-model.md). They hold the rules every caller
// relies on: a value outside the offered set is never trusted, a port's throw or a reply for a question we did not ask becomes null, and a
// choice is asked in two option orders whose answers must agree. Deterministic: a shuffle is seeded, never random.
import { NONE_OPTION_ID, type DecisionAnswer, type DecisionChoiceQuestion, type DecisionOption, type DecisionPort, type DecisionQuestion, type DecisionResult } from './ports/decision';

/** The values a question offers: its option ids (plus {@link NONE_OPTION_ID} with `allowNone`), its levels, or `yes` and `no`. */
export function offeredValues(q: DecisionQuestion): string[] {
  switch (q.kind) {
    case 'choice': {
      const ids = q.options.map((o) => o.id);
      return q.allowNone && !ids.includes(NONE_OPTION_ID) ? [...ids, NONE_OPTION_ID] : ids;
    }
    case 'score':
      return [...q.levels];
    case 'yesno':
      return ['yes', 'no'];
  }
}

/** A choice's options as a backend is sent them: the question's own, plus "None of these" last when `allowNone` is set. */
export function optionsWithNone(q: DecisionChoiceQuestion): DecisionOption[] {
  if (!q.allowNone || q.options.some((o) => o.id === NONE_OPTION_ID)) return [...q.options];
  return [...q.options, { id: NONE_OPTION_ID, label: 'None of these' }];
}

/** FNV-1a over the seed's text: a 32-bit start for the generator. */
function hashSeed(seed: string | number): number {
  const text = String(seed);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a small seeded generator in [0, 1). */
function seeded(seed: string | number): () => number {
  let a = hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The question with its options in a seeded order (Fisher-Yates): the same seed gives the same order. A score or yes/no question is returned
 * unchanged (its levels are ordered by meaning). The input is not modified.
 */
export function shuffleOptions<Q extends DecisionQuestion>(q: Q, seed: string | number): Q {
  if (q.kind !== 'choice') return q;
  const options = [...q.options];
  const next = seeded(seed);
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [options[i], options[j]] = [options[j]!, options[i]!];
  }
  return { ...q, options };
}

/**
 * The answer's value, only if it answers this question and is a value the question offered (an option id, `none` with `allowNone`, a level,
 * `yes`/`no`), with a finite `p` in [0, 1]. Anything else is null: a value outside the offered set is never trusted.
 */
export function readAnswer(q: DecisionQuestion, answer: DecisionAnswer | null | undefined): string | null {
  if (!answer || answer.id !== q.id || typeof answer.value !== 'string') return null;
  if (!isProbability(answer.p)) return null;
  return offeredValues(q).includes(answer.value) ? answer.value : null;
}

function isProbability(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
}

/** Whether a result keeps the port's guarantees for these questions: known ids, each once, probabilities in [0, 1], strings where named. */
export function validDecisionResult(result: unknown, questions: readonly DecisionQuestion[]): result is DecisionResult {
  if (!result || typeof result !== 'object') return false;
  const r = result as Partial<DecisionResult>;
  if (!Array.isArray(r.answers)) return false;
  if (typeof r.backend !== 'string' || typeof r.model !== 'string' || typeof r.modelVersion !== 'string') return false;
  if (typeof r.latencyMs !== 'number' || !Number.isFinite(r.latencyMs) || r.latencyMs < 0) return false;
  if (r.inputTokens !== undefined && (typeof r.inputTokens !== 'number' || !Number.isFinite(r.inputTokens) || r.inputTokens < 0)) return false;
  const asked = new Set(questions.map((q) => q.id));
  const seen = new Set<string>();
  for (const a of r.answers as unknown[]) {
    if (!a || typeof a !== 'object') return false;
    const { id, value, p, dist } = a as Partial<DecisionAnswer>;
    if (typeof id !== 'string' || !asked.has(id) || seen.has(id)) return false;
    seen.add(id);
    if (typeof value !== 'string' || !isProbability(p)) return false;
    if (!dist || typeof dist !== 'object' || Array.isArray(dist)) return false;
    if (!Object.values(dist).every(isProbability)) return false;
  }
  return true;
}

/**
 * Asks through any port with the guarantees enforced: a throw, a rejected promise, an aborted signal, or a result that answers a question id
 * it was not asked (or breaks the result's shape) becomes null. Never throws.
 */
export async function safeAsk(port: DecisionPort, state: string, questions: DecisionQuestion[], signal: AbortSignal): Promise<DecisionResult | null> {
  if (signal.aborted) return null;
  let result: unknown;
  try {
    result = await port.ask(state, questions, signal);
  } catch {
    return null;
  }
  if (signal.aborted || result === null) return null;
  return validDecisionResult(result, questions) ? result : null;
}

/** A port that asks through {@link safeAsk}: what a host hands the loop, so a misbehaving adapter can never throw into a run. */
export function safeDecisionPort(port: DecisionPort): DecisionPort {
  return {
    ask: (state, questions, signal) => safeAsk(port, state, questions, signal),
    label: () => {
      try {
        return port.label();
      } catch {
        return 'decision model';
      }
    },
  };
}

/** The two question ids a choice is asked under by {@link askTwiceShuffled}. */
export function shuffledIds(id: string): { a: string; b: string } {
  return { a: `${id}#a`, b: `${id}#b` };
}

export interface TwiceShuffledAnswer {
  /** The first order's value. Equal to the second's only when `agree` is true: act only then. */
  value: string;
  /** The lower of the two orders' probabilities. */
  p: number;
  agree: boolean;
  latencyMs: number;
  /** The whole call's result, for the caller's record (backend, model, version, both answers). */
  result: DecisionResult;
}

/**
 * Asks one choice in two seeded option orders, in ONE call (ids `<id>#a` and `<id>#b`). Null when the call fails or either order's answer is
 * missing or outside the offered set. `p` is the minimum of the two; `agree` says whether both orders chose the same option. With two or
 * more options the orders always differ.
 */
export async function askTwiceShuffled(port: DecisionPort, state: string, question: DecisionChoiceQuestion, seed: string | number, signal: AbortSignal): Promise<TwiceShuffledAnswer | null> {
  const ids = shuffledIds(question.id);
  const a = { ...shuffleOptions(question, `${seed}#a`), id: ids.a };
  let b = { ...shuffleOptions(question, `${seed}#b`), id: ids.b };
  if (b.options.length > 1 && b.options.every((o, i) => o.id === a.options[i]!.id)) b = { ...b, options: [...a.options].reverse() };
  const result = await safeAsk(port, state, [a, b], signal);
  if (!result) return null;
  const va = readAnswer(a, result.answers.find((x) => x.id === ids.a));
  const vb = readAnswer(b, result.answers.find((x) => x.id === ids.b));
  if (va === null || vb === null) return null;
  const pa = result.answers.find((x) => x.id === ids.a)!.p;
  const pb = result.answers.find((x) => x.id === ids.b)!.p;
  return { value: va, p: Math.min(pa, pb), agree: va === vb, latencyMs: result.latencyMs, result };
}
