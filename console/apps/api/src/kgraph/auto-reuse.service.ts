// E59.8 (#1299): a learned procedure switches its task to "Learn and reuse" by itself after clean learning, when that is safe.
//
// The rule (the pure part is `autoReuseDecision` and `reuseBlockers` in `@marinoscar/hexactra-kgraph`): a task in Learn only whose candidate
// procedure matched its last 2 successful runs (the candidate's own run, or a run whose compile recorded `matched`), with no handoff in
// either, and whose steps hold no send, payment, recipient, upload or account write, is switched to reuse once. Its next run is the
// candidate's verification run, as for an owner's switch. The owner is notified once and can Undo (set the task back to Learn only); an
// undone or owner-changed task is never switched again. A candidate with such a step is not switched: the task page shows "Ready to reuse:
// review and switch" and only the owner switches it.
//
// Facts only from the server's records: run status, run step kinds, the compile records, the candidate's recorded tools and element
// facts. Never the model's words or a page's text. Best effort: a failure is logged and never fails the compile job or a run.
import { randomUUID } from 'node:crypto';

import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { NotificationsService } from '@marinoscar/platform-api/notifications';
import { autoReuseDecision, reuseBlockers, type ProcedureVersion, type ReuseBlock, type ReuseRunFact, type Tool } from '@marinoscar/hexactra-kgraph';
import { classifyTarget } from '@marinoscar/hexactra-browser-agent';

import { KGRAPH_REUSE_ON_EVENT } from '../platform/notifications/hexactra.notifications';
import { PrismaService } from '../prisma/prisma.service';
import { COMPILE_OUTCOME_NODE, type CompileRecord } from './kgraph-compile.service';
import { KgraphEnabledService } from './kgraph-enabled.service';
import { PrismaProcedureStore } from './prisma-procedure-store';

/** The `kg_nodes` type that records the auto-reuse state of one task: key = task id, props = `AutoReuseRecord`. */
export const AUTO_REUSE_NODE = 'AutoReuse';

/**
 * `switched`: the rule switched the task to reuse (once; the owner was notified). `undone`: the owner set another mode after that; the rule
 * never switches this task again. `ready`: the candidate is ready but has a step that sends, pays or writes; only the owner switches it.
 */
export type AutoReuseState = 'switched' | 'undone' | 'ready';

export interface AutoReuseRecord {
  state: AutoReuseState;
  versionId: string;
  versionNumber: number;
  /** Why a `ready` candidate waits for the owner: codes and tool names or control categories, never a value. */
  blockers: ReuseBlock[];
  at: string;
}

/** What the task's Knowledge Graph card shows (`autoReuse` of `GET /api/tasks/{id}/kgraph`). */
export interface AutoReuseView {
  state: AutoReuseState;
  versionNumber: number;
  reasons: string[];
  at: string;
}

const REASON_WORDS: Record<ReuseBlock['reason'], string> = {
  commit_step: 'a step that commits something',
  commit_target: 'a button that sends or submits',
  recipient: 'a step that names a recipient',
  upload: 'an upload',
  payment: 'a payment',
  account_write: 'a change to a connected account',
};

/** Plain words for the card ("It has a payment and an upload"). Fixed words only. */
export function reuseReasons(blockers: readonly ReuseBlock[]): string[] {
  return [...new Set(blockers.map((b) => REASON_WORDS[b.reason]))];
}

export type AutoReuseOutcome = 'switched' | 'suggested' | 'waiting' | 'skipped';

@Injectable()
export class KgraphAutoReuseService {
  private readonly log = new Logger(KgraphAutoReuseService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PrismaProcedureStore,
    private readonly enabled: KgraphEnabledService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /** After a run's compile: applies the rule to the run's task. Never throws. */
  async afterCompile(userId: string, runId: string): Promise<AutoReuseOutcome> {
    try {
      return await this.evaluate(userId, runId);
    } catch (err) {
      this.log.warn(`run ${runId}: auto-reuse not evaluated: ${err instanceof Error ? err.name : 'error'}`);
      return 'skipped';
    }
  }

  private async evaluate(userId: string, runId: string): Promise<AutoReuseOutcome> {
    const db = this.prisma.forUser({ userId });
    const run = await db.run.findFirst({ where: { id: runId, userId }, select: { taskId: true, task: { select: { id: true, name: true } } } });
    if (!run?.task) return 'skipped';
    const taskId = run.task.id;
    if (!(await this.enabled.status(userId)).available) return 'skipped';
    if ((await this.enabled.taskMode(userId, taskId)) !== 'learn') return 'skipped';
    const prior = await this.read(userId, taskId);
    if (prior && prior.state !== 'ready') return 'skipped';

    const procedure = await this.store.findProcedureForTask(userId, taskId);
    if (!procedure) return 'waiting';
    const versions = await this.store.listVersions(userId, procedure.id);
    // The version a reuse run would verify: the newest candidate that needs no review. A task with an active or verified version was
    // reused before; the owner chose to go back to Learn only, and the rule leaves it.
    if (versions.some((v) => v.state === 'active' || v.state === 'verified' || v.state === 'suspended')) return 'skipped';
    const candidate = versions.find((v) => v.state === 'candidate' && v.changeClass !== 'sensitive');
    if (!candidate) return 'waiting';

    const runs = await this.latestRuns(userId, taskId, candidate);
    const blockers = reuseBlockers({ version: candidate, tools: await this.toolsOf(userId, candidate), commitTarget: (e) => {
      const v = classifyTarget({ role: e.role ?? null, label: e.label ?? null, tag: e.tag ?? null, inputType: e.inputType ?? null });
      return v.risky ? (v.category ?? 'commit') : null;
    } });
    const decision = autoReuseDecision(runs, blockers);
    if (decision.kind === 'wait') return 'waiting';
    const at = new Date().toISOString();
    if (decision.kind === 'suggest') {
      if (prior?.state === 'ready' && prior.versionId === candidate.id) return 'suggested';
      await this.write(userId, taskId, { state: 'ready', versionId: candidate.id, versionNumber: candidate.number, blockers: decision.blockers.slice(0, 20), at });
      return 'suggested';
    }
    // Switch once: the mode row is the owner's setting; the audit says the rule changed it.
    await db.kgTaskSettings.upsert({ where: { taskId }, create: { taskId, userId, mode: 'reuse' }, update: { mode: 'reuse' } });
    await this.write(userId, taskId, { state: 'switched', versionId: candidate.id, versionNumber: candidate.number, blockers: [], at });
    await this.audit(userId, taskId, { taskId, from: 'learn', to: 'reuse', by: 'auto', versionId: candidate.id });
    await this.notify(userId, taskId, run.task.name);
    this.log.log(`task ${taskId}: switched to reuse after clean learning (version ${candidate.number})`);
    return 'switched';
  }

  /** The task's 2 latest successful runs, newest first: whether each matched the candidate, and its handoffs. */
  private async latestRuns(userId: string, taskId: string, candidate: ProcedureVersion): Promise<ReuseRunFact[]> {
    const db = this.prisma.forUser({ userId });
    const runs = await db.run.findMany({ where: { userId, taskId, status: 'succeeded' }, orderBy: { createdAt: 'desc' }, take: 2, select: { id: true } });
    const ids = runs.map((r) => r.id);
    const [records, handoffs] = await Promise.all([
      db.kgNode.findMany({ where: { userId, type: COMPILE_OUTCOME_NODE, key: { in: ids } }, select: { key: true, props: true } }),
      this.prisma.runStep.groupBy({ by: ['runId'], where: { runId: { in: ids }, kind: 'handoff' }, _count: { _all: true } }),
    ]);
    const matched = new Set(records.filter((n) => { const p = n.props as unknown as CompileRecord; return p?.outcome === 'matched' && p.versionId === candidate.id; }).map((n) => n.key));
    const asked = new Map(handoffs.map((h) => [h.runId, h._count._all]));
    return ids.map((id) => ({ matches: id === candidate.sourceRun || matched.has(id), handoffs: asked.get(id) ?? 0 }));
  }

  /** The tools the candidate's steps used, as the server recorded them for its source run (name, family, commits). */
  private async toolsOf(userId: string, v: ProcedureVersion): Promise<Tool[]> {
    if (!v.sourceRun) return [];
    const rows = await this.prisma.forUser({ userId }).kgTrace.findMany({ where: { userId, runId: v.sourceRun }, select: { tool: true, family: true, commits: true } });
    const tools = new Map<string, Tool>();
    for (const r of rows) tools.set(r.tool, { name: r.tool, family: r.family, commits: (tools.get(r.tool)?.commits ?? false) || r.commits });
    return [...tools.values()];
  }

  /** The task's auto-reuse record, or null. */
  async read(userId: string, taskId: string): Promise<AutoReuseRecord | null> {
    const n = await this.prisma.forUser({ userId }).kgNode.findFirst({ where: { userId, type: AUTO_REUSE_NODE, key: taskId }, select: { props: true } });
    return (n?.props as unknown as AutoReuseRecord | undefined) ?? null;
  }

  /** What the task's card shows for its mode: `switched` while it is in reuse, `ready` while it is in Learn only; otherwise null. */
  async view(userId: string, taskId: string, mode: string): Promise<AutoReuseView | null> {
    try {
      const r = await this.read(userId, taskId);
      if (!r || (r.state === 'switched' && mode !== 'reuse') || (r.state === 'ready' && mode !== 'learn') || r.state === 'undone') return null;
      return { state: r.state, versionNumber: r.versionNumber, reasons: reuseReasons(r.blockers ?? []), at: r.at };
    } catch {
      return null;
    }
  }

  /** The owner set the task's mode: after an automatic switch, any mode but reuse is an Undo, and the rule never switches it again. */
  async ownerSetMode(userId: string, taskId: string, mode: string): Promise<void> {
    const r = await this.read(userId, taskId);
    if (r?.state === 'switched' && mode !== 'reuse') await this.write(userId, taskId, { ...r, state: 'undone', at: new Date().toISOString() });
  }

  private async write(userId: string, taskId: string, r: AutoReuseRecord): Promise<void> {
    const props = r as unknown as Prisma.InputJsonValue;
    await this.prisma.forUser({ userId }).kgNode.upsert({ where: { userId_type_key: { userId, type: AUTO_REUSE_NODE, key: taskId } }, create: { id: `kga-${randomUUID()}`, userId, type: AUTO_REUSE_NODE, key: taskId, label: r.state, props }, update: { label: r.state, props } });
  }

  private async audit(userId: string, taskId: string, meta: Record<string, unknown>): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: 'kgraph.task_mode_changed', targetType: 'task', targetId: taskId, meta: meta as Prisma.InputJsonValue } });
    } catch (err) {
      this.log.warn(`task ${taskId}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  /** "Marriott keep-alive now replays its learned steps", once, with a link to the task, where Undo is. Names only. */
  private async notify(userId: string, taskId: string, taskName: string): Promise<void> {
    if (!this.notifications) return;
    try {
      await this.notifications.notify(KGRAPH_REUSE_ON_EVENT, userId, { taskId, task: taskName.slice(0, 120), url: `/tasks/${taskId}` });
    } catch (err) {
      this.log.warn(`notify ${KGRAPH_REUSE_ON_EVENT} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
