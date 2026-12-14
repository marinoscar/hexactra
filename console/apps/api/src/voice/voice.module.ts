import { Module } from '@nestjs/common';

import { OAuthClientModule } from '../oauth-client/oauth-client.module';
import { ServiceCredentialsModule } from '../service-credentials/service-credentials.module';
import { VoiceCredentials } from './voice.auth';
import { SystemVoiceSettingsReader, VoiceSettingsReader } from './voice-settings';
import { CALL_ENGINE_PROVIDERS, TELEPHONY_PROVIDERS, VOICE_MODEL_PROVIDERS, VoiceProviderRegistry } from './voice.registry';

/**
 * Voice in the host (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`): the provider registry (telephony,
 * voice model, call engine; one file per provider, one line each in `voice.registry.ts`), the capability table
 * (`voice.capabilities.ts`) and the resolution of provider keys through the service credentials port (`VoiceCredentials`). No route
 * yet, no setting, no table: with nothing registered, nothing here is reachable from a run (off means unchanged).
 *
 * Mounted with the credentials slice (app.module.ts), like web search, whose keys it shares the store of. `OAuthClientModule` gives
 * the providers `OutboundHttp`.
 *
 * What the next issues use: `VoiceProviderRegistry` (E64.7–E64.9 add a provider line; E64.15 lists them and `validCombinations`),
 * `VoiceCredentials.resolve` (E64.10 resolves the three keys at the moment of the call).
 */
@Module({
  imports: [ServiceCredentialsModule, OAuthClientModule],
  providers: [VoiceProviderRegistry, VoiceCredentials, { provide: VoiceSettingsReader, useClass: SystemVoiceSettingsReader }, ...TELEPHONY_PROVIDERS, ...VOICE_MODEL_PROVIDERS, ...CALL_ENGINE_PROVIDERS],
  exports: [VoiceProviderRegistry, VoiceCredentials],
})
export class VoiceModule {}
