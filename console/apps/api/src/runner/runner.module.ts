import { Module } from '@nestjs/common';

import { AgentFilesModule } from '../agent-files/agent-files.module';
import { ConnectionsModule } from '../connections/connections.module';
import { FabricModule } from '../fabric/fabric.module';
import { MemoriesModule } from '../memories/memories.module';
import { AiModule } from '../platform/ai/ai.config';
import { ApprovalsModule } from '../approvals/approvals.module';
import { PoliciesModule } from '../policies/policies.module';
import { QuestionsModule } from '../questions/questions.module';
import { isSliceEnabled } from '../platform/slices/manifest';
import { SecretsModule } from '../secrets/secrets.module';
import { TasksModule } from '../tasks/tasks.module';
import { GoalRunHandler, HandoffCheckHandler, HandoffCheckTask } from './goal-runner.jobs';
import { GoalRunnerService } from './goal-runner.service';
import { RunLiveController, RunOwnerGuard } from './run-live.controller';
import { RunBatchesController } from './run-batches.controller';
import { RunsStartController } from './runs-start.controller';
import { KgraphModule } from '../kgraph/kgraph.module';
import { ProfileSigninWarnings } from '../fleet/signin-warnings';
import { WebSearchModule } from '../web-search/web-search.module';
import { DecisionGateModule } from '../decision-model/decision-gate.module';
import { DecisionModelCoreModule } from '../decision-model/decision-model-core.module';
import { CallsModule } from '../voice/calls/calls.module';
import { VoiceModule } from '../voice/voice.module';

/**
 * The goal runner: an AI tool loop that drives a fabric browser toward a
 * run's goal, pausing for people through handoffs. It needs the AI slice
 * (its configured AiModule); the job queue is global.
 */
@Module({
  // Web search (E50.7) is mounted with the credentials slice, like its keys (app.module.ts): without it no run is offered web search.
  // The secrets module is mounted only with the credentials and notifications slices (app.module.ts): without it a run never signs in from a saved login.
  // The decision model's services (E62.8): a run's agent mode, resolved once into its policy snapshot (no route).
  // The agent file store (E57.12): the file tools' store. It is offered to a run only while `files.enabled` and the storage slice are on.
  imports: [AiModule, FabricModule, TasksModule, QuestionsModule, PoliciesModule, MemoriesModule, ApprovalsModule, KgraphModule, AgentFilesModule, DecisionModelCoreModule, DecisionGateModule, CallsModule, ...(isSliceEnabled('credentials') ? [WebSearchModule, VoiceModule] : []), ...(isSliceEnabled('credentials') && isSliceEnabled('notifications') ? [SecretsModule, ConnectionsModule] : [])],
  controllers: [RunsStartController, RunLiveController, RunBatchesController],
  providers: [RunOwnerGuard, ProfileSigninWarnings, GoalRunnerService, GoalRunHandler, HandoffCheckHandler, HandoffCheckTask],
  exports: [GoalRunnerService],
})
export class RunnerModule {}
