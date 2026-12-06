// The REST shapes of the decision model's settings (E62.15, #1412): `GET|PUT /api/admin/decision-model`, `POST /api/admin/decision-model/test`
// and `GET|PUT /api/me/decision-model`. Nothing here ever carries a key, an address or a provider's message.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { DECISION_TEST_CODES } from './decision-backend-tester';
import { decisionModelSystemSettingsSchema, USER_DEFAULT_MODES } from './decision-model.settings';

const backendSchema = z.object({
  id: z.string().describe('The backend id, as stored in `backend`.'),
  label: z.string().describe('Its name.'),
  models: z.array(z.object({ id: z.string().describe('A pinned model id, as stored in `model`.'), label: z.string() })).describe('Its models.'),
  defaultModel: z.string().describe('The model chosen when the backend is.'),
  keyProvider: z.string().describe("Whose key pays: the AI provider (`keySource: ai_provider`, the organisation's or the deployment's key, Administration → AI), or the name of the service credential `decision_model.<keyProvider>` (`keySource: service_credential`)."),
  keySource: z.enum(['ai_provider', 'service_credential']).describe("Where the key comes from: the AI service's provider keys, or a service credential set on the Decision model page."),
  keyRequired: z.boolean().describe('False only for a self-hosted service, which may take no key.'),
  settings: z.array(z.enum(['cloudflareAccountId', 'selfHostedBaseUrl'])).describe('The settings this backend needs besides its model.'),
});

export const decisionModelAdminSchema = decisionModelSystemSettingsSchema.extend({
  keyPresent: z.boolean().describe("Whether the chosen backend has a key to pay with: the organisation's key for its provider, or the deployment's (true for a backend that needs none). Never the key."),
  configured: z.boolean().describe('Whether the chosen backend has every setting it needs (the Cloudflare account id, the self-hosted address).'),
  backends: z.array(backendSchema).describe('The backends this build has. OpenAI Decisions is the default; Cloudflare Clef, TypeSafe Jev and a self-hosted service speak the Jev format.'),
});
export type DecisionModelAdminView = z.infer<typeof decisionModelAdminSchema>;

export const putDecisionModelAdminSchema = decisionModelSystemSettingsSchema.partial().strict();

export const decisionModelTestBodySchema = z
  .object({
    backend: z.string().min(1).max(64).optional().describe('The backend to test; the saved one when absent.'),
    model: z.string().min(1).max(128).optional().describe("The model to test; the saved one (or the backend's default) when absent."),
    cloudflareAccountId: decisionModelSystemSettingsSchema.shape.cloudflareAccountId.optional().describe('The Cloudflare account id to test with; the saved one when absent.'),
    selfHostedBaseUrl: decisionModelSystemSettingsSchema.shape.selfHostedBaseUrl.optional().describe('The self-hosted address to test with; the saved one when absent.'),
    selfHostedPrivate: decisionModelSystemSettingsSchema.shape.selfHostedPrivate.optional().describe('Whether that address is on your private network; the saved value when absent.'),
  })
  .strict();

export const decisionModelTestResultSchema = z.object({
  ok: z.boolean().describe('Whether the synthetic question was answered.'),
  code: z.enum(DECISION_TEST_CODES).describe('A closed code: never a provider message.'),
  latencyMs: z.number().int().nonnegative().describe('How long the test took, in milliseconds.'),
  backend: z.string(),
  model: z.string(),
});
export type DecisionModelTestResult = z.infer<typeof decisionModelTestResultSchema>;

export const decisionModelMeSchema = z.object({
  adminEnabled: z.boolean().describe("Your administrator's switch. While it is off every run is Standard and these settings are hidden."),
  available: z.boolean().describe("The administrator's switch is on and the backend has a key: your switch takes effect."),
  enabled: z.boolean().describe('Your own switch: use the decision model for your runs. Off by default.'),
  defaultMode: z.enum(USER_DEFAULT_MODES).describe('Your default way of running, for every run whose policy says "Use my default". Standard by default.'),
});
export type DecisionModelMeView = z.infer<typeof decisionModelMeSchema>;

export const putDecisionModelMeSchema = z
  .object({
    enabled: z.boolean().optional().describe('Use the decision model for your runs.'),
    defaultMode: z.enum(USER_DEFAULT_MODES).optional().describe('Your default way of running: standard, decision_model or compare.'),
  })
  .strict();

export class DecisionModelAdminResponseDto extends createZodDto(decisionModelAdminSchema) {}
export class PutDecisionModelAdminDto extends createZodDto(putDecisionModelAdminSchema) {}
export class DecisionModelTestBodyDto extends createZodDto(decisionModelTestBodySchema) {}
export class DecisionModelTestResponseDto extends createZodDto(decisionModelTestResultSchema) {}
export class DecisionModelMeResponseDto extends createZodDto(decisionModelMeSchema) {}
export class PutDecisionModelMeDto extends createZodDto(putDecisionModelMeSchema) {}
