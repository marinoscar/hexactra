import { Module } from '@nestjs/common';
import { PasskeysController } from './passkeys.controller';
import { CredentialsModule, UserCredentialsModule } from '@marinoscar/platform-api/credentials';

import { FabricModule } from '../fabric/fabric.module';
import { OAuthClientModule } from '../oauth-client';
import { FABRIC_SECRETS_REGISTRY, FabricSessionSecretsRegistry } from './fabric-secrets-registry';
import { RunSecretsService } from './run-secrets.service';
import { SaveLoginService } from './save-login.service';
import { SecretsPolicyService } from './secrets-policy.service';
import { SecretsProviderRegistrar } from './secrets-provider.registrar';
import { SecretsActivityController } from './secrets-activity.controller';
import { SecretsActivityIngestHandler, SecretsActivityIngestTask } from './secrets-activity.jobs';
import { SecretsActivityService } from './secrets-activity.service';
import { SecretsCardsService } from './secrets-cards.service';
import { SecretsIdentityService } from './secrets-identity.service';
import { SecretsController } from './secrets.controller';
import { OwnerStoreCheck, VaultConnectionsCheck, VaultEgressContributor } from './secrets.doctor';
import { SecretsEvents } from './secrets.events';
import { SecretsServiceKeys } from './service-keys';
import { VaultKeepFresh, VaultKeepFreshHandler, VaultKeepFreshTask } from './secrets.jobs';
import { VaultApiClient } from './vault-api.client';
import { VaultClientConfigs } from './vault-client.config';
import { VaultConnectionService } from './vault-connection.service';
import { VaultDefaultClientService } from './vault-default-client.service';
import { VaultGrantStore } from './vault-grant.store';
import { VaultTokenService } from './vault-token.service';

/**
 * Secrets providers (E37.2, #591): the owner's Vault, connected with OAuth 2.1 + PKCE, its refresh token rotated
 * by the console, a short-lived access token handed to the fabric through `FABRIC_SECRETS_REGISTRY`, the two kill
 * switches (`secrets.agentUse.enabled`, the deployment's and the owner's), `GET /api/secrets/status` and a Doctor
 * line. Mounted only with the credentials and notifications slices (app.module.ts).
 *
 * `FABRIC_SECRETS_REGISTRY` is bound to `FabricSessionSecretsRegistry`: the fabric's secrets-provider resource (E37.1, #590).
 * `RunSecretsService` (E37.3, #592) is what the goal runner uses. `SaveLoginService` (E37.4b) offers a sign-in the owner typed by
 * hand to their provider ("Save this login?") and carries out the owner's answer through the fabric.
 */
@Module({
  imports: [CredentialsModule, UserCredentialsModule, OAuthClientModule, FabricModule],
  controllers: [SecretsController, SecretsActivityController, PasskeysController],
  providers: [
    { provide: FABRIC_SECRETS_REGISTRY, useClass: FabricSessionSecretsRegistry },
    SecretsPolicyService,
    SecretsEvents,
    SecretsActivityService,
    SecretsActivityIngestHandler,
    SecretsActivityIngestTask,
    SecretsIdentityService,
    SecretsCardsService,
    VaultApiClient,
    VaultGrantStore,
    VaultClientConfigs,
    VaultTokenService,
    VaultConnectionService,
    VaultDefaultClientService,
    SecretsProviderRegistrar,
    RunSecretsService,
    SaveLoginService,
    SecretsServiceKeys,
    VaultKeepFresh,
    VaultKeepFreshHandler,
    VaultKeepFreshTask,
    VaultConnectionsCheck,
    OwnerStoreCheck,
    VaultEgressContributor,
  ],
  exports: [FABRIC_SECRETS_REGISTRY, RunSecretsService, SaveLoginService, SecretsPolicyService, SecretsProviderRegistrar, VaultConnectionService, VaultTokenService, SecretsServiceKeys],
})
export class SecretsModule {}
