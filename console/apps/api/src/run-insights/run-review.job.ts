import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { JobHandlerRegistry, JobsService, enqueueHousekeepingJob, type Job, type JobHandler } from '@marinoscar/platform-api/jobs';

import { PrismaService } from '../prisma/prisma.service';
import { RunReviewService } from './run-review.service';

/** The job type. Permanent once jobs of this type exist: never rename it. */
export const RUN_REVIEW_JOB = 'runs.weekly_review';

/**
 * The weekly run review (E59.7, #1298): computes last week's review for every owner whose Monday 08:00 (their time) has passed and who
 * has none yet, and tells them once. Server-only; it writes only `run_reviews` and never touches a run.
 */
@Injectable()
export class RunReviewHandler implements JobHandler, OnModuleInit {
  readonly type = RUN_REVIEW_JOB;
  readonly label = 'Weekly run review';
  readonly profile = { maxRuntimeMs: 15 * 60_000, maxAttempts: 2 };
  private readonly logger = new Logger(RunReviewHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly reviews: RunReviewService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    const computed = await this.reviews.sweep(new Date());
    if (computed) this.logger.log(`job ${job.id}: computed ${computed} weekly review(s)`);
  }
}

/**
 * The hourly trigger: owners are in many zones, so every hour the job looks for the reviews now due. A `@Cron` only ENQUEUES (the
 * queue rule; the `cronEnqueueOnly` conformance suite checks the body).
 */
@Injectable()
export class RunReviewTask {
  private readonly logger = new Logger(RunReviewTask.name);

  constructor(
    private readonly jobs: JobsService,
    private readonly prisma: PrismaService,
  ) {}

  @Cron('7 * * * *')
  async handleCron(): Promise<void> {
    await enqueueHousekeepingJob({ jobs: this.jobs, prisma: this.prisma, logger: this.logger, type: RUN_REVIEW_JOB, what: 'weekly run review' });
  }
}
