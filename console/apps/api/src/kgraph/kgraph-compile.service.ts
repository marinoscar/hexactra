// E46.7 (#781): compiles one run's trace into a `candidate` procedure version. Runs only in the `kgraph.compile` queue job, never in a
// request or a run. Only a clean success compiles: the run `succeeded`, its declared outputs are complete, and no step is left `unknown`.
// The tool catalogue is what the server recorded about each call (name, family, commits), never anything the model or a page said.
import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { classifyRepair, compileTrace, diffVersions, mergeBranches, sameSteps, type ProcedureVersion, type Tool, type TraceBinding, type TraceEvent } from '@marinoscar/hexactra-kgraph';

import { PrismaService } from '../prisma/prisma.service';
import { consoleIsSensitive } from '../runner/host/kgraph/observer-port';
import { readOutputs } from '../tasks/task-outputs.schemas';
import { readParameters } from '../tasks/task-params.schemas';
import { PrismaProcedureStore } from './prisma-procedure-store';
import { changeSignature, KgraphReviewsService } from './reviews.service';

export type CompileOutcome =
  | 'compiled'
  | 'superseded'
  | 'matched'
  | 'branched'
  | 'repaired_structural'
  | 'repaired_sensitive'
  | 'repair_suppressed'
  | 'rejected'
  | 'empty'
  | 'skipped_not_clean'
  | 'skipped_has_version'
  | 'skipped_done'
  | 'skipped_no_trace';

/** The `kg_nodes` type that records what the compile did with one run (#1282): key = run id; props = `CompileRecord`. */
export const COMPILE_OUTCOME_NODE = 'CompileOutcome';

/** What the compile did with one run, for the run's Knowledge Graph panel. Codes, numbers and fixed words only: never a value. */
export interface CompileRecord {
  outcome: CompileOutcome | 'error';
  versionId: string | null;
  versionNumber: number | null;
  /**
   * The version a cleaner run replaced (`superseded`), or the existing version that kept this run from being learned. For `matched`
   * (E59.8): the candidate this run did the same steps as (`versionId` and `versionNumber` name it too).
   */
  otherVersionNumber: number | null;
  /** Validation rule ids of a rejected compile. */
  rules?: string[];
}

/** How a run's tool steps compare (#1282): counted from the server's run steps, never from the model's words. */
interface RunShape {
  actions: number;
  handoffs: number;
}

@Injectable()
export class KgraphCompileService {
  private readonly log = new Logger(KgraphCompileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PrismaProcedureStore,
    private readonly reviews: KgraphReviewsService,
  ) {}

  /**
   * Compiles the run and records what it did (a `CompileOutcome` node keyed by the run) so the run's panel and `GET /api/kgraph/runs/{id}`
   * can say "Learned as version N" or why not (#1282). The record is best effort: it never changes the compile's result.
   */
  async compileRun(userId: string, runId: string): Promise<CompileOutcome> {
    let record: CompileRecord;
    try {
      record = await this.compileInner(userId, runId);
    } catch (err) {
      await this.record(userId, runId, { outcome: 'error', versionId: null, versionNumber: null, otherVersionNumber: null });
      throw err;
    }
    if (record.outcome !== 'skipped_done') await this.record(userId, runId, record);
    return record.outcome as CompileOutcome;
  }

  private async record(userId: string, runId: string, r: CompileRecord): Promise<void> {
    try {
      const db = this.prisma.forUser({ userId });
      // Only the owner's own run gets a record (another user's call reads no run and records nothing).
      if (!(await db.run.findFirst({ where: { id: runId, userId }, select: { id: true } }))) return;
      const props = r as unknown as Prisma.InputJsonValue;
      await db.kgNode.upsert({ where: { userId_type_key: { userId, type: COMPILE_OUTCOME_NODE, key: runId } }, create: { id: `kgc-${randomUUID()}`, userId, type: COMPILE_OUTCOME_NODE, key: runId, label: r.outcome, props }, update: { label: r.outcome, props } });
    } catch (err) {
      this.log.warn(`run ${runId}: compile outcome not recorded: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  /** Action steps and handoffs of a run, from its server-recorded steps. Null when the run is gone. */
  private async shapeOf(userId: string, runId: string | null): Promise<RunShape | null> {
    if (!runId) return null;
    const db = this.prisma.forUser({ userId });
    if (!(await db.run.findFirst({ where: { id: runId, userId }, select: { id: true } }))) return null;
    const [actions, handoffs] = await Promise.all([this.prisma.runStep.count({ where: { runId, kind: 'action' } }), this.prisma.runStep.count({ where: { runId, kind: 'handoff' } })]);
    return { actions, handoffs };
  }

  /**
   * A newer clean run replaces an unverified candidate (#1282) when it needed no handoff and took fewer action steps than the run the
   * candidate was compiled from (or that run is gone). Otherwise a task would stay stuck on its first, messy run.
   */
  private async cleaner(userId: string, runId: string, base: ProcedureVersion): Promise<boolean> {
    const now = await this.shapeOf(userId, runId);
    if (!now || now.handoffs > 0) return false;
    const before = await this.shapeOf(userId, base.sourceRun);
    return !before || now.actions < before.actions;
  }

  private async compileInner(userId: string, runId: string): Promise<CompileRecord> {
    const r = (outcome: CompileOutcome, v: { id: string; number: number } | null = null, other: number | null = null, rules?: string[]): CompileRecord => ({ outcome, versionId: v?.id ?? null, versionNumber: v?.number ?? null, otherVersionNumber: other, ...(rules ? { rules } : {}) });
    const db = this.prisma.forUser({ userId });
    const run = await db.run.findFirst({ where: { id: runId, userId }, select: { id: true, status: true, taskId: true, outputsComplete: true, task: { select: { id: true, name: true, parameters: true, outputs: true } } } });
    if (!run?.task || run.status !== 'succeeded') return r('skipped_not_clean');
    const declared = readOutputs(run.task.outputs);
    if (declared.length > 0 && run.outputsComplete !== true) return r('skipped_not_clean');
    // The run is the owner's (read above through forUser); its steps are read by run id.
    if ((await this.prisma.runStep.count({ where: { runId, phase: 'unknown' } })) > 0) return r('skipped_not_clean');
    // Idempotent per run.
    if ((await db.kgProcedureVersion.count({ where: { userId, sourceRunId: runId } })) > 0) return r('skipped_done');
    if ((await db.kgNode.count({ where: { userId, type: 'CompileRejection', key: runId } })) > 0) return r('skipped_done');

    const existing = await this.store.findProcedureForTask(userId, run.task.id);
    const versions = existing ? await this.store.listVersions(userId, existing.id) : [];
    // A repair (E46.17): the run replayed a version, handed over, and the agent finished it. Its trace becomes a proposed new version.
    const kg = await db.kgRun.findFirst({ where: { runId, userId, outcome: { in: ['fell_back', 'outcome_failed'] } }, select: { procedureVersionId: true } });
    const repairOf: ProcedureVersion | null = (kg?.procedureVersionId && versions.find((v) => v.id === kg.procedureVersionId && (v.state === 'active' || v.state === 'verified'))) || null;
    // A second successful run that diverges from an unverified initial candidate (E46.18): the two may merge into one version with a branch.
    const branchBase = !repairOf ? versions.find((v) => v.state === 'candidate' && v.changeClass !== 'sensitive' && v.sourceRun !== runId) : undefined;
    const blocking = versions.find((v) => v.state === 'candidate' || v.state === 'verified' || v.state === 'active');
    if (!repairOf && !branchBase && blocking) return r('skipped_has_version', null, blocking.number);

    const rows = await db.kgTrace.findMany({ where: { runId, userId }, orderBy: { seq: 'asc' } });
    if (rows.length === 0) return r('skipped_no_trace');
    const trace: TraceEvent[] = rows.map((r) => ({ seq: r.seq, tool: r.tool, family: r.family, commits: r.commits, ok: r.ok, outcome: r.outcome as TraceEvent['outcome'], bindings: (r.bindings ?? {}) as Record<string, TraceBinding>, post: (r.post ?? {}) as TraceEvent['post'] }));
    const tools = new Map<string, Tool>();
    for (const r of rows) tools.set(r.tool, { name: r.tool, family: r.family, commits: (tools.get(r.tool)?.commits ?? false) || r.commits });

    const now = new Date().toISOString();
    const procedure = existing ?? { id: `kgp-${randomUUID()}`, owner: userId, task: run.task.id, name: run.task.name.slice(0, 200), activeVersion: null, createdAt: now, updatedAt: now };
    const result = compileTrace({
      procedure: procedure.id,
      version: `kgv-${randomUUID()}`,
      number: (versions[0]?.number ?? 0) + 1,
      createdAt: now,
      sourceRun: runId,
      parent: repairOf?.id ?? null,
      trace,
      tools: [...tools.values()],
      parameters: readParameters(run.task.parameters).map((p) => ({ key: p.key, name: p.label ?? p.key, sensitive: p.sensitive === true })),
      outputs: declared.map((o) => ({ name: (o as { key?: string }).key ?? o.label })),
      isSensitive: consoleIsSensitive,
    });
    if (result.status === 'candidate' && branchBase && sameSteps(branchBase, result.version)) {
      // The run did the same steps as the candidate (E59.8, #1299): nothing new to learn, and one more clean run behind the candidate. The
      // auto-reuse rule counts these records.
      return r('matched', branchBase, branchBase.number);
    }
    if (result.status === 'candidate' && branchBase) {
      // A cleaner run (#1282): shorter, no handoff. It becomes the candidate and the messier one retires. Before this, a second run that
      // could not be merged as a branch (both runs start on the same page, so no observable guard tells them apart) was dropped as
      // `skipped_has_version`, and the task stayed on its first run's procedure for good.
      if (await this.cleaner(userId, runId, branchBase)) {
        const version = { ...result.version, parent: branchBase.id };
        await this.store.putVersion(userId, version);
        for (const v of versions) if (v.state === 'candidate' && v.changeClass !== 'sensitive') await this.store.setVersionState(userId, v.id, 'candidate', 'retired');
        this.log.log(`run ${runId}: a cleaner run: candidate ${version.id} replaces ${branchBase.id}`);
        return r('superseded', version, branchBase.number);
      }
      const merged = mergeBranches(branchBase, result.version, { id: result.version.id, number: result.version.number, createdAt: now, sourceRun: runId });
      if (!merged) return r('skipped_has_version', null, branchBase.number);
      await this.store.putVersion(userId, merged);
      await this.store.setVersionState(userId, branchBase.id, 'candidate', 'retired');
      this.log.log(`run ${runId}: merged a branch into ${merged.id}`);
      return r('branched', merged, branchBase.number);
    }
    if (result.status === 'candidate' && repairOf) {
      const classification = classifyRepair(repairOf, result.version, diffVersions(repairOf, result.version), [...tools.values()]);
      if (classification.changeClass === 'sensitive' && (await this.reviews.recentlyDeclined(userId, changeSignature(procedure.id, classification)))) return r('repair_suppressed', null, repairOf.number);
      const version = { ...result.version, changeClass: classification.changeClass };
      await this.store.putVersion(userId, version);
      if (classification.changeClass === 'sensitive') {
        await this.reviews.open(userId, version.id, procedure.id, classification);
        this.log.log(`run ${runId}: sensitive repair ${version.id} waits for the owner (${classification.reasons.length} change(s))`);
        return r('repaired_sensitive', version, repairOf.number);
      }
      this.log.log(`run ${runId}: structural repair ${version.id}: its next clean replay verifies it`);
      return r('repaired_structural', version, repairOf.number);
    }
    if (result.status === 'candidate') {
      if (!existing) await this.store.putProcedure(procedure);
      await this.store.putVersion(userId, result.version);
      this.log.log(`run ${runId}: compiled candidate ${result.version.id} (${result.version.steps.length} steps, ${result.notCompilable} left to the agent)`);
      return r('compiled', result.version);
    }
    if (result.status === 'rejected') {
      // Stored, not run: the reasons (rule, step, message: names and ids, never a value) for the Knowledge Graph pages.
      await db.kgNode.create({ data: { id: `kgr-${randomUUID()}`, userId, type: 'CompileRejection', key: runId, label: 'compile rejected', props: { taskId: run.task.id, violations: result.violations } as unknown as Prisma.InputJsonValue } });
      this.log.warn(`run ${runId}: compile rejected (${result.violations.length} violation(s))`);
      return r('rejected', null, null, [...new Set(result.violations.map((v) => v.rule))].slice(0, 10));
    }
    return r('empty');
  }
}
