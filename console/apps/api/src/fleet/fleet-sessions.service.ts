// The fabric's browser sessions, for the owner (#1164): which are open, which a finished run left (stale), and ending one. A session
// holds its profile, so a stale one keeps every later run from restarting its browser (#1132). The sweep ends those every 10 minutes;
// this is the direct view and the direct fix. No goal, label text or owner id leaves here: a session is its ids, host, profile and times.
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { JobsService, enqueueHousekeepingJob } from '@marinoscar/platform-api/jobs';

import { FabricClient } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { LIVE_STATUSES, type RunStatus } from '../tasks/run-status';
import { orphanedSessions, runIdOfLabel, RUN_SESSION_SWEEP_JOB, type SweptSession } from '../tasks/run-session-sweep.job';
import { FleetService } from './fleet.service';

/** A session as `GET /api/fleet/sessions` returns it. */
export interface FleetSession {
  id: string;
  hostId: string;
  hostName: string | null;
  profile: string;
  status: string;
  createdAt: string | null;
  endedAt: string | null;
  /** The console run it belongs to, or null for a session the console did not open. */
  runId: string | null;
  /** That run's status when it is the caller's; null otherwise. */
  runStatus: string | null;
  /** `own`: the caller's run; `other`: not one of the caller's runs (another user's, or deleted); `none`: not the console's. */
  run: 'own' | 'other' | 'none';
  /** A finished run left it open (the sweep's rule): ending it is safe. */
  stale: boolean;
}

interface ListedSession extends SweptSession {
  host_id: string;
  profile?: string;
  ended_at?: string | null;
}

@Injectable()
export class FleetSessionsService {
  private readonly log = new Logger(FleetSessionsService.name);

  constructor(
    private readonly fabric: FabricClient,
    private readonly fleet: FleetService,
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  private async listed(): Promise<ListedSession[]> {
    try {
      return (await this.fabric.request<{ sessions?: ListedSession[] }>('GET', '/v1/sessions')).sessions ?? [];
    } catch (e) {
      this.fleet.rethrow(e);
    }
  }

  /** The sessions, open ones first (`all`: also the ended ones). The caller's runs are read for their status; nobody else's. */
  async list(userId: string, opts: { all?: boolean } = {}, now = Date.now()): Promise<FleetSession[]> {
    const sessions = (await this.listed()).filter((s) => opts.all || s.status !== 'ended');
    const names = new Map((await this.fleet.hosts().catch(() => [])).map((h) => [h.id, h.name]));
    const ids = [...new Set(sessions.map((s) => runIdOfLabel(s.label)).filter((id): id is string => id !== null))];
    const own = ids.length ? await this.prisma.forUser({ userId }).run.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, sessionId: true } }) : [];
    const mine = new Map(own.map((r) => [r.id, { status: r.status, sessionId: r.sessionId }]));
    // Stale, by the sweep's rule, for the caller's own runs only: nobody else's run is read (the sweep covers theirs).
    const stale = new Set(orphanedSessions(sessions.filter((s) => mine.has(runIdOfLabel(s.label) ?? '')), mine, now).map((s) => s.id));
    return sessions
      .map((s): FleetSession => {
        const runId = runIdOfLabel(s.label);
        const run = runId === null ? 'none' : mine.has(runId) ? 'own' : 'other';
        return {
          id: s.id,
          hostId: s.host_id,
          hostName: names.get(s.host_id) ?? null,
          profile: s.profile ?? 'default',
          status: s.status,
          createdAt: s.created_at ?? null,
          endedAt: s.ended_at ?? null,
          runId,
          runStatus: runId ? (mine.get(runId)?.status ?? null) : null,
          run,
          stale: stale.has(s.id),
        };
      })
      .sort((a, b) => Number(a.status === 'ended') - Number(b.status === 'ended') || (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  }

  /** Ends one session. The session of the caller's live run is refused unless `force` (Stop the run instead). */
  async end(userId: string, id: string, opts: { force?: boolean } = {}): Promise<void> {
    const s = (await this.listed()).find((x) => x.id === id);
    if (s && !opts.force) {
      const runId = runIdOfLabel(s.label);
      const run = runId ? await this.prisma.forUser({ userId }).run.findFirst({ where: { id: runId }, select: { status: true } }) : null;
      if (run && LIVE_STATUSES.includes(run.status as RunStatus)) {
        throw new ConflictException({ code: 'RUN_LIVE', message: `This session belongs to a run that is still ${run.status}: stop the run instead, or end the session anyway with force.` });
      }
    }
    try {
      await this.fabric.request('DELETE', `/v1/sessions/${encodeURIComponent(id)}`);
    } catch (e) {
      this.fleet.rethrow(e);
    }
    this.log.log(`session ${id} ended by its owner${opts.force ? ' (forced)' : ''}`);
  }

  /** Queues the sweep now (it runs every 10 minutes anyway). */
  async sweep(): Promise<{ queued: boolean }> {
    const job = await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.log, type: RUN_SESSION_SWEEP_JOB, what: 'browser session sweep' });
    return { queued: job !== null };
  }
}
