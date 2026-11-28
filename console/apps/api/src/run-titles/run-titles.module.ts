import { Module } from '@nestjs/common';

import { AiModule } from '../platform/ai/ai.config';
import { RunTitleHandler } from './run-title.job';
import { RunTitleService } from './run-title.service';

/** Short AI titles for runs (E55.2, #1095). It needs the AI slice; the job queue and `HelperModels` are global. */
@Module({
  imports: [AiModule],
  providers: [RunTitleService, RunTitleHandler],
  exports: [RunTitleService],
})
export class RunTitlesModule {}
