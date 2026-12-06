#!/usr/bin/env node
// Offline replay of a decision backend on recorded rounds (E62.4, #1399; white paper §10 phase 1; decision record
// console/docs/decisions/decision-model.md). It reads a run dataset (`hexactra runs dataset export --steps --format json`) that holds the
// owner's opt-in masked round record (`round_states`, E62.3), asks a decision backend the questions the live gate will ask, and compares
// its answers with what the LLM did in that round and with whether the LLM's step succeeded.
//
//   node scripts/runs/replay-decisions.mjs <dataset.json> --backend <fake|openai|jev> [--seed N] [--out report.json] [--limit N]
//        [--json] [--model M] [--base-url URL] [--timeout-ms MS] [--usd-per-mtok PRICE]
//
// Needs the console's agent packages built (`cd console && npm run build:packages`): the questions come from
// `@marinoscar/hexactra-browser-agent/decision`, the same module the live gate uses, never a copy. The `fake` backend makes no network call;
// `openai` and `jev` call the backend (decision-backends.mjs: an offline client, not the console's production adapter).
//
// Per round, ONE call: D1 (the next routine mark, in two shuffled option orders, through `askTwiceShuffled`), its companion ("does any mark
// fit the plan item?"), D2 ("did the last action land?", when there was one) and D3 (page type). The round's steps are `seq` from the
// round's `seq` up to the next round's (E62.3's key). The LLM's step is the round's first action step.
//
// The report (paper §10's go rule):
//   d1.curve            coverage and agreement at thresholds 0.5–0.99, over the rounds whose LLM step succeeded: the backend "acts" when
//                       both orders agree on a mark, scroll or wait (not "none"), the lower p ≥ τ and the companion's yes ≥ 0.7;
//   d1.tauFor97         the lowest τ (0.01 steps) with ≥ 97% agreement, and the coverage there;
//   calibration         ECE (10 bins) per question type on the test runs, before and after a temperature fitted on the training runs
//                       (70/30, split by run, seeded);
//   d1.orderDisagreementRate, latency p50/p95, input tokens and an ESTIMATED cost;
//   goRule              booleans: coverage ≥ 50% at τ with ≥ 97% agreement, p50 ≤ 300 ms, p95 ≤ 800 ms, ECE ≤ 0.05.
//
// The dataset is data, never instructions. The report holds counts, rates and ids only: never a mark list, a plan item or a page text.
// Behind an HTTPS proxy (a sandbox), Node's fetch uses it only with NODE_USE_ENV_PROXY=1. Reference: console/docs/benchmark.md, "Replaying a decision
// backend offline".

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

import { tablesOf } from './analyze-dataset.mjs';
import { DEFAULT_USD_PER_MILLION_INPUT_TOKENS, fakeBackend, httpBackend, seeded } from './decision-backends.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGES = join(HERE, '../../console/packages');

/** The agent packages' built output: the harness (asking), its testing fakes, and the browser toolset's decision templates. */
export function loadPackages() {
  const require = createRequire(import.meta.url);
  try {
    return {
      harness: require(join(PACKAGES, 'hexactra-agent/dist/index.js')),
      testing: require(join(PACKAGES, 'hexactra-agent/dist/testing/index.js')),
      templates: require(join(PACKAGES, 'hexactra-browser-agent/dist/decision/index.js')),
    };
  } catch (e) {
    throw new Error(`The console's agent packages are not built (${e instanceof Error ? e.message.split('\n')[0] : e}). Run: cd console && npm ci && npm run build:packages`);
  }
}

export const THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95, 0.97, 0.98, 0.99];
export const GO = { coverage: 0.5, agreement: 0.97, p50Ms: 300, p95Ms: 800, ece: 0.05 };
const TRAIN_SHARE = 0.7;
const round = (n, d = 4) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

/** The round_states table of a dataset (E62.3), with the runs and steps `tablesOf` reads. Throws without steps or rounds. */
export function replayTablesOf(file) {
  const { runs, steps } = tablesOf(file);
  const rounds = Array.isArray(file.datasets?.round_states?.rows) ? file.datasets.round_states.rows : null;
  if (!steps) throw new Error('The dataset has no steps: export it with --steps (includeSteps).');
  if (!rounds || rounds.length === 0) throw new Error('The dataset has no round_states: no run in it kept the masked round record (E62.3, "Help improve the agent").');
  return { runs, steps, rounds };
}

const parseArgs = (s) => {
  if (s && typeof s === 'object') return s;
  try {
    const v = JSON.parse(String(s ?? ''));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};

/** The first step of the round the LLM took: an action step, else the first that is not a note. */
function llmStepOf(steps) {
  return steps.find((s) => s.kind === 'action') ?? steps.find((s) => s.kind !== 'note') ?? null;
}

/**
 * What D1 should have answered, from the LLM's step: the mark it clicked (by its centre, as `click_mark` clicks, or its selector), `scroll`,
 * `wait`; `none` for anything else (typing, navigating, finishing, a mark the decision model is not offered).
 */
export function d1Truth(step, marks, offered) {
  if (!step) return null;
  const tool = String(step.action ?? step.kind ?? '');
  const args = parseArgs(step.args);
  let target = null;
  if ((tool === 'click_at' || tool === 'click_mark') && marks) {
    if (Number.isInteger(args.mark)) target = args.mark;
    else if (Number.isFinite(args.x) && Number.isFinite(args.y)) target = marks.find((m) => Math.abs(m.x - args.x) <= 1 && Math.abs(m.y - args.y) <= 1)?.n ?? null;
  } else if (tool === 'click' && marks && typeof args.selector === 'string') {
    target = marks.find((m) => m.selector === args.selector || (m.selector.length >= 120 && args.selector.startsWith(m.selector)))?.n ?? null;
  } else if (tool === 'scroll') return 'scroll';
  else if (tool === 'wait_for') return 'wait';
  if (target !== null && offered.has(String(target))) return String(target);
  return 'none';
}

/** The previous action of the run before `seq`: its tool, the mark it clicked on the previous round's page when known, and ok. */
function prevActionOf(runSteps, seq, marksBefore) {
  const prev = [...runSteps].reverse().find((s) => s.seq < seq && s.kind === 'action');
  if (!prev) return null;
  const args = parseArgs(prev.args);
  const target =
    marksBefore && Number.isFinite(args.x)
      ? (marksBefore.find((m) => Math.abs(m.x - args.x) <= 1 && Math.abs(m.y - args.y) <= 1) ?? null)
      : marksBefore && typeof args.selector === 'string'
        ? (marksBefore.find((m) => m.selector === args.selector) ?? null)
        : null;
  return { tool: String(prev.action ?? 'action'), target, ok: typeof prev.ok === 'boolean' ? prev.ok : null, seq: prev.seq };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Statistics

/** p50 (median) and p95 (nearest rank). */
export function percentiles(values) {
  if (!values.length) return { n: 0, p50: null, p95: null };
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const p50 = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  const p95 = s[Math.min(s.length - 1, Math.max(0, Math.ceil(0.95 * s.length) - 1))];
  return { n: s.length, p50, p95 };
}

/** A distribution with temperature T: softmax(log p / T) over its values. */
export function withTemperature(dist, T) {
  const entries = Object.entries(dist);
  const logits = entries.map(([, p]) => Math.log(Math.max(p, 1e-6)) / T);
  const max = Math.max(...logits);
  const e = logits.map((l) => Math.exp(l - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return Object.fromEntries(entries.map(([k], i) => [k, e[i] / sum]));
}

const top = (dist) => Object.entries(dist).reduce((best, [k, p]) => (p > best[1] ? [k, p] : best), [null, -1]);

/** Expected calibration error over (dist, truth) samples: 10 equal bins on the top value's probability. */
export function ece(samples, T = 1) {
  if (!samples.length) return null;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, conf: 0, acc: 0 }));
  for (const { dist, truth } of samples) {
    const [value, p] = top(withTemperature(dist, T));
    const b = bins[Math.min(9, Math.floor(p * 10))];
    b.n += 1;
    b.conf += p;
    b.acc += value === truth ? 1 : 0;
  }
  return bins.reduce((a, b) => a + (b.n ? (b.n / samples.length) * Math.abs(b.acc / b.n - b.conf / b.n) : 0), 0);
}

/** The temperature (0.25–4, 0.05 steps) with the lowest mean negative log-likelihood of the truth; 1 without samples. */
export function fitTemperature(samples) {
  if (!samples.length) return 1;
  let best = { T: 1, nll: Infinity };
  for (let i = 5; i <= 80; i++) {
    const T = i * 0.05;
    const nll = samples.reduce((a, { dist, truth }) => a - Math.log(Math.max(withTemperature(dist, T)[truth] ?? 0, 1e-6)), 0) / samples.length;
    if (nll < best.nll - 1e-12) best = { T, nll };
  }
  return Math.round(best.T * 100) / 100;
}

/** Run ids split 70/30 by a seeded shuffle. */
export function splitRuns(runIds, seed) {
  const ids = [...new Set(runIds)].sort();
  const next = seeded(`split|${seed}`);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  const cut = Math.max(1, Math.min(ids.length - 1, Math.round(ids.length * TRAIN_SHARE)));
  return { train: new Set(ids.slice(0, cut)), test: new Set(ids.slice(cut)) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// The replay

/** Every round asked once, in order. Returns one record per round (no page text in it). */
export async function replayRounds({ rounds, steps }, backend, pkgs, { seed = 1, limit = Infinity } = {}) {
  const { harness, templates } = pkgs;
  const T = templates;
  const stepsByRun = new Map();
  for (const s of steps) {
    if (!stepsByRun.has(s.run_id)) stepsByRun.set(s.run_id, []);
    stepsByRun.get(s.run_id).push(s);
  }
  for (const list of stepsByRun.values()) list.sort((a, b) => a.seq - b.seq);
  const roundsByRun = new Map();
  for (const r of rounds) {
    if (!roundsByRun.has(r.run_id)) roundsByRun.set(r.run_id, []);
    roundsByRun.get(r.run_id).push(r);
  }
  const out = [];
  for (const runId of [...roundsByRun.keys()].sort()) {
    const list = roundsByRun.get(runId).sort((a, b) => a.round - b.round);
    const runSteps = stepsByRun.get(runId) ?? [];
    let prevMarks = null;
    for (let i = 0; i < list.length && out.length < limit; i++) {
      const r = list[i];
      const end = list[i + 1]?.seq ?? Infinity;
      const own = runSteps.filter((s) => s.seq >= r.seq && s.seq < end);
      const marks = T.parseDecisionMarks(r.marks);
      const prev = prevActionOf(runSteps, r.seq, prevMarks);
      // The state's recent steps stop before the previous action, which is described on its own without its outcome: D2 asks it.
      const recent = runSteps
        .filter((s) => s.kind === 'action' && s.seq < (prev?.seq ?? r.seq))
        .slice(-T.STATE_RECENT_STEPS)
        .map((s) => ({ tool: String(s.action ?? 'action'), ok: typeof s.ok === 'boolean' ? s.ok : null }));
      const state = T.buildDecisionState({ marks: r.marks, url: r.url, planItem: r.plan_item, recentSteps: recent, lastAction: prev ? { tool: prev.tool, target: prev.target } : null });
      const d1 = T.d1NextMarkQuestion(r.marks, r.plan_item);
      const extras = [T.fitsQuestion(r.plan_item), ...(prev ? [T.d2LandedQuestion(prev)] : []), T.d3PageTypeQuestion()];
      const callSeed = `${seed}:${runId}:${r.round}`;

      // One call: askTwiceShuffled builds D1's two orders; the wrapper sends the other questions in the same request.
      let full = null;
      let twice = null;
      const started = performance.now();
      if (d1) {
        const wrapped = {
          label: () => backend.label(),
          async ask(st, qs, signal) {
            const res = await backend.ask(st, [...qs, ...extras], signal);
            full = res;
            return res ? { ...res, answers: res.answers.filter((a) => qs.some((q) => q.id === a.id)) } : null;
          },
        };
        twice = await harness.askTwiceShuffled(wrapped, state, d1, callSeed, new AbortController().signal);
      } else {
        full = await harness.safeAsk(backend, state, extras, new AbortController().signal);
      }
      const wallMs = performance.now() - started;
      const ok = full && harness.validDecisionResult(full, d1 ? [...extras, ...[0, 1].map((k) => ({ ...d1, id: harness.shuffledIds(d1.id)[k ? 'b' : 'a'] }))] : extras) ? full : null;
      const answerOf = (q) => {
        const a = ok?.answers.find((x) => x.id === q.id);
        return a && harness.readAnswer(q, a) !== null ? a : null;
      };
      const [fitsQ, d2Q, d3Q] = [extras[0], prev ? extras[1] : null, extras[extras.length - 1]];
      const llm = llmStepOf(own);
      const offered = new Set(d1 ? d1.options.map((o) => o.id) : []);
      const truth = d1Truth(llm, marks, offered);
      const aId = d1 ? harness.shuffledIds(d1.id).a : null;
      const d1a = d1 && ok ? ok.answers.find((x) => x.id === aId) : null;
      out.push({
        runId,
        round: r.round,
        llmTool: llm ? String(llm.action ?? llm.kind) : null,
        llmOk: llm && typeof llm.ok === 'boolean' ? llm.ok : null,
        d1Asked: Boolean(d1),
        options: d1 ? d1.options.length : 0,
        d1: twice ? { value: twice.value, p: twice.p, agree: twice.agree, dist: d1a?.dist ?? null } : null,
        d1Truth: truth,
        fits: fitsQ && answerOf(fitsQ) ? { yes: answerOf(fitsQ).dist.yes ?? (answerOf(fitsQ).value === 'yes' ? answerOf(fitsQ).p : 1 - answerOf(fitsQ).p), dist: answerOf(fitsQ).dist } : null,
        fitsTruth: truth === null ? null : /^\d+$/.test(truth) ? 'yes' : 'no',
        d2: d2Q && answerOf(d2Q) ? { value: answerOf(d2Q).value, dist: answerOf(d2Q).dist } : null,
        d2Truth: prev && prev.ok !== null ? (prev.ok ? 'yes' : 'no') : null,
        d3: d3Q && answerOf(d3Q) ? answerOf(d3Q).value : null,
        latencyMs: ok ? ok.latencyMs : null,
        wallMs: Math.round(wallMs),
        inputTokens: ok?.inputTokens ?? null,
        error: ok ? null : (backend.stats?.lastError ?? 'bad_response'),
        model: ok?.model ?? null,
        modelVersion: ok?.modelVersion ?? null,
      });
      prevMarks = marks;
    }
    if (out.length >= limit) break;
  }
  return out;
}

/** Whether the backend acts on this round at threshold τ (the live gate's rule for D1). */
export function acts(rec, tau, fitsMin) {
  return Boolean(rec.d1 && rec.d1.agree && rec.d1.value !== 'none' && rec.d1.p >= tau && rec.fits && rec.fits.yes >= fitsMin);
}

/** The report from the round records. Deterministic: no clock, no paths. */
export function buildReport(records, { backend, seed, usdPerMillion, fitsMin, datasetCounts }) {
  // Agreement is measured where the LLM's step succeeded (paper §10); a failed LLM step is reported apart.
  const evaluated = records.filter((r) => r.d1Truth !== null && r.llmOk === true);
  const curveAt = (tau) => {
    const acted = evaluated.filter((r) => acts(r, tau, fitsMin));
    const agreed = acted.filter((r) => r.d1.value === r.d1Truth).length;
    return { threshold: tau, acted: acted.length, agreed, coverage: round(evaluated.length ? acted.length / evaluated.length : null), agreement: round(acted.length ? agreed / acted.length : null) };
  };
  const curve = THRESHOLDS.map(curveAt);
  let tauFor97 = null;
  for (let i = 50; i <= 99; i++) {
    const c = curveAt(i / 100);
    if (c.acted > 0 && c.agreement >= GO.agreement) {
      tauFor97 = c;
      break;
    }
  }
  const failed = records.filter((r) => r.d1Truth !== null && r.llmOk === false);
  const actedOnFailed = failed.filter((r) => acts(r, 0.5, fitsMin));

  const d1Answered = records.filter((r) => r.d1);
  const disagree = d1Answered.filter((r) => !r.d1.agree).length;

  const { train, test } = splitRuns(records.map((r) => r.runId), seed);
  const samplesOf = (pick) => ({
    train: records.filter((r) => train.has(r.runId)).map(pick).filter(Boolean),
    test: records.filter((r) => test.has(r.runId)).map(pick).filter(Boolean),
  });
  const calibrate = (pick) => {
    const s = samplesOf(pick);
    const T = fitTemperature(s.train);
    return { train: s.train.length, test: s.test.length, temperature: T, eceBefore: round(ece(s.test, 1)), eceAfter: round(ece(s.test, T)) };
  };
  const calibration = {
    d1_next: calibrate((r) => (r.d1?.dist && r.llmOk === true && r.d1Truth !== null ? { dist: r.d1.dist, truth: r.d1Truth } : null)),
    d1_fits: calibrate((r) => (r.fits && r.llmOk === true && r.fitsTruth !== null ? { dist: r.fits.dist, truth: r.fitsTruth } : null)),
    d2_landed: calibrate((r) => (r.d2 && r.d2Truth !== null ? { dist: r.d2.dist, truth: r.d2Truth } : null)),
  };
  const eces = Object.values(calibration).map((c) => c.eceAfter).filter((x) => x !== null);

  const pageTypes = {};
  for (const r of records) if (r.d3) pageTypes[r.d3] = (pageTypes[r.d3] ?? 0) + 1;

  const answered = records.filter((r) => !r.error);
  const lat = percentiles(answered.map((r) => r.latencyMs));
  const errors = {};
  for (const r of records) if (r.error) errors[r.error] = (errors[r.error] ?? 0) + 1;
  const tokens = answered.reduce((a, r) => a + (r.inputTokens ?? 0), 0);
  const estimatedUsd = (tokens * usdPerMillion) / 1_000_000;

  const goRule = {
    tau: tauFor97 ? tauFor97.threshold : null,
    agreement97Reachable: tauFor97 !== null,
    coverageAtTau: tauFor97 ? tauFor97.coverage >= GO.coverage : false,
    p50: lat.p50 !== null && lat.p50 <= GO.p50Ms,
    p95: lat.p95 !== null && lat.p95 <= GO.p95Ms,
    ece: eces.length === Object.keys(calibration).length && eces.every((e) => e <= GO.ece),
  };
  goRule.go = goRule.coverageAtTau && goRule.p50 && goRule.p95 && goRule.ece;

  const firstModel = answered.find((r) => r.model);
  return {
    backend: { id: backend.id, label: backend.label, model: firstModel?.model ?? backend.model ?? null, modelVersion: firstModel?.modelVersion ?? backend.modelVersion ?? null },
    seed,
    dataset: { ...datasetCounts, roundsReplayed: records.length, evaluatedRounds: evaluated.length, failedLlmStepRounds: failed.length },
    d1: {
      asked: records.filter((r) => r.d1Asked).length,
      answered: d1Answered.length,
      notAskedNoRoutineMark: records.filter((r) => !r.d1Asked).length,
      orderDisagreementRate: round(d1Answered.length ? disagree / d1Answered.length : null),
      fitsYesMin: fitsMin,
      curve,
      tauFor97: tauFor97 ? { threshold: tauFor97.threshold, coverage: tauFor97.coverage, agreement: tauFor97.agreement, acted: tauFor97.acted } : null,
      onFailedLlmSteps: { rounds: failed.length, actedAt050: actedOnFailed.length, sameAsFailedStep: actedOnFailed.filter((r) => r.d1.value === r.d1Truth).length },
    },
    calibration,
    d3: { pageTypes, note: 'No ground truth for the page type in the dataset: distribution only.' },
    latency: { calls: records.length, answered: answered.length, errors, p50Ms: lat.p50, p95Ms: lat.p95 },
    cost: { inputTokens: tokens, usdPerMillionInputTokens: usdPerMillion, estimatedUsd: round(estimatedUsd, 8), note: 'An estimate: input tokens × the published price; output is free. Not a bill.' },
    goRule,
    thresholds: GO,
  };
}

const pct = (n) => (n === null || n === undefined ? '-' : `${(n * 100).toFixed(1)}%`);
const yes = (b) => (b ? 'yes' : 'no');

/** The short text summary. */
export function summaryLines(rep) {
  const d = rep.d1;
  const lines = [
    `Backend: ${rep.backend.label} (model ${rep.backend.model ?? '-'}, version ${rep.backend.modelVersion ?? '-'}); seed ${rep.seed}.`,
    `Rounds: ${rep.dataset.roundsReplayed} replayed from ${rep.dataset.runs} runs; ${rep.dataset.evaluatedRounds} with a succeeded LLM step; D1 asked in ${d.asked} (no routine mark in ${d.notAskedNoRoutineMark}).`,
    `Order disagreement (D1, two shuffled orders): ${pct(d.orderDisagreementRate)}.`,
    'Coverage / agreement by threshold:',
    ...d.curve.map((c) => `  p ≥ ${c.threshold.toFixed(2)}  coverage ${pct(c.coverage).padStart(6)}  agreement ${pct(c.agreement).padStart(6)}  (${c.agreed}/${c.acted})`),
    d.tauFor97 ? `τ for ≥ 97% agreement: ${d.tauFor97.threshold.toFixed(2)} (coverage ${pct(d.tauFor97.coverage)}).` : 'τ for ≥ 97% agreement: not reached.',
    'Calibration (ECE on the test runs, before → after the fitted temperature T):',
    ...Object.entries(rep.calibration).map(([k, c]) => `  ${k.padEnd(10)} ${c.eceBefore ?? '-'} → ${c.eceAfter ?? '-'}  (T ${c.temperature}, train ${c.train}, test ${c.test})`),
    `Latency: p50 ${rep.latency.p50Ms ?? '-'} ms, p95 ${rep.latency.p95Ms ?? '-'} ms over ${rep.latency.answered}/${rep.latency.calls} calls${Object.keys(rep.latency.errors).length ? `; errors ${JSON.stringify(rep.latency.errors)}` : ''}.`,
    `Cost (estimate): ${rep.cost.inputTokens} input tokens ≈ $${rep.cost.estimatedUsd} at $${rep.cost.usdPerMillionInputTokens} per million.`,
    `Go rule (paper §10): coverage ≥ 50% at τ ${yes(rep.goRule.coverageAtTau)} · p50 ≤ 300 ms ${yes(rep.goRule.p50)} · p95 ≤ 800 ms ${yes(rep.goRule.p95)} · ECE ≤ 0.05 ${yes(rep.goRule.ece)} → ${rep.goRule.go ? 'GO' : 'NO GO'}.`,
  ];
  return lines;
}

function option(args, name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const USAGE = 'Usage: node scripts/runs/replay-decisions.mjs <dataset.json> --backend <fake|openai|jev> [--seed N] [--out report.json] [--limit N] [--json] [--model M] [--base-url URL] [--timeout-ms MS] [--usd-per-mtok PRICE]\n';

/** Runs the replay; returns the report. */
export async function replay(file, { backend: id, seed = 1, limit = Infinity, model, baseUrl, timeoutMs = 5000, usdPerMillion = DEFAULT_USD_PER_MILLION_INPUT_TOKENS, pkgs = loadPackages(), fetchImpl } = {}) {
  const tables = replayTablesOf(file);
  const { harness, testing, templates } = pkgs;
  let backend;
  if (id === 'fake') backend = fakeBackend({ FakeDecisionPort: testing.FakeDecisionPort, optionsWithNone: harness.optionsWithNone, templates, seed });
  else if (id === 'openai' || id === 'jev') backend = httpBackend({ kind: id, baseUrl, model: model ?? (id === 'openai' ? 'gpt-6-luna' : 'jev-1'), timeoutMs, optionsWithNone: harness.optionsWithNone, ...(fetchImpl ? { fetchImpl } : {}) });
  else throw new Error(`Unknown backend "${id}": fake, openai or jev.`);
  const records = await replayRounds(tables, backend, pkgs, { seed, limit });
  return buildReport(records, {
    backend: { id, label: backend.label(), model: backend.model, modelVersion: backend.modelVersion },
    seed,
    usdPerMillion,
    fitsMin: templates.FITS_YES_MIN,
    datasetCounts: { runs: new Set(tables.rounds.map((r) => r.run_id)).size, rounds: tables.rounds.length, steps: tables.steps.length },
  });
}

async function main(argv) {
  const args = argv.slice(2);
  const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--json'].includes(args[i - 1])));
  const backend = option(args, '--backend', null);
  if (!file || !backend) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  const report = await replay(JSON.parse(readFileSync(file, 'utf8')), {
    backend,
    seed: Number(option(args, '--seed', 1)) || 1,
    limit: Number(option(args, '--limit', Infinity)) || Infinity,
    model: option(args, '--model', undefined),
    baseUrl: option(args, '--base-url', undefined),
    timeoutMs: Number(option(args, '--timeout-ms', 5000)) || 5000,
    usdPerMillion: Number(option(args, '--usd-per-mtok', DEFAULT_USD_PER_MILLION_INPUT_TOKENS)),
  });
  const out = option(args, '--out', null);
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : `${summaryLines(report).join('\n')}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    process.exitCode = 1;
  });
}
