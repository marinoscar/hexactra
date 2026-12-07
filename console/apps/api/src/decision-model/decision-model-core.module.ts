import { Module } from '@nestjs/common';

import './decision-model.errors';

import { PoliciesModule } from '../policies/policies.module';
import { BenchmarkArmModeService } from './benchmark-arm-mode';
import { DecisionKeyStatusService } from './decision-key-status';
import { PolicyAgentModeService } from './policy-agent-mode.service';
import { AgentModeService } from './resolve-agent-mode';
import { RunAgentModeService } from './run-agent-mode.service';
import { TaskAgentModeService } from './task-agent-mode.service';

/**
 * The decision model's services without its routes (E62.8, #1403): the rule that resolves a run's agent mode, a policy's setting (per
 * user, E62.16), a task's Safe to run twice flag, a run's override and a benchmark arm's mode (E62.17). The runner imports this module (no controller), so mounting it there changes no route and no route order;
 * `DecisionModelModule` imports it and adds the routes.
 */
@Module({
  imports: [PoliciesModule],
  providers: [AgentModeService, DecisionKeyStatusService, PolicyAgentModeService, TaskAgentModeService, RunAgentModeService, BenchmarkArmModeService],
  exports: [AgentModeService, DecisionKeyStatusService, PolicyAgentModeService, TaskAgentModeService, RunAgentModeService, BenchmarkArmModeService],
})
export class DecisionModelCoreModule {}
