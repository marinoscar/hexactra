// A comparison's report and a task's runs per mode, as text (E62.13, #1408): `hexactra tasks compare <task> --report <comparison>` and
// `hexactra tasks compare <task> --modes`. The numbers are the server's (computed from the run rows); this only lays them out.
import { duration } from './benchmarks.js';

type Mode = 'standard' | 'decision_model';
type Deciders = { llm: number; decision_model: number; procedure: number };

export interface CliReportSide {
  arm: 'first' | 'second';
  mode: Mode;
  runId: string | null;
  exists: boolean;
  status: string | null;
  stopReason: string | null;
  workingMs: number;
  modelMs: number;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  costKnown: boolean;
  decisionModel: { calls: number; failures: number; inputTokens: number; estimatedCostUsd: number };
  steps: number;
  deciders: Deciders;
  handBacks: { reason: string; count: number }[];
  stalls: number;
  escalations: number;
  questions: number;
  takeovers: number;
  findings: { code: string; severity: string; title: string }[];
  timeline: { seq: number; action: string | null; kind: string; ok: boolean; decider: 'llm' | 'decision_model' | 'procedure' | null }[];
}

export interface CliComparisonReport {
  comparison: { id: string; kind: string; order: string; status: string };
  outputs: { declared: boolean; equal: boolean | null; keys: { key: string; label: string; equal: boolean | null }[] };
  first: CliReportSide;
  second: CliReportSide;
}

const MODE = { standard: 'Standard', decision_model: 'Decision model' } as const;
const DECIDER = { llm: 'LLM', decision_model: 'DM', procedure: 'proc' } as const;
const int = (n: number) => n.toLocaleString('en-US');
const usd = (n: number, known = true) => `${known ? '' : '≥'}$${n.toFixed(n < 1 ? 4 : 2)}`;

function table(rows: [string, string, string][]): string[] {
  const w0 = Math.max(...rows.map((r) => r[0].length));
  const w1 = Math.max(...rows.map((r) => r[1].length));
  return rows.map(([a, b, c]) => `${a.padEnd(w0)}  ${b.padEnd(w1)}  ${c}`.trimEnd());
}

/** The report in lines: the measures in two columns, the outputs, then each run's timeline with its deciders (`--steps`). */
export function comparisonReportLines(r: CliComparisonReport, withSteps = false): string[] {
  const { first: a, second: b } = r;
  const both = (f: (s: CliReportSide) => string): [string, string] => [a.exists ? f(a) : '-', b.exists ? f(b) : '-'];
  const row = (label: string, f: (s: CliReportSide) => string): [string, string, string] => [label, ...both(f)];
  const lines = [
    `comparison ${r.comparison.id}  ${r.comparison.kind}  ${r.comparison.status}`,
    ...table([
      ['', `first: ${MODE[a.mode]}`, `second: ${MODE[b.mode]}`],
      ['', a.runId ?? '-', b.runId ?? '(queued)'],
      row('outcome', (s) => `${s.status ?? '-'}${s.stopReason ? ` / ${s.stopReason}` : ''}`),
      row('working time', (s) => duration(s.workingMs)),
      row('model time', (s) => duration(s.modelMs)),
      row('model calls', (s) => int(s.modelCalls)),
      row('tokens', (s) => `in ${int(s.inputTokens)} / out ${int(s.outputTokens)} / cached ${int(s.cachedInputTokens)}`),
      row('cost (LLM)', (s) => usd(s.costUsd, s.costKnown)),
      row('decision model', (s) => (s.decisionModel.calls ? `${s.decisionModel.calls} calls, ~${usd(s.decisionModel.estimatedCostUsd)} (estimate)` : '-')),
      row('steps', (s) => `${s.steps} (LLM ${s.deciders.llm}, decision model ${s.deciders.decision_model}, procedure ${s.deciders.procedure})`),
      row('hand-backs', (s) => (s.handBacks.length ? s.handBacks.map((h) => `${h.reason.replace(/_/g, ' ')} ${h.count}`).join(', ') : '-')),
      row('stalls', (s) => String(s.stalls)),
      row('escalations', (s) => String(s.escalations)),
      row('questions', (s) => `${s.questions} (${s.takeovers} takeover${s.takeovers === 1 ? '' : 's'})`),
      row('findings', (s) => (s.findings.length ? s.findings.map((f) => f.code).join(', ') : '-')),
    ]),
  ];
  if (r.outputs.declared) {
    const diff = r.outputs.keys.filter((k) => k.equal === false).map((k) => k.label);
    lines.push(`outputs: ${r.outputs.equal === null ? 'not both stored yet' : r.outputs.equal ? 'equal' : `different (${diff.join(', ')})`}`);
  }
  if (withSteps) {
    for (const s of [a, b]) {
      if (!s.exists) continue;
      lines.push('', `${s.arm} run (${MODE[s.mode]}) steps:`);
      for (const t of s.timeline) lines.push(`  ${String(t.seq).padStart(4)}  ${(t.decider ? DECIDER[t.decider] : '').padEnd(4)}  ${t.action ?? t.kind}${t.ok ? '' : '  FAILED'}`);
    }
  }
  return lines;
}

export interface CliTaskModes {
  last: number;
  standard: { runs: number; succeeded: number };
  decisionModel: { runs: number; succeeded: number };
  deltas: { measure: string; standard: number | null; decisionModel: number | null; verdict: 'better' | 'worse' | 'same' | 'within_noise' | null }[];
}

const MEASURE: Record<string, { label: string; fmt: (n: number) => string }> = {
  successRate: { label: 'success rate', fmt: (n) => `${Math.round(n * 100)}%` },
  workingMs: { label: 'working time (median)', fmt: (n) => duration(n) },
  modelMs: { label: 'model time (median)', fmt: (n) => duration(n) },
  modelCalls: { label: 'model calls (median)', fmt: (n) => String(n) },
  totalTokens: { label: 'tokens (median)', fmt: (n) => int(n) },
  costUsd: { label: 'cost, LLM (median)', fmt: (n) => usd(n) },
  decisionModelCostUsd: { label: 'decision model, est. (median)', fmt: (n) => usd(n) },
  steps: { label: 'steps (median)', fmt: (n) => String(n) },
  stalls: { label: 'stalls (median)', fmt: (n) => String(n) },
  escalations: { label: 'escalations (median)', fmt: (n) => String(n) },
  questions: { label: 'questions (median)', fmt: (n) => String(n) },
  takeovers: { label: 'takeovers (median)', fmt: (n) => String(n) },
};
const VERDICT = { better: 'better', worse: 'worse', same: 'no change', within_noise: 'within noise' } as const;

/** Each measure per mode, and the decision model's change against Standard in the benchmark's words. */
export function taskModesLines(m: CliTaskModes): string[] {
  const head = `Over the newest ${m.last} finished runs: Standard ${m.standard.runs} (${m.standard.succeeded} succeeded), Decision model ${m.decisionModel.runs} (${m.decisionModel.succeeded} succeeded)`;
  const rows: [string, string, string][] = [['measure', 'Standard', 'Decision model']];
  const verdicts: string[] = [''];
  for (const d of m.deltas) {
    const f = MEASURE[d.measure] ?? { label: d.measure, fmt: (n: number) => String(n) };
    rows.push([f.label, d.standard === null ? '-' : f.fmt(d.standard), d.decisionModel === null ? '-' : f.fmt(d.decisionModel)]);
    verdicts.push(d.verdict ? VERDICT[d.verdict] : '-');
  }
  const body = table(rows);
  const w = Math.max(...body.map((l) => l.length));
  return [head, ...body.map((l, i) => (i === 0 ? l : `${l.padEnd(w)}  ${verdicts[i]}`))];
}
