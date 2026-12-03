import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { JobHandlerRegistry, JobsService, registerJobReason, type Job, type JobHandler } from '@marinoscar/platform-api/jobs';
import { z } from 'zod';

import { randomUUID } from 'node:crypto';

import { checkOutcome } from '@marinoscar/hexactra-kgraph';

import { PrismaService } from '../prisma/prisma.service';
import { readStoredOutputs } from '../tasks/task-outputs.schemas';
import { KgraphAutoReuseService } from './auto-reuse.service';
import { KgraphCompileService } from './kgraph-compile.service';
import { declaredOutputs, readShapes } from './output-shapes';
import { KgraphSignInRoutines } from './sign-in-routines.service';
import { PrismaProcedureStore } from './prisma-procedure-store';
import { KgraphSiteFactsService } from './site-facts.service';
import { KGRAPH_SITE_FACTS_JOB, KGRAPH_SITE_FACTS_REASON } from './site-facts.job';

/** The job type that compiles a run's trace (E46.7). Permanent once jobs of this type exist: never rename it. */
export const KGRAPH_COMPILE_JOB = 'kgraph.compile';
export const KGRAPH_COMPILE_REASON = { id: 'kgraph_compile', label: 'Knowledge Graph: compile a run into a procedure' } as const;
registerJobReason(KGRAPH_COMPILE_REASON);

const payloadSchema = z.object({ userId: z.uuid(), runId: z.uuid() });

/** `kgraph.compile`: one succeeded learn- or reuse-mode run's trace → a candidate procedure version. Idempotent per run. */
@Injectable()
export class KgraphCompileHandler implements JobHandler, OnModuleInit {
  readonly type = KGRAPH_COMPILE_JOB;
  readonly label = 'Compile a Knowledge Graph procedure';
  readonly profile = { maxRuntimeMs: 2 * 60_000, maxAttempts: 3 };
  private readonly log = new Logger(KgraphCompileHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly compiler: KgraphCompileService,
    @Optional() private readonly siteFacts?: KgraphSiteFactsService,
    @Optional() private readonly autoReuse?: KgraphAutoReuseService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    const p = payloadSchema.parse(job.payload);
    const outcome = await this.compiler.compileRun(p.userId, p.runId);
    this.log.log(`job ${job.id}: run ${p.runId}: ${outcome}`);
    // E59.8: after clean learning a safe procedure switches its task to reuse (or is suggested to the owner). Never throws.
    if (this.autoReuse) {
      const auto = await this.autoReuse.afterCompile(p.userId, p.runId);
      if (auto === 'switched' || auto === 'suggested') this.log.log(`job ${job.id}: run ${p.runId}: auto-reuse ${auto}`);
    }
    // Site fact proposals (E46.31) from the same learn- or reuse-mode run, whatever the compile did. Idempotent (one fact per identity) and
    // best effort: it never fails the job. Every proposal waits for the owner in Reviews.
    if (this.siteFacts) {
      const facts = await this.siteFacts.deriveForRun(p.userId, p.runId);
      if (facts.proposed > 0) this.log.log(`job ${job.id}: run ${p.runId}: ${facts.proposed} site fact proposal(s)`);
    }
  }
}

/**
 * What the runner calls when a run finished (E46.7). With the feature off the run has no trace rows and no `kg_runs` row, and nothing is
 * enqueued. A learn or reuse run that succeeded is compiled (and its site facts derived); an everyday run's site facts are derived by the
 * `kgraph.site_facts` job (E46.36). A failure is logged and never changes the run.
 */
@Injectable()
export class KgraphAfterRun {
  private readonly log = new Logger(KgraphAfterRun.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PrismaProcedureStore,
    @Optional() private readonly jobs?: JobsService,
    @Optional() private readonly signInRoutines?: KgraphSignInRoutines,
  ) {}

  async finished(userId: string, runId: string, to: 'succeeded' | 'failed' | 'cancelled'): Promise<void> {
    await this.compareAudit(userId, runId, to);
    // E59.1: a clean signed-in run teaches its site's sign-in routine (off with the Knowledge Graph off for the run; never fails it).
    await this.signInRoutines?.afterRun(userId, runId, to);
    try {
      if (!this.jobs) return;
      if (to === 'succeeded' && (await this.prisma.forUser({ userId }).kgTrace.count({ where: { runId, userId } })) > 0) {
        await this.jobs.enqueue({ type: KGRAPH_COMPILE_JOB, reason: KGRAPH_COMPILE_REASON.id, subjectType: 'run', subjectId: runId, orgId: null, payload: { userId, runId } });
        return;
      }
      // An everyday run (E46.36): its site facts are derived by their own job (never a compile). Its surface rows are removed by it too, so
      // the job is queued whatever the run's outcome; it derives only from a succeeded run.
      const kg = await this.prisma.forUser({ userId }).kgRun.findFirst({ where: { runId, userId }, select: { mode: true } });
      if (kg?.mode === 'everyday') await this.jobs.enqueue({ type: KGRAPH_SITE_FACTS_JOB, reason: KGRAPH_SITE_FACTS_REASON.id, subjectType: 'run', subjectId: runId, orgId: null, payload: { userId, runId } });
    } catch (err) {
      this.log.warn(`run ${runId}: kgraph after-run failed: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  /**
   * An audit run (E46.11) finished: its outputs' shapes are compared with what the procedure's verified runs produced. A disagreement on an
   * output records a failure on the version and a notice for the Knowledge Graph page. Never changes the run.
   */
  private async compareAudit(userId: string, runId: string, to: string): Promise<void> {
    try {
      if (to !== 'succeeded') return;
      const kg = await this.prisma.forUser({ userId }).kgRun.findFirst({ where: { runId, userId, aiOnly: true } });
      if (!kg?.procedureVersionId) return;
      const run = await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId, userId }, select: { outputs: true, outputsSpec: true } });
      const declared = declaredOutputs(run?.outputsSpec);
      if (!run || declared.length === 0) return;
      const stored = readStoredOutputs(run.outputs);
      const values = Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v.value]));
      const verdict = checkOutcome(declared, values, await readShapes(this.prisma, userId, kg.procedureVersionId));
      if (verdict.ok) return;
      await this.store.recordEvidence(userId, kg.procedureVersionId, null, 'failure', new Date().toISOString());
      await this.prisma.forUser({ userId }).kgNode.create({ data: { id: `kgn-${randomUUID()}`, userId, type: 'Notice', key: `audit:${runId}`, label: 'the AI-only run and the saved procedure disagree', props: { kind: 'audit_disagreement', runId, versionId: kg.procedureVersionId, problems: verdict.problems } } });
    } catch (err) {
      this.log.warn(`run ${runId}: kgraph audit comparison failed: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
}
