import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JobHandlerRegistry, JobsService, enqueueHousekeepingJob, type JobHandler } from '@marinoscar/platform-api/jobs';

import { FabricClient, FabricError } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { isTerminal, type RunStatus } from './run-status';

/** Permanent job type (never rename once jobs exist). */
export const RUN_SESSION_SWEEP_JOB = 'browser.sessions.sweep';

/** A session this young may belong to a run that has not written its id yet: only a finished or missing run ends it. */
export const SUPERSEDED_GRACE_MS = 10 * 60_000;
/** Below this age nothing is ended: the run that opened it may still be writing its row. */
export const MIN_AGE_MS = 60_000;

/** A fabric session as `GET /v1/sessions` lists it (the fields the sweep reads). */
export interface SweptSession {
  id: string;
  status: string;
  label?: string | null;
  created_at?: string;
}

/** The run a session's label names (`run <id>`, or `<actor>: run <id>` for an external session), or null for a session the console did not open. */
export function runIdOfLabel(label: string | null | undefined): string | null {
  const m = /(?:^|: )run ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(label ?? '');
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * The open sessions to end (#1132): a console run's session whose run is finished or gone, or, once older than the grace, no longer
 * the run's session (a resumed run that opened another). A session without a run label, or younger than a minute, is never ended.
 */
export function orphanedSessions(sessions: readonly SweptSession[], runs: ReadonlyMap<string, { status: string; sessionId: string | null }>, now: number): SweptSession[] {
  return sessions.filter((s) => {
    if (s.status === 'ended') return false;
    const runId = runIdOfLabel(s.label);
    if (!runId) return false;
    const created = s.created_at ? Date.parse(s.created_at) : Number.NaN;
    const age = Number.isNaN(created) ? 0 : now - created;
    if (age < MIN_AGE_MS) return false;
    const run = runs.get(runId);
    if (!run || isTerminal(run.status as RunStatus)) return true;
    return age >= SUPERSEDED_GRACE_MS && run.sessionId !== s.id;
  });
}

/** Ends the browser sessions that finished runs left open (#1132). The fabric never expires a session itself. */
@Injectable()
export class RunSessionSweep {
  private readonly log = new Logger(RunSessionSweep.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly fabric?: FabricClient,
  ) {}

  async sweep(now = Date.now()): Promise<{ open: number; ended: number }> {
    if (!this.fabric) return { open: 0, ended: 0 };
    const listed = await this.fabric.request<{ sessions?: SweptSession[] }>('GET', '/v1/sessions');
    const open = (listed.sessions ?? []).filter((s) => s.status !== 'ended');
    const ids = [...new Set(open.map((s) => runIdOfLabel(s.label)).filter((id): id is string => id !== null))];
    const rows = ids.length ? await this.prisma.run.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, sessionId: true } }) : [];
    const runs = new Map(rows.map((r) => [r.id, { status: r.status, sessionId: r.sessionId }]));
    let ended = 0;
    for (const s of orphanedSessions(open, runs, now)) {
      try {
        await this.fabric.request('DELETE', `/v1/sessions/${encodeURIComponent(s.id)}`);
        ended += 1;
      } catch (e) {
        if (e instanceof FabricError && (e.status === 404 || e.status === 409)) continue;
        this.log.warn(`session ${s.id}: could not end it: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { open: open.length, ended };
  }
}

/** `browser.sessions.sweep` (#1132): ends the open browser sessions of finished, missing or superseded runs. Server-only. */
@Injectable()
export class RunSessionSweepHandler implements JobHandler, OnModuleInit {
  readonly type = RUN_SESSION_SWEEP_JOB;
  readonly label = 'End browser sessions that finished runs left open';
  readonly profile = { maxRuntimeMs: 2 * 60_000, maxAttempts: 1 };
  private readonly log = new Logger(RunSessionSweepHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly sweeper: RunSessionSweep,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(): Promise<void> {
    const { open, ended } = await this.sweeper.sweep();
    if (ended) this.log.log(`browser sessions: ${ended} of ${open} open ended (their runs had finished)`);
  }
}

/** Every 10 minutes, with a fabric: enqueue the sweep (no work here; a sweep already queued is not queued twice). */
@Injectable()
export class RunSessionSweepTask {
  private readonly logger = new Logger(RunSessionSweepTask.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
    @Optional() private readonly fabric?: FabricClient,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handleCron(): Promise<void> {
    if (!this.fabric) return;
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: RUN_SESSION_SWEEP_JOB, what: 'browser session sweep' });
  }
}
