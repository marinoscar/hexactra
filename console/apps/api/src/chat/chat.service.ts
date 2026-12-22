import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { RecordCallsDefault } from '../voice/record-calls-default';
import { Prisma, type ChatMessage, type ChatMessageKind, type ChatMessageRole, type Conversation } from '@prisma/client';

import type { ConnectionSelectionView } from '../connections/agent-connections';
import { PoliciesService } from '../policies/policies.service';
import { PrismaService } from '../prisma/prisma.service';
import { RunDeleteService } from '../tasks/run-delete.service';
import { LIVE_RUN_STATUSES } from '../tasks/runs.schemas';
import { withRequestOutcomes } from '../questions/chat-request-record';
import { ChatFiles, withMessageFiles, type ChatMessageFileView } from './chat-files';
import { ChatRemembered } from './chat-remembered';
import type { GivenFile } from '../agent-files/given-files';
import './chat.errors';
import { CHAT_MESSAGES_MAX, CHAT_TITLE_MAX, type CreateChatDto, type ListChatsDto, type UpdateChatDto } from './chat.schemas';

/** A conversation as the API answers it: no owner column, no sequence counter. */
export interface ChatView {
  id: string;
  title: string;
  status: Conversation['status'];
  profile: string;
  hostId: string | null;
  hostFallback: boolean;
  policyId: string | null;
  allowedDomains: string[];
  confirmRiskyActions: boolean;
  useSavedLogins: boolean;
  useSavedIdentity: boolean;
  useSavedCards: boolean;
  recordVideo: boolean;
  /** Record the audio of the chat's phone calls (#1599). */
  recordCalls: boolean;
  /** The connections the chat may use (E39.7). */
  /** Deprecated (E50.17): always `all`. */
  connectionsMode: 'all';
  /** Deprecated (E50.17): always empty. */
  connections: ConnectionSelectionView[];
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatMessageView {
  id: string;
  seq: number;
  role: ChatMessageRole;
  kind: ChatMessageKind;
  text: string;
  runId: string | null;
  meta: Prisma.JsonValue | null;
  createdAt: Date;
  /** The files the owner attached to the message (E57.6). Absent on a message without one. */
  files?: ChatMessageFileView[];
}

/** The live run of a chat, when it has one: what the list's dot and the thread's header show. */
export interface ChatLiveRun {
  id: string;
  status: (typeof LIVE_RUN_STATUSES)[number];
}

export interface ChatListItem extends ChatView {
  /** The start of the newest message, on one line; null for an empty chat. */
  preview: { role: ChatMessageRole; kind: ChatMessageKind; text: string } | null;
  liveRun: ChatLiveRun | null;
}

export interface ChatDetail extends ChatView {
  messages: ChatMessageView[];
  /** True when the thread has more messages after the last one returned. */
  hasMore: boolean;
  liveRun: ChatLiveRun | null;
  /** True while a turn is working on its reply (the conversation's lease is held). */
  thinking: boolean;
}

/** A message to append: what the turn engine (#484) and the routes write. */
export interface NewChatMessage {
  role: ChatMessageRole;
  kind?: ChatMessageKind;
  text?: string;
  runId?: string | null;
  meta?: Prisma.InputJsonValue;
}

const PREVIEW_MAX = 140;
const TITLE_FROM_MESSAGE_MAX = 80;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** A chat's title from its first message: one line, at most 80 characters. */
export function titleFromMessage(text: string): string {
  return clip(oneLine(text), Math.min(TITLE_FROM_MESSAGE_MAX, CHAT_TITLE_MAX));
}

function view(c: Conversation, connections: ConnectionSelectionView[] = []): ChatView {
  return { connectionsMode: 'all', connections, id: c.id, title: c.title, status: c.status, profile: c.profile, hostId: c.hostId, hostFallback: c.hostFallback, policyId: c.policyRef, allowedDomains: c.allowedDomains, confirmRiskyActions: c.confirmRiskyActions, useSavedLogins: c.useSavedLogins, useSavedIdentity: c.useSavedIdentity, useSavedCards: c.useSavedCards, recordVideo: c.recordVideo, recordCalls: c.recordCalls, lastMessageAt: c.lastMessageAt, createdAt: c.createdAt, updatedAt: c.updatedAt };
}
function messageView(m: ChatMessage): ChatMessageView {
  return { id: m.id, seq: m.seq, role: m.role, kind: m.kind, text: m.text, runId: m.runId, meta: m.meta, createdAt: m.createdAt };
}

interface ChatCursor {
  at: string;
  id: string;
}
const encodeCursor = (c: ChatCursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(text: string): ChatCursor {
  try {
    const c = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as Partial<ChatCursor>;
    if (typeof c.at === 'string' && typeof c.id === 'string' && !Number.isNaN(Date.parse(c.at)) && /^[0-9a-f-]{36}$/i.test(c.id)) return { at: c.at, id: c.id };
  } catch {
    // Falls through to the typed error.
  }
  throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'The cursor is not one a chats page returned. Start again from the first page' });
}

const notFound = () => new NotFoundException({ code: 'CHAT_NOT_FOUND', message: 'Chat not found' });

/**
 * Conversations and their messages (#483), always the caller's own: every
 * conversation query goes through `forUser()`, and a message is only reached
 * through a conversation that query returned. Another user's chat is "not
 * found", never "forbidden".
 */
@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runsDelete: RunDeleteService,
    @Optional() private readonly policies?: PoliciesService,
    /** The files attached to messages (E57.6). Absent: no message carries one. */
    @Optional() private readonly files?: ChatFiles,
    /** The owner's Record call audio default (#1599). Absent (no voice module): off. */
    @Optional() private readonly recordDefault?: RecordCallsDefault,
    /** The settings the owner last chose, which a new chat starts with (#1626). */
    @Optional() private readonly remembered?: ChatRemembered,
  ) {}

  private db(userId: string) {
    return this.prisma.forUser({ userId });
  }

  private async owned(userId: string, id: string): Promise<Conversation> {
    const c = await this.db(userId).conversation.findFirst({ where: { id } });
    if (!c) throw notFound();
    return c;
  }

  private async liveRuns(userId: string, conversationIds: string[]): Promise<Map<string, ChatLiveRun>> {
    const out = new Map<string, ChatLiveRun>();
    if (conversationIds.length === 0) return out;
    const rows = await this.db(userId).run.findMany({
      where: { conversationId: { in: conversationIds }, status: { in: [...LIVE_RUN_STATUSES] } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, status: true, conversationId: true },
    });
    // Oldest first, so the newest live run of a chat is the one that stays.
    for (const r of rows) out.set(r.conversationId!, { id: r.id, status: r.status as ChatLiveRun['status'] });
    return out;
  }

  /** One page of the user's chats, most recently active first. Rows never carry the messages. */
  async list(userId: string, q: ListChatsDto): Promise<{ items: ChatListItem[]; nextCursor: string | null }> {
    const after = q.cursor ? decodeCursor(q.cursor) : null;
    const rows = await this.db(userId).conversation.findMany({
      where: {
        // A task builder (E42) is a conversation too, but never a chat in the list.
        mode: 'chat',
        status: q.status,
        ...(after ? { OR: [{ lastMessageAt: { lt: new Date(after.at) } }, { lastMessageAt: new Date(after.at), id: { lt: after.id } }] } : {}),
      },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const ids = page.map((c) => c.id);
    const [last, live] = await Promise.all([
      ids.length
        ? this.prisma.chatMessage.findMany({ where: { conversationId: { in: ids } }, orderBy: [{ conversationId: 'asc' }, { seq: 'desc' }], distinct: ['conversationId'], select: { conversationId: true, role: true, kind: true, text: true } })
        : [],
      this.liveRuns(userId, ids),
    ]);
    const previews = new Map(last.map((m) => [m.conversationId, { role: m.role, kind: m.kind, text: clip(oneLine(m.text), PREVIEW_MAX) }]));
    const tail = page[page.length - 1];
    return {
      items: page.map((c) => ({ ...view(c), preview: previews.get(c.id) ?? null, liveRun: live.get(c.id) ?? null })),
      nextCursor: rows.length > q.limit && tail ? encodeCursor({ at: tail.lastMessageAt.toISOString(), id: tail.id }) : null,
    };
  }

  /** E50.17: a chat has no connection list (it may use everything the owner switched on); the deprecated field answers `[]`. */
  private withConnections(c: Conversation): Promise<ChatView> {
    return Promise.resolve(view(c));
  }

  async create(userId: string, input: CreateChatDto): Promise<ChatView> {
    await this.policies?.assertAssignable(userId, input.policyId);
    // The request's own value wins, then what the owner last chose (#1626), then the default.
    const last = (await this.remembered?.of(userId)) ?? {};
    const chosen = { profile: input.profile, hostId: input.hostId, hostFallback: input.hostFallback, policyId: input.policyId, recordVideo: input.recordVideo, recordCalls: input.recordCalls };
    const profile = input.profile ?? last.profile;
    const hostId = input.hostId !== undefined ? input.hostId : last.hostId;
    const hostFallback = input.hostFallback ?? last.hostFallback;
    const policyId = input.policyId !== undefined ? input.policyId : last.policyId;
    const recordVideo = input.recordVideo ?? last.recordVideo;
    // E50.17: the deprecated `connections` field is accepted and ignored; the chat may use everything the owner switched on.
    const c = await this.db(userId).conversation.create({
      data: {
        userId,
        title: input.title ?? '',
        ...(profile !== undefined ? { profile } : {}),
        ...(hostId !== undefined ? { hostId } : {}),
        ...(hostFallback !== undefined ? { hostFallback } : {}),
        ...(policyId !== undefined ? { policyRef: policyId } : {}),
        ...(input.allowedDomains !== undefined ? { allowedDomains: input.allowedDomains } : {}),
        ...(input.confirmRiskyActions !== undefined ? { confirmRiskyActions: input.confirmRiskyActions } : {}),
        // E58.10: `useSavedLogins` and `useSavedIdentity` are deprecated, accepted and ignored (always on; the columns default to true).
        ...(input.useSavedCards !== undefined ? { useSavedCards: input.useSavedCards } : {}),
        ...(recordVideo !== undefined ? { recordVideo } : {}),
        // Without a choice in a chat: the owner's Phone settings default (#1599).
        recordCalls: input.recordCalls ?? last.recordCalls ?? (await this.recordDefault?.of(userId)) ?? false,
      },
    });
    await this.remembered?.remember(userId, chosen, last);
    return this.withConnections(c);
  }

  /** The chat and its messages after `afterSeq`, oldest first (at most `CHAT_MESSAGES_MAX`). */
  async get(userId: string, id: string, afterSeq = 0): Promise<ChatDetail> {
    const c = await this.owned(userId, id);
    const [rows, live] = await Promise.all([
      this.prisma.chatMessage.findMany({ where: { conversationId: c.id, seq: { gt: afterSeq } }, orderBy: { seq: 'asc' }, take: CHAT_MESSAGES_MAX + 1 }).then((r) => withRequestOutcomes(this.prisma, r)),
      this.liveRuns(userId, [c.id]),
    ]);
    const page = rows.slice(0, CHAT_MESSAGES_MAX);
    const attached = this.files ? await this.files.forMessages(userId, page) : new Map<string, ChatMessageFileView[]>();
    return { ...(await this.withConnections(c)), messages: withMessageFiles(page.map(messageView), attached), hasMore: rows.length > CHAT_MESSAGES_MAX, liveRun: live.get(c.id) ?? null, thinking: c.turnLeaseUntil !== null && c.turnLeaseUntil > new Date() };
  }

  async update(userId: string, id: string, patch: UpdateChatDto): Promise<ChatView> {
    // E58.10: the deprecated `useSavedLogins` and `useSavedIdentity` are accepted and ignored.
    const { policyId, connections: _connections, connectionsMode: _mode, useSavedLogins: _logins, useSavedIdentity: _identity, ...fields } = patch;
    await this.policies?.assertAssignable(userId, policyId);
    const before = await this.owned(userId, id);
    const data: Prisma.ConversationUpdateManyMutationInput = { ...fields, ...(policyId !== undefined ? { policyRef: policyId } : {}) };
    const { count } = await this.db(userId).conversation.updateMany({ where: { id }, data });
    if (count === 0) throw notFound();
    // What the owner changed here is what the next new chat starts with (#1626). A task builder's conversation is not a chat.
    if (before.mode === 'chat') await this.remembered?.remember(userId, { ...patch }, { ...before, policyId: before.policyRef });
    return this.withConnections(await this.owned(userId, id));
  }

  /**
   * Delete the chat, its messages and its runs. A chat with a live run is not
   * deleted (409 `CHAT_RUN_LIVE`): a live run is never deleted, and a chat
   * removed under it would leave the run with nowhere to report.
   */
  async remove(userId: string, id: string, opts: { orgId?: string | null } = {}): Promise<void> {
    const c = await this.owned(userId, id);
    const runs = await this.db(userId).run.findMany({ where: { conversationId: c.id }, select: { id: true, status: true } });
    const live = () => new ConflictException({ code: 'CHAT_RUN_LIVE', message: 'A run of this chat is still live. Stop it first' });
    if (runs.some((r) => (LIVE_RUN_STATUSES as readonly string[]).includes(r.status))) throw live();
    if (runs.length > 0) {
      const done = await this.runsDelete.deleteByIds(userId, runs.map((r) => r.id), { orgId: opts.orgId });
      // A run went live between the check and the delete (a turn started it): leave the chat.
      if (done.skippedLive.length > 0) throw live();
    }
    const { count } = await this.db(userId).conversation.deleteMany({ where: { id: c.id } });
    if (count === 0) throw notFound();
  }

  /**
   * The owner's message. Names an untitled chat after its first message. Refused on an archived chat.
   * `fileIds` (E57.6): files of the owner's agent storage attached to the message, each checked first (the caller's own, stored, not
   * expired): a refusal writes nothing. The message and its links are written together.
   */
  async postUserMessage(userId: string, id: string, text: string, fileIds?: readonly string[] | null): Promise<ChatMessageView> {
    const c = await this.owned(userId, id);
    if (c.status === 'archived') throw new ConflictException({ code: 'CHAT_ARCHIVED', message: 'This chat is archived. Unarchive it to continue' });
    const files = fileIds?.length ? await this.attachable(userId, fileIds) : [];
    const message = await this.append(c.id, { role: 'user', kind: 'text', text }, { title: c.title === '' ? titleFromMessage(text) : undefined, files });
    return files.length ? { ...message, files: files.map((f) => ({ id: f.id, handle: f.handle, name: f.name, contentType: f.contentType, size: f.size, gone: false })).sort((a, b) => a.handle.localeCompare(b.handle)) } : message;
  }

  private async attachable(userId: string, fileIds: readonly string[]): Promise<GivenFile[]> {
    if (!this.files) throw new ConflictException({ code: 'FILES_OFF', message: 'Agent files are switched off.' });
    return this.files.check(userId, fileIds);
  }

  /** A task was saved from the chat: say so in the thread, once per task, with the task's id for the link. */
  async linkTask(userId: string, id: string, taskId: string): Promise<ChatMessageView> {
    const c = await this.owned(userId, id);
    const task = await this.db(userId).task.findFirst({ where: { id: taskId }, select: { id: true, name: true } });
    if (!task) throw new NotFoundException({ code: 'TASK_NOT_FOUND', message: 'Task not found' });
    const there = await this.prisma.chatMessage.findFirst({ where: { conversationId: c.id, role: 'system', meta: { path: ['taskId'], equals: task.id } } });
    if (there) return messageView(there);
    return this.append(c.id, { role: 'system', kind: 'text', text: `Saved as the task "${task.name}".`, meta: { taskId: task.id } });
  }

  /**
   * Append a message with the conversation's next `seq`. The counter is bumped
   * by the same UPDATE that reserves the number, under the row's lock, so
   * concurrent appends never share a `seq`. The caller has already established
   * that the conversation is the user's.
   *
   * `onceForRun`: write the message only if the conversation has none of its
   * kind for its run yet (a run's result is written once, whoever notices the
   * run ended). Checked under the same row lock; answers null when it exists.
   */
  async append(conversationId: string, message: NewChatMessage, opts?: { title?: string; files?: readonly GivenFile[] }): Promise<ChatMessageView>;
  async append(conversationId: string, message: NewChatMessage, opts: { title?: string; onceForRun: true }): Promise<ChatMessageView | null>;
  async append(conversationId: string, message: NewChatMessage, opts: { title?: string; onceForRun?: boolean; files?: readonly GivenFile[] } = {}): Promise<ChatMessageView | null> {
    const row = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      if (opts.onceForRun && message.runId) {
        // Take the conversation's row lock first, so two writers of the same result queue up here.
        // (A no-op UPDATE: it locks the row like SELECT ... FOR UPDATE, without raw SQL.)
        await tx.conversation.update({ where: { id: conversationId }, data: { nextSeq: { increment: 0 } }, select: { id: true } });
        const there = await tx.chatMessage.count({ where: { conversationId, runId: message.runId, kind: message.kind ?? 'text' } });
        if (there > 0) return null;
      }
      const c = await tx.conversation.update({
        where: { id: conversationId },
        data: { nextSeq: { increment: 1 }, lastMessageAt: now, ...(opts.title ? { title: opts.title } : {}) },
        select: { nextSeq: true },
      });
      const created = await tx.chatMessage.create({
        data: {
          conversationId,
          seq: c.nextSeq - 1,
          role: message.role,
          kind: message.kind ?? 'text',
          text: message.text ?? '',
          runId: message.runId ?? null,
          ...(message.meta !== undefined ? { meta: message.meta } : {}),
          createdAt: now,
        },
      });
      // The owner's attached files (E57.6), already checked: the links only. `chat_messages` holds nothing of them.
      if (opts.files?.length) await tx.chatMessageFile.createMany({ data: opts.files.map((f) => ({ messageId: created.id, fileId: f.id })) });
      return created;
    });
    return row ? messageView(row) : null;
  }
}
