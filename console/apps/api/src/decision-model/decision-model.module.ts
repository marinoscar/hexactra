import { Module } from '@nestjs/common';

import './decision-model.errors';

import { DECISION_BACKEND_TESTER } from './decision-backend-tester';
import { DecisionBackendTesterDispatcher } from './decision-backend-tester.dispatcher';
import { DecisionModelAdminService } from './decision-model-admin.service';
import { DecisionModelAdminController, DecisionModelMeController } from './decision-model.controller';
import { DecisionModelMeService } from './decision-model-me.service';
import { DecisionModelCoreModule } from './decision-model-core.module';
import { DecisionPortFactory } from './decision-port.factory';
import { JevFormatModule } from './jev-format.module';
import { OpenAIDecisionsModule } from './openai-decisions.module';
import { TaskAgentModeController } from './task-agent-mode.controller';

/**
 * The decision model's settings (E62.15, #1412): the administrator's and the user's, the key check, the Test button and the one rule
 * that resolves a run's agent mode (`AgentModeService`, in `DecisionModelCoreModule`, for E62.8's run start and E62.9's kill switch).
 * The backends: OpenAI Decisions (E62.5, #1400) and the Jev format (E62.6, #1401). `DECISION_BACKEND_TESTER` is the dispatcher that
 * routes the Test by backend; `DecisionPortFactory.decisionBackendPort(backendId, who)` gives a `DecisionPort` for a backend and the
 * administrator's chosen model. E62.8 (#1403) adds a task's agent mode (`/api/tasks/{id}/decision-model`); the services live in
 * `DecisionModelCoreModule`, which the runner imports.
 */
@Module({
  imports: [DecisionModelCoreModule, OpenAIDecisionsModule, JevFormatModule],
  controllers: [DecisionModelAdminController, DecisionModelMeController, TaskAgentModeController],
  providers: [
    DecisionModelAdminService,
    DecisionModelMeService,
    DecisionBackendTesterDispatcher,
    { provide: DECISION_BACKEND_TESTER, useExisting: DecisionBackendTesterDispatcher },
    DecisionPortFactory,
  ],
  exports: [DecisionModelCoreModule, DECISION_BACKEND_TESTER, DecisionPortFactory, OpenAIDecisionsModule, JevFormatModule],
})
export class DecisionModelModule {}
