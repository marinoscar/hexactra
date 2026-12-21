// The registry of voice providers (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`).
//
// ADDING A PROVIDER IS ONE FILE AND ONE LINE: write `<kind>/providers/<id>.provider.ts` (an `@Injectable()` implementing its kind's
// interface, with its fake and a spec that runs its kind's conformance kit from `testing/`), then add its class on one line to the
// list of its kind below. `voice.module.ts` provides every listed class and this registry registers each at boot, with its service
// credential reference (`voice.<kind>_<id>`) when it keeps a secret. The service, the settings and the runner do not change for it.
import { Injectable, Optional, type OnModuleInit, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { CREDENTIAL_TIERS } from '../service-credentials/service-credential.port';
import { apiKeyShape, ServiceCredentialRegistry } from '../service-credentials/service-credential.registry';
import type { CallEngineProvider } from './engine/call-engine-provider';
import { LiveKitCallEngineProvider } from './engine/providers/livekit.provider';
import { TelnyxTelephonyProvider } from './telephony/providers/telnyx.provider';
import { SIP_PASSWORD_SUFFIX, type TelephonyProvider } from './telephony/telephony-provider';
import { OpenAiVoiceModelProvider } from './voice-model/providers/openai.provider';
import type { VoiceModelProvider } from './voice-model/voice-model-provider';
import { VOICE_PROVIDER_ID_PATTERN, voiceCredentialRef, type VoiceProviderKind } from './voice.auth';
import type { VoiceProviderLists } from './voice.capabilities';
import type { VoiceProviderCommon } from './voice.provider';

/** Telephony providers: one line each. */
export const TELEPHONY_PROVIDERS: readonly Type<TelephonyProvider>[] = [
  TelnyxTelephonyProvider, // E64.7 (#1510)
];

/** Voice model providers: one line each. */
export const VOICE_MODEL_PROVIDERS: readonly Type<VoiceModelProvider>[] = [
  OpenAiVoiceModelProvider, // E64.8 (#1511)
];

/** Call engine providers: one line each. */
export const CALL_ENGINE_PROVIDERS: readonly Type<CallEngineProvider>[] = [
  LiveKitCallEngineProvider, // E64.9 (#1512)
];

const LABELS: Record<VoiceProviderKind, string> = { telephony: 'telephony', voice_model: 'voice model', engine: 'call engine' };

@Injectable()
export class VoiceProviderRegistry implements VoiceProviderLists, OnModuleInit {
  private readonly byKind: { telephony: Map<string, TelephonyProvider>; voice_model: Map<string, VoiceModelProvider>; engine: Map<string, CallEngineProvider> } = {
    telephony: new Map(),
    voice_model: new Map(),
    engine: new Map(),
  };

  constructor(
    @Optional() private readonly credentials?: ServiceCredentialRegistry,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /** Registers every listed provider (instantiated by `VoiceModule`). */
  onModuleInit(): void {
    this.registerListed({ telephony: TELEPHONY_PROVIDERS, voiceModels: VOICE_MODEL_PROVIDERS, engines: CALL_ENGINE_PROVIDERS });
  }

  /** Registers the instances of these classes, as the module provides them. */
  registerListed(lists: { telephony: readonly Type<TelephonyProvider>[]; voiceModels: readonly Type<VoiceModelProvider>[]; engines: readonly Type<CallEngineProvider>[] }): void {
    if (!this.moduleRef) return;
    for (const cls of lists.telephony) this.registerTelephony(this.moduleRef.get(cls, { strict: false }));
    for (const cls of lists.voiceModels) this.registerVoiceModel(this.moduleRef.get(cls, { strict: false }));
    for (const cls of lists.engines) this.registerEngine(this.moduleRef.get(cls, { strict: false }));
  }

  registerTelephony(p: TelephonyProvider): void {
    this.add('telephony', p, this.byKind.telephony);
  }

  registerVoiceModel(p: VoiceModelProvider): void {
    this.add('voice_model', p, this.byKind.voice_model);
  }

  registerEngine(p: CallEngineProvider): void {
    this.add('engine', p, this.byKind.engine);
  }

  telephony(): TelephonyProvider[] {
    return [...this.byKind.telephony.values()];
  }

  voiceModels(): VoiceModelProvider[] {
    return [...this.byKind.voice_model.values()];
  }

  engines(): CallEngineProvider[] {
    return [...this.byKind.engine.values()];
  }

  getTelephony(id: string): TelephonyProvider | null {
    return this.byKind.telephony.get(id) ?? null;
  }

  getVoiceModel(id: string): VoiceModelProvider | null {
    return this.byKind.voice_model.get(id) ?? null;
  }

  getEngine(id: string): CallEngineProvider | null {
    return this.byKind.engine.get(id) ?? null;
  }

  /** The registered ids of a kind: the bounded values of a `provider` metric label. */
  ids(kind: VoiceProviderKind): string[] {
    return [...this.byKind[kind].keys()];
  }

  /**
   * A malformed id, a second provider with the same id in its kind, or a provider without hosts is a programming error and fails at
   * boot. A provider with a secret registers its service credential reference (label "<label> key", every tier, the API key shape).
   */
  private add<P extends VoiceProviderCommon>(kind: VoiceProviderKind, p: P, into: Map<string, P>): void {
    if (!VOICE_PROVIDER_ID_PATTERN.test(p.id)) throw new Error(`Voice ${LABELS[kind]} provider id "${p.id}" is malformed: it matches ${String(VOICE_PROVIDER_ID_PATTERN)}`);
    if (into.has(p.id)) throw new Error(`Voice ${LABELS[kind]} provider "${p.id}" is already registered`);
    if (!Array.isArray(p.hosts) || p.hosts.length === 0) throw new Error(`Voice ${LABELS[kind]} provider "${p.id}" declares no host`);
    into.set(p.id, p);
    if (p.credential === 'api_key' || p.credential === 'sip_login') {
      this.credentials?.register({ ref: voiceCredentialRef(kind, p.id), label: `${p.label} ${p.credential === 'sip_login' ? 'SIP password' : 'key'}`, tiers: CREDENTIAL_TIERS, validate: apiKeyShape });
    }
    // A SIP login beside the API key (#1608): its password is a second credential, `voice.<kind>_<id>_sip`.
    if ((p as { sipPassword?: unknown }).sipPassword) {
      this.credentials?.register({ ref: voiceCredentialRef(kind, `${p.id}${SIP_PASSWORD_SUFFIX}`), label: `${p.label} SIP password`, tiers: CREDENTIAL_TIERS, validate: apiKeyShape });
    }
  }
}
