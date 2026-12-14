// What a voice provider authenticates with, and where its key is kept (E64.4, #1507; epic E64 #1503).
//
// A provider's secret is stored as a service credential (`src/service-credentials/`, the same tiers as web search: the user's own,
// the organization's, the deployment's) and resolved ON THE SERVER AT THE MOMENT OF THE CALL by `VoiceCredentials.resolve`. The
// value is `SecretBytes`: the caller wipes it after the call. It never reaches a model, a step, a log, a span, an export or a
// diagnostic.
//
// The reference: service `voice`, name `<kind>_<id>` (stored name `voice.telephony_telnyx`, `voice.voice_model_openai`,
// `voice.engine_livekit`). The epic spells it `voice.<kind>.<id>`; a service credential's service and name are each one identifier
// without a dot (`SERVICE_CREDENTIAL_ID_PATTERN`), so the kind and the id are joined with `_`. Permanent once a key exists.
import { Inject, Injectable, Optional } from '@nestjs/common';

import type { SecretBytes } from '../secrets/secrets-provider.port';
import { SERVICE_CREDENTIAL_PORT, type ServiceCredentialPort, type ServiceCredentialRef, type ServiceCredentialResolveOptions, type Who } from '../service-credentials/service-credential.port';

/** The three kinds of voice provider. Permanent: each names a credential reference and a settings key. */
export const VOICE_PROVIDER_KINDS = ['telephony', 'voice_model', 'engine'] as const;
export type VoiceProviderKind = (typeof VOICE_PROVIDER_KINDS)[number];

/** How a provider authenticates. `api_key` and `sip_login` keep a secret in service credentials; `ai_service` uses the platform AI slice's key. */
export type VoiceCredentialKind = 'api_key' | 'sip_login' | 'ai_service' | 'none';

/**
 * What a provider is handed for one call or one diagnostic. `api_key`: one secret. `sip_login`: a user name (not secret, from the
 * settings) and its password. `ai_service`: whose AI key the platform AI service resolves. The caller wipes every `SecretBytes`.
 */
export type VoiceAuth =
  | { kind: 'api_key'; key: SecretBytes }
  | { kind: 'sip_login'; username: string; password: SecretBytes }
  | { kind: 'ai_service'; userId: string; orgId: string | null }
  | { kind: 'none' };

/** A provider id: lower-case, permanent (it names the stored key, the settings and a metric label). */
export const VOICE_PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_]{0,27}$/;

/** The service of every voice provider's stored key. */
export const VOICE_CREDENTIAL_SERVICE = 'voice';

/** `{ service: 'voice', name: '<kind>_<id>' }`. */
export const voiceCredentialRef = (kind: VoiceProviderKind, providerId: string): ServiceCredentialRef => ({ service: VOICE_CREDENTIAL_SERVICE, name: `${kind}_${providerId}` });

/** Wipes every secret an auth holds. Idempotent. */
export function wipeVoiceAuth(auth: VoiceAuth | null | undefined): void {
  if (!auth) return;
  if (auth.kind === 'api_key') auth.key.wipe();
  if (auth.kind === 'sip_login') auth.password.wipe();
}

/**
 * Resolves a provider's stored secret at the moment of the call. Absent the service credentials module (the credentials slice off),
 * nothing resolves and the caller answers `NOT_CONFIGURED`.
 */
@Injectable()
export class VoiceCredentials {
  constructor(@Optional() @Inject(SERVICE_CREDENTIAL_PORT) private readonly port?: ServiceCredentialPort) {}

  /** SERVER-SIDE ONLY: the secret of `<kind>_<id>` for `who`, from the first tier that holds one, or null. */
  async resolve(kind: VoiceProviderKind, providerId: string, who: Who, opts?: ServiceCredentialResolveOptions): Promise<SecretBytes | null> {
    if (!this.port) return null;
    const found = await this.port.resolve(voiceCredentialRef(kind, providerId), who, opts);
    return found?.value ?? null;
  }
}
