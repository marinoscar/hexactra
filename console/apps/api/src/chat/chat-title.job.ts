import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JobHandlerRegistry, type Job, type JobHandler } from '@marinoscar/platform-api/jobs';

import { CHAT_TITLE_JOB, CHAT_TITLE_MAX_RUNTIME_MS, type ChatTitlePayload } from './chat-title.enqueue';
import { ChatTitleService } from './chat-title.service';

/** `chat.title.write`: writes one chat's short title (E55.3). Server-only (the AI slice). One attempt: the chat keeps its first name otherwise. */
@Injectable()
export class ChatTitleHandler implements JobHandler, OnModuleInit {
  readonly type = CHAT_TITLE_JOB;
  readonly label = 'Write a short title for a chat';
  readonly profile = { maxRuntimeMs: CHAT_TITLE_MAX_RUNTIME_MS, maxAttempts: 1 };
  private readonly log = new Logger(ChatTitleHandler.name);

  constructor(
    private readonly registry: JobHandlerRegistry,
    private readonly titles: ChatTitleService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async process(job: Job): Promise<void> {
    const p = job.payload as unknown as ChatTitlePayload;
    const outcome = await this.titles.write(p.conversationId, p.userId, p.orgId ?? job.orgId ?? null);
    this.log.log(`job ${job.id}: chat ${p.conversationId} title ${outcome}`);
  }
}
