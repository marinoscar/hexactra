// The run dataset summariser (E53.6, #1074): `node --test scripts/runs/analyze-dataset.test.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const round = (n) => Math.round(n * 1000) / 1000;
import { fileURLToPath } from 'node:url';

import { analyze, byModeOf, elementsOf, reportLines, spread, summaryKey, tablesOf } from './analyze-dataset.mjs';

const SCRIPT = fileURLToPath(new URL('./analyze-dataset.mjs', import.meta.url));
const run = (id, over = {}) => ({ run_id: id, status: 'succeeded', stop_reason: 'finished', task_id: 't1', task_name: 'Check fares', steps: 10, total_tokens: 1000, cost_usd: 0.01, cost_known: true, working_ms: 60_000, ...over });

/** 6 runs: 4 of "Check fares" (one a costly loop), 2 of "Pay invoice" that stall on a missing button. */
function fixture() {
  return {
    datasets: {
      runs: {
        rows: [
          run('r1'),
          run('r2'),
          run('r3', { steps: 90, cost_usd: 0.4, total_tokens: 40_000, status: 'failed', stop_reason: 'budget_cost' }),
          run('r4', { status: 'running', stop_reason: null }),
          run('r5', { task_id: 't2', task_name: 'Pay invoice', status: 'failed', stop_reason: 'stalled', steps: 30, cost_usd: 0.1 }),
          run('r6', { task_id: 't2', task_name: 'Pay invoice', status: 'failed', stop_reason: 'stalled', steps: 34, cost_usd: 0.12 }),
        ],
      },
      findings: {
        rows: [
          { run_id: 'r3', code: 'loop', severity: 'warn', steps_spent: 70 },
          { run_id: 'r5', code: 'selector_miss', severity: 'warn', steps_spent: 12 },
          { run_id: 'r6', code: 'selector_miss', severity: 'warn', steps_spent: 15 },
          { run_id: 'r6', code: 'slow_start', severity: 'info', steps_spent: 0 },
        ],
      },
      steps: {
        rows: [
          ...Array.from({ length: 5 }, (_, i) => ({ run_id: 'r5', seq: i + 1, kind: 'action', action: 'click', ok: false, summary: `No element matches "#pay-${i}"`, duration_ms: 100 })),
          ...Array.from({ length: 3 }, (_, i) => ({ run_id: 'r6', seq: i + 1, kind: 'action', action: 'click', ok: false, summary: 'No element matches "#pay"', duration_ms: 100 })),
          { run_id: 'r1', seq: 1, kind: 'action', action: 'navigate', ok: true, summary: 'Opened the page', duration_ms: 900 },
        ],
      },
    },
  };
}

test('spread uses the console method: the median of an even list, p90 by the nearest rank', () => {
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), { n: 10, sum: 55, p50: 5.5, p90: 9, max: 10 });
  assert.equal(spread([]), null);
});

test('refuses a file that is not a run dataset', () => {
  assert.throws(() => tablesOf({ runs: [] }), /Not a run dataset/);
  assert.deepEqual(tablesOf({ datasets: { runs: { rows: [] } } }), { runs: [], findings: [], steps: null });
});

test('overall numbers are over the finished runs', () => {
  const a = analyze(fixture());
  assert.equal(a.overall.runs, 6);
  assert.equal(a.overall.finished, 5);
  assert.equal(a.overall.succeeded, 2);
  assert.equal(a.overall.successRate, 0.4);
  assert.equal(a.overall.costUsd, 0.64);
  assert.equal(a.overall.costPerSuccessUsd, 0.32);
});

test('ranks findings by the cost of the runs they appear in', () => {
  const a = analyze(fixture());
  assert.deepEqual(
    a.findings.map((f) => [f.code, f.runsAffected, f.stepsSpent, f.costOfAffectedRunsUsd, f.failedRuns]),
    [
      ['loop', 1, 70, 0.4, 1],
      ['selector_miss', 2, 27, 0.22, 2],
      ['slow_start', 1, 0, 0.12, 1],
    ],
  );
});

test('ranks tasks by cost, with their share and main stop reason', () => {
  const a = analyze(fixture());
  assert.deepEqual(a.tasks.map((t) => [t.task, t.runs, t.costUsd, t.costShare, t.mainStopReason.reason]), [
    ['Check fares', 3, 0.42, 0.656, 'finished'],
    ['Pay invoice', 2, 0.22, 0.344, 'stalled'],
  ]);
});

test('folds repeated failing summaries and counts failures per tool', () => {
  const a = analyze(fixture());
  assert.deepEqual(a.tools.byTool[0], { tool: 'click', calls: 8, failed: 8, durationMs: 800, failureRate: 1, meanMs: 100 });
  assert.deepEqual(a.tools.failingSummaries[0], { tool: 'click', summary: 'No element matches "…"', count: 8, runs: 2 });
  assert.equal(summaryKey('Waited 12 s for "Pay" 3 times'), 'Waited N s for "…" N times');
});

test('splits the time into model and tools, measured or inferred, and does not count owner answers as tool failures', () => {
  const f = fixture();
  for (const r of f.datasets.runs.rows) Object.assign(r, { working_ms: 10_000, wall_ms: 30_000 });
  f.datasets.runs.rows[0].model_ms = 9_000;
  f.datasets.runs.rows[0].model_calls = 3;
  f.datasets.steps.rows.push({ run_id: 'r5', seq: 9, kind: 'handoff', action: 'answered', ok: false, summary: 'The owner declined to answer', duration_ms: 0 });
  const a = analyze(f);
  // 5 finished runs × 10 s; tools: r5 500 ms, r6 300 ms, r1 900 ms; r1 measured at 9 s, the rest inferred.
  assert.equal(a.time.runs, 5);
  assert.equal(a.time.modelMeasuredRuns, 1);
  assert.equal(a.time.toolShare, round(1_700 / 50_000));
  assert.equal(a.time.modelShare, round((9_000 + 10_000 + 10_000 + 9_500 + 9_700) / 50_000));
  assert.equal(a.time.wallToWorking, 3);
  assert.equal(a.tools.byTool.find((t) => t.tool === 'answered'), undefined);
});

test('lists the worst runs with their findings', () => {
  const a = analyze(fixture(), { top: 2 });
  assert.deepEqual(a.worstRuns.byCost.map((r) => [r.runId, r.findings]), [
    ['r3', ['loop']],
    ['r6', ['selector_miss', 'slow_start']],
  ]);
});

test('prints the expected ranked report, and JSON, from the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hx-analyze-'));
  const file = join(dir, 'runs.json');
  writeFileSync(file, JSON.stringify(fixture()));
  const text = execFileSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Runs: 6 (5 finished, 2 succeeded, 40%). Cost $0.6400, $0.3200 per success.');
  const ranked = lines.slice(lines.indexOf('Findings, ranked by the cost of the runs they appear in:') + 1, lines.indexOf('Findings, ranked by the cost of the runs they appear in:') + 4).map((l) => l.trim().split(/\s+/)[0]);
  assert.deepEqual(ranked, ['loop', 'selector_miss', 'slow_start']);
  assert.ok(text.includes('8x in 2 runs  click: No element matches "…"'));
  const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, file, '--json', '--top', '1'], { encoding: 'utf8' }));
  assert.equal(json.worstRuns.byCost.length, 1);
  assert.deepEqual(reportLines(analyze(fixture())).slice(0, 1), [lines[0]]);
});

test('a missing file name prints the usage and exits 2', () => {
  assert.throws(() => execFileSync(process.execPath, [SCRIPT], { stdio: 'pipe' }), (e) => e.status === 2);
});

test('finding elements (E55.5): steps spent finding per action, position clicks, missed selectors, script clicks, mark coverage', () => {
  const steps = [
    { run_id: 'a', action: 'elements', ok: true, summary: '40 interactive elements' },
    { run_id: 'a', action: 'evaluate', ok: true, args: JSON.stringify({ script: "document.querySelectorAll('input')" }) },
    { run_id: 'a', action: 'evaluate', ok: true, args: JSON.stringify({ script: "document.querySelector('#go').click()" }) },
    { run_id: 'a', action: 'inspect', ok: true, summary: 'button "Send"' },
    { run_id: 'a', action: 'click', ok: false, summary: 'no element matches a[aria-label="Start chat"]' },
    { run_id: 'a', action: 'click_at', ok: true },
    { run_id: 'a', action: 'click', ok: true },
    { run_id: 'a', action: 'type', ok: true },
    { run_id: 'a', action: 'navigate', ok: true },
  ];
  const runs = [
    { run_id: 'a', mark_shots: 4, marks: 200, unnamed_marks: 20, capped_shots: 1, deep_marks: 12, cross_frames: 1, named_by_chrome: 6 },
    { run_id: 'b', mark_shots: null },
  ];
  const e = elementsOf(runs, steps);
  assert.deepEqual({ ...e, coverage: undefined }, { actions: 4, findingSteps: 3, findingPerAction: 0.75, inspects: 1, positionClicks: 1, missedSelectors: 1, scriptClicks: 1, coverage: undefined });
  assert.deepEqual(e.coverage, { runs: 1, shots: 4, marksPerShot: 50, unnamedShare: 0.1, cappedShare: 0.25, deepMarks: 12, crossFrames: 1, namedByChrome: 6 });
  assert.equal(elementsOf(runs, null), null);
  assert.equal(elementsOf([{ run_id: 'b' }], steps).coverage, null);
});

test('the report prints the finding section, and says when the file has no mark coverage', () => {
  const lines = reportLines(analyze(fixture()));
  const i = lines.indexOf('Finding elements:');
  assert.ok(i > 0);
  assert.match(lines[i + 1], /steps spent finding elements .* selectors that matched nothing/);
  assert.match(lines[i + 2], /No mark coverage in this file/);
});

/** E62.13: a file with the decision-model columns: two comparisons and one run of each mode on its own. */
function modeFixture() {
  const f = fixture();
  const dm = (id, over) => run(id, { agent_mode: 'standard', agent_mode_source: 'task', comparison_id: null, steps_by_llm: 10, steps_by_decision_model: 0, steps_by_procedure: 0, decision_model_calls: 0, decision_model_cost_usd_estimate: 0, ...over });
  f.datasets.runs.rows = [
    dm('s1', { comparison_id: 'c1', steps: 10, cost_usd: 0.1, working_ms: 100_000 }),
    dm('d1', { agent_mode: 'decision_model', comparison_id: 'c1', steps: 8, cost_usd: 0.04, working_ms: 40_000, steps_by_llm: 3, steps_by_decision_model: 4, steps_by_procedure: 1, decision_model_calls: 6, decision_model_cost_usd_estimate: 0.0004 }),
    dm('s2', { comparison_id: 'c2', status: 'failed', stop_reason: 'stalled', steps: 20, cost_usd: 0.2 }),
    dm('d2', { agent_mode: 'decision_model', comparison_id: 'c2', steps: 6, cost_usd: 0.03, steps_by_llm: 2, steps_by_decision_model: 4, decision_model_cost_usd_estimate: 0.0002 }),
    // A run from before the decision model (its cells say standard) and a live decision-model run (left out).
    dm('s3', { steps: 12, cost_usd: 0.1 }),
    dm('d3', { agent_mode: 'decision_model', status: 'running', stop_reason: null }),
  ];
  return f;
}

test('by mode (E62.13): null without the agent_mode column', () => {
  assert.equal(analyze(fixture()).byMode, null);
  assert.equal(byModeOf([{ run_id: 'x', status: 'succeeded' }]), null);
});

test('by mode (E62.13): per mode over the finished runs, with the deciders and the comparisons', () => {
  const b = analyze(modeFixture()).byMode;
  const [std, dm] = b.modes;
  assert.deepEqual([std.mode, std.runs, std.succeeded, std.successRate, std.costUsd, std.decisionModelCostUsdEstimate], ['standard', 3, 2, 0.667, 0.4, 0]);
  assert.deepEqual([dm.mode, dm.runs, dm.succeeded, dm.successRate, dm.costUsd, dm.decisionModelCostUsdEstimate], ['decision_model', 2, 2, 1, 0.07, 0.0006]);
  assert.equal(dm.costPerSuccessUsd, 0.0353);
  assert.deepEqual(dm.deciders, { llm: 5, decision_model: 8, procedure: 1 });
  assert.equal(dm.decisionModelShare, round(8 / 14));
  assert.equal(dm.stepsP50, 7);
  assert.equal(std.stepsP50, 12);
  assert.deepEqual([b.comparisons.count, b.comparisons.bothSucceeded, b.comparisons.onlyDecisionModelSucceeded, b.comparisons.onlyStandardSucceeded, b.comparisons.neither], [2, 1, 1, 0, 0]);
  assert.deepEqual(b.comparisons.items.map((c) => [c.comparisonId, c.standard.runId, c.decisionModel.runId]), [['c1', 's1', 'd1'], ['c2', 's2', 'd2']]);
});

test('by mode (E62.13): the report prints the section from the command line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hx-analyze-mode-'));
  const file = join(dir, 'runs.json');
  writeFileSync(file, JSON.stringify(modeFixture()));
  const lines = execFileSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' }).split('\n');
  const i = lines.indexOf("By agent mode (finished runs; the decision model's cost is an estimate):");
  assert.ok(i > 0);
  assert.match(lines[i + 1], /^  Standard\s+3 runs\s+67% ok\s+\$0\.4000 \+ \$0\.0000 est\..*steps by LLM 30, decision model 0, procedure 0$/);
  assert.match(lines[i + 2], /^  Decision model\s+2 runs\s+100% ok\s+\$0\.0700 \+ \$0\.0006 est\..*steps by LLM 5, decision model 8, procedure 1$/);
  assert.equal(lines[i + 3], '  Comparisons: 2 (both succeeded 1, only the decision model 1, only Standard 0, neither 0)');
  // A file without the columns prints no such section.
  assert.ok(!reportLines(analyze(fixture())).some((l) => l.startsWith('By agent mode')));
});
