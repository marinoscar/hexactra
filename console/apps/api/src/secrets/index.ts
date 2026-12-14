// The public surface of the secrets providers (E37.2, #591), for the runner (E37.3), the Saved logins page (E37.4) and
// the fabric adapter (E37.1).
export { FABRIC_SECRETS_REGISTRY, FabricSecretsUnavailable, FabricSessionSecretsRegistry, InMemoryFabricSecretsRegistry, type FabricSecretsRegistry, type SecretsProviderRegistration } from './fabric-secrets-registry';
export { SecretsModule } from './secrets.module';
export { SecretsPolicyService, type AgentUseState } from './secrets-policy.service';
export { SecretsProviderRegistrar, type RegistrationResult } from './secrets-provider.registrar';
export { VaultConnectionService, type ActiveSecretsProviderView, type ProviderOutcome, type SecretsStatusView, type VaultStatusView } from './vault-connection.service';
export { VaultAccessError, VaultTokenService, type VaultAccess } from './vault-token.service';
export { SecretsActivityService, ACTIVITY_PAGE_SIZE, type ActivityItem, type ReachItem, type SecretsAdminSummary } from './secrets-activity.service';
export { SECRETS_ACTIVITY_INGEST_JOB } from './secrets-activity.jobs';
export { RunSecretsService } from './run-secrets.service';
export { SaveLoginService, VAULT_SAVE_LOGIN_FEATURE, signInOrigin, type SaveLoginOffer, type SaveLoginOrigin } from './save-login.service';
