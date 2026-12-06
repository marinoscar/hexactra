import { Module } from '@nestjs/common';

import './decision-model.errors';

import { DECISION_BACKEND_TESTER } from './decision-backend-tester';
import { DecisionBackendTesterDispatcher } from './decision-backend-tester.dispatcher';
import { DecisionKeyStatusService } from './decision-key-status';
import { DecisionModelAdminService } from './decision-model-admin.service';
import { DecisionModelAdminController, DecisionModelMeController } from './decision-model.controller';
import { DecisionModelMeService } from './decision-model-me.service';
import { DecisionPortFactory } from './decision-port.factory';
import { JevFormatModule } from './jev-format.module';
import { OpenAIDecisionsModule } from './openai-decisions.module';
import { AgentModeService } from './resolve-agent-mode';

/**
 * The decision model's settings (E62.15, #1412): the administrator's and the user's, the key check, the Test button and the one rule
 * that resolves a run's agent mode (`AgentModeService`, exported for E62.8's run start and E62.9's kill switch). The backends: OpenAI
 * Decisions (E62.5, #1400) and the Jev format (E62.6, #1401). `DECISION_BACKEND_TESTER` is the dispatcher that routes the Test by backend;
 * `DecisionPortFactory.decisionBackendPort(backendId, who)` gives E62.9 a `DecisionPort` for the administrator's chosen backend and model.
 */
@Module({
  imports: [OpenAIDecisionsModule, JevFormatModule],
  controllers: [DecisionModelAdminController, DecisionModelMeController],
  providers: [
    AgentModeService,
    DecisionKeyStatusService,
    DecisionModelAdminService,
    DecisionModelMeService,
    DecisionBackendTesterDispatcher,
    { provide: DECISION_BACKEND_TESTER, useExisting: DecisionBackendTesterDispatcher },
    DecisionPortFactory,
  ],
  exports: [AgentModeService, DecisionKeyStatusService, DECISION_BACKEND_TESTER, DecisionPortFactory, OpenAIDecisionsModule, JevFormatModule],
})
export class DecisionModelModule {}
