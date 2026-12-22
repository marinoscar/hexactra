// The chat routes' inputs (#483). A chat's run settings (profile, machine,
// agent policy) mean what they mean on a task (tasks.schemas.ts).
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { MAX_GIVEN_FILES } from '../agent-files/given-files';
import { connectionSelectionsField } from '../connections/agent-connections';
import { policyRefSchema } from '../policies/policies.schemas';
import { domainSchema } from '../tasks/tasks.schemas';

export const CHAT_STATUSES = ['active', 'archived'] as const;
export const CHAT_TITLE_MAX = 200;
export const CHAT_MESSAGE_MAX = 8000;
export const CHATS_PAGE_MAX = 100;
/** The most messages one read returns; a longer thread is read in increments with `afterSeq`. */
export const CHAT_MESSAGES_MAX = 500;

const title = z.string().trim().max(CHAT_TITLE_MAX);
const runSettings = {
  profile: z.string().trim().min(1).max(32).describe('The browser profile the chat\'s runs use.'),
  hostId: z.uuid().nullable().describe('The machine the chat\'s runs prefer; `null` lets the console choose.'),
  hostFallback: z.boolean().describe('Whether a run may use another machine when the preferred one is offline.'),
  policyId: policyRefSchema.nullable().describe("The agent policy of the chat's runs: an own policy's UUID or `builtin:<key>`. `null` follows the user's default policy."),
  allowedDomains: z.array(domainSchema).max(50).describe("Sites the chat's runs may visit, as on a task; empty (the default) is any site."),
  confirmRiskyActions: z.boolean().describe('Ask the owner before a purchase or another step that is hard to undo. On by default in a chat.'),
  useSavedLogins: z.boolean().meta({ deprecated: true }).describe("Deprecated (E58.10, #1227): accepted and ignored; always `true` in a response. A chat's runs sign in from the owner's saved logins whenever the deployment's secrets switch is on and the owner's provider is ready."),
  useSavedIdentity: z.boolean().meta({ deprecated: true }).describe("Deprecated (E58.10, #1227): accepted and ignored; always `true` in a response. Saved identity details are always on with saved logins when the provider holds them."),
  useSavedCards: z.boolean().describe("Let the chat's runs pay with a saved card (E37.7) under the owner's per-merchant approval and amount limit: the agent never sees a card value. Off by default."),
  recordVideo: z.boolean().describe("Record a video of the chat's runs (epic #755). A new chat starts from what the owner last chose (off at first). The video is not masked: anything on the page or typed into it is visible; only the owner can watch it."),
  recordCalls: z.boolean().describe("Record the audio of the chat's phone calls (#1599); only the owner can play it. A new chat starts from what the owner last chose in a chat, else their Phone settings (off by default)."),
  connectionsMode: z.enum(['all', 'listed']).meta({ deprecated: true }).describe('Deprecated (E50.17): accepted and ignored for one release (#969 added it). A chat may use everything its owner switched on in Accounts and tools.'),
  connections: connectionSelectionsField,
};

/** `GET /chats`. */
export const listChatsSchema = z.object({
  status: z.enum(CHAT_STATUSES).default('active').describe('`active` (the default) or `archived`.'),
  cursor: z.string().min(1).max(400).optional().describe("The previous page's `nextCursor`. Opaque: do not parse or build it."),
  limit: z.coerce.number().int().min(1).max(CHATS_PAGE_MAX).default(30).describe(`Rows to return: 1 to ${CHATS_PAGE_MAX}. Default 30.`),
});

/**
 * `POST /chats`: every field optional; the title comes from the first message when it is absent. The profile, machine, policy and
 * recording settings left out start from what the owner last chose (#1626).
 */
export const createChatSchema = z.object({
  title: title.optional(),
  profile: runSettings.profile.optional(),
  hostId: runSettings.hostId.optional(),
  hostFallback: runSettings.hostFallback.optional(),
  policyId: runSettings.policyId.optional(),
  allowedDomains: runSettings.allowedDomains.optional(),
  confirmRiskyActions: runSettings.confirmRiskyActions.optional(),
  useSavedLogins: runSettings.useSavedLogins.optional(),
  useSavedIdentity: runSettings.useSavedIdentity.optional(),
  useSavedCards: runSettings.useSavedCards.optional(),
  recordVideo: runSettings.recordVideo.optional(),
  recordCalls: runSettings.recordCalls.optional(),
  connectionsMode: runSettings.connectionsMode.optional(),
  connections: runSettings.connections.optional(),
});

/** `PATCH /chats/:id`: at least one field. `status` archives and unarchives. */
export const updateChatSchema = z
  .object({
    title: title.min(1).optional(),
    status: z.enum(CHAT_STATUSES).optional(),
    profile: runSettings.profile.optional(),
    hostId: runSettings.hostId.optional(),
    hostFallback: runSettings.hostFallback.optional(),
    policyId: runSettings.policyId.optional(),
  allowedDomains: runSettings.allowedDomains.optional(),
  confirmRiskyActions: runSettings.confirmRiskyActions.optional(),
  useSavedLogins: runSettings.useSavedLogins.optional(),
  useSavedIdentity: runSettings.useSavedIdentity.optional(),
  useSavedCards: runSettings.useSavedCards.optional(),
  recordVideo: runSettings.recordVideo.optional(),
  recordCalls: runSettings.recordCalls.optional(),
  connectionsMode: runSettings.connectionsMode.optional(),
  connections: runSettings.connections.optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, { message: 'Nothing to update' });

/** `GET /chats/:id`. */
export const getChatSchema = z.object({
  afterSeq: z.coerce.number().int().min(0).default(0).describe('Only messages with a `seq` greater than this: `0` (the default) is the whole thread.'),
});

/** `POST /chats/:id/messages`. */
export const postMessageSchema = z.object({
  text: z.string().trim().min(1).max(CHAT_MESSAGE_MAX).describe('What the owner wrote. Never a password or a code: the agent asks for those through a request.'),
  fileIds: z
    .array(z.string().trim().min(1).max(64))
    .max(MAX_GIVEN_FILES)
    .optional()
    .describe(
      `Files of your agent storage to attach to the message (E57.6), by id or handle (\`POST /files\` first), at most ${MAX_GIVEN_FILES}. Each must be yours, stored (\`ready\`) and not expired: otherwise nothing is sent and the answer is \`404 FILE_NOT_FOUND\`, \`410 FILE_EXPIRED\`, \`409 FILE_NOT_READY\` or \`409 FILES_OFF\`. The chat reads each as a handle, a name, a type and a size, and a job it starts is given them. A file stays in your storage for every other chat and run.`,
    ),
});

/** `POST /chats/:id/task-link`: the task that was saved from the chat. */
export const linkTaskSchema = z.object({
  taskId: z.uuid().describe('A task of the caller, saved from this chat.'),
});

export class LinkTaskDto extends createZodDto(linkTaskSchema) {}
export class ListChatsDto extends createZodDto(listChatsSchema) {}
export class CreateChatDto extends createZodDto(createChatSchema) {}
export class UpdateChatDto extends createZodDto(updateChatSchema) {}
export class GetChatDto extends createZodDto(getChatSchema) {}
export class PostMessageDto extends createZodDto(postMessageSchema) {}
