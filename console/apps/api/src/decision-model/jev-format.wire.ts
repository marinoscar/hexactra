// The Jev wire format (E62.6, #1401; white paper §3 and §7.4; decision record console/docs/decisions/decision-model.md, "Backends"). Pure
// functions, no I/O: the endpoint of each Jev-format backend, the request body built from the port's questions, the reply read back into
// the port's answers, and a status read as a closed code (the same closed list as OpenAI Decisions: `DECISION_CALL_CODES`).
//
// Sources (read 2026-12-06):
//   - TypeSafe's API reference (https://docs.typesafe.ai/api), Choice (https://docs.typesafe.ai/primitives/choice), Models
//     (https://docs.typesafe.ai/models): `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer <key>`.
//   - Cloudflare's Clef-Flash model page and its input and output schemas
//     (https://developers.cloudflare.com/workers-ai/models/clef-flash/, …/schema-input.json, …/schema-output.json), the Clef
//     announcement (https://blog.cloudflare.com/clef-decision-models) and the Workers AI REST envelope
//     (https://developers.cloudflare.com/workers-ai/get-started/rest-api/):
//     `POST https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/<clef|clef-flash>`, `Authorization: Bearer
//     <API token>`, the same body as Jev's ("fully Jev-API compatible"), the reply wrapped in `{ result, success, errors, messages }`.
//
//   { model, state, questions: {
//       q0: { type: 'choice', instructions, criteria: { <option id>: <description>, … } },     // 2–255 options (Cloudflare), 1–255 (TypeSafe)
//       q1: { type: 'score',  instructions, criteria: [<level>, …] },                           // ordered, lowest first, 2–10 levels
//       q2: { type: 'noul',   instructions } } }                                               // 1–64 questions (Cloudflare)
//   → { model, answers: {
//       q0: { type: 'choice', choice, confidence, probabilities: { <option id>: p } },
//       q1: { type: 'score',  score, confidence, legend: { '0': <level>, … }, probabilities: { '0': p, … } },
//       q2: { type: 'noul',   noul: <P(yes)> } },
//     usage: { input_tokens, output_tokens } }
//
// The mapping from OpenAI Decisions is mechanical: predicate ↔ noul, `choices` ↔ `criteria`, `input` ↔ `state`; the questions are a map
// keyed by id instead of a list with `name`. A question is keyed `q<index>` on the wire, never by its port id: the reply is matched back by
// that index only. A value outside the offered set, a probability that is not a number in [0, 1], an answer under a key we did not send:
// each is dropped, never trusted. Nothing the provider wrote (an error message) is copied out of this file: only a closed code leaves it.
//
// THE ORDER OF THE OPTIONS. `criteria` is a JSON object, and a JavaScript object puts integer-like keys (a mark id such as "14") first in
// ascending order whatever order they were added in. The harness asks each question in two option orders (decision record "Two orders"),
// so the body is serialised by hand (`jevRequestJson`), keeping the offered order exactly. The service's JSON parser keeps it.
import { optionsWithNone, type DecisionAnswer, type DecisionQuestion } from '@marinoscar/hexactra-agent';

import { CLOUDFLARE_ACCOUNT_ID_PATTERN, CLOUDFLARE_CLEF_BACKEND_ID, JEV_SELF_HOSTED_BACKEND_ID, selfHostedBase, TYPESAFE_JEV_BACKEND_ID, type DecisionBackendSettingValues } from './backends';
import type { DecisionCallCode } from './openai-decisions.wire';

export { DECISION_CALL_CODES, isDecisionCallCode, type DecisionCallCode } from './openai-decisions.wire';

export const TYPESAFE_JEV_HOST = 'api.typesafe.ai';
export const TYPESAFE_JEV_ENDPOINT = `https://${TYPESAFE_JEV_HOST}/v1/systemone`;
export const CLOUDFLARE_API_HOST = 'api.cloudflare.com';
/** The Jev path a self-hosted service serves under its configured address. */
export const JEV_SYSTEMONE_PATH = '/v1/systemone';

/** The most questions in one request (Cloudflare's limit; TypeSafe states none lower). */
export const JEV_MAX_QUESTIONS = 64;
/** The most options of a choice, `none` included. */
export const JEV_MAX_OPTIONS = 255;
/** The most levels of a score. */
export const JEV_MAX_LEVELS = 10;

/** Where one call goes, and the address-check exemption of a self-hosted service on a private network (its one host only). */
export interface JevEndpoint {
  url: string;
  /** The host, for the span's `server.address` and the log. Never the full address (Cloudflare's carries the account id). */
  host: string;
  allowedHosts: string[];
  allowInsecureHttp: boolean;
}

/**
 * The endpoint of a Jev-format backend for `model`, or null when the backend is not one or its settings are missing or malformed (the
 * call is then `unavailable` and no request is sent).
 *   - TypeSafe Jev: the fixed `https://api.typesafe.ai/v1/systemone`.
 *   - Cloudflare Clef: Workers AI's REST run route for the model, under the account id.
 *   - Self-hosted: `<configured address>/v1/systemone`; http and a private address only for that host, only with `selfHostedPrivate`.
 */
export function jevEndpoint(backendId: string, model: string, s: Partial<DecisionBackendSettingValues>): JevEndpoint | null {
  switch (backendId) {
    case TYPESAFE_JEV_BACKEND_ID:
      return { url: TYPESAFE_JEV_ENDPOINT, host: TYPESAFE_JEV_HOST, allowedHosts: [], allowInsecureHttp: false };
    case CLOUDFLARE_CLEF_BACKEND_ID: {
      const account = s.cloudflareAccountId ?? '';
      if (!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(account) || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(model)) return null;
      return { url: `https://${CLOUDFLARE_API_HOST}/client/v4/accounts/${account}/ai/run/@cf/cloudflare/${model}`, host: CLOUDFLARE_API_HOST, allowedHosts: [], allowInsecureHttp: false };
    }
    case JEV_SELF_HOSTED_BACKEND_ID: {
      const privateNet = s.selfHostedPrivate === true;
      const base = selfHostedBase(s.selfHostedBaseUrl ?? '', privateNet);
      if (!base) return null;
      base.pathname = `${base.pathname.replace(/\/+$/, '')}${JEV_SYSTEMONE_PATH}`;
      const host = base.hostname.replace(/^\[|\]$/g, '');
      return { url: base.toString(), host, allowedHosts: privateNet ? [host] : [], allowInsecureHttp: privateNet };
    }
    default:
      return null;
  }
}

/** One question as the Jev format takes it. `criteria` of a choice is kept as ordered pairs (see "The order of the options"). */
export type JevWireQuestion =
  | { type: 'choice'; instructions: string; criteria: [string, string][] }
  | { type: 'noul'; instructions: string }
  | { type: 'score'; instructions: string; criteria: string[] };

/** The wire key of the question at `index` (Cloudflare: letters, digits, `_`, `.`, `-`). */
export const jevKey = (index: number): string => `q${index}`;

/** One port question in the Jev format. `allowNone` adds "None of these" as a last choice whose id is `none` (the port's `NONE_OPTION_ID`). */
export function toJevQuestion(q: DecisionQuestion): JevWireQuestion {
  switch (q.kind) {
    case 'choice':
      return { type: 'choice', instructions: q.prompt, criteria: optionsWithNone(q).map((o) => [o.id, o.label]) };
    case 'yesno':
      return { type: 'noul', instructions: q.prompt };
    case 'score':
      return { type: 'score', instructions: q.prompt, criteria: [...q.levels] };
  }
}

/**
 * Why the questions cannot be sent as they are, or null: too many questions, a choice with fewer than 2 or more than 255 options, a score
 * with fewer than 2 or more than 10 levels, or two options with the same id (a JSON object cannot hold both). The call is then
 * `bad_response` without a request: the harness's questions never do this, so it is a bug, not a backend's answer.
 */
export function jevRequestProblem(questions: readonly DecisionQuestion[]): 'too_many_questions' | 'bad_question' | null {
  if (questions.length === 0) return 'bad_question';
  if (questions.length > JEV_MAX_QUESTIONS) return 'too_many_questions';
  for (const q of questions) {
    if (q.kind === 'choice') {
      const ids = optionsWithNone(q).map((o) => o.id);
      if (ids.length < 2 || ids.length > JEV_MAX_OPTIONS || new Set(ids).size !== ids.length) return 'bad_question';
    } else if (q.kind === 'score') {
      if (q.levels.length < 2 || q.levels.length > JEV_MAX_LEVELS) return 'bad_question';
    }
  }
  return null;
}

/** The request as a plain object (for reading; numeric option ids lose their order in it). The bytes sent are {@link jevRequestJson}'s. */
export function toJevRequest(model: string, state: string, questions: readonly DecisionQuestion[]): { model: string; state: string; questions: Record<string, unknown> } {
  return JSON.parse(jevRequestJson(model, state, questions)) as { model: string; state: string; questions: Record<string, unknown> };
}

/** The exact request body: the model, the state as `state`, and the questions keyed `q<index>`, each choice's options in offered order. */
export function jevRequestJson(model: string, state: string, questions: readonly DecisionQuestion[]): string {
  const j = JSON.stringify;
  const qs = questions.map((q, i) => {
    const w = toJevQuestion(q);
    const head = `"type":${j(w.type)},"instructions":${j(w.instructions)}`;
    if (w.type === 'choice') return `${j(jevKey(i))}:{${head},"criteria":{${w.criteria.map(([id, label]) => `${j(id)}:${j(label)}`).join(',')}}}`;
    if (w.type === 'score') return `${j(jevKey(i))}:{${head},"criteria":${j(w.criteria)}}`;
    return `${j(jevKey(i))}:{${head}}`;
  });
  return `{"model":${j(model)},"state":${j(state)},"questions":{${qs.join(',')}}}`;
}

/** What a reply gives the adapter: the answers, the model the backend named, and the input tokens. */
export interface JevReply {
  answers: DecisionAnswer[];
  /** The versioned model the reply came from (`jev-1.14.0`); null when it named none. */
  model: string | null;
  inputTokens: number;
}

const isProbability = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonNegativeInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** A `probabilities` object read as `value → probability`; `keyOf` turns a key into the value it stands for (null drops it). */
function probabilities(raw: unknown, keyOf: (key: string) => string | null): Map<string, number> | null {
  if (!isRecord(raw)) return null;
  const out = new Map<string, number>();
  for (const [k, p] of Object.entries(raw)) {
    if (!isProbability(p)) return null;
    const key = keyOf(k);
    if (key !== null && !out.has(key)) out.set(key, p);
  }
  return out;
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

function distOf(offered: readonly string[], dist: Map<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of offered) {
    const p = dist.get(v);
    if (p !== undefined) out[v] = p;
  }
  return out;
}

/** One Jev answer read against the question it answers; null when it is not a usable answer. */
export function fromJevAnswer(q: DecisionQuestion, raw: Record<string, unknown>): DecisionAnswer | null {
  switch (q.kind) {
    case 'yesno': {
      if (raw.type !== undefined && raw.type !== 'noul') return null;
      const p = raw.noul;
      if (!isProbability(p)) return null;
      const yes = p >= 0.5;
      return { id: q.id, value: yes ? 'yes' : 'no', p: yes ? p : 1 - p, dist: { yes: p, no: 1 - p } };
    }
    case 'choice': {
      if (raw.type !== undefined && raw.type !== 'choice') return null;
      const offered = optionsWithNone(q).map((o) => o.id);
      const dist = probabilities(raw.probabilities, (k) => k);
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
      // The probabilities are keyed as the legend: the level's index ("0" lowest). A key that is a level's own text is read as that level.
      const dist = probabilities(raw.probabilities, (k) => {
        if (/^\d{1,2}$/.test(k)) {
          const i = Number(k);
          return i < levels.length ? levels[i]! : null;
        }
        return levels.includes(k) ? k : null;
      });
      if (!dist) return null;
      const chosen = argmax(levels, dist);
      if (chosen === null) return null;
      return { id: q.id, value: chosen, p: dist.get(chosen)!, dist: distOf(levels, dist) };
    }
  }
}

/**
 * The reply of a 200, read against the questions sent: `bad_response` when it is not the documented shape or answers nothing. Workers AI's
 * envelope (`{ result, success, errors }`) is opened first; `success: false` is `refused`. Answers it cannot read are dropped one by one.
 */
export function fromJevResponse(body: string, questions: readonly DecisionQuestion[]): JevReply | DecisionCallCode {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 'bad_response';
  }
  if (!isRecord(parsed)) return 'bad_response';
  if (parsed.success === false) return 'refused';
  const reply = isRecord(parsed.result) && parsed.answers === undefined ? parsed.result : parsed;
  if (!isRecord(reply.answers)) return 'bad_response';
  const answers: DecisionAnswer[] = [];
  for (const [key, raw] of Object.entries(reply.answers)) {
    const m = /^q(\d{1,4})$/.exec(key);
    if (!m || !isRecord(raw)) continue;
    const q = questions[Number(m[1])];
    if (!q) continue;
    const a = fromJevAnswer(q, raw);
    if (a) answers.push(a);
  }
  if (answers.length === 0) return 'bad_response';
  const usage = isRecord(reply.usage) ? reply.usage : {};
  const model = typeof reply.model === 'string' && /^[\w.:@/-]{1,80}$/.test(reply.model) ? reply.model : null;
  return { answers, model, inputTokens: nonNegativeInt(usage.input_tokens) };
}

/** Workers AI's numeric error codes and TypeSafe's `detail`, read only to keep a refused key out of `refused`. Never copied out. */
function authWords(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { errors?: unknown; detail?: unknown; error?: unknown };
    const words: string[] = [];
    if (Array.isArray(parsed.errors)) for (const e of parsed.errors) if (isRecord(e)) words.push(String(e.code ?? ''), typeof e.message === 'string' ? e.message : '');
    if (typeof parsed.detail === 'string') words.push(parsed.detail);
    if (isRecord(parsed.error)) words.push(String(parsed.error.code ?? ''), String(parsed.error.type ?? ''));
    const text = words.join(' ').toLowerCase();
    // Cloudflare: 10000 "Authentication error", 10001 an unknown or invalid token, 9109 "Unauthorized to access requested resource".
    return /\b(10000|10001|9109)\b|invalid[_ ]api[_ ]key|invalid[_ ]token|unauthori[sz]ed|authentication/.test(text);
  } catch {
    return false;
  }
}

/**
 * A status that is not a success, as a closed code: 401/403 `auth`; 429 `rate_limited`; 408, 404 and 5xx `unavailable`; any other 4xx
 * (TypeSafe's 400 and 422, Cloudflare's 400) `refused`, unless the body names a refused key (`auth`).
 */
export function jevStatusCode(status: number, body: string): DecisionCallCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 404 || status >= 500) return 'unavailable';
  if (status >= 400 && status < 500) return authWords(body) ? 'auth' : 'refused';
  return 'bad_response';
}
