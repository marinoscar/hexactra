// The capability table of voice (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// Each call engine declares which telephony and voice model providers it can carry, and what it can do on a call. A combination
// (telephony, voice model, engine) is valid only when all three are registered and the engine names the other two. The settings
// (E64.15) offer only valid combinations, and the runner (E64.10) refuses any other with `NOT_CONFIGURED`.
import type { CallEngineProvider } from './engine/call-engine-provider';
import type { TelephonyProvider } from './telephony/telephony-provider';
import type { VoiceLanguage, VoiceModelProvider } from './voice-model/voice-model-provider';

export interface EngineCapabilities {
  /** The telephony provider ids this engine can dial through. */
  telephony: readonly string[];
  /** The voice model provider ids this engine can carry. */
  voiceModels: readonly string[];
  /** It can transfer the call to the owner's number (Join). */
  transfer: boolean;
  /** It can send keypad tones (menus, and a secret as tones, E64.11). */
  dtmf: boolean;
  /** It tells a voicemail greeting from a person. */
  voicemailDetection: boolean;
  /** It offers a listen-in link (E64.13). */
  listen: boolean;
}

/** What `validCombinations` reads: the registry, or any list of providers by kind. */
export interface VoiceProviderLists {
  telephony(): readonly TelephonyProvider[];
  voiceModels(): readonly VoiceModelProvider[];
  engines(): readonly CallEngineProvider[];
}

export interface VoiceCombination {
  telephony: string;
  voiceModel: string;
  engine: string;
  /** The languages of the voice model. */
  languages: readonly VoiceLanguage[];
  transfer: boolean;
  dtmf: boolean;
  voicemailDetection: boolean;
  listen: boolean;
}

/** Every valid combination, in registration order (engine, then telephony, then voice model). Empty when nothing is registered. */
export function validCombinations(registry: VoiceProviderLists): VoiceCombination[] {
  const telephony = new Map(registry.telephony().map((p) => [p.id, p] as const));
  const models = new Map(registry.voiceModels().map((p) => [p.id, p] as const));
  const out: VoiceCombination[] = [];
  for (const engine of registry.engines()) {
    const caps = engine.capabilities;
    for (const t of caps.telephony) {
      if (!telephony.has(t)) continue;
      for (const m of caps.voiceModels) {
        const model = models.get(m);
        if (!model) continue;
        out.push({ telephony: t, voiceModel: m, engine: engine.id, languages: [...model.languages], transfer: caps.transfer, dtmf: caps.dtmf, voicemailDetection: caps.voicemailDetection, listen: caps.listen });
      }
    }
  }
  return out;
}

/** Whether one combination is valid. */
export function isValidCombination(registry: VoiceProviderLists, c: { telephony: string; voiceModel: string; engine: string }): boolean {
  return validCombinations(registry).some((v) => v.telephony === c.telephony && v.voiceModel === c.voiceModel && v.engine === c.engine);
}
