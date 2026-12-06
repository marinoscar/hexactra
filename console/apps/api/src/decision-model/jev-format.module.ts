import { Injectable, Module, Optional, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { OAuthClientModule } from '../oauth-client/oauth-client.module';
import { apiKeyShape, ServiceCredentialRegistry } from '../service-credentials/service-credential.registry';
import { DECISION_BACKENDS, decisionCredentialRefOf, type DecisionBackend } from './backends';
import { DECISION_CREDENTIAL_TIERS } from './decision-key-status';
import { JevFormatAdapter } from './jev-format.adapter';
import { JevFormatTester } from './jev-format.tester';
import { OpenAIDecisionsModule } from './openai-decisions.module';

/** What the owner reads beside each stored key. */
const KEY_LABELS: Record<string, string> = {
  cloudflare_clef: 'Cloudflare API token (decision model, Workers AI)',
  typesafe_jev: 'TypeSafe API key (decision model)',
  jev_self_hosted: 'Self-hosted decision service key',
};

/**
 * Registers each Jev-format backend's key as a service credential (`decision_model.<name>`, the organisation's and the deployment's tiers,
 * the API key shape check), as web search registers its providers' keys. The registry is mounted with the credentials slice: without it
 * nothing is registered, and a backend that needs a key answers `no_key`.
 */
@Injectable()
export class JevFormatCredentials implements OnModuleInit {
  constructor(@Optional() private readonly modules?: ModuleRef) {}

  onModuleInit(): void {
    let registry: ServiceCredentialRegistry | null = null;
    try {
      registry = this.modules?.get(ServiceCredentialRegistry, { strict: false }) ?? null;
    } catch {
      registry = null;
    }
    if (!registry) return;
    for (const b of DECISION_BACKENDS as readonly DecisionBackend[]) {
      const ref = decisionCredentialRefOf(b);
      if (!ref || registry.get(ref)) continue;
      registry.register({ ref, label: KEY_LABELS[ref.name] ?? `${b.label} key`, tiers: DECISION_CREDENTIAL_TIERS, validate: apiKeyShape });
    }
  }
}

/**
 * The Jev-format backends (E62.6, #1401): Cloudflare Clef / Clef-Flash, TypeSafe Jev and a self-hosted service, one adapter
 * (`JevFormatAdapter.port(who, { backend, model, settings })`), its real Test (`JevFormatTester`, routed to by the decision model module's
 * `DecisionBackendTesterDispatcher`), and the keys' service credential registrations. Usage is counted by E62.5's `DecisionUsage`. No routes.
 */
@Module({
  imports: [OAuthClientModule, OpenAIDecisionsModule],
  providers: [JevFormatAdapter, JevFormatTester, JevFormatCredentials],
  exports: [JevFormatAdapter, JevFormatTester],
})
export class JevFormatModule {}
