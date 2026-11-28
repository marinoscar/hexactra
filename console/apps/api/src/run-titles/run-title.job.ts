import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JobHandlerRegistry, type Job, type JobHandler } from '@marinoscar/platform-api/jobs';

import { RUN_TITLE_JOB, RUN_TITLE_MAX_RUNTIME_MS, type RunTitlePayload } from './run-title.enqueue';
import { RunTitleService } from './run-title.service';

/** `runs.title.write`: writes one run's short title (E55.2). Server-only (the AI slice). One attempt: a missing title is only a missing label. */
@Injectable()
export class RunTitleHandler implements JobHandler, OnModuleInit {
  readonly type = RUN_TITLE_JOB;
  readonly label = 'Write a short title for a run';
  readonly profile = { maxRuntimeMs: RUN_TITLE_MAX_RUNTIME_MS, maxAttempts: 1 };
  private readonly log = new Logger(RunTitleHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly titles: RunTitleService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    const p = job.payload as unknown as RunTitlePayload;
    const outcome = await this.titles.write(p.runId, p.userId, p.orgId ?? job.orgId ?? null);
    this.log.log(`job ${job.id}: run ${p.runId} title ${outcome}`);
  }
}
