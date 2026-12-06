// A run's decision-model facts (E62.13, #1408): its agent mode, its comparison, who decided its steps, its stalls, the questions it asked
// the owner and the decision model's estimated usage. Counts of server rows only, for many runs at once: the Modes tab
// (`ComparisonReportService.modes`) and the run dataset (`run-dataset.source.ts`) read the same numbers. Never `reasoning`, never a model.
import { Prisma } from '@prisma/client';

import { deciderCounts, DECIDED_STEP_KINDS, PROCEDURE_SEQS_FIELD, procedureSeqsOf, type DeciderCounts } from './comparison-report';

/** The decision model's calls of one run, summed over backends: `estimatedCostUsd` is an ESTIMATE from the backend's published price, never a bill. */
export interface DecisionModelUsage {
  calls: number;
  failures: number;
  inputTokens: number;
  estimatedCostUsd: number;
}

export interface RunModeFacts {
  /** The mode the run ran (`dm_runs`); null when the run has no row (it ran Standard: nothing is written while the decision model is off). */
  agentMode: 'standard' | 'decision_model' | null;
  source: string | null;
  comparisonId: string | null;
  deciders: DeciderCounts;
  stalls: number;
  questions: number;
  takeovers: number;
  usage: DecisionModelUsage;
}

/** Any Prisma client with the delegates read here (the owner-scoped one, or the export's read client); every query filters on the user. */
type Db = { [delegate: string]: any };

const CHUNK = 1_000;
const usd = (v: number) => Math.round(v * 1e8) / 1e8;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export function emptyFacts(): RunModeFacts {
  return { agentMode: null, source: null, comparisonId: null, deciders: { llm: 0, decision_model: 0, procedure: 0 }, stalls: 0, questions: 0, takeovers: 0, usage: { calls: 0, failures: 0, inputTokens: 0, estimatedCostUsd: 0 } };
}

/** Whether any of the runs has a decision-model row (`dm_runs`): without one the dataset's runs table keeps its columns exactly. */
export async function anyDecisionModelRun(db: Db, userId: string, runIds: readonly string[]): Promise<boolean> {
  for (const page of chunks(runIds, CHUNK)) {
    if (await db.dmRun.findFirst({ where: { runId: { in: [...page] }, userId }, select: { runId: true } })) return true;
  }
  return false;
}

/**
 * The facts of the user's runs, by run id. `db` reads the `dm_` tables and the run rows; `raw` runs the two SQL reads (the replayed step
 * numbers in the stored memory, and the stall count). Both filter on `userId`; a run of another user has empty facts.
 */
export async function runModeFacts(db: Db, raw: Db, userId: string, runIds: readonly string[]): Promise<Map<string, RunModeFacts>> {
  const out = new Map<string, RunModeFacts>(runIds.map((id) => [id, emptyFacts()]));
  for (const page of chunks(runIds, CHUNK)) {
    const ids = [...page];
    const [modes, acted, usage, replays, steps, stalls, questions] = await Promise.all([
      db.dmRun.findMany({ where: { runId: { in: ids }, userId }, select: { runId: true, agentMode: true, source: true, comparisonId: true } }) as Promise<{ runId: string; agentMode: string; source: string; comparisonId: string | null }[]>,
      db.dmDecision.findMany({ where: { runId: { in: ids }, userId, acted: true }, select: { runId: true, seq: true } }) as Promise<{ runId: string; seq: number }[]>,
      db.dmRunUsage.findMany({ where: { runId: { in: ids }, userId }, select: { runId: true, calls: true, failures: true, inputTokens: true, estimatedCostUsd: true } }) as Promise<{ runId: string; calls: number; failures: number; inputTokens: bigint | number; estimatedCostUsd: unknown }[]>,
      raw.$queryRaw(Prisma.sql`SELECT id::text AS id, transcript->${PROCEDURE_SEQS_FIELD} AS seqs FROM runs WHERE id = ANY(${ids}::uuid[]) AND user_id = ${userId}::uuid AND transcript->${PROCEDURE_SEQS_FIELD} IS NOT NULL`) as Promise<{ id: string; seqs: unknown }[]>,
      // The steps are read only for runs the user owns (the ids came from their own runs; filtered again on the run's owner).
      raw.runStep.findMany({ where: { runId: { in: ids }, kind: { in: [...DECIDED_STEP_KINDS] }, run: { userId } }, select: { runId: true, seq: true, kind: true } }) as Promise<{ runId: string; seq: number; kind: string }[]>,
      raw.$queryRaw(Prisma.sql`SELECT s.run_id::text AS run_id, count(*)::int AS stalls FROM run_steps s JOIN runs r ON r.id = s.run_id
        WHERE s.run_id = ANY(${ids}::uuid[]) AND r.user_id = ${userId}::uuid
          AND ((s.kind = 'note' AND s.summary LIKE 'Stalled:%') OR (s.kind = 'routing' AND s.args->>'kind' = 'escalate'))
        GROUP BY s.run_id`) as Promise<{ run_id: string; stalls: number }[]>,
      raw.question.findMany({ where: { runId: { in: ids }, ownerUserId: userId }, select: { runId: true, input: true } }) as Promise<{ runId: string; input: string }[]>,
    ]);
    for (const m of modes) {
      const f = out.get(m.runId);
      if (!f) continue;
      f.agentMode = m.agentMode === 'decision_model' ? 'decision_model' : 'standard';
      f.source = m.source;
      f.comparisonId = m.comparisonId;
    }
    for (const u of usage) {
      const f = out.get(u.runId);
      if (!f) continue;
      f.usage.calls += u.calls;
      f.usage.failures += u.failures;
      f.usage.inputTokens += Number(u.inputTokens);
      f.usage.estimatedCostUsd = usd(f.usage.estimatedCostUsd + Number(u.estimatedCostUsd));
    }
    for (const s of stalls) {
      const f = out.get(s.run_id);
      if (f) f.stalls = Number(s.stalls);
    }
    for (const q of questions) {
      const f = out.get(q.runId);
      if (!f) continue;
      f.questions += 1;
      if (q.input === 'takeover') f.takeovers += 1;
    }
    const dmSeqs = new Map<string, Set<number>>();
    for (const a of acted) (dmSeqs.get(a.runId) ?? dmSeqs.set(a.runId, new Set()).get(a.runId)!).add(a.seq);
    const procSeqs = new Map(replays.map((r) => [r.id, procedureSeqsOf(r.seqs)]));
    const stepsByRun = new Map<string, { seq: number; kind: string }[]>();
    for (const s of steps) (stepsByRun.get(s.runId) ?? stepsByRun.set(s.runId, []).get(s.runId)!).push(s);
    for (const [runId, list] of stepsByRun) {
      const f = out.get(runId);
      if (f) f.deciders = deciderCounts(list, dmSeqs.get(runId) ?? new Set(), procSeqs.get(runId) ?? new Set());
    }
  }
  return out;
}
