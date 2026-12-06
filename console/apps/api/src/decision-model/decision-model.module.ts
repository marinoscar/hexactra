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
import { PolicyAgentModeController } from './policy-agent-mode.controller';
import { TaskAgentModeController } from './task-agent-mode.controller';
import { ComparisonReportService } from './comparison-report.service';
import { ComparisonService } from './comparison.service';
import { ComparisonsController } from './comparisons.controller';
import { FabricModule } from '../fabric/fabric.module';
import { QuestionsModule } from '../questions/questions.module';
import { TasksModule } from '../tasks/tasks.module';

/**
 * The decision model's settings (E62.15, #1412): the administrator's and the user's, the key check, the Test button and the one rule
 * that resolves a run's agent mode (`AgentModeService`, in `DecisionModelCoreModule`, which the runner imports). The backends: OpenAI
 * Decisions (E62.5, #1400) and the Jev format (E62.6, #1401). `DECISION_BACKEND_TESTER` is the dispatcher that routes the Test by backend;
 * `DecisionPortFactory.decisionBackendPort(backendId, who)` gives E62.9 a `DecisionPort` for the administrator's chosen backend and model.
 * E62.8 (#1403) adds a task's settings (`/api/tasks/{id}/decision-model`; E62.16, #1452, moves the agent mode to the policy:
 * `/api/agent-policies/{id}/decision-model`); E62.12 (#1407) the comparisons (Compare now, through
 * `TaskRunStarter.start`, and Stop on a pair); E62.13 (#1408) their report and a task's runs per mode.
 */
@Module({
  imports: [DecisionModelCoreModule, OpenAIDecisionsModule, JevFormatModule, TasksModule, QuestionsModule, FabricModule],
  controllers: [DecisionModelAdminController, DecisionModelMeController, PolicyAgentModeController, TaskAgentModeController, ComparisonsController],
  providers: [
    DecisionModelAdminService,
    DecisionModelMeService,
    ComparisonService,
    ComparisonReportService,
    DecisionBackendTesterDispatcher,
    { provide: DECISION_BACKEND_TESTER, useExisting: DecisionBackendTesterDispatcher },
    DecisionPortFactory,
  ],
  exports: [DecisionModelCoreModule, DECISION_BACKEND_TESTER, DecisionPortFactory, OpenAIDecisionsModule, JevFormatModule],
})
export class DecisionModelModule {}
