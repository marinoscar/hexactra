import { Module } from '@nestjs/common';

import { ConnectionsModule } from '../connections/connections.module';
import { ApprovalsModule } from '../approvals/approvals.module';
import { AiModule } from '../platform/ai/ai.config';
import { MemoriesModule } from '../memories/memories.module';
import { PoliciesModule } from '../policies/policies.module';
import { QuestionsModule } from '../questions/questions.module';
import { isSliceEnabled } from '../platform/slices/manifest';
import { TasksModule } from '../tasks/tasks.module';
import { ChatOwnerGuard, ChatStreamController, ChatStreamService } from './chat-stream.controller';
import { ChatTaskDraftService } from './chat-task-draft.service';
import { ChatResults } from './chat-results.service';
import { ChatTurnHandler, ChatTurnQueue } from './chat-turn.job';
import { ChatTitleHandler } from './chat-title.job';
import { ChatTitleService } from './chat-title.service';
import { ChatTurnService } from './chat-turn.service';
import { ChatController } from './chat.controller';
import { ChatFiles } from './chat-files';
import { ChatRemembered } from './chat-remembered';
import { FleetModule } from '../fleet/fleet.module';
import { ChatService } from './chat.service';
import { AgentFilesModule } from '../agent-files/agent-files.module';
import { WebSearchModule } from '../web-search/web-search.module';
import { VoiceModule } from '../voice/voice.module';

/**
 * Chats (#482): conversations and their messages, and the turn engine that
 * answers a message or starts a browser run for it (#484). It needs the AI
 * slice (its configured AiModule); the job queue is global.
 */
@Module({
  imports: [AiModule, AgentFilesModule, FleetModule, TasksModule, PoliciesModule, QuestionsModule, MemoriesModule, ApprovalsModule, ...(isSliceEnabled('credentials') ? [WebSearchModule, VoiceModule] : []), ...(isSliceEnabled('credentials') && isSliceEnabled('notifications') ? [ConnectionsModule] : [])],
  // ChatStreamController first: its fixed `:id/stream` path is declared before the `:id` routes.
  controllers: [ChatStreamController, ChatController],
  providers: [ChatOwnerGuard, ChatStreamService, ChatTaskDraftService, ChatFiles, ChatRemembered, ChatService, ChatResults, ChatTurnService, ChatTurnQueue, ChatTurnHandler, ChatTitleService, ChatTitleHandler],
  exports: [ChatService, ChatFiles, ChatTurnService, ChatResults, ChatTaskDraftService, ChatTurnQueue],
})
export class ChatModule {}
