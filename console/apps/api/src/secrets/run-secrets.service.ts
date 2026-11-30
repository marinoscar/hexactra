// What the goal runner needs of the secrets providers (E37.3, #592): make the fabric hold the owner's provider before
// a run that may sign in from a saved login, and report how each provider call went, so a refused connection shows
// up in Settings (`needs_reconnect`, one notification) and a switched-off Vault turns `agentAccess` off.
//
// A thin seam over `SecretsProviderRegistrar` and `VaultConnectionService`, so the runner does not depend on the
// Vault connection files and a test can hand it a plain object. The runner never receives a token, a login or a code.
import { Injectable, Logger } from '@nestjs/common';

import { SaveLoginService, type SaveLoginOffer, type SaveLoginOrigin, type SaveSignInResult } from './save-login.service';
import { SecretsPolicyService } from './secrets-policy.service';
import type { SaveUnavailableCode } from '../runner/sign-in-reason';
import { SecretsProviderRegistrar, type RegistrationResult } from './secrets-provider.registrar';
import { VaultConnectionService, type ProviderOutcome } from './vault-connection.service';
import { hasCardScopes, hasIdentityScopes } from './vault-contract';

@Injectable()
export class RunSecretsService {
  private readonly log = new Logger(RunSecretsService.name);

  constructor(
    private readonly registrar: SecretsProviderRegistrar,
    private readonly connection: VaultConnectionService,
    private readonly policy: SecretsPolicyService,
    private readonly saveLogins: SaveLoginService,
  ) {}

  /**
   * Whether `userId`'s run may use saved logins right now: both switches on, a Vault connected and its access token
   * handed to the fabric (pushed again, because the fabric keeps providers in memory only and may have restarted).
   * Anything but `registered` means the run asks the owner as it always did.
   */
  async prepare(userId: string): Promise<RegistrationResult> {
    try {
      return await this.registrar.ensureRegistered(userId, { force: true });
    } catch (e) {
      this.log.warn(`could not prepare the secrets provider for a run (${e instanceof Error ? e.name : 'error'})`);
      return 'unavailable';
    }
  }

  /**
   * Whether the owner's active provider can look up and fill identity details (E37.6): the remote Vault, with a grant that holds
   * both identity scopes. The built-in store holds logins only. The runner asks this only for a run whose task or chat opted in
   * to identity. Never throws.
   */
  async identitySupported(userId: string): Promise<boolean> {
    try {
      if ((await this.policy.activeProvider(userId)) !== 'vault') return false;
      return hasIdentityScopes(await this.connection.grantedScopes(userId));
    } catch (e) {
      this.log.warn(`could not read the granted scopes (${e instanceof Error ? e.name : 'error'})`);
      return false;
    }
  }

  /**
   * Whether the owner's active provider can look up and fill payment cards (E37.7): the remote Vault, with a grant that holds both
   * card scopes. The built-in store holds logins only. The runner asks this only for a run whose task or chat opted in to cards.
   * Never throws.
   */
  async cardsSupported(userId: string): Promise<boolean> {
    try {
      if ((await this.policy.activeProvider(userId)) !== 'vault') return false;
      return hasCardScopes(await this.connection.grantedScopes(userId));
    } catch (e) {
      this.log.warn(`could not read the granted scopes (${e instanceof Error ? e.name : 'error'})`);
      return false;
    }
  }

  /** Whether the owner's provider keeps Hexactra passkeys (E47.2): the built-in store today (Vault: E47.3). Never throws. */
  async passkeysSupported(userId: string): Promise<boolean> {
    try {
      return (await this.policy.activeProvider(userId)) === 'builtin';
    } catch {
      return false;
    }
  }

  /** Whether the owner keeps saved logins the agent could use (E58.9): both switches on and their provider ready. Never throws. */
  async hasProvider(userId: string): Promise<boolean> {
    try {
      const status = await this.connection.status(userId);
      return status.agentUse.effective && status.active.ready;
    } catch {
      return false;
    }
  }

  /**
   * Whether a sign-in the owner types by hand can be saved to their provider (E37.4b, E37.16): both switches on and the built-in store
   * chosen, or their Vault connected with the write scope and speaking contract 1.3. Not tied to the run's own "use saved logins": saving
   * what the owner typed is the owner's act. The runner asks it once per job. Never throws.
   */
  saveLoginSupported(userId: string): Promise<boolean> {
    return this.saveLogins.supported(userId);
  }

  /** Why a sign-in the owner types cannot be saved now (E58.15): null when it can. Never throws. */
  saveWhyNot(userId: string): Promise<SaveUnavailableCode | null> {
    return this.saveLogins.whyNot(userId);
  }

  /** Why a card for `pageUrl` offers no save while the provider can save (E58.15): not https, or "Never for this site". Never throws. */
  offerWhyNot(userId: string, pageUrl: string | null | undefined): Promise<SaveUnavailableCode | null> {
    return this.saveLogins.offerWhyNot(userId, pageUrl);
  }

  /** Whether the built-in store is offered on this deployment (E58.15). Never throws. */
  storeEnabled(): Promise<boolean> {
    return this.saveLogins.storeEnabled();
  }

  /** How many logins the owner has open to the agent, where the provider can tell (the built-in store); null otherwise (E58.15). Never throws. */
  openLoginCount(userId: string): Promise<number | null> {
    return this.saveLogins.openLoginCount(userId);
  }

  /** Whether a near match can be fixed in one tick on the card (E58.15): the built-in store. Never throws. */
  canAddOrigin(userId: string): Promise<boolean> {
    return this.saveLogins.canAddOrigin(userId);
  }

  /** The owner's active provider (E58.15), or null when it cannot be read. Never throws. */
  async activeProvider(userId: string): Promise<'vault' | 'builtin' | null> {
    try {
      const p = await this.policy.activeProvider(userId);
      return p === 'builtin' ? 'builtin' : p === 'vault' ? 'vault' : null;
    } catch {
      return null;
    }
  }

  /** What a `credentials` card offers to save (E37.16): the site the browser reported and the provider, or null. Never throws. */
  saveOfferFor(userId: string, pageUrl: string | null | undefined): Promise<{ site: string; provider: 'vault' | 'builtin' } | null> {
    return this.saveLogins.offerFor(userId, pageUrl);
  }

  /** Saves a sign-in the owner ticked "Save this sign-in" for, once it worked (E37.16). Never the password; never throws. */
  saveSignIn(userId: string, args: { handoffId: string; origin: string; questionId: string; name: string | null; from: SaveLoginOrigin }): Promise<SaveSignInResult> {
    return this.saveLogins.saveTicked(userId, args);
  }

  /** Offers the sign-in of a typed `credentials` handoff as a "Save this login?" card (E37.4b). Never the password; never throws. */
  async proposeSaveLogin(userId: string, args: { handoffId: string; origin: string; name: string | null; from: SaveLoginOrigin }): Promise<SaveLoginOffer> {
    try {
      return await this.saveLogins.propose(userId, args);
    } catch (e) {
      this.log.warn(`could not offer to save a sign-in (${e instanceof Error ? e.name : 'error'})`);
      return { proposed: false, message: 'Could not offer to save the sign-in right now.' };
    }
  }

  /** The address of the owner's provider, to point them to it ("add this site in <address>"); null when there is none. Never throws. */
  async providerAddress(userId: string): Promise<string | null> {
    try {
      return (await this.connection.status(userId)).providers.vault.baseUrl ?? null;
    } catch {
      return null;
    }
  }

  /** Reports one provider call to the connection's status. Never throws: a failed report never fails a run. */
  async outcome(userId: string, outcome: ProviderOutcome): Promise<void> {
    try {
      await this.connection.recordOutcome(userId, outcome);
    } catch (e) {
      this.log.warn(`could not record a secrets provider outcome (${e instanceof Error ? e.name : 'error'})`);
    }
  }
}
