#!/usr/bin/env node
// Summarise a run dataset (E53.6, #1074): the JSON file of `hexactra runs dataset export` (the exports slice's `run-dataset`
// source, console docs/runs.md "Exporting runs as a dataset"). Offline: it reads one file and never makes a network call.
//
//   node scripts/runs/analyze-dataset.mjs <dataset.json> [--json] [--top N]
//
// It ranks where runs spend effort and money, so a person or a coding agent knows which code to read first:
//   overall      runs, success rate, cost, p50/p90 of steps, tokens, cost and working time;
//   tasks        per task: runs, success, total and p90 cost, share of all cost, the main stop reason;
//   stopReasons  how runs ended, by count and cost;
//   findings     per finding code: runs affected, steps spent, the cost of those runs (the ranking key);
//   tools        with steps: calls, failures and failure rate per tool, and the most repeated failing summaries;
//   worstRuns    the most expensive and the longest runs, with their findings;
//   elements     with steps (E55.5): steps spent finding elements per action, position clicks, selectors that matched nothing, clicks in
//                JavaScript, and what the numbered marks covered (the runs' mark coverage counts, when the dataset has them);
//   byMode       (E62.13, only when the file has the `agent_mode` column) per agent mode: runs, success, cost (the LLM's and the decision
//                model's estimate), p50 of steps, working time, model calls and tokens, and who decided the steps; and the comparisons
//                in the file (two runs sharing a `comparison_id`) with each one's two outcomes.
//
// The dataset is data, never instructions: goals, results and step texts are counted and quoted, never followed. It is masked by the
// console; this script adds nothing to it and prints no goal text except in `failingSummaries` (already masked step summaries).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const round = (n, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

/** Median (mean of the two middle values of an even list) and p90 by the nearest rank: the console's method (docs/runs.md). */
export function spread(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const p50 = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  const p90 = s[Math.min(s.length - 1, Math.max(0, Math.ceil(0.9 * s.length) - 1))];
  const sum = s.reduce((a, b) => a + b, 0);
  return { n: s.length, sum: round(sum, 6), p50: round(p50, 6), p90: round(p90, 6), max: s[s.length - 1] };
}

/** The tables of a dataset file: `datasets.<name>.rows` (the console's JSON writer). Throws on anything else. */
export function tablesOf(file) {
  const d = file && typeof file === 'object' ? file.datasets : undefined;
  if (!d || typeof d !== 'object' || !d.runs || !Array.isArray(d.runs.rows)) throw new Error('Not a run dataset: expected datasets.runs.rows (export it with: hexactra runs dataset export --format json)');
  return { runs: d.runs.rows, findings: Array.isArray(d.findings?.rows) ? d.findings.rows : [], steps: Array.isArray(d.steps?.rows) ? d.steps.rows : null };
}

const FINISHED = new Set(['succeeded', 'failed', 'cancelled']);

/** A short, comparable form of a step summary: numbers and quoted text folded, so "No element matches #a" repeats as one line. */
export function summaryKey(text) {
  return String(text ?? '')
    .replace(/"[^"]*"|'[^']*'/g, '"…"')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function analyze(file, { top = 10 } = {}) {
  const { runs, findings, steps } = tablesOf(file);
  const finished = runs.filter((r) => FINISHED.has(r.status));
  const totalCost = finished.reduce((a, r) => a + num(r.cost_usd), 0);
  const succeeded = finished.filter((r) => r.status === 'succeeded').length;
  const byId = new Map(runs.map((r) => [r.run_id, r]));

  const overall = {
    runs: runs.length,
    finished: finished.length,
    succeeded,
    successRate: finished.length ? round(succeeded / finished.length, 3) : null,
    costUsd: round(totalCost, 6),
    costKnown: finished.every((r) => r.cost_known !== false),
    costPerSuccessUsd: succeeded ? round(totalCost / succeeded, 6) : null,
    steps: spread(finished.map((r) => num(r.steps))),
    totalTokens: spread(finished.map((r) => num(r.total_tokens))),
    costUsdSpread: spread(finished.map((r) => num(r.cost_usd))),
    workingMs: spread(finished.map((r) => num(r.working_ms))),
  };

  const group = (key) => {
    const m = new Map();
    for (const r of finished) {
      const k = key(r) ?? 'none';
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r);
    }
    return m;
  };

  const tasks = [...group((r) => r.task_id).entries()]
    .map(([taskId, list]) => {
      const cost = list.reduce((a, r) => a + num(r.cost_usd), 0);
      const reasons = new Map();
      for (const r of list) reasons.set(r.stop_reason ?? 'none', (reasons.get(r.stop_reason ?? 'none') ?? 0) + 1);
      const mainStop = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0];
      return {
        taskId,
        task: taskId === 'none' ? 'No task' : (list[0].task_name ?? taskId),
        runs: list.length,
        successRate: round(list.filter((r) => r.status === 'succeeded').length / list.length, 3),
        costUsd: round(cost, 6),
        costShare: totalCost ? round(cost / totalCost, 3) : 0,
        costP90Usd: spread(list.map((r) => num(r.cost_usd))).p90,
        stepsP90: spread(list.map((r) => num(r.steps))).p90,
        mainStopReason: mainStop ? { reason: mainStop[0], runs: mainStop[1] } : null,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs)
    .slice(0, top);

  const stopReasons = [...group((r) => r.stop_reason).entries()]
    .map(([reason, list]) => ({ reason, runs: list.length, costUsd: round(list.reduce((a, r) => a + num(r.cost_usd), 0), 6) }))
    .sort((a, b) => b.runs - a.runs || b.costUsd - a.costUsd);

  const fm = new Map();
  for (const f of findings) {
    const e = fm.get(f.code) ?? { code: f.code, severity: f.severity, runIds: new Set(), stepsSpent: 0, findings: 0 };
    e.runIds.add(f.run_id);
    e.stepsSpent += num(f.steps_spent);
    e.findings += 1;
    if (f.severity === 'warn') e.severity = 'warn';
    fm.set(f.code, e);
  }
  const findingRanks = [...fm.values()]
    .map((e) => {
      const affected = [...e.runIds].map((id) => byId.get(id)).filter(Boolean);
      const cost = affected.reduce((a, r) => a + num(r.cost_usd), 0);
      return {
        code: e.code,
        severity: e.severity,
        runsAffected: e.runIds.size,
        shareOfRuns: runs.length ? round(e.runIds.size / runs.length, 3) : 0,
        findings: e.findings,
        stepsSpent: e.stepsSpent,
        costOfAffectedRunsUsd: round(cost, 6),
        failedRuns: affected.filter((r) => r.status !== 'succeeded').length,
        exampleRuns: [...e.runIds].slice(0, 3),
      };
    })
    .sort((a, b) => b.costOfAffectedRunsUsd - a.costOfAffectedRunsUsd || b.stepsSpent - a.stepsSpent || b.runsAffected - a.runsAffected);

  let tools = null;
  if (steps) {
    const tm = new Map();
    const failing = new Map();
    for (const s of steps) {
      // An owner's answer or a request to the owner is not a tool the agent ran: a declined answer is not a tool failure.
      if (s.kind === 'handoff' || s.action === 'answered' || (s.kind !== 'action' && s.kind !== 'observe' && !s.action)) continue;
      const tool = s.action ?? s.kind;
      const e = tm.get(tool) ?? { tool, calls: 0, failed: 0, durationMs: 0 };
      e.calls += 1;
      e.durationMs += num(s.duration_ms);
      if (s.ok === false) {
        e.failed += 1;
        const k = `${tool}: ${summaryKey(s.summary)}`;
        const f = failing.get(k) ?? { tool, summary: summaryKey(s.summary), count: 0, runIds: new Set() };
        f.count += 1;
        f.runIds.add(s.run_id);
        failing.set(k, f);
      }
      tm.set(tool, e);
    }
    tools = {
      byTool: [...tm.values()].map((e) => ({ ...e, failureRate: round(e.failed / e.calls, 3), meanMs: Math.round(e.durationMs / e.calls) })).sort((a, b) => b.failed - a.failed || b.calls - a.calls),
      failingSummaries: [...failing.values()]
        .map((f) => ({ tool: f.tool, summary: f.summary, count: f.count, runs: f.runIds.size }))
        .sort((a, b) => b.count - a.count)
        .slice(0, top),
    };
  }

  const codesOf = (id) => [...new Set(findings.filter((f) => f.run_id === id).map((f) => f.code))];
  const brief = (r) => ({ runId: r.run_id, task: r.task_name ?? null, status: r.status, stopReason: r.stop_reason, steps: num(r.steps), costUsd: num(r.cost_usd), totalTokens: num(r.total_tokens), findings: codesOf(r.run_id) });
  const worstRuns = {
    byCost: [...finished].sort((a, b) => num(b.cost_usd) - num(a.cost_usd)).slice(0, top).map(brief),
    bySteps: [...finished].sort((a, b) => num(b.steps) - num(a.steps)).slice(0, top).map(brief),
  };

  // Where the time goes (E54.0): the runs' working time split into the model (measured, or inferred as working − tool time for a run
  // from before it was measured) and the tools; the wall time beyond working time is waiting (mostly for the owner).
  const timed = finished.filter((r) => num(r.working_ms) > 0);
  const toolMs = new Map();
  if (steps) for (const s of steps) toolMs.set(s.run_id, (toolMs.get(s.run_id) ?? 0) + num(s.duration_ms));
  let work = 0, wall = 0, tool = 0, model = 0, measured = 0, calls = 0;
  for (const r of timed) {
    const t = toolMs.get(r.run_id) ?? 0;
    work += num(r.working_ms);
    wall += Math.max(num(r.wall_ms), num(r.working_ms));
    tool += t;
    const m = num(r.model_ms);
    if (m > 0) measured += 1;
    model += m > 0 ? m : Math.max(0, num(r.working_ms) - t);
    calls += num(r.model_calls);
  }
  const time = timed.length && steps
    ? {
        runs: timed.length,
        modelMeasuredRuns: measured,
        workingMs: work,
        modelShare: round(model / work, 3),
        toolShare: round(tool / work, 3),
        waitingMs: Math.max(0, wall - work),
        wallToWorking: round(wall / work, 2),
        msPerModelCall: calls ? Math.round(model / calls) : null,
        stepsPerModelCall: calls ? round(steps.filter((s) => timed.some((r) => r.run_id === s.run_id)).length / calls, 2) : null,
      }
    : null;

  return { overall, time, tasks, stopReasons, findings: findingRanks, tools, worstRuns, elements: elementsOf(runs, steps), byMode: byModeOf(runs) };
}

const MODES = ['standard', 'decision_model'];

/**
 * The runs split by agent mode (E62.13, #1408): null when the file has no `agent_mode` column (no run of it had a decision-model record).
 * Over the finished runs. A comparison counts when both its runs are finished and in the file.
 */
export function byModeOf(runs) {
  if (!runs.some((r) => Object.prototype.hasOwnProperty.call(r, 'agent_mode'))) return null;
  const finished = runs.filter((r) => FINISHED.has(r.status));
  const modes = MODES.map((mode) => {
    const list = finished.filter((r) => (r.agent_mode ?? 'standard') === mode);
    const ok = list.filter((r) => r.status === 'succeeded').length;
    const cost = list.reduce((a, r) => a + num(r.cost_usd), 0);
    const dmCost = list.reduce((a, r) => a + num(r.decision_model_cost_usd_estimate), 0);
    const deciders = { llm: 0, decision_model: 0, procedure: 0 };
    for (const r of list) {
      deciders.llm += num(r.steps_by_llm);
      deciders.decision_model += num(r.steps_by_decision_model);
      deciders.procedure += num(r.steps_by_procedure);
    }
    const decided = deciders.llm + deciders.decision_model + deciders.procedure;
    return {
      mode,
      runs: list.length,
      succeeded: ok,
      successRate: list.length ? round(ok / list.length, 3) : null,
      costUsd: round(cost, 6),
      decisionModelCostUsdEstimate: round(dmCost, 6),
      costPerSuccessUsd: ok ? round((cost + dmCost) / ok, 6) : null,
      stepsP50: spread(list.map((r) => num(r.steps)))?.p50 ?? null,
      workingMsP50: spread(list.map((r) => num(r.working_ms)))?.p50 ?? null,
      modelCallsP50: spread(list.map((r) => num(r.model_calls)))?.p50 ?? null,
      totalTokensP50: spread(list.map((r) => num(r.total_tokens)))?.p50 ?? null,
      deciders,
      decisionModelShare: decided ? round(deciders.decision_model / decided, 3) : null,
    };
  });
  const pairs = new Map();
  for (const r of finished) if (r.comparison_id) (pairs.get(r.comparison_id) ?? pairs.set(r.comparison_id, []).get(r.comparison_id)).push(r);
  const comparisons = [...pairs.entries()]
    .filter(([, list]) => list.length === 2 && list.some((r) => r.agent_mode === 'decision_model') && list.some((r) => (r.agent_mode ?? 'standard') === 'standard'))
    .map(([id, list]) => {
      const s = list.find((r) => (r.agent_mode ?? 'standard') === 'standard');
      const d = list.find((r) => r.agent_mode === 'decision_model');
      return { comparisonId: id, standard: { runId: s.run_id, status: s.status, steps: num(s.steps), costUsd: num(s.cost_usd) }, decisionModel: { runId: d.run_id, status: d.status, steps: num(d.steps), costUsd: num(d.cost_usd) } };
    });
  const both = comparisons.filter((c) => c.standard.status === 'succeeded' && c.decisionModel.status === 'succeeded').length;
  const onlyDm = comparisons.filter((c) => c.standard.status !== 'succeeded' && c.decisionModel.status === 'succeeded').length;
  const onlyStd = comparisons.filter((c) => c.standard.status === 'succeeded' && c.decisionModel.status !== 'succeeded').length;
  return { modes, comparisons: { count: comparisons.length, bothSucceeded: both, onlyDecisionModelSucceeded: onlyDm, onlyStandardSucceeded: onlyStd, neither: comparisons.length - both - onlyDm - onlyStd, items: comparisons } };
}

/** Actions that do something on the page (a finding step is measured against them). */
const PAGE_ACTIONS = new Set(['click', 'click_at', 'type', 'press', 'key', 'type_keys', 'navigate', 'drag', 'desktop_click', 'desktop_type', 'desktop_key', 'activate_tab', 'new_tab']);
const QUERY = /querySelector|getElementsBy|getElementById/;
const SCRIPT_CLICK = /\.click\(\s*\)|dispatchEvent\(/;

/**
 * Finding elements (E55.5, #1109): how much of the run went into working out what is on the screen, from the steps (what the agent did)
 * and the runs' mark coverage counts (what the marks gave it). Null without steps.
 */
export function elementsOf(runs, steps) {
  if (!steps) return null;
  let actions = 0, finding = 0, inspects = 0, positionClicks = 0, missedSelectors = 0, scriptClicks = 0;
  for (const s of steps) {
    const tool = String(s.action ?? s.kind ?? '');
    const args = typeof s.args === 'string' ? s.args : JSON.stringify(s.args ?? '');
    if (PAGE_ACTIONS.has(tool) && s.ok !== false) actions += 1;
    if (tool === 'click_at') positionClicks += 1;
    if (tool === 'elements') finding += 1;
    if (tool === 'inspect') {
      finding += 1;
      inspects += 1;
    }
    if (tool === 'evaluate' && SCRIPT_CLICK.test(args)) scriptClicks += 1;
    else if (tool === 'evaluate' && QUERY.test(args)) finding += 1;
    if (s.ok === false && /no element matches/i.test(String(s.summary ?? ''))) missedSelectors += 1;
  }
  const counted = runs.filter((r) => typeof r.mark_shots === 'number' && r.mark_shots > 0);
  const sum = (k) => counted.reduce((a, r) => a + num(r[k]), 0);
  const marks = sum('marks');
  const shots = sum('mark_shots');
  const coverage = counted.length
    ? {
        runs: counted.length,
        shots,
        marksPerShot: shots ? round(marks / shots, 1) : null,
        unnamedShare: marks ? round(sum('unnamed_marks') / marks, 3) : null,
        cappedShare: shots ? round(sum('capped_shots') / shots, 3) : null,
        deepMarks: sum('deep_marks'),
        crossFrames: sum('cross_frames'),
        namedByChrome: sum('named_by_chrome'),
      }
    : null;
  return { actions, findingSteps: finding, findingPerAction: actions ? round(finding / actions, 2) : null, inspects, positionClicks, missedSelectors, scriptClicks, coverage };
}

const usd = (n) => (n === null || n === undefined ? '-' : `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}`);
const pct = (n) => (n === null || n === undefined ? '-' : `${Math.round(n * 100)}%`);

/** The report as lines of text. */
export function reportLines(a) {
  const o = a.overall;
  const out = [
    `Runs: ${o.runs} (${o.finished} finished, ${o.succeeded} succeeded, ${pct(o.successRate)}). Cost ${o.costKnown ? '' : '≥'}${usd(o.costUsd)}, ${usd(o.costPerSuccessUsd)} per success.`,
    `Steps p50/p90 ${o.steps?.p50 ?? '-'}/${o.steps?.p90 ?? '-'} · tokens p50/p90 ${o.totalTokens?.p50 ?? '-'}/${o.totalTokens?.p90 ?? '-'} · cost p50/p90 ${usd(o.costUsdSpread?.p50)}/${usd(o.costUsdSpread?.p90)}`,
  ];
  if (a.time) {
    const t = a.time;
    out.push(
      '',
      `Where the time goes (${t.runs} runs; model time measured in ${t.modelMeasuredRuns}, inferred as working − tool time in the rest):`,
      `  model ${pct(t.modelShare)} · tools ${pct(t.toolShare)} of working time · ${t.msPerModelCall ?? '-'} ms per model call · ${t.stepsPerModelCall ?? '-'} steps per call · wall time ${t.wallToWorking}× working time`,
    );
  }
  out.push('', 'Findings, ranked by the cost of the runs they appear in:');
  if (a.findings.length === 0) out.push('  (none)');
  for (const f of a.findings) out.push(`  ${f.code.padEnd(18)} ${String(f.runsAffected).padStart(5)} runs (${pct(f.shareOfRuns)})  ${String(f.stepsSpent).padStart(6)} steps spent  ${usd(f.costOfAffectedRunsUsd).padStart(9)}  ${f.failedRuns} not succeeded`);
  out.push('', 'Tasks, by cost:');
  for (const t of a.tasks) out.push(`  ${t.task.slice(0, 40).padEnd(40)} ${String(t.runs).padStart(5)} runs  ${pct(t.successRate).padStart(4)} ok  ${usd(t.costUsd).padStart(9)} (${pct(t.costShare)})  p90 ${usd(t.costP90Usd)} / ${t.stepsP90} steps  ${t.mainStopReason ? `mostly ${t.mainStopReason.reason}` : ''}`);
  out.push('', 'How runs ended:');
  for (const s of a.stopReasons) out.push(`  ${String(s.reason).padEnd(22)} ${String(s.runs).padStart(5)} runs  ${usd(s.costUsd)}`);
  if (a.tools) {
    out.push('', 'Tools, by failures:');
    for (const t of a.tools.byTool.slice(0, 15)) out.push(`  ${t.tool.padEnd(22)} ${String(t.calls).padStart(6)} calls  ${String(t.failed).padStart(5)} failed (${pct(t.failureRate)})  mean ${t.meanMs} ms`);
    if (a.tools.failingSummaries.length) {
      out.push('', 'Most repeated failures:');
      for (const f of a.tools.failingSummaries) out.push(`  ${String(f.count).padStart(5)}x in ${f.runs} runs  ${f.tool}: ${f.summary}`);
    }
  } else out.push('', '(No steps in this file: export with --steps for the tool breakdown.)');
  if (a.elements) {
    const e = a.elements;
    out.push(
      '',
      'Finding elements:',
      `  ${e.findingSteps} steps spent finding elements (${e.findingPerAction ?? '-'} per action; ${e.inspects} inspect_at) · ${e.positionClicks} position clicks · ${e.missedSelectors} selectors that matched nothing · ${e.scriptClicks} clicks in JavaScript`,
    );
    const c = e.coverage;
    if (c) out.push(`  marks: ${c.runs} runs, ${c.shots} screenshots, ${c.marksPerShot} per screenshot, ${pct(c.unnamedShare)} with no name, ${pct(c.cappedShare)} of screenshots at the cap, ${c.deepMarks} in web components or frames, ${c.crossFrames} cross-origin frames, ${c.namedByChrome} named by Chrome`);
    else out.push('  (No mark coverage in this file: runs from before E55.5 were not counted.)');
  }
  if (a.byMode) {
    const label = { standard: 'Standard', decision_model: 'Decision model' };
    out.push('', 'By agent mode (finished runs; the decision model\'s cost is an estimate):');
    for (const m of a.byMode.modes) {
      out.push(
        `  ${label[m.mode].padEnd(15)} ${String(m.runs).padStart(5)} runs  ${pct(m.successRate).padStart(4)} ok  ${usd(m.costUsd).padStart(9)} + ${usd(m.decisionModelCostUsdEstimate)} est.  ${usd(m.costPerSuccessUsd)} per success  p50 ${m.stepsP50 ?? '-'} steps, ${m.workingMsP50 === null ? '-' : Math.round(m.workingMsP50 / 1000)} s, ${m.modelCallsP50 ?? '-'} model calls  steps by LLM ${m.deciders.llm}, decision model ${m.deciders.decision_model}, procedure ${m.deciders.procedure}`,
      );
    }
    const c = a.byMode.comparisons;
    out.push(`  Comparisons: ${c.count} (both succeeded ${c.bothSucceeded}, only the decision model ${c.onlyDecisionModelSucceeded}, only Standard ${c.onlyStandardSucceeded}, neither ${c.neither})`);
  }
  out.push('', 'Most expensive runs:');
  for (const r of a.worstRuns.byCost) out.push(`  ${r.runId}  ${usd(r.costUsd).padStart(9)}  ${String(r.steps).padStart(4)} steps  ${r.status}/${r.stopReason ?? '-'}  ${r.findings.join(',')}`);
  return out;
}

async function main(argv) {
  const args = argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    process.stderr.write('Usage: node scripts/runs/analyze-dataset.mjs <dataset.json> [--json] [--top N]\n');
    process.exitCode = 2;
    return;
  }
  const topIdx = args.indexOf('--top');
  const top = topIdx >= 0 ? Math.max(1, Number(args[topIdx + 1]) || 10) : 10;
  const result = analyze(JSON.parse(readFileSync(file, 'utf8')), { top });
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : `${reportLines(result).join('\n')}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv).catch((e) => {
    process.stderr.write(`${e instanceof Error ? e.message : e}\n`);
    process.exitCode = 1;
  });
}
