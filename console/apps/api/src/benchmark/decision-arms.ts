// A benchmark arm's decision-model numbers (E62.17, #1460): the scorecard's per-policy `decisionModel` block (`decision-arm.schemas.ts`).
// Pure formulas over server rows, plus the one reader the scorecard service calls. Only an arm with a frozen mode in the benchmark's config
// (`agentModes`) gets a block; a benchmark whose arms are all Standard reads nothing here and its scorecard is unchanged.
//
// D1 against the LLM: in shadow the decision model is asked before the LLM's round and the LLM still decides, so its D1 pick can be set
// against the LLM's own step in that round, as the offline replay does (`scripts/runs/replay-decisions.mjs`, `d1Truth`): the mark the LLM
// clicked (found by its centre or its selector in the round's masked mark list, `dm_round_states`), `scroll`, `wait`, or `none` for
// anything else. Only rounds whose LLM step succeeded and whose mark list was kept are comparable; a step the decision model took itself is
// not the LLM's and is left out.
import { NONE_OPTION_ID } from '@marinoscar/hexactra-agent';
import { d1NextMarkQuestion, parseDecisionMarks, type DecisionMark } from '@marinoscar/hexactra-browser-agent/decision';

import { readSnapshotDecisionModel } from '../decision-model/run-agent-mode.service';
import type { BenchmarkArmMode } from '../decision-model/benchmark-arm-mode';
import type { DecisionArm } from './decision-arm.schemas';
import { percentile, wilson } from './scorecard';

/** One `dm_decisions` row, as read here. */
export interface ArmDecisionRow {
  runId: string;
  round: number;
  seq: number;
  point: string;
  answer: string | null;
  acted: boolean;
  handBack: string | null;
  tool: string | null;
  latencyMs: number;
}

/** One `dm_round_states` row: the masked mark list and plan item the round showed. */
export interface ArmRoundState {
  runId: string;
  round: number;
  seq: number;
  marks: string | null;
  planItem: string | null;
}

/** One `run_steps` row of a trial's run. */
export interface ArmStep {
  runId: string;
  seq: number;
  kind: string;
  action: string | null;
  args: unknown;
  ok: boolean;
}

export interface ArmFacts {
  /** The trial runs of the arm (those that started). */
  runIds: readonly string[];
  /** `dm_runs` by run id. */
  modes: ReadonlyMap<string, { agentMode: string; source: string; reason: string | null }>;
  usage: { calls: number; failures: number; inputTokens: number; estimatedCostUsd: number };
  decisions: readonly ArmDecisionRow[];
  rounds: readonly ArmRoundState[];
  steps: readonly ArmStep[];
  /** The live points of a trial run's snapshot. */
  live: readonly string[];
}

/** Rows a round records without asking (a stall since the plan was updated): no call was made. */
const NOT_ASKED = new Set(['stall']);
/** A round where every rule passed and only shadow (or thresholds still provisional) kept the decision model from acting. */
const WOULD_ACT = new Set(['shadow', 'not_calibrated']);

const parseArgs = (v: unknown): Record<string, unknown> => {
  if (v && typeof v === 'object') return v as Record<string, unknown>;
  if (typeof v !== 'string') return {};
  try {
    const p = JSON.parse(v) as unknown;
    return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * What D1 should have answered, from the LLM's step (the replay's `d1Truth`): the offered mark it clicked, `scroll`, `wait`, or `none` for
 * anything else (typing, navigating, finishing, a mark D1 was not offered). Null when it cannot be told (a click with no mark list).
 */
export function d1TruthOf(step: Pick<ArmStep, 'action' | 'kind' | 'args'> | null, marks: readonly DecisionMark[] | null, offered: ReadonlySet<string>): string | null {
  if (!step) return null;
  const tool = String(step.action ?? step.kind ?? '');
  const args = parseArgs(step.args);
  let target: number | null = null;
  if (tool === 'click_at' || tool === 'click_mark') {
    if (!marks) return null;
    if (Number.isInteger(args.mark)) target = args.mark as number;
    else if (Number.isFinite(args.x) && Number.isFinite(args.y)) target = marks.find((m) => Math.abs(m.x - (args.x as number)) <= 1 && Math.abs(m.y - (args.y as number)) <= 1)?.n ?? null;
  } else if (tool === 'click') {
    if (!marks) return null;
    if (typeof args.selector === 'string') {
      const sel = args.selector;
      target = marks.find((m) => m.selector === sel || (m.selector.length >= 120 && sel.startsWith(m.selector)))?.n ?? null;
    }
  } else if (tool === 'scroll') return 'scroll';
  else if (tool === 'wait_for') return 'wait';
  if (target !== null && offered.has(String(target))) return String(target);
  return NONE_OPTION_ID;
}

const key = (runId: string, round: number) => `${runId}#${round}`;

/** The arm's block, from its frozen mode and its trials' rows. Pure. */
export function decisionArmOf(arm: BenchmarkArmMode, f: ArmFacts): DecisionArm {
  const trials = { decisionModel: 0, forcedStandard: 0, reasons: {} as Partial<Record<'admin_off' | 'no_key', number>> };
  for (const id of f.runIds) {
    const m = f.modes.get(id);
    if (!m) continue;
    if (m.agentMode === 'decision_model') trials.decisionModel += 1;
    else if (m.source === 'forced_standard') {
      trials.forcedStandard += 1;
      if (m.reason === 'admin_off' || m.reason === 'no_key') trials.reasons[m.reason] = (trials.reasons[m.reason] ?? 0) + 1;
    }
  }

  const asked = f.decisions.filter((d) => !NOT_ASKED.has(d.handBack ?? ''));
  const byRound = new Map<string, ArmDecisionRow[]>();
  for (const d of asked) (byRound.get(key(d.runId, d.round)) ?? byRound.set(key(d.runId, d.round), []).get(key(d.runId, d.round))!).push(d);
  const latencies = [...byRound.values()].map((rows) => Math.max(...rows.map((r) => r.latencyMs)));
  const acted = [...byRound.values()].filter((rows) => rows.some((r) => r.acted)).length;

  // The rounds of each run, in order, to bound the LLM's step to its own round.
  const statesByKey = new Map(f.rounds.map((r) => [key(r.runId, r.round), r]));
  const roundSeqs = new Map<string, number[]>();
  for (const r of f.rounds) (roundSeqs.get(r.runId) ?? roundSeqs.set(r.runId, []).get(r.runId)!).push(r.seq);
  for (const d of asked) (roundSeqs.get(d.runId) ?? roundSeqs.set(d.runId, []).get(d.runId)!).push(d.seq);
  for (const list of roundSeqs.values()) list.sort((a, b) => a - b);
  const stepsByRun = new Map<string, ArmStep[]>();
  for (const s of f.steps) (stepsByRun.get(s.runId) ?? stepsByRun.set(s.runId, []).get(s.runId)!).push(s);
  for (const list of stepsByRun.values()) list.sort((a, b) => a.seq - b.seq);

  /** D1's pick and the LLM's truth for a D1 row, or null when not comparable. */
  const compare = (d: ArmDecisionRow): { pick: string; truth: string } | null => {
    if (d.acted || d.answer === null) return null;
    const state = statesByKey.get(key(d.runId, d.round));
    if (!state) return null;
    const next = (roundSeqs.get(d.runId) ?? []).find((s) => s > d.seq) ?? Number.POSITIVE_INFINITY;
    const own = (stepsByRun.get(d.runId) ?? []).filter((s) => s.seq >= d.seq && s.seq < next);
    const step = own.find((s) => s.kind === 'action') ?? own.find((s) => s.kind !== 'note') ?? null;
    if (!step || step.ok !== true) return null;
    const marks = parseDecisionMarks(state.marks);
    const offered = new Set((d1NextMarkQuestion(state.marks, state.planItem)?.options ?? []).map((o) => o.id));
    const truth = d1TruthOf(step, marks, offered);
    return truth === null ? null : { pick: d.answer, truth };
  };

  const d1Rows = asked.filter((d) => d.point === 'd1');
  const answered = d1Rows.filter((d) => d.answer !== null && d.answer !== NONE_OPTION_ID);
  const compared = d1Rows.map(compare).filter((c): c is { pick: string; truth: string } => c !== null);
  const wouldRows = [...byRound.values()].map((rows) => rows.find((r) => !r.acted && WOULD_ACT.has(r.handBack ?? '') && r.tool !== null && (r.point === 'd1' || r.point === 'd3'))).filter((r): r is ArmDecisionRow => Boolean(r));
  const wouldD1 = wouldRows.filter((r) => r.point === 'd1');
  const wouldCompared = wouldD1.map(compare).filter((c): c is { pick: string; truth: string } => c !== null);

  return {
    agentMode: arm.agentMode,
    source: arm.source,
    reason: arm.reason ?? null,
    live: [...f.live],
    trials,
    calls: f.usage.calls,
    failures: f.usage.failures,
    inputTokens: f.usage.inputTokens,
    estimatedCostUsd: Math.round(f.usage.estimatedCostUsd * 1e8) / 1e8,
    latencyMs: { n: latencies.length, p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    rounds: byRound.size,
    acted,
    d1: {
      asked: d1Rows.length,
      answered: answered.length,
      agreement: wilson(compared.filter((c) => c.pick === c.truth).length, compared.length),
    },
    wouldAct: {
      rounds: wouldRows.length,
      d1: wouldD1.length,
      d3: wouldRows.length - wouldD1.length,
      agreement: wilson(wouldCompared.filter((c) => c.pick === c.truth).length, wouldCompared.length),
    },
  };
}

/** Any Prisma client with the delegates read here; every read is of the benchmark owner's own runs. */
type Db = { [delegate: string]: any };

/**
 * The block of each arm that has a frozen mode, by policy reference. Reads only the arm's trial runs: the `dm_` tables and the runs through
 * the owner's scoped client (`db`), the steps (not a user-owned table) through `raw`, filtered on the run's owner, as `run-mode-facts.ts`
 * reads them. Nothing when the benchmark has no arm mode (no query at all).
 */
export async function readDecisionArms(db: Db, raw: Db, userId: string, agentModes: readonly BenchmarkArmMode[] | undefined, trials: readonly { policyRef: string; runId: string | null; trialIndex: number }[]): Promise<Map<string, DecisionArm>> {
  const out = new Map<string, DecisionArm>();
  if (!agentModes?.length) return out;
  for (const arm of agentModes) {
    const runIds = [...trials].filter((t) => t.policyRef === arm.ref && t.runId).sort((a, b) => a.trialIndex - b.trialIndex).map((t) => t.runId!);
    const where = { runId: { in: runIds }, userId };
    const [modes, usage, decisions, rounds, steps, runs] = runIds.length
      ? await Promise.all([
          db.dmRun.findMany({ where, select: { runId: true, agentMode: true, source: true, reason: true } }) as Promise<{ runId: string; agentMode: string; source: string; reason: string | null }[]>,
          db.dmRunUsage.findMany({ where, select: { calls: true, failures: true, inputTokens: true, estimatedCostUsd: true } }) as Promise<{ calls: number; failures: number; inputTokens: bigint | number; estimatedCostUsd: unknown }[]>,
          db.dmDecision.findMany({ where, select: { runId: true, round: true, seq: true, point: true, answer: true, acted: true, handBack: true, tool: true, latencyMs: true } }) as Promise<ArmDecisionRow[]>,
          db.dmRoundState.findMany({ where, select: { runId: true, round: true, seq: true, marks: true, planItem: true } }) as Promise<ArmRoundState[]>,
          raw.runStep.findMany({ where: { runId: { in: runIds }, run: { userId } }, select: { runId: true, seq: true, kind: true, action: true, args: true, ok: true } }) as Promise<ArmStep[]>,
          db.run.findMany({ where: { id: { in: runIds }, userId }, select: { id: true, policySnapshot: true } }) as Promise<{ id: string; policySnapshot: unknown }[]>,
        ])
      : [[], [], [], [], [], []];
    const snapshotOf = new Map(runs.map((r) => [r.id, r.policySnapshot as { decisionModel?: unknown } | null]));
    const firstDm = runIds.map((id) => readSnapshotDecisionModel(snapshotOf.get(id))).find((x) => x !== null) ?? null;
    out.set(
      arm.ref,
      decisionArmOf(arm, {
        runIds,
        modes: new Map(modes.map((m) => [m.runId, { agentMode: m.agentMode, source: m.source, reason: m.reason }])),
        usage: {
          calls: usage.reduce((a, u) => a + u.calls, 0),
          failures: usage.reduce((a, u) => a + u.failures, 0),
          inputTokens: usage.reduce((a, u) => a + Number(u.inputTokens), 0),
          estimatedCostUsd: usage.reduce((a, u) => a + Number(u.estimatedCostUsd), 0),
        },
        decisions,
        rounds,
        steps,
        live: firstDm?.live ?? [],
      }),
    );
  }
  return out;
}
