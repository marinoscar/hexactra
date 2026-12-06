import { Module } from '@nestjs/common';

import './decision-model.errors';

import { DECISION_BACKEND_TESTER, UnavailableDecisionBackendTester } from './decision-backend-tester';
import { DecisionModelAdminService } from './decision-model-admin.service';
import { DecisionModelAdminController, DecisionModelMeController } from './decision-model.controller';
import { DecisionModelMeService } from './decision-model-me.service';
import { DecisionModelCoreModule } from './decision-model-core.module';
import { TaskAgentModeController } from './task-agent-mode.controller';
import { ComparisonReportService } from './comparison-report.service';
import { ComparisonService } from './comparison.service';
import { ComparisonsController } from './comparisons.controller';
import { FabricModule } from '../fabric/fabric.module';
import { QuestionsModule } from '../questions/questions.module';
import { TasksModule } from '../tasks/tasks.module';

/**
 * The decision model's settings (E62.15, #1412): the administrator's and the user's, the key check, the Test button and the one rule
 * that resolves a run's agent mode (`AgentModeService`, exported for E62.8's run start and E62.9's kill switch). The backend tester is
 * the default `not_available` until the adapter (E62.5) binds `DECISION_BACKEND_TESTER`. E62.8 (#1403) adds a task's agent mode
 * (`/api/tasks/{id}/decision-model`); the services live in `DecisionModelCoreModule`, which the runner imports. E62.12 (#1407) adds
 * the comparisons (Compare now, through `TaskRunStarter.start`, and Stop on a pair); E62.13 (#1408) their report and a task's runs per mode.
 */
@Module({
  imports: [DecisionModelCoreModule, TasksModule, QuestionsModule, FabricModule],
  controllers: [DecisionModelAdminController, DecisionModelMeController, TaskAgentModeController, ComparisonsController],
  providers: [DecisionModelAdminService, DecisionModelMeService, ComparisonService, ComparisonReportService, { provide: DECISION_BACKEND_TESTER, useClass: UnavailableDecisionBackendTester }],
  exports: [DecisionModelCoreModule, DECISION_BACKEND_TESTER],
})
export class DecisionModelModule {}
