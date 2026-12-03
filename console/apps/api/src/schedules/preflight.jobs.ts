import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JobHandlerRegistry, JobsService, enqueueHousekeepingJob, type JobHandler } from '@marinoscar/platform-api/jobs';

import { PrismaService } from '../prisma/prisma.service';
import { PreflightService } from './preflight.service';

/** Permanent job type (never rename once jobs exist). */
export const SCHEDULES_PREFLIGHT_JOB = 'browser.schedules.preflight';

/** `browser.schedules.preflight` (E59.3, #1294): check every schedule that fires within ten minutes and was not checked for it. */
@Injectable()
export class SchedulesPreflightHandler implements JobHandler, OnModuleInit {
  readonly type = SCHEDULES_PREFLIGHT_JOB;
  readonly label = 'Check what scheduled runs need, ten minutes before';
  readonly profile = { maxRuntimeMs: 5 * 60_000, maxAttempts: 1 };
  private readonly log = new Logger(SchedulesPreflightHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly preflight: PreflightService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(): Promise<void> {
    const { checked, attention } = await this.preflight.sweep();
    if (checked) this.log.log(`pre-flight: ${checked} schedule(s) checked, ${attention} need attention`);
  }
}

/** Every minute: if a schedule fires within ten minutes and was not checked for it, enqueue the pre-flight (no work here). */
@Injectable()
export class SchedulesPreflightTask {
  private readonly logger = new Logger(SchedulesPreflightTask.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
    private readonly preflight: PreflightService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handleCron(): Promise<void> {
    if (!(await this.preflight.anyDue())) return;
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: SCHEDULES_PREFLIGHT_JOB, what: 'schedules pre-flight' });
  }
}
