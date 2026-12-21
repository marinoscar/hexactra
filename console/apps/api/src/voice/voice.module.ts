import { Module } from '@nestjs/common';

import { OAuthClientModule } from '../oauth-client/oauth-client.module';
import { ServiceCredentialsModule } from '../service-credentials/service-credentials.module';
import { VoiceWorkerEventsController } from './engine/voice-worker-events.controller';
import { VoiceWorkerLink } from './engine/voice-worker-link';
import { VoiceAdminController } from './voice-admin.controller';
import { VoiceCredentials } from './voice.auth';
import { VoiceController } from './voice.controller';
import { VoiceDiagnostics } from './voice-diagnostics.service';
import './voice-settings.errors';
import { VoiceSettingsService } from './voice-settings.service';
import { RecordCallsDefault } from './record-calls-default';
import { SystemVoiceSettingsReader, VoiceSettingsReader } from './voice-settings';
import { CALL_ENGINE_PROVIDERS, TELEPHONY_PROVIDERS, VOICE_MODEL_PROVIDERS, VoiceProviderRegistry } from './voice.registry';

/**
 * Voice in the host (E64.4, #1507; epic E64 #1503, decision record `docs/decisions/voice-calls.md`): the provider registry (telephony,
 * voice model, call engine; one file per provider, one line each in `voice.registry.ts`), the capability table
 * (`voice.capabilities.ts`) and the resolution of provider keys through the service credentials port (`VoiceCredentials`). No route
 * yet, no setting, no table: with nothing registered, nothing here is reachable from a run (off means unchanged).
 *
 * E64.15 (#1518) adds the settings (`voice.settings.ts`, `VoiceSettingsService`: the administrator's switch, combination and provider
 * settings, the owner's Phone switch and phone settings), the routes `/api/voice/admin` and `/api/voice/settings`, and diagnostics
 * (`VoiceDiagnostics`: each provider and the whole chain, read calls only). Nothing here is read by a run yet (E64.10 reads
 * `VoiceSettingsService.forUser`), so a run is unchanged.
 *
 * Mounted with the credentials slice (app.module.ts), like web search, whose keys it shares the store of. `OAuthClientModule` gives
 * the providers `OutboundHttp`.
 *
 * What the next issues use: `VoiceProviderRegistry` (E64.7–E64.9 add a provider line; E64.15 lists them and `validCombinations`),
 * `VoiceCredentials.resolve` (E64.10 resolves the three keys at the moment of the call).
 */
@Module({
  imports: [ServiceCredentialsModule, OAuthClientModule],
  controllers: [VoiceAdminController, VoiceController, VoiceWorkerEventsController],
  providers: [VoiceProviderRegistry, VoiceWorkerLink, VoiceCredentials, VoiceSettingsService, RecordCallsDefault, VoiceDiagnostics, { provide: VoiceSettingsReader, useClass: SystemVoiceSettingsReader }, ...TELEPHONY_PROVIDERS, ...VOICE_MODEL_PROVIDERS, ...CALL_ENGINE_PROVIDERS],
  exports: [VoiceProviderRegistry, VoiceCredentials, VoiceSettingsService, VoiceWorkerLink, RecordCallsDefault],
})
export class VoiceModule {}
