import { Logger } from '@nestjs/common';
import { JobsService, registerJobReason } from '@marinoscar/platform-api/jobs';

// The chat title job (E55.3, #1096): its type and enqueue helper, apart from the handler.

/** Permanent job type (never rename once jobs exist). */
export const CHAT_TITLE_JOB = 'chat.title.write';
export const CHAT_TITLE_REASON = { id: 'chat_title', label: 'A chat got its first message: write its short title' } as const;
registerJobReason(CHAT_TITLE_REASON);

export const CHAT_TITLE_MAX_RUNTIME_MS = 60_000;

export interface ChatTitlePayload {
  conversationId: string;
  userId: string;
  orgId: string | null;
}

const log = new Logger('ChatTitle');

/** Queue the title of a chat that just got its first message. It never throws: a title that cannot be queued leaves the chat named as before. */
export async function enqueueChatTitle(jobs: JobsService | undefined, payload: ChatTitlePayload): Promise<void> {
  if (!jobs) return;
  try {
    await jobs.enqueue({ type: CHAT_TITLE_JOB, reason: CHAT_TITLE_REASON.id, subjectType: 'chat_title', subjectId: payload.conversationId, orgId: payload.orgId, payload: { ...payload } });
  } catch (e) {
    log.warn(`chat ${payload.conversationId}: its title was not queued: ${e instanceof Error ? e.message : String(e)}`);
  }
}
