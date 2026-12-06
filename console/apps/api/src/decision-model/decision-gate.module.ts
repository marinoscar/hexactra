import { Module } from '@nestjs/common';

import { DecisionGateService } from './decision-gate.service';
import { DecisionModelCoreModule } from './decision-model-core.module';
import { DecisionPortFactory } from './decision-port.factory';
import { JevFormatModule } from './jev-format.module';
import { OpenAIDecisionsModule } from './openai-decisions.module';

/**
 * The decision gate's services for the runner (E62.9, #1404): the backend port, the kill switch and the record. No routes, so mounting it
 * in the runner changes no route. The runner binds it only for a run whose snapshot says `decision_model` (a `compare` arm included, E62.12).
 */
@Module({
  imports: [DecisionModelCoreModule, OpenAIDecisionsModule, JevFormatModule],
  providers: [DecisionPortFactory, DecisionGateService],
  exports: [DecisionGateService],
})
export class DecisionGateModule {}
