import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { builtinPolicy, SYSTEM_DEFAULT_POLICY_REF } from '../policies/builtin-policies';
import { PolicyResolver } from '../policies/policy.resolver';
import { PrismaService } from '../prisma/prisma.service';
import { effectiveOf, PolicyAgentModeService } from './policy-agent-mode.service';
import { AgentModeService } from './resolve-agent-mode';
import type { TaskAgentModeView } from './task-agent-mode.schemas';

/** The audit action of a change to a task's decision-model settings (its Safe to run twice flag). */
export const TASK_AGENT_MODE_CHANGED_AUDIT_ACTION = 'decision_model.task_settings_changed';

/**
 * A task's decision-model settings (E62.8, #1403; E62.16, #1452): its Safe to run twice flag (`dm_task_settings`, read and written only
 * through `prisma.forUser`; another user's task is a 404 like a missing one), and what its next run takes. The task has no agent mode of
 * its own: the next run's mode is the setting of the policy it uses (`PolicyAgentModeService`), then the user's default. Both routes are
 * refused with `409 DECISION_MODEL_OFF` while the administrator's switch or the user's own is off.
 */
@Injectable()
export class TaskAgentModeService {
  private readonly log = new Logger(TaskAgentModeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modes: AgentModeService,
    private readonly policyModes: PolicyAgentModeService,
    private readonly resolver: PolicyResolver,
  ) {}

  async get(userId: string, orgId: string | null, taskId: string): Promise<TaskAgentModeView> {
    const task = await this.ownTask(userId, taskId);
    await this.requireOn(userId, orgId);
    return this.view(userId, orgId, task);
  }

  async put(userId: string, orgId: string | null, taskId: string, patch: { safeToRunTwice?: boolean }): Promise<TaskAgentModeView> {
    const task = await this.ownTask(userId, taskId);
    await this.requireOn(userId, orgId);
    if (patch.safeToRunTwice !== undefined) {
      const db = this.prisma.forUser({ userId });
      const before = await db.dmTaskSettings.findFirst({ where: { taskId }, select: { safeToRunTwice: true } });
      const data = { safeToRunTwice: patch.safeToRunTwice };
      await db.dmTaskSettings.upsert({ where: { taskId }, create: { taskId, userId, ...data }, update: data });
      const from = { safeToRunTwice: before?.safeToRunTwice ?? false };
      if (from.safeToRunTwice !== patch.safeToRunTwice) await this.audit(userId, taskId, { taskId, from, to: data });
    }
    return this.view(userId, orgId, task);
  }

  private async view(userId: string, orgId: string | null, task: { id: string; policyRef: string | null }): Promise<TaskAgentModeView> {
    const row = await this.prisma.forUser({ userId }).dmTaskSettings.findFirst({ where: { taskId: task.id }, select: { safeToRunTwice: true } });
    const policy = (await this.resolver.forTasks(userId, [task])).get(task.id)?.policy ?? builtinPolicy(SYSTEM_DEFAULT_POLICY_REF)!;
    const r = await this.modes.resolveFor({ userId, orgId, policy: await this.policyModes.policyMode(userId, policy.id), run: null });
    return {
      taskId: task.id,
      safeToRunTwice: row?.safeToRunTwice ?? false,
      policy: { id: policy.id, name: policy.name },
      effective: effectiveOf(r),
    };
  }

  private async ownTask(userId: string, taskId: string): Promise<{ id: string; policyRef: string | null }> {
    const task = await this.prisma.forUser({ userId }).task.findFirst({ where: { id: taskId, userId }, select: { id: true, policyRef: true } });
    if (!task) throw new NotFoundException({ code: 'DECISION_MODEL_TASK_NOT_FOUND', message: 'Task not found' });
    return task;
  }

  /** `409 DECISION_MODEL_OFF` while the administrator's switch or the user's own is off. */
  private async requireOn(userId: string, orgId: string | null): Promise<void> {
    const s = await this.modes.switches(userId, { orgId });
    if (!s.admin.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'The decision model is turned off by your administrator' });
    if (!s.user.enabled) throw new ConflictException({ code: 'DECISION_MODEL_OFF', message: 'Turn on the decision model in your settings first' });
  }

  private async audit(userId: string, taskId: string, meta: { taskId: string; from: { safeToRunTwice: boolean }; to: { safeToRunTwice: boolean } }): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId: userId, action: TASK_AGENT_MODE_CHANGED_AUDIT_ACTION, targetType: 'task', targetId: taskId, meta } });
    } catch (err) {
      this.log.warn(`${TASK_AGENT_MODE_CHANGED_AUDIT_ACTION}: the audit record could not be written: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
}
