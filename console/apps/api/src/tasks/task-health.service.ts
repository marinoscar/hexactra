import { Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { RunEndHooks } from './run-end-hooks';
import { RunNotifier, isQuietRun } from './run-notifier';
import { HEALTH_HISTORY, healthCheckOn, healthTitle, healthVerdict, median, taskSite, type HealthProblem } from './task-health';
import type { TaskHealthItem, TaskHealthList } from './task-health.schemas';

const TERMINAL = ['succeeded', 'failed', 'cancelled'] as const;
type Terminal = (typeof TERMINAL)[number];

type HealthRow = {
  enabled: boolean | null;
  status: string | null;
  problem: string | null;
  reason: string | null;
  fix: string | null;
  lastRunId: string | null;
  checkedAt: Date | null;
  site: string | null;
  signedInAt: Date | null;
} | null;

/**
 * Health checks (E59.2, #1293): when a run of a task with the check on ends, its verdict is kept on the task (`task_health`) and, when
 * something broke, the owner is told once for that run (`tasks.health_check_failed`). A failure here is logged and never changes a run.
 */
@Injectable()
export class TaskHealthService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TaskHealthService.name);
  private unregister?: () => void;

  constructor(
    private readonly prisma: PrismaService,
    private readonly hooks: RunEndHooks,
    private readonly notifier: RunNotifier,
  ) {}

  onModuleInit(): void {
    this.unregister = this.hooks.register(async (userId, runId) => void (await this.onRunEnd(userId, runId)));
  }

  onModuleDestroy(): void {
    this.unregister?.();
  }

  /** Checks a run that ended. Returns the verdict's problem (or 'ok'), or null when the run is not a health check. */
  async onRunEnd(userId: string, runId: string): Promise<HealthProblem | 'ok' | null> {
    const run = await this.prisma.run.findFirst({
      where: { id: runId, userId },
      select: { id: true, taskId: true, status: true, trigger: true, stopReason: true, error: true, goal: true, conversationId: true, createdAt: true, startedAt: true, finishedAt: true },
    });
    if (!run?.taskId || isQuietRun(run) || !(TERMINAL as readonly string[]).includes(run.status)) return null;
    const task = await this.prisma.task.findFirst({ where: { id: run.taskId, userId }, select: { id: true, name: true, goal: true, allowedDomains: true, health: true } });
    if (!task || !healthCheckOn(task, task.health?.enabled)) return null;

    const [asks, savedLogin, failed, firstPage, earlier] = await Promise.all([
      this.prisma.question.findMany({ where: { runId: run.id, ownerUserId: userId }, select: { kind: true, source: true }, orderBy: { createdAt: 'asc' }, take: 50 }),
      this.prisma.runStep.count({ where: { runId: run.id, action: 'sign_in_with_saved_login' } }),
      this.prisma.runStep.findMany({ where: { runId: run.id, ok: false, kind: 'action' }, select: { summary: true }, orderBy: { seq: 'desc' }, take: 10 }),
      this.prisma.runStep.findFirst({ where: { runId: run.id, action: 'navigate' }, select: { args: true }, orderBy: { seq: 'asc' } }),
      this.prisma.run.findMany({
        where: { taskId: task.id, userId, status: 'succeeded', id: { not: run.id }, startedAt: { not: null }, finishedAt: { not: null } },
        select: { startedAt: true, finishedAt: true },
        orderBy: { createdAt: 'desc' },
        take: HEALTH_HISTORY,
      }),
    ]);
    const durations = earlier.map((r) => r.finishedAt!.getTime() - r.startedAt!.getTime()).filter((d) => d >= 0);
    const url = (firstPage?.args as { url?: unknown } | null)?.url;
    const site = taskSite(task, typeof url === 'string' ? url : null) ?? task.health?.site ?? null;
    const end = run.finishedAt ?? new Date();
    const verdict = healthVerdict({
      status: run.status as Terminal,
      stopReason: run.stopReason,
      error: run.error ? run.error.split('\n')[0]! : null,
      failedSummaries: failed.map((s) => s.summary),
      durationMs: run.startedAt ? end.getTime() - run.startedAt.getTime() : null,
      medianMs: median(durations),
      history: durations.length,
      asks,
      savedLoginTried: savedLogin > 0,
      site,
    });
    if (!verdict) return null;

    const data = {
      status: verdict.ok ? 'ok' : 'failed',
      problem: verdict.ok ? null : verdict.problem,
      reason: verdict.ok ? null : verdict.reason.slice(0, 300),
      fix: verdict.ok ? null : verdict.fix.slice(0, 300),
      lastRunId: run.id,
      checkedAt: end,
      site,
      ...(run.status === 'succeeded' ? { signedInAt: end } : {}),
    };
    // One notification per run: the row's `notified_run_id` is claimed with a compare-and-set before the notification is sent.
    await this.prisma.taskHealth.upsert({ where: { taskId: task.id }, create: { taskId: task.id, ...data }, update: data });
    if (verdict.ok) return 'ok';
    const claimed = await this.prisma.taskHealth.updateMany({ where: { taskId: task.id, OR: [{ notifiedRunId: null }, { notifiedRunId: { not: run.id } }] }, data: { notifiedRunId: run.id } });
    if (claimed.count === 1) {
      await this.notifier.healthCheckFailed(userId, run, { taskId: task.id, taskName: task.name, title: healthTitle(task.name), problem: verdict.problem, reason: verdict.reason, fix: verdict.fix, site });
      this.log.log(`task ${task.id}: health check failed (${verdict.problem}) on run ${run.id}`);
    }
    return verdict.problem;
  }

  /** Every task of the user with its switch and last verdict, and per site "signed in as of". */
  async list(userId: string): Promise<TaskHealthList> {
    const tasks = await this.prisma.task.findMany({ where: { userId }, select: { id: true, name: true, goal: true, allowedDomains: true, health: true }, orderBy: { name: 'asc' } });
    const items = tasks.map((t) => this.item(t, t.health));
    const sites = new Map<string, { site: string; signedInAt: string | null; status: 'ok' | 'failed' | null; checkedAt: string }>();
    for (const i of items) {
      if (!i.on || !i.site) continue;
      const s = sites.get(i.site) ?? { site: i.site, signedInAt: null, status: null, checkedAt: '' };
      if (i.signedInAt && (!s.signedInAt || i.signedInAt > s.signedInAt)) s.signedInAt = i.signedInAt;
      if (i.checkedAt && i.checkedAt > s.checkedAt) {
        s.checkedAt = i.checkedAt;
        s.status = i.status;
      }
      sites.set(i.site, s);
    }
    return { items, sites: [...sites.values()].sort((a, b) => a.site.localeCompare(b.site)).map(({ checkedAt: _c, ...s }) => s) };
  }

  /** Sets a task's switch (`null`: back to the default rule). 404 `TASK_NOT_FOUND` unless the task is the user's. */
  async set(userId: string, taskId: string, enabled: boolean | null): Promise<TaskHealthItem> {
    const task = await this.prisma.task.findFirst({ where: { id: taskId, userId }, select: { id: true, name: true, goal: true, allowedDomains: true } });
    if (!task) throw new NotFoundException({ code: 'TASK_NOT_FOUND', message: 'Task not found' });
    const row = await this.prisma.taskHealth.upsert({ where: { taskId }, create: { taskId, enabled, site: taskSite(task) }, update: { enabled } });
    return this.item(task, row);
  }

  private item(t: { id: string; name: string; goal: string; allowedDomains: string[] }, h: HealthRow): TaskHealthItem {
    const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
    return {
      taskId: t.id,
      taskName: t.name,
      on: healthCheckOn(t, h?.enabled),
      source: typeof h?.enabled === 'boolean' ? 'owner' : 'default',
      site: h?.site ?? taskSite(t),
      status: h?.status === 'ok' || h?.status === 'failed' ? h.status : null,
      problem: (h?.problem as HealthProblem | null | undefined) ?? null,
      reason: h?.reason ?? null,
      fix: h?.fix ?? null,
      lastRunId: h?.lastRunId ?? null,
      checkedAt: iso(h?.checkedAt),
      signedInAt: iso(h?.signedInAt),
    };
  }
}
