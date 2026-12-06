// Decision backends for the offline replay (E62.4, #1399): `scripts/runs/replay-decisions.mjs --backend <fake|openai|jev>`.
//
// An OFFLINE tool. The production path is the console's adapter (`console/apps/api/src/decision-model/`, E62.5), which resolves the key
// on the server and records usage; this file is a small client a script can run without the Nest app. Each backend is a DecisionPort
// (`@marinoscar/hexactra-agent`): `ask(state, questions, signal)` never throws and returns null on any failure, and `lastError` keeps a
// closed code (never the provider's text). The key is read from the environment and never printed or written.
//
//   fake    deterministic and seeded, built on the harness's FakeDecisionPort: a word-overlap "model" with seeded noise and seeded
//           latency. Reproducible numbers for the fixture; they measure the harness, not a model.
//   openai  OpenAI Decisions: POST <base>/v1/decisions { model, input, questions: [{ type: choice|predicate|score, name, instructions,
//           choices: [{ value, description }] }] } → { answers: [{ name, choice, probabilities | probability }], usage }.
//           Key: OPENAI_API_KEY or DECISIONS_API_KEY.
//   jev     the Jev format: POST <base>/v1/systemone { model, state, questions: { <name>: { type: choice|noul|score, instructions,
//           criteria: [{ value, description }] } } }. Key: DECISIONS_API_KEY or JEV_API_KEY. --base-url is required.
//           The reply is read in the shapes the format documents (an answers map or list; `choice`/`value`, `probabilities` as a list
//           or a map, `probability` for a noul); not yet run against a live Jev backend.

/** The closed codes of a call that gave no answers. */
export const BACKEND_ERROR_CODES = ['timeout', 'aborted', 'network', 'rate_limited', 'unavailable', 'bad_response', 'refused', 'auth', 'no_key'];

/** The published price of OpenAI Decisions per million uncached input tokens (white paper §5.3); output is free. An estimate. */
export const DEFAULT_USD_PER_MILLION_INPUT_TOKENS = 0.1;

// ---------------------------------------------------------------------------------------------------------------------------------------
// Seeded helpers (the same generator the harness shuffles with: FNV-1a then mulberry32)

export function hashSeed(seed) {
  const text = String(seed);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function seeded(seed) {
  let a = hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const estimateTokens = (state, questions) => Math.ceil((state.length + JSON.stringify(questions).length) / 4);

// ---------------------------------------------------------------------------------------------------------------------------------------
// fake

const WORD = /[\p{L}\p{N}]{3,}/gu;
const wordsOf = (s) => new Set(String(s ?? '').toLowerCase().match(WORD) ?? []);

/** The plan item quoted in the state (the line after the plan's fixed line). */
function planOf(state, planOpen) {
  const lines = state.split('\n');
  const i = lines.indexOf(planOpen);
  return i >= 0 ? (lines[i + 1] ?? '') : '';
}

function softmax(scores) {
  const max = Math.max(...scores);
  const e = scores.map((s) => Math.exp(s - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

/**
 * The fake backend: for each call it scripts a fresh FakeDecisionPort (`@marinoscar/hexactra-agent/testing`) with answers computed from
 * the state and the options' labels, with noise seeded by (seed, state, question id, option), so the same input always gives the same
 * answers, and two option orders can disagree when two options are close.
 */
export function fakeBackend({ FakeDecisionPort, optionsWithNone, templates, seed = 1 }) {
  const stats = { lastError: null };
  return {
    stats,
    model: 'fake-decider',
    modelVersion: 'fake-1',
    label: () => 'fake decision model (seeded)',
    async ask(state, questions, signal) {
      stats.lastError = null;
      const plan = wordsOf(planOf(state, templates.STATE_PLAN_OPEN));
      const answers = {};
      for (const q of questions) {
        const rnd = seeded(`${seed}|${hashSeed(state)}|${q.id}`);
        if (q.kind === 'choice') {
          const options = optionsWithNone(q);
          const scores = options.map((o) => {
            const overlap = [...wordsOf(o.label)].filter((w) => plan.has(w)).length;
            const base = o.id === 'none' ? 0.8 : o.id === 'scroll' || o.id === 'wait' ? 0.2 : /^\d+$/.test(o.id) ? overlap * 3.5 : 0;
            // Page types: a word cue in the state, else content.
            const cue = q.id === templates.DECISION_QUESTION_IDS.pageType ? pageTypeScore(o.id, state) : 0;
            return base + cue + (rnd() - 0.5) * 1.2;
          });
          const dist = softmax(scores);
          const best = dist.indexOf(Math.max(...dist));
          answers[q.id] = { value: options[best].id, p: dist[best], dist: Object.fromEntries(options.map((o, i) => [o.id, dist[i]])) };
        } else if (q.kind === 'yesno') {
          // The companion: yes when a mark shares words with the plan item. D2 and any other yes/no: mostly yes.
          const fits = q.id === templates.DECISION_QUESTION_IDS.fits;
          const marksOverlap = state.split('\n').some((l) => /^\[\d+\]/.test(l) && [...wordsOf(l)].some((w) => plan.has(w)));
          const raw = fits ? (marksOverlap ? 0.72 + rnd() * 0.27 : 0.1 + rnd() * 0.45) : 0.45 + rnd() * 0.54;
          const pYes = Math.min(0.99, Math.max(0.01, raw));
          answers[q.id] = pYes >= 0.5 ? { value: 'yes', p: pYes, dist: { yes: pYes, no: 1 - pYes } } : { value: 'no', p: 1 - pYes, dist: { yes: pYes, no: 1 - pYes } };
        } else {
          const levels = q.levels;
          const p = 1 / levels.length;
          answers[q.id] = { value: levels[Math.floor(rnd() * levels.length)], p, dist: Object.fromEntries(levels.map((l) => [l, p])) };
        }
      }
      const latencyMs = Math.round(90 + seeded(`${seed}|latency|${hashSeed(state)}|${questions.length}`)() * 260);
      const port = new FakeDecisionPort({ answers, latencyMs, backend: 'fake', model: 'fake-decider', modelVersion: 'fake-1', inputTokens: estimateTokens(state, questions) });
      const result = await port.ask(state, questions, signal);
      if (!result) stats.lastError = 'aborted';
      return result;
    },
  };
}

function pageTypeScore(id, state) {
  const s = state.toLowerCase();
  const cue = { sign_in: /sign in|password|verify|stay signed/, banner: /cookie|consent/, loading: /\(no marks\)|loading/, error: /not found|went wrong|error/, captcha: /captcha|are you a human/ }[id];
  if (id === 'content') return 1.2;
  return cue && cue.test(s) ? 2.4 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// HTTP backends

const isProbability = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** A status that is not a success, as a closed code. */
export function statusCode(status) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 404 || status === 408 || status >= 500) return 'unavailable';
  if (status >= 400) return 'refused';
  return 'bad_response';
}

/** A probabilities field (a list of { value | label, probability } or a map value → probability) as a Map; null when malformed. */
function probabilities(raw, keyOf = (e) => (typeof e.value === 'string' ? e.value : typeof e.value === 'number' ? String(e.value) : null)) {
  const out = new Map();
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (!isRecord(e) || !isProbability(e.probability)) return null;
      const k = keyOf(e);
      if (k !== null && !out.has(k)) out.set(k, e.probability);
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

/** One wire answer read against the question it answers (the port's shape), or null. Values outside the offered set are dropped. */
export function readWireAnswer(q, raw, optionsWithNone) {
  if (!isRecord(raw)) return null;
  if (q.kind === 'yesno') {
    const p = raw.probability ?? raw.p;
    if (!isProbability(p)) return null;
    return p >= 0.5 ? { id: q.id, value: 'yes', p, dist: { yes: p, no: 1 - p } } : { id: q.id, value: 'no', p: 1 - p, dist: { yes: p, no: 1 - p } };
  }
  if (q.kind === 'choice') {
    const offered = optionsWithNone(q).map((o) => o.id);
    const dist = probabilities(raw.probabilities ?? raw.criteria ?? raw.choices);
    if (!dist) return null;
    let chosen = typeof raw.choice === 'string' ? raw.choice : typeof raw.value === 'string' ? raw.value : null;
    if (chosen === null) {
      let best = -1;
      for (const v of offered) if ((dist.get(v) ?? -1) > best) [chosen, best] = [v, dist.get(v)];
    }
    if (chosen === null || !offered.includes(chosen) || !dist.has(chosen)) return null;
    return { id: q.id, value: chosen, p: dist.get(chosen), dist: Object.fromEntries(offered.filter((v) => dist.has(v)).map((v) => [v, dist.get(v)])) };
  }
  const levels = q.levels;
  const dist = probabilities(raw.probabilities, (e) => (typeof e.label === 'string' && levels.includes(e.label) ? e.label : Number.isInteger(e.value) && levels[e.value] !== undefined ? levels[e.value] : typeof e.value === 'string' && levels.includes(e.value) ? e.value : null));
  if (!dist || dist.size === 0) return null;
  let chosen = null;
  let best = -1;
  for (const l of levels) if ((dist.get(l) ?? -1) > best) [chosen, best] = [l, dist.get(l)];
  return { id: q.id, value: chosen, p: best, dist: Object.fromEntries(levels.filter((l) => dist.has(l)).map((l) => [l, dist.get(l)])) };
}

/** The wire name of question `i`: never the port's id (`d1_next#a` is not a valid name everywhere). */
const wireName = (i) => `q${i}`;

export function openaiRequest(model, state, questions, optionsWithNone) {
  return {
    model,
    input: state,
    questions: questions.map((q, i) =>
      q.kind === 'choice'
        ? { type: 'choice', name: wireName(i), instructions: q.prompt, choices: optionsWithNone(q).map((o) => ({ value: o.id, description: o.label })) }
        : q.kind === 'yesno'
          ? { type: 'predicate', name: wireName(i), instructions: q.prompt }
          : { type: 'score', name: wireName(i), instructions: q.prompt, levels: q.levels.map((label) => ({ label })) },
    ),
  };
}

export function jevRequest(model, state, questions, optionsWithNone) {
  const out = {};
  questions.forEach((q, i) => {
    out[wireName(i)] =
      q.kind === 'choice'
        ? { type: 'choice', instructions: q.prompt, criteria: optionsWithNone(q).map((o) => ({ value: o.id, description: o.label })) }
        : q.kind === 'yesno'
          ? { type: 'noul', instructions: q.prompt }
          : { type: 'score', instructions: q.prompt, levels: q.levels };
  });
  return { model, state, questions: out };
}

/** A reply's answers keyed by wire name, from a list (`[{ name, ... }]`) or a map (`{ q0: {...} }`). */
function answersByName(parsed) {
  const raw = parsed.answers ?? parsed.results;
  const out = new Map();
  if (Array.isArray(raw)) for (const a of raw) if (isRecord(a) && typeof a.name === 'string' && !out.has(a.name)) out.set(a.name, a);
  if (isRecord(raw)) for (const [k, a] of Object.entries(raw)) out.set(k, a);
  return out;
}

/** A 200's body read into the port's answers; a closed code when it is not usable. */
export function readReply(text, questions, optionsWithNone) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { code: 'bad_response' };
  }
  if (!isRecord(parsed)) return { code: 'bad_response' };
  if (parsed.refusal !== undefined && parsed.refusal !== null) return { code: 'refused' };
  const byName = answersByName(parsed);
  const answers = [];
  questions.forEach((q, i) => {
    const raw = byName.get(wireName(i));
    if (!raw || (raw.refusal !== undefined && raw.refusal !== null)) return;
    const a = readWireAnswer(q, raw, optionsWithNone);
    if (a) answers.push(a);
  });
  if (!answers.length) return { code: 'bad_response' };
  const usage = isRecord(parsed.usage) ? parsed.usage : {};
  const tokens = Number.isFinite(usage.input_tokens) && usage.input_tokens > 0 ? Math.floor(usage.input_tokens) : null;
  const model = typeof parsed.model === 'string' && /^[\w.:-]{1,80}$/.test(parsed.model) ? parsed.model : null;
  return { answers, inputTokens: tokens, model };
}

/**
 * An HTTP backend (`openai` or `jev`). `fetchImpl` is injectable for tests. A call gives up after `timeoutMs`; the key goes only into the
 * Authorization header.
 */
export function httpBackend({ kind, baseUrl, model, timeoutMs = 5000, optionsWithNone, env = process.env, fetchImpl = globalThis.fetch }) {
  const key = kind === 'openai' ? (env.OPENAI_API_KEY ?? env.DECISIONS_API_KEY) : (env.DECISIONS_API_KEY ?? env.JEV_API_KEY);
  const base = String(baseUrl ?? (kind === 'openai' ? 'https://api.openai.com' : '')).replace(/\/+$/, '');
  if (!base) throw new Error('--base-url is required for the jev backend');
  const url = kind === 'openai' ? `${base}/v1/decisions` : `${base}/v1/systemone`;
  const stats = { lastError: null };
  const label = kind === 'openai' ? `OpenAI Decisions ${model}` : `Jev format ${model}`;
  return {
    stats,
    model,
    modelVersion: model,
    label: () => label,
    async ask(state, questions, signal) {
      stats.lastError = null;
      if (!key) {
        stats.lastError = 'no_key';
        return null;
      }
      const body = kind === 'openai' ? openaiRequest(model, state, questions, optionsWithNone) : jevRequest(model, state, questions, optionsWithNone);
      const timeout = AbortSignal.timeout(timeoutMs);
      const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const started = performance.now();
      let res;
      let text;
      try {
        res = await fetchImpl(url, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: both });
        text = await res.text();
      } catch {
        stats.lastError = timeout.aborted ? 'timeout' : signal?.aborted ? 'aborted' : 'network';
        return null;
      }
      const latencyMs = Math.round(performance.now() - started);
      if (!res.ok) {
        stats.lastError = statusCode(res.status);
        return null;
      }
      const reply = readReply(text, questions, optionsWithNone);
      if (reply.code) {
        stats.lastError = reply.code;
        return null;
      }
      return { answers: reply.answers, backend: kind, model: reply.model ?? model, modelVersion: reply.model ?? model, latencyMs, inputTokens: reply.inputTokens ?? estimateTokens(state, questions) };
    },
  };
}
