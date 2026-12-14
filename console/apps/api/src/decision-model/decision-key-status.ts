import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiKeyResolver } from '@marinoscar/platform-api/ai';

import { backendConfigured, decisionBackendOf, decisionCredentialRefOf, type DecisionBackendSettingValues } from './backends';
import { SERVICE_CREDENTIAL_PORT, type CredentialTier, type ServiceCredentialPort } from '../service-credentials/service-credential.port';

/** What the key check needs from the AI slice: the rule that says which key WOULD serve a system call, answered without decrypting. */
export type DecisionKeySource = Pick<AiKeyResolver, 'sourceForSystem'>;
/** What the key check needs from the service credentials port (a Jev-format backend's key): which tiers hold one. Never a value. */
export type DecisionCredentialStatus = Pick<ServiceCredentialPort, 'status'>;
/** The tiers a decision backend's service credential is read from: the organisation's, then the deployment's. Never a user's own. */
export const DECISION_CREDENTIAL_TIERS: readonly CredentialTier[] = ['organization', 'system'];

/**
 * Whether a decision backend has a key to pay with (E62.15, #1412): the organisation's own key for the backend's provider, or the
 * deployment's, as Administration → Setup → Organization AI keys and the AI settings hold them. Answered by the AI service's own rule
 * (`AiKeyResolver.sourceForSystem`) WITHOUT decrypting anything: no key, nor any part of one, is read, kept or returned here. The
 * decision backend has no key field of its own (decision record "Platform rule"). The AI slice may not be mounted: then there is no key.
 */
@Injectable()
export class DecisionKeyStatusService {
  private readonly log = new Logger(DecisionKeyStatusService.name);
  /** Set by a test; otherwise the AI slice's resolver, looked up when first needed. */
  source: DecisionKeySource | null = null;
  /** Set by a test; otherwise the service credentials port (mounted with the credentials slice), looked up when first needed. */
  credentials: DecisionCredentialStatus | null = null;

  constructor(@Optional() private readonly modules?: ModuleRef) {}

  private resolver(): DecisionKeySource | null {
    if (this.source) return this.source;
    if (!this.modules) return null;
    try {
      this.source = this.modules.get(AiKeyResolver, { strict: false });
      return this.source;
    } catch {
      return null;
    }
  }

  private credentialPort(): DecisionCredentialStatus | null {
    if (this.credentials) return this.credentials;
    if (!this.modules) return null;
    try {
      this.credentials = this.modules.get<ServiceCredentialPort>(SERVICE_CREDENTIAL_PORT, { strict: false });
      return this.credentials;
    } catch {
      return null;
    }
  }

  /**
   * True when a key would pay for `backendId`'s calls in `orgId` (the deployment's key alone without one). A Jev-format backend's key is
   * its service credential (`decision_model.<name>`, the organisation's or the deployment's tier), checked by `status` without reading it;
   * a backend that needs no key (self-hosted) is true. Never throws: an error is false.
   */
  async keyPresent(backendId: string, scope: { orgId?: string | null } = {}): Promise<boolean> {
    const backend = decisionBackendOf(backendId);
    if (!backend) return false;
    if (!backend.keyRequired) return true;
    const ref = decisionCredentialRefOf(backend);
    if (ref) {
      const port = this.credentialPort();
      if (!port) return false;
      try {
        // `userId` is not read: the user tier is not consulted.
        const status = await port.status(ref, { userId: '', orgId: scope.orgId ?? null }, { allowTiers: DECISION_CREDENTIAL_TIERS });
        return status.tier !== null;
      } catch (err) {
        this.log.warn(`decision model key check failed, reading as no key: ${err instanceof Error ? err.name : 'error'}`);
        return false;
      }
    }
    const resolver = this.resolver();
    if (!resolver) return false;
    try {
      const source = await resolver.sourceForSystem(backend.keyProvider, scope.orgId ? { orgId: scope.orgId } : {});
      // `none`: the administrator marked the provider keyless, so a call needs no key.
      return source !== null;
    } catch (err) {
      this.log.warn(`decision model key check failed, reading as no key: ${err instanceof Error ? err.name : 'error'}`);
      return false;
    }
  }
}

/** Whether `backendId` can be called: a key (when it needs one) AND every setting it needs (Cloudflare's account id, a self-hosted address). */
export async function backendReady(keys: Pick<DecisionKeyStatusService, 'keyPresent'>, backendId: string, settings: Partial<DecisionBackendSettingValues>, scope: { orgId?: string | null } = {}): Promise<boolean> {
  const backend = decisionBackendOf(backendId);
  if (!backend || !backendConfigured(backend, settings)) return false;
  return keys.keyPresent(backendId, scope);
}
