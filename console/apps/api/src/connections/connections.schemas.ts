// Request and response shapes of `/api/connections` (E39.2, #599). Responses describe what the services return; none has a field
// that can hold a token, a scope string, a verifier or a message from a provider.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { MATRIX_COLUMNS } from './capability-matrix';
import { CAPABILITIES, CAPABILITY_GROUPS, CONNECTION_PROVIDER_IDS, MAX_LABEL_LENGTH } from './connections.constants';

const capability = z.enum(CAPABILITIES);
const group = z.enum(CAPABILITY_GROUPS);
const provider = z.enum(CONNECTION_PROVIDER_IDS);
const label = z
  .string()
  .trim()
  .min(1)
  .max(MAX_LABEL_LENGTH)
  .regex(/^[^\u0000-\u001f\u007f]+$/, 'No control characters');
const returnTo = z.string().max(200).optional().describe('A path on this console to return to after the consent (default `/settings/connections`).');
const iso = z.string().describe('ISO 8601 timestamp');

export const authorizeSchema = z
  .object({
    provider: provider.describe('`google` or `microsoft`.'),
    capabilities: z.array(capability).min(1).max(CAPABILITIES.length).describe('What the account may be used for. A write capability brings its read capability.'),
    label: label.optional().describe('What you call it ("Work", "Personal"). Defaults to the provider and the account.'),
    loginHint: z.string().trim().min(3).max(320).optional().describe('The account to pre-select at the provider (the email). Connecting the same account again updates its connection.'),
    returnTo,
  })
  .strict();
export class AuthorizeConnectionDto extends createZodDto(authorizeSchema) {}

export const updateConnectionSchema = z
  .object({
    label: label.optional(),
    capabilities: z.array(capability).max(CAPABILITIES.length).optional().describe('The full set of switches. Turning one off is immediate; adding one the provider has not granted starts a consent for everything that will be on (`consent.authorizeUrl`).'),
    defaultFor: z.array(group).max(CAPABILITY_GROUPS.length).optional().describe('The groups (`mail`, `calendar`, `docs`, `contacts`) this account is the default for. At most one default per provider and group: it is taken from the other account.'),
    returnTo,
  })
  .strict();
export class UpdateConnectionDto extends createZodDto(updateConnectionSchema) {}

export const connectionIdParamSchema = z.object({ id: z.string().uuid() });
export class ConnectionIdParamDto extends createZodDto(connectionIdParamSchema) {}

export const callbackParamSchema = z.object({ provider: z.string().max(20) });
export class CallbackParamDto extends createZodDto(callbackParamSchema) {}

export const callbackQuerySchema = z.object({
  code: z.string().max(4096).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(100).optional(),
  error_description: z.string().max(1000).optional(),
  iss: z.string().max(2048).optional(),
  scope: z.string().max(4096).optional(),
  authuser: z.string().max(20).optional(),
  prompt: z.string().max(100).optional(),
  hd: z.string().max(255).optional(),
  session_state: z.string().max(500).optional(),
  client_info: z.string().max(2000).optional(),
  // Microsoft, after an administrator's approval of the app (E39.14).
  admin_consent: z.string().max(20).optional(),
  tenant: z.string().max(100).optional(),
});
export class CallbackQueryDto extends createZodDto(callbackQuerySchema) {}

export const connectionViewSchema = z.object({
  id: z.string().uuid(),
  provider: z.enum(['google', 'microsoft', 'mcp']),
  label: z.string(),
  accountEmail: z.string(),
  accountName: z.string().nullable(),
  capabilities: z.array(capability).describe('The switches that are on.'),
  granted: z.array(capability).describe('What the provider granted. Switching one of these on needs no new consent; a permission stays granted at the provider until the account is disconnected.'),
  defaultFor: z.array(group),
  status: z.enum(['active', 'paused', 'needs_reconnect', 'revoked']),
  statusReason: z.string().nullable().describe('A stable code (`GRANT_REVOKED`, ...), never a message.'),
  connectedAt: iso,
  lastUsedAt: iso.nullable(),
  lastRefreshAt: iso.nullable(),
  mcp: z
    .object({
      url: z.string(),
      auth: z.enum(['none', 'bearer', 'header', 'oauth']),
      serverName: z.string().nullable(),
      tools: z.object({ total: z.number().int(), enabled: z.number().int(), needsReview: z.number().int().describe('Tools that are new or changed since you last decided: they are off until you review them.') }),
      toolsFetchedAt: iso.nullable(),
      purpose: z.string().nullable().describe("What the server is for (E41.5): its own instructions (cleaned, at most 300 characters), else its first enabled tool titles. The server's words: render as text."),
    })
    .optional()
    .describe('MCP servers only (`provider: mcp`): the address, how it signs in and what its tools stand at. Never a secret.'),
  drive: z
    .object({
      scope: z.enum(['narrow', 'full']).describe('`full`: the whole Drive (Google `drive`). `narrow`: only files the app created or the owner picked (`drive.file`).'),
      reconnectForFull: z.boolean().describe('The administrator asks for the whole Drive and this connection was made with the narrow permission: reconnect to give Hexactra your whole Drive. It keeps working narrow until then.'),
    })
    .optional()
    .describe('Google only (E58.4): the Drive permission this connection was granted.'),
});
export class ConnectionResponseDto extends createZodDto(connectionViewSchema) {}

const usageSchema = z.object({ kind: z.string(), id: z.string(), name: z.string() });
export const connectionDetailSchema = connectionViewSchema.extend({ usedBy: z.array(usageSchema).describe('What uses this connection (tasks, deliveries): removing it clears these and they show "connection removed".') });
export class ConnectionDetailResponseDto extends createZodDto(connectionDetailSchema) {}

export const consentSchema = z.object({
  authorizeUrl: z.string().describe("Send the browser here: the provider's consent screen. The flow is bound to this browser by an HttpOnly cookie set on this response."),
  expiresAt: iso.describe('The flow must finish by then (10 minutes).'),
});
export class AuthorizeResponseDto extends createZodDto(consentSchema) {}

export const updateResultSchema = z.object({ connection: connectionViewSchema, consent: consentSchema.nullable() });
export class UpdateConnectionResponseDto extends createZodDto(updateResultSchema) {}

export const testResultSchema = z.object({
  results: z.array(z.object({ capability: capability, ok: z.boolean(), code: z.string().nullable().describe('A closed reason code when it failed (`UNAUTHORIZED`, `FORBIDDEN`, `UNAVAILABLE`, ...).'), api: z.string().optional().describe('With `API_DISABLED`: the API to enable at the provider (`gmail.googleapis.com`, `drive.googleapis.com`, ...), from a closed list.') })),
});
export class TestConnectionResponseDto extends createZodDto(testResultSchema) {}

export const removeResultSchema = z.object({
  revoked: z.boolean().describe('The provider confirmed the revocation. `false`: it could not be asked; remove the app in the provider\'s account settings. The tokens here are deleted either way.'),
  clearedReferences: z.number().int().describe('How many tasks or deliveries referenced it and now show "connection removed".'),
});
export class RemoveConnectionResponseDto extends createZodDto(removeResultSchema) {}

const accountTypeSchema = z.object({ id: z.string(), label: z.string(), supported: z.boolean(), note: z.string() });
export const providerAvailabilitySchema = z.object({
  provider: provider,
  displayName: z.string(),
  ready: z.boolean().describe('The provider can be connected now.'),
  reason: z.enum(['not_installed', 'disabled', 'not_configured']).nullable().describe('Why not: the code is not installed, the administrator switched it off, or the setup is unfinished.'),
  accountTypes: z.array(accountTypeSchema).describe('Which kinds of account work, and what to know before starting.'),
  matrixColumns: z.array(z.enum(MATRIX_COLUMNS)).describe('The kinds of account the capability matrix distinguishes at this provider.'),
  capabilityMatrix: z
    .array(
      z.object({
        method: z.string().describe('`mail.search`, `calendar.createEvent`, `documents.appendRows`, ...'),
        service: z.enum(['mail', 'calendar', 'documents', 'contacts']),
        effect: z.enum(['read', 'write']),
        capability: capability.describe('The switch the method needs.'),
        support: z.record(z.string(), z.object({ support: z.enum(['supported', 'limited', 'unsupported']), note: z.string().optional() })).describe('Per matrix column: whether the method works, and how it is limited or why it is not supported.'),
      }),
    )
    .describe('What each kind of account can do, per method. A method marked `unsupported` fails with `NOT_SUPPORTED`; do not offer it.'),
  adminConsentUrl: z.string().nullable().describe('Microsoft: the address an administrator of the owner\'s organization opens to approve the app for everyone. Null elsewhere.'),
});
export class ProviderAvailabilityResponseDto extends createZodDto(providerAvailabilitySchema) {}

// ---- the administrator's apps ----

export const saveAppSchema = z
  .object({
    enabled: z.boolean().optional().describe('Whether owners may connect this provider. Off by default.'),
    clientId: z.string().trim().min(1).max(300).nullable().optional().describe('The OAuth client id of the app you registered. `null` clears it.'),
    clientSecret: z.string().min(1).max(1000).optional().describe('The client secret. Write-only; omit it to keep the stored one. Microsoft: it replaces a certificate in use.'),
    tenant: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9.-]+$/)
      .optional()
      .describe("Microsoft only: `common` (any account), `organizations` (any work or school account), `consumers` (personal accounts), or one organization: its tenant id or one of its domains (saved as the tenant id; `CONNECTION_TENANT_NOT_FOUND` when Microsoft does not know it). With one organization, accounts of any other are refused and those connected before are no longer used."),
    driveScope: z
      .enum(['narrow', 'full'])
      .optional()
      .describe("Google only (E58.4): the Drive permission the consent asks for. `full` (default): Google's `drive` scope, the whole Drive (a restricted scope: add it on the consent screen's Data access page and put the app In production). `narrow`: `drive.file`, only files the app created or the owner picked. A connection keeps what it was granted until it is reconnected."),
  })
  .strict();
export class SaveConnectionAppDto extends createZodDto(saveAppSchema) {}

export const providerParamSchema = z.object({ provider: provider });
export class ProviderParamDto extends createZodDto(providerParamSchema) {}

const certificateSchema = z.object({
  thumbprint: z.string().describe('As the Entra admin center lists it (SHA-1, upper-case hex).'),
  expiresAt: iso,
  pem: z.string().describe('The public certificate to upload to the app registration. Never the private key.'),
});

export const adminProviderSchema = z.object({
  provider: provider,
  displayName: z.string(),
  enabled: z.boolean(),
  clientId: z.string().nullable(),
  hasClientSecret: z.boolean().describe('A client secret is stored (never returned).'),
  tenant: z.string().nullable(),
  certificate: z
    .object({ active: certificateSchema.nullable().describe('The certificate the app signs in with, instead of a client secret.'), next: certificateSchema.nullable().describe('Generated and waiting: upload it, then activate it.') })
    .nullable()
    .describe('Microsoft only (E39.14). Null elsewhere.'),
  adminConsentUrl: z.string().nullable().describe('Microsoft only: where an Entra administrator approves the app for the whole organization; it returns to the administrator page. Null until a client id is set.'),
  orgApprovalUrl: z.string().nullable().describe('The same approval, as a link to send to an Entra administrator who does not use this console.'),
  driveScope: z.enum(['narrow', 'full']).nullable().describe('Google only (E58.4): the Drive permission the consent asks for. Null elsewhere.'),
  installed: z.boolean().describe('The code for this provider is installed on this deployment.'),
  redirectUri: z.string().describe('The redirect URI to register at the provider for this app.'),
  setupSteps: z.array(z.string()),
  accountTypes: z.array(accountTypeSchema),
});
export class AdminProviderResponseDto extends createZodDto(adminProviderSchema) {}
