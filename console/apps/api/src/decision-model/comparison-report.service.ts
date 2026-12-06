// The comparison view (E62.13, #1408; white paper §7.5): a comparison's two runs side by side, and a task's runs per mode. Reads server
// rows only (decision record `console/docs/decisions/decision-model.md`); the numbers are the pure functions of `comparison-report.ts` and
// `run-mode-facts.ts`. The caller's own comparisons, runs and tasks only: another user's is a 404 like a missing one.
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { snapshotBudgetView } from '../policies/policy-snapshot';
import { PrismaService } from '../prisma/prisma.service';
import { diagnoseRun, type DiagnosticStep } from '../run-insights/run-diagnostics';
import { maskFinding } from '../run-insights/run-insights.service';
import { maskSensitive } from '../tasks/mask';
import { TERMINAL_RUN_STATUSES } from '../tasks/run-status';
import { ComparisonService, type ComparisonRunView } from './comparison.service';
import { compareOutputs, deciderOf, handBacksOf, PROCEDURE_SEQS_FIELD, procedureSeqsOf, modesOf, type ModeRun } from './comparison-report';
import type { ComparisonReport, ComparisonReportSide, TaskModes } from './comparison-report.schemas';
import { emptyFacts, runModeFacts } from './run-mode-facts';

/** The most steps one side of the report reads (as the run findings read them). */
export const REPORT_MAX_STEPS = 2_000;
const SUMMARY_CHARS = 300;

const RUN_SELECT = {
  id: true,
  status: true,
  stopReason: true,
  startedAt: true,
  finishedAt: true,
  activeMs: true,
  activeSince: true,
  modelMs: true,
  modelCalls: true,
  inputTokens: true,
  cachedInputTokens: true,
  outputTokens: true,
  costUsd: true,
  costKnown: true,
  stepCount: true,
  escalations: true,
  policySnapshot: true,
  outputs: true,
  outputsSpec: true,
} as const;
type RunRow = Prisma.RunGetPayload<{ select: typeof RUN_SELECT }>;

@Injectable()
export class ComparisonReportService {
  private readonly log = new Logger(ComparisonReportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly comparisons: ComparisonService,
  ) {}

  private db(userId: string) {
    return this.prisma.forUser({ userId });
  }

  /** `GET /api/decision-model/comparisons/{id}/report`. */
  async report(userId: string, comparisonId: string, now = new Date()): Promise<ComparisonReport> {
    const comparison = await this.comparisons.get(userId, comparisonId);
    const ids = [comparison.first.runId, comparison.second.runId].filter((x): x is string => !!x);
    const runs = ids.length ? ((await this.db(userId).run.findMany({ where: { id: { in: ids }, userId }, select: RUN_SELECT })) as RunRow[]) : [];
    const byId = new Map(runs.map((r) => [r.id, r]));
    const present = ids.filter((id) => byId.has(id));
    const facts = await runModeFacts(this.db(userId), this.prisma, userId, present);
    const side = (arm: 'first' | 'second', view: ComparisonRunView) => this.side(userId, arm, view, view.runId ? (byId.get(view.runId) ?? null) : null, view.runId ? (facts.get(view.runId) ?? emptyFacts()) : emptyFacts(), now);
    const [first, second] = await Promise.all([side('first', comparison.first), side('second', comparison.second)]);
    const a = comparison.first.runId ? byId.get(comparison.first.runId) : undefined;
    const b = comparison.second.runId ? byId.get(comparison.second.runId) : undefined;
    const outputs = compareOutputs(a?.outputsSpec ?? b?.outputsSpec ?? null, a?.outputs ?? null, b?.outputs ?? null);
    return { comparison, outputs, first, second };
  }

  private async side(userId: string, arm: 'first' | 'second', view: ComparisonRunView, run: RunRow | null, f: ReturnType<typeof emptyFacts>, now: Date): Promise<ComparisonReportSide> {
    const base: ComparisonReportSide = {
      arm,
      mode: view.mode,
      runId: view.runId,
      exists: run !== null,
      status: run?.status ?? view.status,
      stopReason: run?.stopReason ?? null,
      startedAt: run?.startedAt?.toISOString() ?? null,
      finishedAt: run?.finishedAt?.toISOString() ?? null,
      workingMs: run?.activeMs ?? 0,
      modelMs: run?.modelMs ?? 0,
      wallMs: run?.startedAt && run.finishedAt ? Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()) : null,
      modelCalls: run?.modelCalls ?? 0,
      inputTokens: run?.inputTokens ?? 0,
      cachedInputTokens: run?.cachedInputTokens ?? 0,
      outputTokens: run?.outputTokens ?? 0,
      totalTokens: (run?.inputTokens ?? 0) + (run?.outputTokens ?? 0),
      costUsd: run ? Number(run.costUsd) : 0,
      costKnown: run?.costKnown ?? true,
      decisionModel: { ...f.usage, estimate: true },
      steps: run?.stepCount ?? 0,
      deciders: f.deciders,
      handBacks: [],
      stalls: f.stalls,
      escalations: run?.escalations ?? 0,
      questions: f.questions,
      takeovers: f.takeovers,
      findings: [],
      timeline: [],
      timelineTruncated: false,
    };
    if (!run) return base;
    // The run is the caller's (read through their scope above): its steps are read by run id, as the run page reads them.
    const [rows, decisions, replay] = await Promise.all([
      this.prisma.runStep.findMany({
        where: { runId: run.id },
        orderBy: { seq: 'asc' },
        take: REPORT_MAX_STEPS + 1,
        // Never `reasoning`: the model's own words are not facts.
        select: { seq: true, kind: true, action: true, args: true, ok: true, summary: true, phase: true, durationMs: true, createdAt: true },
      }),
      this.db(userId).dmDecision.findMany({ where: { runId: run.id, userId }, select: { round: true, seq: true, acted: true, handBack: true } }),
      this.prisma.$queryRaw<{ seqs: unknown }[]>(Prisma.sql`SELECT transcript->${PROCEDURE_SEQS_FIELD} AS seqs FROM runs WHERE id = ${run.id}::uuid AND user_id = ${userId}::uuid`),
    ]);
    const steps = rows.slice(0, REPORT_MAX_STEPS);
    const dm = new Set(decisions.filter((d) => d.acted).map((d) => d.seq));
    const procedure = procedureSeqsOf(replay[0]?.seqs);
    let findings: ComparisonReportSide['findings'] = [];
    try {
      const budget = snapshotBudgetView(run.policySnapshot as never, { ...run, costUsd: Number(run.costUsd) } as never, now.getTime());
      findings = diagnoseRun({ startedAt: run.startedAt, budget }, steps as DiagnosticStep[])
        .map(maskFinding)
        .map((x) => ({ code: x.code, severity: x.severity, title: x.title }));
    } catch (e) {
      this.log.warn(`run ${run.id}: the diagnosis failed: ${e instanceof Error ? e.name : 'error'}`);
    }
    return {
      ...base,
      handBacks: handBacksOf(decisions),
      findings,
      timeline: steps.map((s) => ({
        seq: s.seq,
        kind: s.kind,
        action: s.action,
        ok: s.ok,
        phase: s.phase,
        at: s.createdAt.toISOString(),
        durationMs: s.durationMs,
        decider: deciderOf(s, dm, procedure),
        summary: maskSensitive(s.summary.slice(0, SUMMARY_CHARS)).text,
      })),
      timelineTruncated: rows.length > REPORT_MAX_STEPS,
    };
  }

  /** `GET /api/tasks/{id}/decision-model/modes`: the task's newest finished runs (benchmark runs left out), each measure per mode. */
  async modes(userId: string, taskId: string, last: number): Promise<TaskModes> {
    const db = this.db(userId);
    const task = await db.task.findFirst({ where: { id: taskId, userId }, select: { id: true } });
    if (!task) throw new NotFoundException({ code: 'TASK_NOT_FOUND', message: 'Task not found' });
    const runs = await db.run.findMany({
      where: { taskId, userId, status: { in: [...TERMINAL_RUN_STATUSES] }, trigger: { not: 'benchmark' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: last,
      select: { id: true, status: true, activeMs: true, modelMs: true, modelCalls: true, inputTokens: true, outputTokens: true, costUsd: true, costKnown: true, stepCount: true, escalations: true },
    });
    const facts = await runModeFacts(db, this.prisma, userId, runs.map((r) => r.id));
    const rows: ModeRun[] = runs.map((r) => {
      const f = facts.get(r.id) ?? emptyFacts();
      return {
        // A run with no `dm_runs` row ran Standard: nothing is written while the decision model is off.
        mode: f.agentMode ?? 'standard',
        status: r.status,
        workingMs: r.activeMs,
        modelMs: r.modelMs,
        modelCalls: r.modelCalls,
        totalTokens: r.inputTokens + r.outputTokens,
        costUsd: Number(r.costUsd),
        costKnown: r.costKnown,
        decisionModelCostUsd: f.usage.estimatedCostUsd,
        steps: r.stepCount,
        stalls: f.stalls,
        escalations: r.escalations,
        questions: f.questions,
        takeovers: f.takeovers,
        deciders: f.deciders,
      };
    });
    return { taskId, last: runs.length, ...modesOf(rows) };
  }
}
