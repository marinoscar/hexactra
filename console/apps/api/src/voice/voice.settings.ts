// Settings of voice (E64.15, #1518; epic E64 #1503, decision record `docs/decisions/voice-calls.md` §7). The whole list: every
// setting has a default that works (`AGENTS.md`, "Simple by default").
//
//   system `voice` (Administrator, `system_settings:write`)
//     enabled                          the deployment's switch, default OFF. Saved on only with a valid combination (below).
//     combination                      { telephony, voiceModel, engine }: the providers calls use, one per kind; only a valid
//                                      combination (`validCombinations`) is saved. Null: none chosen.
//     <kind>.<id>.<name>               a provider's non-secret settings, as the provider declares them (`settingFields`), such as
//                                      `voice.telephony.telnyx.callerNumber`; read by the provider through `VoiceSettingsReader`.
//     <kind>.<id>.costPerMinuteUsd     an override of the provider's ESTIMATED cost per minute (null: its default estimate).
//   user `voice` (the owner's own, the Phone card of Accounts and tools)
//     enabled                          the Phone switch, default OFF; offered only when the administrator set voice up.
//     instructions                     "Instructions for the phone agent", at most 2000 characters; null: the shipped text for the
//                                      language (`@app/shared/phone-instructions`). Guidance, like a skill: it never enters a step,
//                                      the trace, a span, a log or an export.
//     transferNumber                   "Number to transfer calls to", a United States number (the voice package's number rules).
//     language                         the default language of a call, `en` (default) or `es`.
//     maxCallMinutes, maxHoldMinutes   the longest call (default 30) and the longest hold (default 20), in minutes.
//     onOutOfBrief                     "When something is outside the goal": `transfer` (default) or `call_back`.
//     recordCalls                      "Record call audio" (#1599), default OFF: the starting value of a new chat's and a new task's
//                                      switch, and of a run started without `recordCalls` (API, CLI, MCP). The announcement rule holds.
//
// A key is never a setting: it is the service credential `voice.<kind>_<id>` (`voice.auth.ts`). Registered before
// `SettingsModule.forRoot()` composes the request bodies (the import in src/platform/platform.ts). The routes of this module validate
// more than these schemas can (a valid combination, a provider's own fields); every reader re-checks, because the generic settings
// routes can also write these namespaces.
import { registerSystemSettingsNamespaces, registerUserSettingsNamespaces, type SystemSettingsNamespace, type UserSettingsNamespace } from '@marinoscar/platform-api/settings';
import { PHONE_INSTRUCTIONS_MAX } from '@app/shared/phone-instructions';
import { normalizeUsNumber } from '@marinoscar/hexactra-voice-agent/numbers';
import { z } from 'zod';

import { VOICE_PROVIDER_KINDS, type VoiceProviderKind } from './voice.auth';

const providerId = z.string().regex(/^[a-z][a-z0-9_]{0,27}$/, 'A provider id such as telnyx');
/** A provider setting's name: lower camel case. */
export const VOICE_FIELD_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,39}$/;
const fieldName = z.string().regex(VOICE_FIELD_NAME_PATTERN, 'A setting name such as callerNumber');
/** The cost override's name, the one setting every provider has. */
export const VOICE_COST_FIELD = 'costPerMinuteUsd';
export const VOICE_COST_MAX_USD = 10;

/** A provider's stored values: strings (its declared fields) and the cost override (a number). */
const providerValuesSchema = z.record(fieldName, z.union([z.string().max(500), z.number().min(0).max(VOICE_COST_MAX_USD), z.null()]));
const byProviderSchema = z.record(providerId, providerValuesSchema);

export const voiceCombinationSchema = z.object({ telephony: providerId, voiceModel: providerId, engine: providerId }).strict();
export type VoiceCombinationChoice = z.infer<typeof voiceCombinationSchema>;

export const voiceSystemSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  combination: voiceCombinationSchema.nullable().optional(),
  telephony: byProviderSchema.optional(),
  voice_model: byProviderSchema.optional(),
  engine: byProviderSchema.optional(),
});
export type VoiceSystemSettings = z.infer<typeof voiceSystemSettingsSchema>;
export type VoiceProviderValues = z.infer<typeof providerValuesSchema>;

export interface ResolvedVoiceSystemSettings {
  enabled: boolean;
  combination: VoiceCombinationChoice | null;
  telephony: Record<string, VoiceProviderValues>;
  voice_model: Record<string, VoiceProviderValues>;
  engine: Record<string, VoiceProviderValues>;
}

export function resolveVoiceSystemSettings(v: VoiceSystemSettings | null | undefined): ResolvedVoiceSystemSettings {
  const parsed = voiceSystemSettingsSchema.safeParse(v ?? {});
  const s = parsed.success ? parsed.data : {};
  return {
    enabled: s.enabled ?? false,
    combination: s.combination ?? null,
    telephony: { ...(s.telephony ?? {}) },
    voice_model: { ...(s.voice_model ?? {}) },
    engine: { ...(s.engine ?? {}) },
  };
}

/** A provider's stored values (empty when none were saved). */
export const providerValuesOf = (s: ResolvedVoiceSystemSettings, kind: VoiceProviderKind, id: string): VoiceProviderValues => s[kind][id] ?? {};

/** The administrator's cost override of a provider, or null. */
export function costOverrideOf(s: ResolvedVoiceSystemSettings, kind: VoiceProviderKind, id: string): number | null {
  const v = providerValuesOf(s, kind, id)[VOICE_COST_FIELD];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** A patch: a field left out is kept; providers merge per id and per field; `null` on a provider's field removes it. */
export function mergeVoiceSystemSettings(current: VoiceSystemSettings | undefined, patch: VoiceSystemSettings | undefined): VoiceSystemSettings {
  const base = resolveVoiceSystemSettings(current);
  if (!patch) return toStored(base);
  const next: ResolvedVoiceSystemSettings = {
    enabled: patch.enabled ?? base.enabled,
    combination: 'combination' in patch ? (patch.combination ?? null) : base.combination,
    telephony: { ...base.telephony },
    voice_model: { ...base.voice_model },
    engine: { ...base.engine },
  };
  for (const kind of VOICE_PROVIDER_KINDS) {
    for (const [id, values] of Object.entries(patch[kind] ?? {})) {
      const merged: VoiceProviderValues = { ...(next[kind][id] ?? {}) };
      for (const [name, value] of Object.entries(values ?? {})) {
        if (value === null || (typeof value === 'string' && value.trim() === '')) delete merged[name];
        else merged[name] = typeof value === 'string' ? value.trim() : value;
      }
      if (Object.keys(merged).length > 0) next[kind][id] = merged;
      else delete next[kind][id];
    }
  }
  return toStored(next);
}

const toStored = (r: ResolvedVoiceSystemSettings): VoiceSystemSettings => ({ enabled: r.enabled, combination: r.combination, telephony: r.telephony, voice_model: r.voice_model, engine: r.engine });

export const VOICE_SYSTEM_SETTINGS = {
  key: 'voice',
  description:
    "Phone calls: the deployment's switch (default off), the providers calls use (telephony, voice model, call engine; only a valid combination), each provider's non-secret settings (such as Telnyx's caller number) and its cost estimate override. The keys are service credentials, never settings.",
  storedSchema: voiceSystemSettingsSchema,
  patchSchema: voiceSystemSettingsSchema,
  putSchema: voiceSystemSettingsSchema,
  wirePatchSchema: voiceSystemSettingsSchema,
  responseSchema: voiceSystemSettingsSchema,
  defaults: toStored(resolveVoiceSystemSettings(null)),
  requiredOnPut: false,
  merge: (current, patch) => mergeVoiceSystemSettings(current, patch as VoiceSystemSettings | undefined),
} satisfies SystemSettingsNamespace<'voice', VoiceSystemSettings, VoiceSystemSettings>;

registerSystemSettingsNamespaces([VOICE_SYSTEM_SETTINGS as unknown as SystemSettingsNamespace]);

// ---- user ----

export const VOICE_LANGUAGES = ['en', 'es'] as const;
export const VOICE_OUT_OF_BRIEF = ['transfer', 'call_back'] as const;
/** The longest a call or a hold may be set to: the brief's cap (`BRIEF_CAPS.maxMinutes`). */
export const VOICE_MAX_MINUTES = 240;

const minutes = z.number().int().min(1).max(VOICE_MAX_MINUTES);
/** A United States number the agent may transfer to: the voice package's rules (no emergency, premium-rate or other country's number). */
export const transferNumberSchema = z
  .string()
  .max(40)
  .refine((v) => normalizeUsNumber(v).ok, 'A United States phone number, such as (555) 010-0199');

export const voiceUserSettingsSchema = z.object({
  enabled: z.boolean().describe('The Phone switch: the agent may place phone calls for you (default off). Offered only when your administrator set voice up.'),
  instructions: z.string().max(PHONE_INSTRUCTIONS_MAX).nullable().describe('Instructions for the phone agent (at most 2000 characters): guidance on tone, introduction and disclosure. `null`: the shipped text for your language.'),
  transferNumber: transferNumberSchema.nullable().describe('The United States number calls are transferred to when you join or the agent hands a call over to you.'),
  language: z.enum(VOICE_LANGUAGES).describe('The default language of a call: `en` or `es`.'),
  maxCallMinutes: minutes.describe('The longest a call may last, in minutes (default 30).'),
  maxHoldMinutes: minutes.describe('The longest the agent stays on hold, in minutes (default 20).'),
  onOutOfBrief: z.enum(VOICE_OUT_OF_BRIEF).describe('When something is outside the goal: `transfer` (to you, the default) or `call_back` (the agent says you will call back).'),
  recordCalls: z.boolean().describe("Record call audio (default off): the starting value of a new chat's and a new task's switch, and of a run started without `recordCalls`. The call announces the recording."),
});
export type VoiceUserSettings = z.infer<typeof voiceUserSettingsSchema>;
export const voiceUserSettingsPatchSchema = voiceUserSettingsSchema.partial();
export type VoiceUserSettingsPatch = z.infer<typeof voiceUserSettingsPatchSchema>;

export const VOICE_USER_DEFAULTS: VoiceUserSettings = { enabled: false, instructions: null, transferNumber: null, language: 'en', maxCallMinutes: 30, maxHoldMinutes: 20, onOutOfBrief: 'transfer', recordCalls: false };

/**
 * The owner's settings from their settings document; the defaults for a field never saved or not valid (each field is read on its
 * own, so one bad value written through the generic route never loses the rest). The transfer number is returned in E.164.
 */
export function voiceUserOf(doc: unknown): VoiceUserSettings {
  const raw = (doc as { voice?: unknown } | null | undefined)?.voice;
  const out: VoiceUserSettings = { ...VOICE_USER_DEFAULTS };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const shape = voiceUserSettingsSchema.shape;
  for (const key of Object.keys(shape) as (keyof VoiceUserSettings)[]) {
    if (!(key in raw)) continue;
    const parsed = shape[key].safeParse((raw as Record<string, unknown>)[key]);
    if (parsed.success) (out as Record<string, unknown>)[key] = parsed.data;
  }
  if (out.transferNumber) {
    const n = normalizeUsNumber(out.transferNumber);
    out.transferNumber = n.ok ? n.e164 : null;
  }
  if (out.maxHoldMinutes > out.maxCallMinutes) out.maxHoldMinutes = out.maxCallMinutes;
  return out;
}

export const VOICE_USER_SETTINGS = {
  key: 'voice',
  description: 'Phone calls: your Phone switch, the instructions for the phone agent, the number calls are transferred to, the default language, the longest call and hold, what the agent does when something is outside the goal, and whether calls are recorded by default.',
  schema: voiceUserSettingsSchema,
  patchSchema: voiceUserSettingsPatchSchema,
  merge: (current: VoiceUserSettings | undefined, patch: VoiceUserSettingsPatch | null | undefined): VoiceUserSettings | undefined => {
    if (patch === null) return undefined;
    if (patch === undefined) return current;
    return { ...VOICE_USER_DEFAULTS, ...current, ...patch };
  },
} satisfies UserSettingsNamespace<'voice', VoiceUserSettings, VoiceUserSettingsPatch>;

registerUserSettingsNamespaces([VOICE_USER_SETTINGS as unknown as UserSettingsNamespace]);

declare module '@marinoscar/platform-api/settings' {
  interface SystemSettingsNamespaces {
    voice: VoiceSystemSettings;
  }
  interface UserSettingsNamespaces {
    voice: VoiceUserSettings;
  }
}
