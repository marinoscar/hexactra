import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AiKeyResolver } from '@marinoscar/platform-api/ai';

import { decisionBackendOf } from './backends';

/** What the key check needs from the AI slice: the rule that says which key WOULD serve a system call, answered without decrypting. */
export type DecisionKeySource = Pick<AiKeyResolver, 'sourceForSystem'>;

/**
 * Whether a decision backend has a key to pay with (E62.15, #1412): the organisation's own key for the backend's provider, or the
 * deployment's, as Administration → AI → Organization keys and the AI settings hold them. Answered by the AI service's own rule
 * (`AiKeyResolver.sourceForSystem`) WITHOUT decrypting anything: no key, nor any part of one, is read, kept or returned here. The
 * decision backend has no key field of its own (decision record "Platform rule"). The AI slice may not be mounted: then there is no key.
 */
@Injectable()
export class DecisionKeyStatusService {
  private readonly log = new Logger(DecisionKeyStatusService.name);
  /** Set by a test; otherwise the AI slice's resolver, looked up when first needed. */
  source: DecisionKeySource | null = null;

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

  /** True when a key would pay for `backendId`'s calls in `orgId` (the deployment's key alone without one). Never throws: an error is false. */
  async keyPresent(backendId: string, scope: { orgId?: string | null } = {}): Promise<boolean> {
    const backend = decisionBackendOf(backendId);
    const resolver = this.resolver();
    if (!backend || !resolver) return false;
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
