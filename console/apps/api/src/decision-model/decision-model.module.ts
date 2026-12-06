import { Module } from '@nestjs/common';

import './decision-model.errors';

import { DECISION_BACKEND_TESTER, UnavailableDecisionBackendTester } from './decision-backend-tester';
import { DecisionModelAdminService } from './decision-model-admin.service';
import { DecisionModelAdminController, DecisionModelMeController } from './decision-model.controller';
import { DecisionModelMeService } from './decision-model-me.service';
import { DecisionModelCoreModule } from './decision-model-core.module';
import { TaskAgentModeController } from './task-agent-mode.controller';

/**
 * The decision model's settings (E62.15, #1412): the administrator's and the user's, the key check, the Test button and the one rule
 * that resolves a run's agent mode (`AgentModeService`, exported for E62.8's run start and E62.9's kill switch). The backend tester is
 * the default `not_available` until the adapter (E62.5) binds `DECISION_BACKEND_TESTER`. E62.8 (#1403) adds a task's agent mode
 * (`/api/tasks/{id}/decision-model`); the services live in `DecisionModelCoreModule`, which the runner imports.
 */
@Module({
  imports: [DecisionModelCoreModule],
  controllers: [DecisionModelAdminController, DecisionModelMeController, TaskAgentModeController],
  providers: [DecisionModelAdminService, DecisionModelMeService, { provide: DECISION_BACKEND_TESTER, useClass: UnavailableDecisionBackendTester }],
  exports: [DecisionModelCoreModule, DECISION_BACKEND_TESTER],
})
export class DecisionModelModule {}
