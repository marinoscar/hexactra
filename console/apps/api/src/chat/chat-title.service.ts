import { Injectable, Logger, Optional } from '@nestjs/common';
import { AiError, AiService, aiErrorLogDetails } from '@marinoscar/platform-api/ai';

import { HelperModels } from '../ai-helpers/helper-models';
import { PrismaService } from '../prisma/prisma.service';
import { cleanTitle, TITLE_INSTRUCTIONS, titleInput } from '../run-titles/title-text';
import { CHAT_TITLE_FEATURE_ID } from './chat-title.feature';
import { titleFromMessage } from './chat.service';

export type ChatTitleOutcome = 'written' | 'off' | 'kept' | 'gone' | 'empty' | 'failed';

/**
 * Writes a chat's short title (E55.3, #1096), in its own job.
 *
 * A chat is named at once from its first message, cut to 80 characters
 * (`titleFromMessage`), exactly as before. This job replaces that name with a
 * few words from the owner's title model, and ONLY while the chat still has
 * that first name: a chat the owner renamed, or created with a title, keeps
 * theirs.
 *
 * - The model reads the first message, masked (`titleInput`); never another
 *   message, a run, a page or a secret. Its answer is cleaned and masked.
 * - A title is a label: the chat's turns never read it.
 * - Off with `aiHelpers.chatTitles`; a failure leaves the chat named as before.
 *   Only an ordinary chat is named, never a task builder's conversation.
 */
@Injectable()
export class ChatTitleService {
  private readonly log = new Logger(ChatTitleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly helpers: HelperModels,
    @Optional() private readonly ai?: AiService,
  ) {}

  async write(conversationId: string, userId: string, orgId: string | null): Promise<ChatTitleOutcome> {
    try {
      if (!this.ai) return 'off';
      if (!(await this.helpers.settings(userId)).chatTitles) return 'off';
      const db = this.prisma.forUser({ userId });
      const chat = await db.conversation.findFirst({ where: { id: conversationId, mode: 'chat' }, select: { id: true, title: true } });
      if (!chat) return 'gone';
      const first = await this.prisma.chatMessage.findFirst({ where: { conversationId: chat.id, role: 'user', kind: 'text' }, orderBy: { seq: 'asc' }, select: { text: true } });
      if (!first?.text.trim()) return 'empty';
      // The name the first message gave the chat. Anything else is the owner's own title.
      const provisional = titleFromMessage(first.text);
      if (chat.title !== provisional) return 'kept';
      const target = await this.helpers.target(userId, 'title');
      const response = await this.ai.forUser(userId, { feature: CHAT_TITLE_FEATURE_ID, ...(orgId ? { orgId } : {}) }).respond({ ...target, instructions: TITLE_INSTRUCTIONS, input: titleInput(first.text), maxOutputTokens: 400 });
      const title = cleanTitle(response.outputText);
      if (!title) return 'empty';
      // Only while it is still the first name: a rename made while the model answered wins.
      const wrote = await db.conversation.updateMany({ where: { id: chat.id, title: provisional }, data: { title } });
      return wrote.count ? 'written' : 'kept';
    } catch (e) {
      const detail = e instanceof AiError ? `(${e.code}) ${aiErrorLogDetails(e)}`.trimEnd() : e instanceof Error ? e.message : String(e);
      this.log.warn(`chat ${conversationId}: no title written: ${detail}`);
      return 'failed';
    }
  }
}
