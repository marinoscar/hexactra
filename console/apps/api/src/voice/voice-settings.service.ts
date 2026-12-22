// The voice settings in the host (E64.15, #1518; epic E64 #1503): the administrator's (system `voice`) and the owner's (user `voice`),
// read, validated, saved and audited. Every save is audited with the NAMES of the fields changed, never their values: the owner's
// instructions, the transfer number and a provider's settings never reach an audit row, a log line, a span or an export.
//
// "Set up" (`available`) means: voice is switched on AND the chosen combination is valid against the providers this console has now.
// Without a valid combination nothing is usable, whatever `enabled` says (a provider removed later, or a value written through the
// generic settings route). The owner's Phone card is offered only while voice is set up; `phoneOn` is set up AND the owner's switch.
//
// What later issues use: `VoiceSettingsService.forUser(userId)` (E64.10: the brief's instructions, limits, language and out-of-brief
// choice, and `phoneOn` for `voice-availability.ts`), `available()` and `costPerMinuteOf()` (E64.6/E64.10: the cost estimate).
import { Injectable, Logger, Optional } from '@nestjs/common';
import { defaultPhoneInstructions } from '@app/shared/phone-instructions';
import { normalizeUsNumber } from '@marinoscar/hexactra-voice-agent/numbers';
import type { Prisma } from '@prisma/client';
import { SystemSettingsService, UserSettingsService } from '@marinoscar/platform-api/settings';

import { PrismaService } from '../prisma/prisma.service';
import { findSkillSecrets } from '../skills/skill-secrets';
import { VOICE_PROVIDER_KINDS, voiceCredentialRef, type VoiceProviderKind } from './voice.auth';
import { isValidCombination, validCombinations, type VoiceCombination } from './voice.capabilities';
import { SIP_PASSWORD_SUFFIX, type TelephonyProvider } from './telephony/telephony-provider';
import type { VoiceProviderCommon, VoiceSettingField } from './voice.provider';
import { VoiceProviderRegistry } from './voice.registry';
import {
  costOverrideOf,
  mergeVoiceSystemSettings,
  providerValuesOf,
  resolveVoiceSystemSettings,
  VOICE_COST_FIELD,
  VOICE_COST_MAX_USD,
  voiceUserOf,
  type ResolvedVoiceSystemSettings,
  type VoiceCombinationChoice,
  type VoiceSystemSettings,
  type VoiceUserSettings,
  type VoiceUserSettingsPatch,
} from './voice.settings';
import { voiceCombinationInvalid, voiceInstructionsSecret, voiceNotSetUp, voiceNumberRefused, voiceProviderUnknown, voiceSettingInvalid } from './voice-settings.errors';

export const VOICE_ADMIN_SETTINGS_AUDIT = 'voice.admin_settings_saved';
export const VOICE_USER_SETTINGS_AUDIT = 'voice.settings_saved';
export const VOICE_SETTINGS_CACHE_MS = 5_000;

/** One provider as the administrator's page shows it. Never a key: whether one is set comes from `/api/service-credentials`. */
export interface VoiceProviderView {
  kind: VoiceProviderKind;
  id: string;
  label: string;
  credential: VoiceProviderCommon['credential'];
  hosts: string[];
  /** Where its key is kept (`voice` / `telephony_telnyx`), or null for a provider without a key of its own. */
  keyRef: { service: string; name: string } | null;
  /** The key field's label and help when the provider names them (#1589); null: the page's default. */
  keyLabel: string | null;
  keyHelp: string | null;
  /** A SIP password beside the key (#1608): where it is kept, its label and help; null for a provider without one. */
  sipPassword: { ref: { service: string; name: string }; label: string; help: string } | null;
  defaultEstimatedCostPerMinuteUsd: number | null;
  costPerMinuteUsd: number | null;
  fields: { name: string; label: string; help: string; pattern: string; maxLength: number; required: boolean; placeholder: string | null; value: string | null }[];
}

export interface VoiceAdminView {
  enabled: boolean;
  /** Voice is on with a valid combination: the owners' Phone card is offered. */
  available: boolean;
  combination: VoiceCombinationChoice | null;
  /** Whether the saved combination is one of `combinations` (false when none is saved). */
  combinationValid: boolean;
  combinations: VoiceCombination[];
  providers: VoiceProviderView[];
}

export interface VoiceUserView {
  /** The administrator set voice up: the Phone card is shown. */
  available: boolean;
  /** Set up and the owner's switch is on: the agent may place calls. */
  phoneOn: boolean;
  settings: VoiceUserSettings;
  /** The shipped instructions per language (what `instructions: null` means). */
  defaults: { instructions: Record<'en' | 'es', string> };
}

/** What a run of this owner uses (E64.10). `instructions` is the owner's text, else the shipped one for the language. */
export interface VoiceForUser {
  phoneOn: boolean;
  combination: VoiceCombinationChoice | null;
  instructions: string;
  /**
   * The instructions per call language (E64.14): the owner's own text for both when they wrote one, else the shipped text of each
   * language. A call in Spanish for an owner whose default is English gets the Spanish shipped text (`VoiceExt.instructionsByLanguage`).
   */
  instructionsByLanguage: Record<'en' | 'es', string>;
  transferNumber: string | null;
  language: 'en' | 'es';
  limits: { maxMinutes: number; maxHoldMinutes: number };
  onOutOfBrief: 'transfer' | 'call_back';
  /** Record call audio by default (#1599): a new chat's and task's starting value, and a run's without its own. */
  recordCalls: boolean;
}

const FIELD_KEYS: readonly (keyof VoiceUserSettings)[] = ['enabled', 'instructions', 'transferNumber', 'language', 'maxCallMinutes', 'maxHoldMinutes', 'onOutOfBrief', 'recordCalls'];

/** A provider's SIP password field (#1608), or null. */
function sipPasswordOf(kind: VoiceProviderKind, p: VoiceProviderCommon): VoiceProviderView['sipPassword'] {
  const sip = (p as Partial<Pick<TelephonyProvider, 'sipPassword'>>).sipPassword;
  return kind === 'telephony' && sip ? { ref: voiceCredentialRef(kind, `${p.id}${SIP_PASSWORD_SUFFIX}`), label: sip.label, help: sip.help } : null;
}

@Injectable()
export class VoiceSettingsService {
  private readonly log = new Logger('VoiceSettings');
  private cached: { at: number; value: ResolvedVoiceSystemSettings } | null = null;

  constructor(
    private readonly registry: VoiceProviderRegistry,
    private readonly prisma: PrismaService,
    @Optional() private readonly settings?: SystemSettingsService,
    @Optional() private readonly userSettingsStore?: UserSettingsService,
  ) {}

  // ---- reading ----

  /** The deployment's settings, at most a few seconds old. A failed read keeps the last good value, or the defaults (voice off). */
  async system(): Promise<ResolvedVoiceSystemSettings> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < VOICE_SETTINGS_CACHE_MS) return this.cached.value;
    let value: ResolvedVoiceSystemSettings;
    try {
      value = resolveVoiceSystemSettings(((await this.settings?.getNamespace('voice')) ?? null) as VoiceSystemSettings | null);
    } catch (e) {
      this.log.warn(`voice settings could not be read (${e instanceof Error ? e.name : 'error'}); using the last known values`);
      value = this.cached?.value ?? resolveVoiceSystemSettings(null);
    }
    this.cached = { at: now, value };
    return value;
  }

  invalidate(): void {
    this.cached = null;
  }

  /** Whether the saved combination is valid against the providers registered now. */
  combinationValid(s: ResolvedVoiceSystemSettings): boolean {
    return s.combination !== null && isValidCombination(this.registry, s.combination);
  }

  /** Voice is set up: switched on with a valid combination. */
  async available(): Promise<boolean> {
    const s = await this.system();
    return s.enabled && this.combinationValid(s);
  }

  async userSettings(userId: string): Promise<VoiceUserSettings> {
    const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
    return voiceUserOf(row?.value);
  }

  /** The owner's Record call audio default (#1599): false when voice is not set up or the setting cannot be read. Never throws. */
  async recordCallsDefault(userId: string): Promise<boolean> {
    try {
      return (await this.available()) && (await this.userSettings(userId)).recordCalls;
    } catch {
      return false;
    }
  }

  /** The owner's Phone switch, honoured only while voice is set up. */
  async phoneOn(userId: string): Promise<boolean> {
    if (!(await this.available())) return false;
    return (await this.userSettings(userId)).enabled;
  }

  /** What a run of this owner uses (E64.10). SERVER-SIDE: the instructions it returns never go into a step, a span, a log or an export. */
  async forUser(userId: string): Promise<VoiceForUser> {
    const [s, u] = await Promise.all([this.system(), this.userSettings(userId)]);
    const set = s.enabled && this.combinationValid(s);
    return {
      phoneOn: set && u.enabled,
      combination: set ? s.combination : null,
      instructions: u.instructions ?? defaultPhoneInstructions(u.language),
      instructionsByLanguage: { en: u.instructions ?? defaultPhoneInstructions('en'), es: u.instructions ?? defaultPhoneInstructions('es') },
      transferNumber: u.transferNumber,
      language: u.language,
      limits: { maxMinutes: u.maxCallMinutes, maxHoldMinutes: u.maxHoldMinutes },
      onOutOfBrief: u.onOutOfBrief,
      recordCalls: u.recordCalls,
    };
  }

  /** A provider's cost estimate per minute: the administrator's override, else the provider's default. */
  async costPerMinuteOf(kind: VoiceProviderKind, id: string): Promise<number | null> {
    const p = this.provider(kind, id);
    if (!p) return null;
    return costOverrideOf(await this.system(), kind, id) ?? (p as { estimatedCostPerMinuteUsd?: number | null }).estimatedCostPerMinuteUsd ?? null;
  }

  provider(kind: VoiceProviderKind, id: string): VoiceProviderCommon | null {
    if (kind === 'telephony') return this.registry.getTelephony(id);
    if (kind === 'voice_model') return this.registry.getVoiceModel(id);
    return this.registry.getEngine(id);
  }

  providersOf(kind: VoiceProviderKind): VoiceProviderCommon[] {
    if (kind === 'telephony') return this.registry.telephony();
    if (kind === 'voice_model') return this.registry.voiceModels();
    return this.registry.engines();
  }

  // ---- the administrator ----

  async adminView(): Promise<VoiceAdminView> {
    this.invalidate();
    const s = await this.system();
    const providers: VoiceProviderView[] = [];
    for (const kind of VOICE_PROVIDER_KINDS) {
      for (const p of this.providersOf(kind)) {
        const values = providerValuesOf(s, kind, p.id);
        providers.push({
          kind,
          id: p.id,
          label: p.label,
          credential: p.credential,
          hosts: [...p.hosts],
          // An `ai_service` provider's key here is its fallback, used when the AI settings have no key for it (OpenAI, #1511).
          keyRef: p.credential === 'none' ? null : voiceCredentialRef(kind, p.id),
          keyLabel: p.keyLabel ?? null,
          keyHelp: p.keyHelp ?? null,
          sipPassword: sipPasswordOf(kind, p),
          defaultEstimatedCostPerMinuteUsd: (p as { estimatedCostPerMinuteUsd?: number | null }).estimatedCostPerMinuteUsd ?? null,
          costPerMinuteUsd: costOverrideOf(s, kind, p.id),
          fields: (p.settingFields ?? []).map((f) => ({
            name: f.name,
            label: f.label,
            help: f.help,
            pattern: f.pattern.source,
            maxLength: f.maxLength,
            required: f.required,
            placeholder: f.placeholder ?? null,
            value: typeof values[f.name] === 'string' ? (values[f.name] as string) : null,
          })),
        });
      }
    }
    const combinationValid = this.combinationValid(s);
    return { enabled: s.enabled, available: s.enabled && combinationValid, combination: s.combination, combinationValid, combinations: validCombinations(this.registry), providers };
  }

  /**
   * A patch of the deployment's settings: a field left out is kept. Refused: a provider this console does not have, a setting it does not
   * declare or a value of the wrong form, an invalid combination, and voice switched on without a valid combination. Audited with the
   * names of the fields changed.
   */
  async saveAdmin(adminId: string, patch: VoiceSystemSettings): Promise<VoiceAdminView> {
    this.checkProviderValues(patch);
    this.invalidate();
    const current = await this.system();
    const next = resolveVoiceSystemSettings(mergeVoiceSystemSettings(current, patch));
    if ('combination' in patch && patch.combination && !isValidCombination(this.registry, patch.combination)) throw voiceCombinationInvalid();
    // Switching voice on, or changing the combination while it is on, needs a valid combination: on never means "on but unusable".
    if (next.enabled && ('enabled' in patch || 'combination' in patch) && !this.combinationValid(next)) throw voiceCombinationInvalid();
    if (Object.keys(patch).length > 0) await this.settings?.patchSettings({ voice: patch } as never, adminId);
    this.invalidate();
    await this.audit(adminId, VOICE_ADMIN_SETTINGS_AUDIT, 'system_settings', 'voice', adminFields(patch));
    return this.adminView();
  }

  private checkProviderValues(patch: VoiceSystemSettings): void {
    for (const kind of VOICE_PROVIDER_KINDS) {
      for (const [id, values] of Object.entries(patch[kind] ?? {})) {
        const p = this.provider(kind, id);
        if (!p) throw voiceProviderUnknown();
        const fields = new Map<string, VoiceSettingField>((p.settingFields ?? []).map((f) => [f.name, f]));
        for (const [name, value] of Object.entries(values ?? {})) {
          if (name === VOICE_COST_FIELD) {
            if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > VOICE_COST_MAX_USD)) throw voiceSettingInvalid(`${kind}.${id}.${name}`);
            continue;
          }
          const f = fields.get(name);
          if (!f) throw voiceSettingInvalid(`${kind}.${id}.${name}`);
          if (value === null) continue;
          if (typeof value !== 'string') throw voiceSettingInvalid(`${kind}.${id}.${name}`);
          const v = value.trim();
          if (v === '') continue;
          if (v.length > f.maxLength || !wholeMatch(f.pattern, v)) throw voiceSettingInvalid(`${kind}.${id}.${name}`);
        }
      }
    }
  }

  // ---- the owner ----

  async userView(userId: string): Promise<VoiceUserView> {
    const [available, settings] = await Promise.all([this.available(), this.userSettings(userId)]);
    return { available, phoneOn: available && settings.enabled, settings, defaults: { instructions: { en: defaultPhoneInstructions('en'), es: defaultPhoneInstructions('es') } } };
  }

  /**
   * A patch of the owner's settings. The transfer number is stored in E.164; instructions equal to the shipped text for the language
   * are stored as `null` (so they follow the language); instructions that look like they hold a secret are refused. The Phone switch
   * turns on only while voice is set up. Audited with the names of the fields changed, never a value.
   */
  async saveUser(userId: string, patch: VoiceUserSettingsPatch): Promise<VoiceUserView> {
    const current = await this.userSettings(userId);
    const next: VoiceUserSettingsPatch = { ...patch };
    if (patch.enabled === true && !(await this.available())) throw voiceNotSetUp();
    if (typeof patch.transferNumber === 'string') {
      const n = normalizeUsNumber(patch.transferNumber);
      if (!n.ok) throw voiceNumberRefused(n.problem);
      next.transferNumber = n.e164;
    }
    if (typeof patch.instructions === 'string') {
      const text = patch.instructions.trim();
      const language = patch.language ?? current.language;
      if (text === '' || text === defaultPhoneInstructions(language).trim()) next.instructions = null;
      else {
        if (findSkillSecrets({ body: text }).length > 0) throw voiceInstructionsSecret();
        next.instructions = text;
      }
    }
    const call = next.maxCallMinutes ?? current.maxCallMinutes;
    const hold = next.maxHoldMinutes ?? current.maxHoldMinutes;
    if (hold > call) throw voiceSettingInvalid('maxHoldMinutes');
    const changed = FIELD_KEYS.filter((k) => k in next);
    // Changed here, Record call audio is also what the next new chat starts with (#1626): the last choice wins, wherever it was made.
    const chat = next.recordCalls !== undefined && next.recordCalls !== current.recordCalls ? { chat: { remembered: { recordCalls: next.recordCalls } } } : {};
    if (changed.length > 0 && this.userSettingsStore) await this.userSettingsStore.patchSettings(userId, { voice: next, ...chat } as never);
    await this.audit(userId, VOICE_USER_SETTINGS_AUDIT, 'user_settings', userId, changed);
    return this.userView(userId);
  }

  private async audit(actorUserId: string, action: string, targetType: string, targetId: string, fields: string[]): Promise<void> {
    try {
      await this.prisma.auditEvent.create({ data: { actorUserId, action, targetType, targetId, meta: { fields: [...fields].sort() } as Prisma.InputJsonValue } });
    } catch (e) {
      this.log.warn(`voice: the audit record could not be written: ${e instanceof Error ? e.name : 'error'}`);
    }
  }
}

/** The names of what an administrator's patch changes: `enabled`, `combination`, `telephony.telnyx.callerNumber`. Never a value. */
export function adminFields(patch: VoiceSystemSettings): string[] {
  const out: string[] = [];
  if ('enabled' in patch) out.push('enabled');
  if ('combination' in patch) out.push('combination');
  for (const kind of VOICE_PROVIDER_KINDS) for (const [id, values] of Object.entries(patch[kind] ?? {})) for (const name of Object.keys(values ?? {})) out.push(`${kind}.${id}.${name}`);
  return out;
}

/** The pattern matches the whole value (a declared pattern may lack its anchors). */
function wholeMatch(pattern: RegExp, v: string): boolean {
  const m = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).exec(v);
  return m !== null && m.index === 0 && m[0].length === v.length;
}
