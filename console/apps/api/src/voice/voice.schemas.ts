// Request and response shapes of `/api/voice` (E64.15, #1518). No response has a field that can hold a key or any part of one; the
// owner's instructions are returned to their owner only.
import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

import { VOICE_PROVIDER_KINDS } from './voice.auth';
import { voiceCombinationSchema, voiceSystemSettingsSchema, voiceUserSettingsPatchSchema, voiceUserSettingsSchema } from './voice.settings';

const combinationViewSchema = z.object({
  telephony: z.string(),
  voiceModel: z.string(),
  engine: z.string(),
  languages: z.array(z.enum(['en', 'es'])).describe('The languages of the voice model.'),
  transfer: z.boolean().describe('The engine can transfer a call to the owner.'),
  dtmf: z.boolean().describe('The engine can send keypad tones.'),
  voicemailDetection: z.boolean(),
  listen: z.boolean().describe('The engine offers a listen-in link.'),
});

const providerViewSchema = z.object({
  kind: z.enum(VOICE_PROVIDER_KINDS),
  id: z.string(),
  label: z.string(),
  credential: z.enum(['api_key', 'sip_login', 'ai_service', 'none']).describe('`api_key`/`sip_login`: a key kept as the service credential `keyRef` (set it with `PUT /api/service-credentials/admin/{service}/{name}`); `ai_service`: the AI settings\' key.'),
  hosts: z.array(z.string()),
  keyRef: z.object({ service: z.string(), name: z.string() }).nullable().describe('Where its key is kept; never the key.'),
  keyLabel: z.string().nullable().describe("The key field's label when the provider names it (the LiveKit engine: \"Voice worker key\"); null: the default."),
  keyHelp: z.string().nullable().describe("The key field's help when the provider names it; null: none."),
  sipPassword: z
    .object({ ref: z.object({ service: z.string(), name: z.string() }), label: z.string(), help: z.string() })
    .nullable()
    .describe('A SIP password beside the key (Telnyx): where it is kept (set it with `PUT /api/service-credentials/admin/{service}/{name}`), never the password; null: none.'),
  defaultEstimatedCostPerMinuteUsd: z.number().nullable().describe('The built-in ESTIMATE per minute, not a price.'),
  costPerMinuteUsd: z.number().nullable().describe("The administrator's own estimate per minute; null: the built-in one."),
  fields: z
    .array(
      z.object({
        name: z.string(),
        label: z.string(),
        help: z.string(),
        pattern: z.string().describe('The whole value must match this regular expression.'),
        maxLength: z.number().int(),
        required: z.boolean(),
        placeholder: z.string().nullable(),
        value: z.string().nullable(),
      }),
    )
    .describe('Its non-secret settings, as the provider declares them.'),
});

export const voiceAdminViewSchema = z.object({
  enabled: z.boolean().describe("The deployment's switch."),
  available: z.boolean().describe('Voice is on with a valid combination: owners are offered the Phone card.'),
  combination: voiceCombinationSchema.nullable().describe('The providers calls use, one per kind; null: none chosen.'),
  combinationValid: z.boolean().describe('The saved combination is one of `combinations`.'),
  combinations: z.array(combinationViewSchema).describe('Every combination of the installed providers that works together. Empty while no call engine is installed.'),
  providers: z.array(providerViewSchema).describe('The voice providers this console has, of every kind.'),
});
export class VoiceAdminViewDto extends createZodDto(voiceAdminViewSchema) {}

export class UpdateVoiceAdminDto extends createZodDto(voiceSystemSettingsSchema.strict()) {}

export const voiceUserViewSchema = z.object({
  available: z.boolean().describe('Your administrator set phone calls up: the Phone card is shown.'),
  phoneOn: z.boolean().describe('Set up and your Phone switch is on: the agent may place calls for you.'),
  settings: voiceUserSettingsSchema,
  defaults: z.object({ instructions: z.object({ en: z.string(), es: z.string() }).describe('The shipped instructions per language (what `instructions: null` means).') }),
});
export class VoiceUserViewDto extends createZodDto(voiceUserViewSchema) {}

export class UpdateVoiceUserDto extends createZodDto(voiceUserSettingsPatchSchema.strict()) {}

const kindParam = z.enum(VOICE_PROVIDER_KINDS);
export const voiceProviderParamsSchema = z.object({ kind: kindParam, id: z.string().regex(/^[a-z][a-z0-9_]{0,27}$/) });
