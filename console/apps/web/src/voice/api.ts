// The wire shapes and calls of voice (E64.15, #1518): the owner's phone settings (`/api/voice/settings`) and the administrator's
// (`/api/voice/admin`). No response holds a key: a provider's key goes through `/api/service-credentials/admin`, write-only.
import type { PlatformApiClient } from '@marinoscar/platform-web/core';

export type VoiceKind = 'telephony' | 'voice_model' | 'engine';
export type PhoneLanguage = 'en' | 'es';

export interface VoiceUserSettings {
  enabled: boolean;
  instructions: string | null;
  transferNumber: string | null;
  language: PhoneLanguage;
  maxCallMinutes: number;
  maxHoldMinutes: number;
  onOutOfBrief: 'transfer' | 'call_back';
  /** Record call audio by default (#1599): a new chat's and a new task's starting value. Absent from an older console: off. */
  recordCalls?: boolean;
}

export interface VoiceUserView {
  /** The administrator set voice up: the Phone card is shown. */
  available: boolean;
  /** Set up and the owner's switch is on. */
  phoneOn: boolean;
  settings: VoiceUserSettings;
  defaults: { instructions: Record<PhoneLanguage, string> };
}

export interface VoiceCombination {
  telephony: string;
  voiceModel: string;
  engine: string;
  languages: PhoneLanguage[];
  transfer: boolean;
  dtmf: boolean;
  voicemailDetection: boolean;
  listen: boolean;
}

export interface VoiceField {
  name: string;
  label: string;
  help: string;
  pattern: string;
  maxLength: number;
  required: boolean;
  placeholder: string | null;
  value: string | null;
}

export interface VoiceProviderView {
  kind: VoiceKind;
  id: string;
  label: string;
  credential: 'api_key' | 'sip_login' | 'ai_service' | 'none';
  hosts: string[];
  keyRef: { service: string; name: string } | null;
  /** The key field's label and help when the provider names them (#1589); null or absent: the default. */
  keyLabel?: string | null;
  keyHelp?: string | null;
  /** A SIP password beside the key (#1608, Telnyx): where it is kept, its label and help; null or absent: none. */
  sipPassword?: { ref: { service: string; name: string }; label: string; help: string } | null;
  defaultEstimatedCostPerMinuteUsd: number | null;
  costPerMinuteUsd: number | null;
  fields: VoiceField[];
}

export interface VoiceAdminView {
  enabled: boolean;
  available: boolean;
  combination: { telephony: string; voiceModel: string; engine: string } | null;
  combinationValid: boolean;
  combinations: VoiceCombination[];
  providers: VoiceProviderView[];
}

export const KIND_WORDS: Record<VoiceKind, string> = { telephony: 'Telephony', voice_model: 'Voice model', engine: 'Call engine' };

export const getVoiceSettings = (api: PlatformApiClient) => api.get<VoiceUserView>('/voice/settings');
export const saveVoiceSettings = (api: PlatformApiClient, patch: Partial<VoiceUserSettings>) => api.put<VoiceUserView>('/voice/settings', patch);
export const getVoiceAdmin = (api: PlatformApiClient) => api.get<VoiceAdminView>('/voice/admin');
export const saveVoiceAdmin = (api: PlatformApiClient, patch: Record<string, unknown>) => api.put<VoiceAdminView>('/voice/admin', patch);
export const saveVoiceKey = (api: PlatformApiClient, ref: { service: string; name: string }, value: string) => api.put(`/service-credentials/admin/${ref.service}/${ref.name}`, { value });
export const removeVoiceKey = (api: PlatformApiClient, ref: { service: string; name: string }) => api.delete(`/service-credentials/admin/${ref.service}/${ref.name}`);

/** A written United States number looks complete (ten digits, or eleven after a 1). The server applies the full rules. */
export function looksLikeUsNumber(v: string): boolean {
  const digits = v.replace(/\D/g, '');
  return /^[+\d\s().-]*$/.test(v) && (digits.length === 10 || (digits.length === 11 && digits.startsWith('1')));
}

/** `+15550100199` as `(555) 010-0199`. */
export function displayUsNumber(e164: string | null): string {
  const m = e164 ? /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164) : null;
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 ?? '');
}
