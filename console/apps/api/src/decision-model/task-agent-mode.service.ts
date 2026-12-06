import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { AgentModeService, TASK_AGENT_MODES, type TaskAgentMode } from './resolve-agent-mode';
import type { TaskAgentModeView } from './task-agent-mode.schemas';

/** The audit action of a change to a task's agent mode. */
export const TASK_AGENT_MODE_CHANGED_AUDIT_ACTION = 'decision_model.task_mode_changed';

/** A stored task mode: a value this build does not know reads as `standard` (fails closed: today's agent). */
export function readTaskAgentMode(raw: unknown): TaskAgentMode {
  return (TASK_AGENT_MODES as readonly string[]).includes(raw as string) ? (raw as TaskAgentMode) : 'standard';
}

/**
 * A task's agent mode (E62.8, #1403): `dm_task_settings`, read and written only through `prisma.forUser` (the owner's own tasks; another
 * user's task is a 404 like a missing one). Both routes are refused with `409 DECISION_MODEL_OFF` while the administrator's switch or the
 * user's own is off: the setting is hidden then, and the stored value is kept (unused) for when they are turned back on.
 */
@Injectable()
export class TaskAgentModeService {
  private readonly log = new Logger(TaskAgentModeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
  ) {}

  /** The task's stored setting; null without a row ("Use my default"). Never throws: an error reads as null. */
  async taskMode(userId: string, taskId: string): Promise<TaskAgentMode | null> {
    try {
      const row = await this.prisma.forUser({ userId }).dmTaskSettings.findFirst({ where: { taskId }, select: { agentMode: true } });
      return row ? readTaskAgentMode(row.agentMode) : null;
    } catch (err) {
      this.log.warn(`task agent mode read failed, using the default: ${err instanceof Error ? err.name : 'error'}`);
      return null;
    }
  }

  async get(userId: string, orgId: string | null, taskId: string): Promise<TaskAgentModeView> {
    await this.ownTask(userId, taskId);
    await this.requireOn(userId, orgId);
    return this.view(userId, orgId, taskId);
  }

  async put(userId: string, orgId: string | null, taskId: string, patch: { agentMode?: TaskAgentMode; safeToRunTwice?: boolean }): Promise<TaskAgentModeView> {
    await this.ownTask(userId, taskId);
    await this.requireOn(userId, orgId);
    const db = this.prisma.forUser({ userId });
    const before = await db.dmTaskSettings.findFirst({ where: { taskId }, select: { agentMode: true, safeToRunTwice: true } });
    const data = { ...(patch.agentMode !== undefined ? { agentMode: patch.agentMode } : {}), ...(patch.safeToRunTwice !== undefined ? { safeToRunTwice: patch.safeToRunTwice } : {}) };
    if (Object.keys(data).length > 0) {
      await db.dmTaskSettings.upsert({ where: { taskId }, create: { taskId, userId, ...data }, update: data });
      const from = { agentMode: before ? readTaskAgentMode(before.agentMode) : 'default', safeToRunTwice: before?.safeToRunTwice ?? false };
      const to = { agentMode: patch.agentMode ?? from.agentMode, safeToRunTwice: patch.safeToRunTwice ?? from.safeToRunTwice };
      if (from.agentMode !== to.agentMode || from.safeToRunTwice !== to.safeToRunTwice) await this.audit(userId, taskId, { taskId, from, to });
    }
    return this.view(userId, orgId, taskId);
  }

  private async view(userId: string, orgId: string | null, taskId: string): Promise<TaskAgentModeView> {
    const row = await this.prisma.forUser({ userId }).dmTaskSettings.findFirst({ where: { taskId }, select: { agentMode: true, safeToRunTwice: true } });
    const agentMode = row ? readTaskAgentMode(row.agentMode) : 'default';
    const r = await this.modes.resolveFor({ userId, orgId, task: agentMode, run: null });
    return {
      taskId,
      agentMode,
      safeToRunTwice: row?.safeToRunTwice ?? false,
      effective: { mode: r.mode, source: r.source === 'run' ? 'task' : r.source, ...(r.reason ? { reason: r.reason } : {}) },
    };
  }

  private async ownTask(userId: string, taskId: string): Promise<void> {
    const task = await this.prisma.forUser({ userId }).task.findFirst({ where: { id: taskId, userId }, select: { id: true } });
    if (!task) throw new NotFoundException({ code: 'DECISION_MODEL_TASK_NOT_FOUND', message: 'Task not found' });
  }

  /** `409 DECISION_MODEL_OFF` while the administrator's switch or the user's own is off. */
  private async requireOn(userId: string, orgId: string | null): Promise<void> {
    const s = await this.modes.switches(userId, { orgId });
    if (!s.admin.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'The decision model is turned off by your administrator' });
    if (!s.user.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'Turn on the decision model in your settings first' });
  }

  private async audit(userId: string, taskId: string, meta: { taskId: string; from: { agentMode: string; safeToRunTwice: boolean }; to: { agentMode: string; safeToRunTwice: boolean } }): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: TASK_AGENT_MODE_CHANGED_AUDIT_ACTION, targetType: 'task', targetId: taskId, meta } });
    } catch (err) {
      this.log.warn(`${TASK_AGENT_MODE_CHANGED_AUDIT_ACTION}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
}
