import { Module } from '@nestjs/common';

import { AdminRunStatsController, RunInsightsController, TaskInsightsController } from './run-insights.controller';
import { RunInsightsService } from './run-insights.service';
import { RunStatsService } from './run-stats.service';
import { RunReviewHandler, RunReviewTask } from './run-review.job';
import { RunReviewService } from './run-review.service';

/**
 * Run findings, task consistency and run statistics (E52.6, E52.7, E53.1): computed on read from runs and their steps. No table, no model.
 * The weekly run review (E59.7) is the exception: its table `run_reviews`, its Monday job, and an optional AI paragraph.
 */
@Module({
  controllers: [RunInsightsController, TaskInsightsController, AdminRunStatsController],
  providers: [RunInsightsService, RunStatsService, RunReviewService, RunReviewHandler, RunReviewTask],
  exports: [RunInsightsService, RunStatsService, RunReviewService],
})
export class RunInsightsModule {}
