import { Module } from '@nestjs/common';

import './decision-model.errors';

import { DecisionKeyStatusService } from './decision-key-status';
import { AgentModeService } from './resolve-agent-mode';
import { RunAgentModeService } from './run-agent-mode.service';
import { TaskAgentModeService } from './task-agent-mode.service';

/**
 * The decision model's services without its routes (E62.8, #1403): the rule that resolves a run's agent mode, a task's setting and a
 * run's override. The runner imports this module (no controller), so mounting it there changes no route and no route order;
 * `DecisionModelModule` imports it and adds the routes.
 */
@Module({
  providers: [AgentModeService, DecisionKeyStatusService, TaskAgentModeService, RunAgentModeService],
  exports: [AgentModeService, DecisionKeyStatusService, TaskAgentModeService, RunAgentModeService],
})
export class DecisionModelCoreModule {}
