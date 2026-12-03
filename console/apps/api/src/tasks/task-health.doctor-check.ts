import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DoctorCheckRegistry, type DoctorCheck, type DoctorCheckOutcome } from '@marinoscar/platform-api/doctor';

import { PrismaService } from '../prisma/prisma.service';

/** The counts the check reports (pure input of {@link taskHealthOutcome}). */
export interface TaskHealthFacts {
  /** Tasks with the check not switched off whose runs were checked at least once. */
  checked: number;
  /** Of those, the ones whose last check failed. */
  failing: number;
}

/** The verdict (pure): a task whose last health check failed warns. Counts only. */
export function taskHealthOutcome(f: TaskHealthFacts): DoctorCheckOutcome {
  const data = { checked: f.checked, failing: f.failing };
  if (f.failing > 0) {
    return {
      status: 'warn',
      detail: `${f.failing} of ${f.checked} health-checked task${f.checked === 1 ? '' : 's'} failed their last check.`,
      remedy: 'Each owner sees what broke and the one thing to do on the Tasks page (Health) and in the notification "Health check needs attention".',
      data,
    };
  }
  return { status: 'pass', detail: f.checked ? `${f.checked} health-checked task${f.checked === 1 ? '' : 's'}, none failing.` : 'No task has been health-checked yet.', data };
}

/**
 * `tasks.health` in the admin Doctor (E59.2, #1293): how many tasks have a failing last health check. Counts only: no user, task name,
 * site or reason. Read-only.
 */
@Injectable()
export class TaskHealthDoctorCheck implements DoctorCheck, OnModuleInit {
  readonly id = 'tasks.health';
  readonly category = 'runs';
  readonly label = 'Task health checks';

  constructor(
    private readonly registry: DoctorCheckRegistry,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async facts(): Promise<TaskHealthFacts> {
    const on = { status: { not: null }, OR: [{ enabled: null }, { enabled: true }] };
    const [checked, failing] = await Promise.all([this.prisma.taskHealth.count({ where: on }), this.prisma.taskHealth.count({ where: { ...on, status: 'failed' } })]);
    return { checked, failing };
  }

  async run(): Promise<DoctorCheckOutcome> {
    try {
      return taskHealthOutcome(await this.facts());
    } catch (e) {
      return { status: 'skip', detail: 'Could not read the health checks.', error: e instanceof Error ? e.message.slice(0, 200) : 'unknown' };
    }
  }
}
