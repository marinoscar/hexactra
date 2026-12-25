import { ConflictException, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JobHandlerRegistry, JobsService, enqueueHousekeepingJob, type JobHandler } from '@marinoscar/platform-api/jobs';
import type { Prisma } from '@prisma/client';

import { FabricClient, FabricError } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { TasksService } from './tasks.service';

/** Permanent job type (never rename once jobs exist). */
export const EXTERNAL_IDLE_SWEEP_JOB = 'browser.runs.external_idle_sweep';

/** A run an outside assistant drives ends after this long without activity (#1636, the owner's decision). Not a setting. */
export const EXTERNAL_IDLE_MINUTES = 60;
export const EXTERNAL_IDLE_ERROR = `No activity: the assistant made no call for ${EXTERNAL_IDLE_MINUTES} minutes`;

/**
 * The external runs with no activity since the cutoff. Activity is the start, a recorded step (every action is one, a refused one
 * too), the return to `running`, and the end of a question to the owner. `expiresAt > cutoff` covers both a question the owner
 * can still answer and one that expired within the hour, so the wait for the owner is never counted.
 */
export function idleExternalRuns(now: Date): Prisma.RunWhereInput {
  const cutoff = new Date(now.getTime() - EXTERNAL_IDLE_MINUTES * 60_000);
  return {
    trigger: 'external',
    status: { in: ['running', 'waiting_human'] },
    createdAt: { lte: cutoff },
    AND: [
      { OR: [{ activeSince: null }, { activeSince: { lte: cutoff } }] },
      // A handoff the question broker could not mirror has no question row.
      { OR: [{ status: 'running' }, { handoffExpiresAt: null }, { handoffExpiresAt: { lte: cutoff } }, { questions: { some: { status: 'answered' } } }] },
    ],
    steps: { none: { createdAt: { gt: cutoff } } },
    questions: { none: { blocking: true, OR: [{ status: { in: ['pending', 'expired'] }, expiresAt: { gt: cutoff } }, { answeredAt: { gt: cutoff } }] } },
  };
}

/** Ends the runs whose outside assistant went quiet (#1636): no worker holds them, so nothing else would. */
@Injectable()
export class ExternalIdleSweep {
  private readonly log = new Logger(ExternalIdleSweep.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tasks: TasksService,
    @Optional() private readonly fabric?: FabricClient,
  ) {}

  async anyDue(now = new Date()): Promise<boolean> {
    return (await this.prisma.run.findFirst({ where: idleExternalRuns(now), select: { id: true } })) !== null;
  }

  async sweep(now = new Date()): Promise<number> {
    const rows = await this.prisma.run.findMany({ where: idleExternalRuns(now), select: { id: true, userId: true, sessionId: true }, orderBy: { createdAt: 'asc' }, take: 200 });
    let ended = 0;
    for (const r of rows) {
      try {
        if (await this.ownerControls(r.sessionId)) continue;
        // The assistant may have come back while the fabric was asked.
        if (!(await this.prisma.run.findFirst({ where: { ...idleExternalRuns(now), id: r.id }, select: { id: true } }))) continue;
        await this.tasks.transition(r.userId, r.id, 'cancelled', { error: EXTERNAL_IDLE_ERROR, stopReason: 'cancelled' });
        ended += 1;
      } catch (e) {
        // Closed or stopped in the meantime.
        if (e instanceof ConflictException) continue;
        // The fabric cannot say who controls the machine: the next pass asks again.
        this.log.warn(`run ${r.id}: the idle sweep left it: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return ended;
  }

  /** Whether a person controls the machine the session is on. A session or a lease the fabric does not know is a no. */
  private async ownerControls(sessionId: string | null): Promise<boolean> {
    if (!this.fabric || !sessionId) return false;
    try {
      const s = await this.fabric.request<{ host_id?: string }>('GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);
      if (!s.host_id) return false;
      await this.fabric.request('GET', `/v1/hosts/${encodeURIComponent(s.host_id)}/takeover`);
      return true;
    } catch (e) {
      if (e instanceof FabricError && e.status === 404) return false;
      throw e;
    }
  }
}

/** `browser.runs.external_idle_sweep` (#1636): ends the runs whose outside assistant went quiet. Server-only. */
@Injectable()
export class ExternalIdleSweepHandler implements JobHandler, OnModuleInit {
  readonly type = EXTERNAL_IDLE_SWEEP_JOB;
  readonly label = 'End runs whose outside assistant went quiet';
  readonly profile = { maxRuntimeMs: 5 * 60_000, maxAttempts: 1 };
  private readonly log = new Logger(ExternalIdleSweepHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly sweeper: ExternalIdleSweep,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(): Promise<void> {
    const ended = await this.sweeper.sweep();
    if (ended) this.log.log(`external runs: ${ended} ended after ${EXTERNAL_IDLE_MINUTES} minutes without activity`);
  }
}

/** Every 5 minutes: if such a run is due, enqueue the sweep (no work here). */
@Injectable()
export class ExternalIdleSweepTask {
  private readonly logger = new Logger(ExternalIdleSweepTask.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
    private readonly sweeper: ExternalIdleSweep,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleCron(): Promise<void> {
    if (!(await this.sweeper.anyDue())) return;
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: EXTERNAL_IDLE_SWEEP_JOB, what: 'idle external run sweep' });
  }
}
