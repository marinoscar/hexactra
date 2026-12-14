// Paired comparisons (E62.12, #1407): Compare now runs a task twice, back to back, once in each agent mode. Decision record
// `console/docs/decisions/decision-model.md` ("Comparing the modes"); threat model `console/docs/security-decision-model.md` ("Paired
// comparison acts twice"). Alternate comparisons are decided at a run's start (`RunAgentModeService.forRunStart`); this service only reads
// them for the views.
import { randomUUID } from 'node:crypto';

import { ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import type { DmComparison, Prisma } from '@prisma/client';

import { ConnectedAppsService } from '../connected-apps/connected-apps.service';
import { RequestClientService, clientColumns } from '../connected-apps/request-client';
import { FabricClient } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { TaskRunStarter, type StartActor } from '../questions/task-run-starter';
import { RunEndHooks } from '../tasks/run-end-hooks';
import { TERMINAL_RUN_STATUSES } from '../tasks/run-status';
import { readRunInputs } from '../tasks/task-params.schemas';
import { TasksService } from '../tasks/tasks.service';
import { armMode, comparisonArmOf, LIVE_PAIRED_STATUSES, nextPairedOrder, type ComparisonArm, type ComparisonKind, type ComparisonStopReason, type ConcreteMode } from './comparisons';
import { RunAgentModeService } from './run-agent-mode.service';

/** How long a claimed second run may take to appear before the claim is read as failed (a crash between the claim and the create). */
export const SECOND_CLAIM_GRACE_MS = 2 * 60_000;

/** One run of a comparison, as the views show it: its id (fixed when the comparison was created), its planned mode and its status. */
export interface ComparisonRunView {
  runId: string | null;
  mode: ConcreteMode;
  /** The run's status; null while it does not exist yet (the second run of a pair, queued until the first ends). */
  status: string | null;
}

export interface ComparisonView {
  id: string;
  taskId: string;
  kind: ComparisonKind;
  order: 'standard_first' | 'decision_model_first';
  status: string;
  stopReason: string | null;
  first: ComparisonRunView;
  second: ComparisonRunView;
  createdAt: string;
  updatedAt: string;
}

type Db = ReturnType<PrismaService['forUser']>;
const TERMINAL = TERMINAL_RUN_STATUSES as readonly string[];

/**
 * Compare now (paired): two runs of the same task, the second queued until the first ended, never at the same time; the same values, node
 * and profile; the order alternating between comparisons. Refused unless the owner set the task's Safe to run twice. Both runs are ordinary
 * runs started by `TaskRunStarter.start` (their own run page, trace, findings and audit). Their ids are chosen when the comparison is
 * created, so the second run is known as the second before it exists (every commit-class step in it asks the owner, with no saved
 * approval: `RunAgentModeService.asksEveryCommit`), and it can never be created twice (its id is its primary key). Stop on either run, or
 * on the pair, stops the pair: a stopped first run means the second never starts. A comparison error never changes a run.
 */
@Injectable()
export class ComparisonService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ComparisonService.name);
  private unregister?: () => void;

  constructor(
    private readonly prisma: PrismaService,
    private readonly starter: TaskRunStarter,
    private readonly tasks: TasksService,
    private readonly hooks: RunEndHooks,
    private readonly modes: RunAgentModeService,
    private readonly clients: RequestClientService,
    private readonly apps: ConnectedAppsService,
    @Optional() private readonly fabric?: FabricClient,
  ) {}

  onModuleInit(): void {
    this.unregister = this.hooks.register((userId, runId) => this.onRunEnd(userId, runId));
  }

  onModuleDestroy(): void {
    this.unregister?.();
  }

  private db(userId: string): Db {
    return this.prisma.forUser({ userId });
  }

  /**
   * Compare now. Checked before anything is written: the task is the caller's (404), its Safe to run twice is on (409
   * `COMPARE_NOT_SAFE`), the decision model is on for the caller (400 `AGENT_MODE_UNAVAILABLE`), the values are valid (400) and the AI app
   * behind the request may start a run. Then, under a lock on the task, no other paired comparison of it is live (409 `COMPARISON_LIVE`)
   * and the comparison is created; the first run starts now.
   */
  async compare(user: StartActor, taskId: string, body: { inputs?: Record<string, string | number> | null }, req: object): Promise<ComparisonView> {
    const userId = user.id;
    const task = await this.tasks.getTask(userId, taskId);
    const settings = await this.db(userId).dmTaskSettings.findFirst({ where: { taskId }, select: { safeToRunTwice: true } });
    if (!settings?.safeToRunTwice) throw new ConflictException({ code: 'COMPARE_NOT_SAFE', message: 'Turn on "Safe to run twice" for this task first: Compare now runs it twice, back to back.' });
    await this.modes.checkOverride(userId, user.activeOrgId ?? null, 'decision_model');
    await this.starter.checkInputs(userId, task, body.inputs);
    const client = await this.clients.resolve(req);
    const decision = await this.apps.checkStart(userId, client, { kind: 'run', taskPolicyRef: task.policyRef, allowedDomains: task.allowedDomains });
    // A pair left behind by a crash (its first run ended without the hook) is settled before the live check.
    for (const live of await this.db(userId).dmComparison.findMany({ where: { taskId, kind: 'paired', status: { in: [...LIVE_PAIRED_STATUSES] } } })) await this.settle(live);
    const created = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dm-compare:${taskId}`}, 0))`;
      const live = await tx.dmComparison.findFirst({ where: { userId, taskId, kind: 'paired', status: { in: [...LIVE_PAIRED_STATUSES] } }, select: { id: true } });
      if (live) throw new ConflictException({ code: 'COMPARISON_LIVE', message: 'A comparison of this task is still running. Wait for it to end or stop it.', details: { comparisonId: live.id } });
      const last = await tx.dmComparison.findFirst({ where: { userId, taskId, kind: 'paired' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { order: true } });
      return tx.dmComparison.create({ data: { userId, taskId, kind: 'paired', order: nextPairedOrder(last), status: 'first_running', firstRunId: randomUUID(), secondRunId: randomUUID() } });
    });
    const policyId = decision.policyOverride;
    try {
      const { run } = await this.starter.start(user, task, {
        inputs: body.inputs ?? null,
        reason: 'run_started',
        data: {
          id: created.firstRunId!,
          trigger: 'manual',
          ...clientColumns(client),
          ...(decision.appLimits ? { appLimits: decision.appLimits as never } : {}),
          ...(policyId ? { policyRef: policyId, policySource: 'run' as const } : {}),
          dm: { create: { userId, agentMode: armMode(created.order, 'first'), source: 'run', reason: null, comparisonId: created.id } },
        },
      });
      await this.apps.afterStart(userId, client, run);
    } catch (e) {
      await this.end(created, 'failed', 'start_failed');
      throw e;
    }
    this.log.log(`comparison ${created.id}: task ${taskId}, ${created.order}; first run ${created.firstRunId} started`);
    return this.get(userId, created.id);
  }

  /** Stop the pair: no run of it starts any more, and its live run is cancelled through the ordinary cancel path. */
  async stop(userId: string, comparisonId: string): Promise<ComparisonView> {
    const c = await this.find(userId, comparisonId);
    if (c.kind === 'paired' && (await this.end(c, 'stopped', 'owner_stopped'))) {
      for (const runId of [c.firstRunId, c.secondRunId]) {
        if (!runId) continue;
        const run = await this.db(userId).run.findFirst({ where: { id: runId }, select: { status: true } });
        if (run && !TERMINAL.includes(run.status)) await this.tasks.cancel(userId, runId).catch((e: unknown) => this.log.warn(`comparison ${c.id}: could not cancel run ${runId}: ${e instanceof Error ? e.message : String(e)}`));
      }
    }
    return this.get(userId, comparisonId);
  }

  /** A run ended (RunEndHooks): the first run of a pair starts the second, unless the pair was stopped; the second ends the pair. */
  async onRunEnd(userId: string, runId: string): Promise<void> {
    try {
      const db = this.db(userId);
      const c = await db.dmComparison.findFirst({ where: { kind: 'paired', OR: [{ firstRunId: runId }, { secondRunId: runId }] } });
      if (!c) return;
      const run = await db.run.findFirst({ where: { id: runId, status: { in: [...TERMINAL_RUN_STATUSES] } }, select: { status: true, cancelRequestedAt: true } });
      if (!run) return;
      const ownerStopped = run.status === 'cancelled' && run.cancelRequestedAt !== null;
      if (comparisonArmOf(c, runId) === 'second') {
        await this.end(c, ownerStopped ? 'stopped' : 'done', ownerStopped ? 'owner_stopped' : null);
        return;
      }
      if (c.status !== 'first_running') return;
      // The owner's Stop on the first run, from anywhere: the second never starts.
      if (ownerStopped) {
        await this.end(c, 'stopped', 'owner_stopped');
        return;
      }
      // A commit-class step of unknown outcome (docs/runs.md, "Crash safety"): it may have happened, so the task is not run again by itself.
      if ((await this.prisma.runStep.count({ where: { runId, phase: { in: ['unknown', 'intent'] } } })) > 0) {
        await this.end(c, 'stopped', 'unknown_outcome');
        return;
      }
      await this.startSecond(c);
    } catch (e) {
      this.log.warn(`run ${runId}: the comparison could not go on: ${e instanceof Error ? e.name : 'error'}`);
    }
  }

  /**
   * The second run, once: claimed with a compare-and-set (`first_running` → `second_running`) so two end hooks start it once, and created
   * with the id the comparison fixed, so it can never exist twice. Same values, profile and node as the first run.
   */
  private async startSecond(c: DmComparison): Promise<void> {
    const db = this.db(c.userId);
    const { count } = await db.dmComparison.updateMany({ where: { id: c.id, status: 'first_running' }, data: { status: 'second_running' } });
    if (count === 0) return;
    try {
      const first = await db.run.findFirst({
        where: { id: c.firstRunId! },
        select: { inputs: true, profile: true, hostId: true, hostFallback: true, sessionId: true, trigger: true, origin: true, clientId: true, clientName: true, grantId: true, appLimits: true, policyRef: true, policySource: true, recordVideo: true, recordCalls: true },
      });
      const task = await db.task.findFirst({ where: { id: c.taskId } });
      if (!first || !task) {
        await this.end(c, 'stopped', 'task_deleted');
        return;
      }
      const values = Object.fromEntries(Object.entries(readRunInputs(first.inputs)?.values ?? {}).map(([k, v]) => [k, v.value]));
      const host = await this.hostOf(first);
      const { run } = await this.starter.start({ id: c.userId }, task, {
        inputs: values,
        reason: 'run_started',
        record: first.recordVideo,
        recordCalls: first.recordCalls,
        // The first run's machine when it is known (then no fallback: a comparison on another machine compares nothing), and its profile.
        pin: { profile: first.profile, hostId: host, hostFallback: host ? false : first.hostFallback },
        data: {
          id: c.secondRunId!,
          trigger: first.trigger,
          origin: first.origin,
          ...(first.clientId || first.clientName ? { clientId: first.clientId, clientName: first.clientName, grantId: first.grantId } : {}),
          ...(first.appLimits ? { appLimits: first.appLimits as Prisma.InputJsonValue } : {}),
          ...(first.policySource === 'run' && first.policyRef ? { policyRef: first.policyRef, policySource: 'run' as const } : {}),
          dm: { create: { userId: c.userId, agentMode: armMode(c.order, 'second'), source: 'run', reason: null, comparisonId: c.id } },
        },
      });
      // Stopped while the second run was being created: it is cancelled before it acts.
      if ((await db.dmComparison.findFirst({ where: { id: c.id }, select: { status: true } }))?.status !== 'second_running') {
        await this.tasks.cancel(c.userId, run.id).catch(() => undefined);
        return;
      }
      this.log.log(`comparison ${c.id}: second run ${run.id} started`);
    } catch (e) {
      await this.end(c, 'failed', 'start_failed');
      this.log.warn(`comparison ${c.id}: the second run could not start: ${e instanceof Error ? e.name : 'error'}`);
    }
  }

  /** The machine the first run ran on, as the fabric reports its session; else the run's own choice. Never throws. */
  private async hostOf(first: { hostId: string | null; sessionId: string | null }): Promise<string | null> {
    if (first.sessionId && this.fabric) {
      try {
        const s = await this.fabric.request<{ host_id?: string }>('GET', `/v1/sessions/${encodeURIComponent(first.sessionId)}`);
        if (typeof s?.host_id === 'string' && s.host_id) return s.host_id;
      } catch {
        // The session is gone: the run's own choice below.
      }
    }
    return first.hostId;
  }

  /** End a live comparison once (compare-and-set on its live status). */
  private async end(c: Pick<DmComparison, 'id' | 'userId'>, status: 'done' | 'stopped' | 'failed', reason: ComparisonStopReason | null): Promise<boolean> {
    const { count } = await this.db(c.userId).dmComparison.updateMany({ where: { id: c.id, status: { in: [...LIVE_PAIRED_STATUSES] } }, data: { status, stopReason: reason } });
    if (count > 0) this.log.log(`comparison ${c.id}: ${status}${reason ? ` (${reason})` : ''}`);
    return count > 0;
  }

  /** A pair the end hook missed (a restart): an ended first run moves it on; a second run claimed but never created is a failure. */
  private async settle(c: DmComparison): Promise<void> {
    if (c.kind !== 'paired') return;
    const live = c.status === 'first_running' ? c.firstRunId : c.status === 'second_running' ? c.secondRunId : null;
    if (!live) return;
    const run = await this.db(c.userId).run.findFirst({ where: { id: live }, select: { status: true } });
    if (run && TERMINAL.includes(run.status)) await this.onRunEnd(c.userId, live);
    else if (!run && c.status === 'second_running' && Date.now() - c.updatedAt.getTime() > SECOND_CLAIM_GRACE_MS) await this.end(c, 'failed', 'start_failed');
  }

  private async find(userId: string, id: string): Promise<DmComparison> {
    const c = await this.db(userId).dmComparison.findFirst({ where: { id } });
    if (!c) throw new NotFoundException({ code: 'COMPARISON_NOT_FOUND', message: 'Comparison not found' });
    return c;
  }

  async get(userId: string, id: string): Promise<ComparisonView> {
    const c = await this.find(userId, id);
    await this.settle(c);
    const [view] = await this.views(userId, [await this.find(userId, id)]);
    return view!;
  }

  /** A task's comparisons, newest first (both kinds). */
  async listForTask(userId: string, taskId: string, limit = 20): Promise<{ items: ComparisonView[] }> {
    await this.tasks.getTask(userId, taskId);
    const take = Math.min(Math.max(limit, 1), 100);
    let rows = await this.db(userId).dmComparison.findMany({ where: { taskId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take });
    const unsettled = rows.filter((r) => r.kind === 'paired' && (LIVE_PAIRED_STATUSES as readonly string[]).includes(r.status));
    if (unsettled.length) {
      for (const r of unsettled) await this.settle(r);
      rows = await this.db(userId).dmComparison.findMany({ where: { taskId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take });
    }
    return { items: await this.views(userId, rows) };
  }

  private async views(userId: string, rows: DmComparison[]): Promise<ComparisonView[]> {
    const ids = rows.flatMap((r) => [r.firstRunId, r.secondRunId]).filter((x): x is string => !!x);
    const runs = ids.length ? await this.db(userId).run.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }) : [];
    const status = new Map(runs.map((r) => [r.id, r.status as string]));
    const arm = (r: DmComparison, a: ComparisonArm): ComparisonRunView => {
      const runId = a === 'first' ? r.firstRunId : r.secondRunId;
      return { runId, mode: armMode(r.order, a), status: runId ? (status.get(runId) ?? null) : null };
    };
    return rows.map((r) => ({
      id: r.id,
      taskId: r.taskId,
      kind: r.kind as ComparisonKind,
      order: r.order === 'decision_model_first' ? 'decision_model_first' : 'standard_first',
      status: r.status,
      stopReason: r.stopReason,
      first: arm(r, 'first'),
      second: arm(r, 'second'),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
}
