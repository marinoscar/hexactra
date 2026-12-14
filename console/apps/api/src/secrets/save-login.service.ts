// "Save this login?" (E37.4b): after the owner signed in by hand through a `credentials` card, offer to save that login in
// their provider so the next run does not ask.
//
// The password is never here. The runner asks the fabric to keep it (`offer_save` on the `credentials` handoff); when the
// owner presses Save, the FABRIC sends the value it still holds to the provider (`FabricSession.saveLogin`) and answers only
// that it did. The console keeps: the proposal (site, name, username, the fabric's handoff id), the decision, and the sites the
// owner said "Never" for. A test scans the database for a marker password.
import { createHash } from 'node:crypto';

import { Injectable, Logger, type OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { UserSettingsService } from '@marinoscar/platform-api/settings';
import type { Prisma } from '@prisma/client';

import { registrableDomain } from '../approvals/approval-match';
import { FabricClient, FabricError } from '../fabric/fabric.client';
import { PrismaService } from '../prisma/prisma.service';
import { SAVE_LOGIN_VALUE_TTL_MS, saveLoginProposalSchema, type SaveLoginProposal } from '../questions/questions.contract';
import { QuestionsService } from '../questions/questions.service';
import { SaveLoginError, type SaveLoginPort } from '../questions/save-login.port';
import { FabricSession } from '../runner/fabric-session';
import { SecretsPolicyService } from './secrets-policy.service';
import { SecretsProviderRegistrar } from './secrets-provider.registrar';
import { SecretsProviderError } from './secrets-provider.port';
import type { SaveUnavailableCode } from '../runner/sign-in-reason';
import { MAX_NEVER_SAVE_SITES, neverSaveLoginSitesOf } from './secrets.settings';
import { SECRETS_AUDIT, SecretsEvents, hostOf } from './secrets.events';
import { VaultApiClient } from './vault-api.client';
import { VaultConnectionService } from './vault-connection.service';
import { VAULT_SCOPES } from './vault-contract';
import { VaultAccessError, VaultTokenService } from './vault-token.service';

/** The feature id Vault's `GET /whoami` lists from agent contract 1.3: it accepts the purpose `save_login`. */
export const VAULT_SAVE_LOGIN_FEATURE = 'save_login';

/** What `propose_saving_login` tells the model. `questionId` when a card was made. */
export interface SaveLoginOffer {
  proposed: boolean;
  message: string;
  questionId?: string;
}

/**
 * What happened to a sign-in the owner ticked "Save this sign-in" for on its card (E37.16): saved (under `name`), offered on a "Save this
 * login?" card instead (the name was taken twice), or not saved (`reason`; the owner was notified). Never a value.
 */
export type SaveSignInResult =
  | { outcome: 'saved'; site: string; provider: 'vault' | 'builtin'; name: string }
  /** E58.24: the store already had a login of this exact origin and username: its password was updated. */
  | { outcome: 'updated'; site: string; provider: 'vault' | 'builtin'; name: string }
  | { outcome: 'card'; site: string; provider: 'vault' | 'builtin' }
  | { outcome: 'failed'; site: string; provider: 'vault' | 'builtin'; reason: string };

/** What the owner is told when a ticked sign-in could not be saved (E37.16). */
export const SAVE_SIGN_IN_FAILED_TEXT = (site: string) => `Could not save the sign-in for ${site}; it will be offered at the next sign-in.`;

/** Where a sign-in comes from: the run, and the chat it belongs to when it is a chat's. */
/** What the built-in store offers for the near match (E58.15): never a value crosses this port. */
export interface BuiltinLoginOrigins {
  /** The owner's logins open to the agent. */
  openLoginCount(ownerId: string): Promise<number>;
  /** Adds `origin` to the login `itemId` when it is open to the agent and saved for `domain`; false when it is not. */
  addOrigin(ownerId: string, itemId: string, origin: string, domain: string | null): Promise<boolean>;
  /** E58.24: whether the owner already has a login of this exact origin and username (a save then updates it). Never a value. */
  hasLogin?(ownerId: string, origin: string, username: string): Promise<boolean>;
}

export interface SaveLoginOrigin {
  runId: string;
  conversationId: string | null;
}

/** `https`, or `http` on loopback: the origins a provider binds a login to. Returns `scheme://host[:port]` or null. */
export function signInOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** The name a login is offered under: one line, no more than a few words of the model's, the site's host when it gave none. */
export function offeredName(name: string | null | undefined, site: string): string {
  const clean = (name ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return clean || site;
}

@Injectable()
export class SaveLoginService implements SaveLoginPort, OnModuleInit {
  private readonly log = new Logger(SaveLoginService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: SecretsPolicyService,
    private readonly connection: VaultConnectionService,
    private readonly tokens: VaultTokenService,
    private readonly api: VaultApiClient,
    private readonly registrar: SecretsProviderRegistrar,
    private readonly fabric: FabricClient,
    private readonly events: SecretsEvents,
    /** The question broker is found at start (not imported as a module): this slice is optional, the broker is not, and the module graph stays as it was. */
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly settings?: UserSettingsService,
  ) {}

  private questions!: QuestionsService;

  onModuleInit(): void {
    this.questions = this.moduleRef.get(QuestionsService, { strict: false });
    this.questions.useSaveLogin(this);
  }

  /**
   * Whether a sign-in can be offered to the owner's provider now: both agent-use switches on, their Vault chosen and connected
   * with the write scope ("Let the agent save and change logins"), and that Vault speaking contract 1.3 (a Vault older than
   * that rejects the purpose). Never throws: any doubt is "no", and the run asks the owner as it always did.
   */
  async supported(userId: string): Promise<boolean> {
    return (await this.whyNot(userId)) === null;
  }

  /**
   * Why a sign-in cannot be offered to the owner's provider now (E58.15): null when it can (`supported`), else a closed code the card
   * explains in one line with its fix. Never throws: any doubt is a code.
   */
  async whyNot(userId: string): Promise<SaveUnavailableCode | null> {
    try {
      if (!(await this.policy.agentUse(userId)).effective) return 'kill_switch_off';
      const provider = await this.policy.activeProvider(userId);
      // The built-in store (#712): it can always save once the owner chose it and the administrator switched it on (that is
      // what `activeProvider` answering `builtin` means). Each save still asks the owner on a card.
      if (provider === 'builtin') return null;
      if (provider !== 'vault') return 'not_connected';
      const scopes = await this.connection.grantedScopes(userId);
      if (scopes.length === 0) return 'not_connected';
      if (!scopes.includes(VAULT_SCOPES.write)) return 'vault_no_write_scope';
      const access = await this.tokens.getAccess(userId);
      const who = await this.api.whoami(access.baseUrl, access.accessToken, (await this.policy.system()).vault.allowedHosts);
      if (who.status === 'unauthorized') return 'vault_needs_reconnect';
      if (who.status !== 'ok') return 'provider_unavailable';
      return (who.whoami.contract?.features ?? []).includes(VAULT_SAVE_LOGIN_FEATURE) ? null : 'vault_no_save_feature';
    } catch (e) {
      if (e instanceof VaultAccessError) return e.kind === 'not_connected' ? 'not_connected' : e.kind === 'needs_reconnect' ? 'vault_needs_reconnect' : 'provider_unavailable';
      this.log.warn(`could not check whether the Vault can save logins (${e instanceof Error ? e.name : 'error'})`);
      return 'provider_unavailable';
    }
  }

  /** Why the card for `pageUrl` offers no save although the provider can save (E58.15): not an https page, or "Never for this site". */
  async offerWhyNot(userId: string, pageUrl: string | null | undefined): Promise<SaveUnavailableCode | null> {
    const origin = signInOrigin(pageUrl);
    if (!origin) return 'not_https';
    try {
      const domain = registrableDomain(origin) ?? hostOf(origin) ?? origin;
      return (await this.neverSites(userId)).includes(domain) ? 'never_for_site' : null;
    } catch (e) {
      this.log.warn(`could not read the sites the owner never saves logins for (${e instanceof Error ? e.name : 'error'})`);
      return null;
    }
  }

  /** Whether the built-in store is offered on this deployment (a fallback the card names when the Vault cannot save). Never throws. */
  async storeEnabled(): Promise<boolean> {
    try {
      return await this.policy.storeEnabled();
    } catch {
      return false;
    }
  }

  // ---- E58.15: the near match on a sign-in card ----

  private builtinLogins: BuiltinLoginOrigins | null = null;

  /** Called once by the built-in store's provider. Nothing is attached while the slice is off. */
  attachBuiltinLogins(port: BuiltinLoginOrigins): void {
    this.builtinLogins = port;
  }

  /** How many logins the owner has open to the agent, where the provider can tell (the built-in store); null otherwise. Never throws. */
  async openLoginCount(userId: string): Promise<number | null> {
    try {
      if (!this.builtinLogins || (await this.policy.activeProvider(userId)) !== 'builtin') return null;
      return await this.builtinLogins.openLoginCount(userId);
    } catch {
      return null;
    }
  }

  /** Whether the owner's provider can add an address to a saved login in one tick on the card: the built-in store. Never throws. */
  async canAddOrigin(userId: string): Promise<boolean> {
    try {
      return Boolean(this.builtinLogins) && (await this.policy.activeProvider(userId)) === 'builtin';
    } catch {
      return false;
    }
  }

  /**
   * The owner ticked "Use '<name>' (<saved host>) here and remember <site> for it" on a sign-in card (E58.15): adds the page's exact
   * origin to that login, so the next lookup finds it as an exact match. Only the owner's own answer, signed in, calls this (the
   * question broker checks the channel); never the model, a page or a rule. The login must still be open to the agent and saved for
   * the same registrable domain (checked again here, against the store). Audited `secrets.login.origin_added`. Throws
   * {@link SaveLoginError}.
   */
  async useNearMatch(userId: string, near: { itemId: string; origin: string; name: string }, ctx: { questionId: string; runId: string | null }): Promise<void> {
    const origin = signInOrigin(near.origin);
    if (!origin) throw new SaveLoginError('SAVE_REFUSED', 'Only an https address can be added to a saved login.');
    if (!(await this.canAddOrigin(userId)) || !this.builtinLogins) throw new SaveLoginError('SAVE_UNAVAILABLE', 'Your provider cannot add an address to a saved login from here: add it in your provider.');
    const domain = registrableDomain(origin);
    try {
      const done = await this.builtinLogins.addOrigin(userId, near.itemId, origin, domain);
      if (!done) throw new SaveLoginError('SAVE_REFUSED', 'That login is no longer open to the agent for this site.');
    } catch (e) {
      if (e instanceof SaveLoginError) throw e;
      if (e instanceof SecretsProviderError && e.code === 'disabled') throw new SaveLoginError('SAVE_DISABLED', 'Saved logins are switched off.');
      this.log.warn(`could not add an address to a saved login (${e instanceof Error ? e.name : 'error'})`);
      throw new SaveLoginError('SAVE_UNAVAILABLE', 'The address could not be added right now. Sign in here instead.');
    }
    await this.events.audit(userId, SECRETS_AUDIT.loginOriginAdded, ctx.questionId, { provider: 'builtin', site: hostOf(origin), domain, runId: ctx.runId }, null, 'question');
  }

  /**
   * What a `credentials` card offers to save (E37.16): the site of the sign-in page the browser reported and the provider a ticked
   * sign-in goes to. Null when the page is not an https address (or http on loopback) or the owner chose "Never for this site" for
   * it. The caller has checked `supported` once for the run. Never throws.
   */
  async offerFor(userId: string, pageUrl: string | null | undefined): Promise<{ site: string; provider: 'vault' | 'builtin' } | null> {
    try {
      const origin = signInOrigin(pageUrl);
      if (!origin) return null;
      const site = hostOf(origin) ?? origin;
      const domain = registrableDomain(origin) ?? site;
      if ((await this.neverSites(userId)).includes(domain)) return null;
      const provider = (await this.policy.activeProvider(userId)) === 'builtin' ? 'builtin' : 'vault';
      return { site: site.slice(0, 255), provider };
    } catch (e) {
      this.log.warn(`could not tell whether a sign-in can be saved (${e instanceof Error ? e.name : 'error'})`);
      return null;
    }
  }

  /**
   * Saves the sign-in the owner left "Save this login" ticked for on its `credentials` card, on entry (E58.23: as soon as it is typed; a
   * login of that origin and username is updated by the store): the
   * fabric sends the password it still holds to the provider, as a Save on a "Save this login?" card does, with no second card. The name
   * is the owner's, else the site; a name already taken is tried once as "<name> (2)", then offered on a card the owner can rename. Any
   * other failure is not retried (never with another password) and tells the owner once. Never throws.
   */
  async saveTicked(userId: string, args: { handoffId: string; origin: string; questionId: string; name: string | null; from: SaveLoginOrigin }): Promise<SaveSignInResult> {
    const origin = signInOrigin(args.origin);
    const site = (origin ? hostOf(origin) : null) ?? hostOf(args.origin) ?? args.origin;
    let provider: 'vault' | 'builtin' = 'vault';
    const failed = async (reason: string): Promise<SaveSignInResult> => {
      await this.events.signInNotSaved(userId, site);
      await this.noteOnAnswer(userId, args.questionId, { saveFailed: reason.slice(0, 40) });
      return { outcome: 'failed', site, provider, reason };
    };
    try {
      provider = (await this.policy.activeProvider(userId)) === 'builtin' ? 'builtin' : 'vault';
      if (!origin) return await failed('not_https');
      const db = this.prisma.forUser({ userId });
      const asked = await db.question.findFirst({ where: { id: args.questionId, handoffId: args.handoffId, input: 'credentials', status: 'answered' }, select: { response: true } });
      const response = (asked?.response ?? null) as { value?: unknown; answeredAt?: unknown; saveRequested?: unknown } | null;
      // E58.24: saved by default. Only the owner's explicit untick, read from their own answer (never the model's, never a page's), stops it.
      if (!asked || !response || response.saveRequested === false) return { outcome: 'failed', site, provider, reason: 'not_requested' };
      const username = typeof response.value === 'string' ? response.value.trim() : '';
      const answeredAt = typeof response.answeredAt === 'string' ? new Date(response.answeredAt) : null;
      if (!username || !answeredAt || Number.isNaN(answeredAt.getTime())) return await failed('no_sign_in');
      const valueExpiresAt = new Date(answeredAt.getTime() + SAVE_LOGIN_VALUE_TTL_MS);
      if (valueExpiresAt.getTime() <= Date.now()) {
        await this.events.audit(userId, SECRETS_AUDIT.loginSaveFailed, args.questionId, { provider, site, reason: 'too_late' }, null, 'question');
        return await failed('too_late');
      }
      const domain = registrableDomain(origin) ?? site;
      const name = offeredName(args.name, site).slice(0, 200);
      const proposal: SaveLoginProposal = { site, origin, domain, name, username: username.slice(0, 200), handoffId: args.handoffId, provider, valueExpiresAt: valueExpiresAt.toISOString() };
      const ctx = { questionId: args.questionId, runId: args.from.runId };
      // The store updates a login of this exact origin and username (E58.23); the step says "Updated" then (E58.24).
      const existed = provider === 'builtin' && this.builtinLogins?.hasLogin ? await this.builtinLogins.hasLogin(userId, origin, proposal.username).catch(() => false) : false;
      for (const attempt of [name, `${name.slice(0, 196)} (2)`]) {
        try {
          await this.save(userId, proposal, attempt, ctx);
          await this.noteSaved(userId, args.questionId, attempt);
          return { outcome: existed ? 'updated' : 'saved', site, provider, name: attempt };
        } catch (e) {
          if (!(e instanceof SaveLoginError)) throw e;
          if (e.code !== 'SAVE_NAME_TAKEN') return await failed(e.code);
        }
      }
      // The name is taken twice over: the owner chooses one on a "Save this login?" card (the fabric still holds the password).
      const offer = await this.propose(userId, { handoffId: args.handoffId, origin, name, from: args.from });
      return offer.proposed ? { outcome: 'card', site, provider } : await failed('name_taken');
    } catch (e) {
      this.log.warn(`could not save a ticked sign-in (${e instanceof Error ? e.name : 'error'})`);
      return failed('error');
    }
  }

  /** The sign-in's own answer records the name it was saved under (as a "Save this login?" card's does): a name, never a value. */
  private async noteSaved(userId: string, questionId: string, name: string): Promise<void> {
    await this.noteOnAnswer(userId, questionId, { savedAs: name });
  }

  /** Adds facts to the sign-in's answer (E58.23: `savedAs`, or `saveFailed` with a closed code): never a value. Never throws. */
  private async noteOnAnswer(userId: string, questionId: string, facts: Record<string, string>): Promise<void> {
    try {
      const db = this.prisma.forUser({ userId });
      const row = await db.question.findFirst({ where: { id: questionId }, select: { response: true } });
      if (row?.response && typeof row.response === 'object') await db.question.updateMany({ where: { id: questionId }, data: { response: { ...(row.response as Record<string, unknown>), ...facts } as Prisma.InputJsonValue } });
    } catch {
      // The sign-in goes on either way.
    }
  }

  /** The registrable domains the owner chose "Never for this site" for. */
  async neverSites(userId: string): Promise<string[]> {
    const row = await this.prisma.userSettings.findUnique({ where: { userId }, select: { value: true } });
    return neverSaveLoginSitesOf(row?.value);
  }

  /**
   * Offers the sign-in of a `credentials` handoff the agent typed: a card the owner answers when they like. Refused (with the
   * reason, for the model) when the owner said never for this site, the handoff is not a typed sign-in of this owner, the fabric
   * no longer holds its password, or it was offered already. Nothing here writes to the provider.
   */
  async propose(userId: string, args: { handoffId: string; origin: string; name: string | null; from: SaveLoginOrigin }): Promise<SaveLoginOffer> {
    const origin = signInOrigin(args.origin);
    if (!origin) return { proposed: false, message: 'Not offered: the sign-in page is not an https address.' };
    const site = hostOf(origin) ?? origin;
    const domain = registrableDomain(origin) ?? site;
    if ((await this.neverSites(userId)).includes(domain)) return { proposed: false, message: 'The owner chose never to be asked to save a login for this site. Do not offer again.' };

    const db = this.prisma.forUser({ userId });
    // The sign-in the owner typed: its question, answered, with the username they gave and when (the password's lifetime starts then).
    const asked = await db.question.findFirst({ where: { handoffId: args.handoffId, input: 'credentials', status: 'answered' }, select: { response: true } });
    const response = (asked?.response ?? null) as { value?: unknown; answeredAt?: unknown } | null;
    const username = typeof response?.value === 'string' ? response.value.trim() : '';
    const answeredAt = typeof response?.answeredAt === 'string' ? new Date(response.answeredAt) : null;
    if (!asked || !username || !answeredAt || Number.isNaN(answeredAt.getTime())) return { proposed: false, message: 'Not offered: no sign-in typed by the owner is waiting to be saved.' };
    const valueExpiresAt = new Date(answeredAt.getTime() + SAVE_LOGIN_VALUE_TTL_MS);
    if (valueExpiresAt.getTime() <= Date.now()) return { proposed: false, message: 'Not offered: it is too late to save this sign-in; it will be offered at the next one.' };

    const key = createHash('sha256').update(`save_login\u0000${args.handoffId}`).digest('hex');
    const waiting = await db.question.findFirst({ where: { input: 'save_login', proposalKey: key }, select: { id: true } });
    if (waiting) return { proposed: false, message: 'Already offered: it waits for the owner.', questionId: waiting.id };

    const provider = (await this.policy.activeProvider(userId)) === 'builtin' ? 'builtin' : 'vault';
    const proposal: SaveLoginProposal = { site, origin, domain, name: offeredName(args.name, site), username: username.slice(0, 200), handoffId: args.handoffId, provider, valueExpiresAt: valueExpiresAt.toISOString() };
    const q = await this.questions.createSaveLoginProposal(userId, proposal, {
      askedBy: `run:${args.from.runId}`,
      proposalKey: key,
      runId: args.from.runId,
      conversationId: args.from.conversationId,
    });
    // In a chat, the card is a message of the thread (a card of its own: `meta.card`).
    if (args.from.conversationId) await this.appendCard(args.from.conversationId, q.id, site);
    await this.events.audit(userId, SECRETS_AUDIT.loginOffered, q.id, { provider, site }, null, 'question');
    return { proposed: true, message: 'Offered; the owner decides. The run does not wait for the answer.', questionId: q.id };
  }

  /** The thread message that shows the card (`kind: memory`, `meta.card: save_login`, `meta.questionId`). */
  private async appendCard(conversationId: string, questionId: string, site: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const c = await tx.conversation.update({ where: { id: conversationId }, data: { nextSeq: { increment: 1 }, lastMessageAt: now }, select: { nextSeq: true } });
      await tx.chatMessage.create({
        data: { conversationId, seq: c.nextSeq - 1, role: 'assistant', kind: 'memory', text: `Offered to save the sign-in for ${site}`.slice(0, 8000), meta: { questionId, card: 'save_login' } as Prisma.InputJsonValue, createdAt: now },
      });
    });
  }

  /**
   * The owner pressed Save: the fabric sends the password it still holds to the provider. The provider's registration is
   * renewed first (the run that held it may be over). Every failure is a {@link SaveLoginError} in the card's words.
   */
  async save(userId: string, proposal: SaveLoginProposal, name: string, ctx: { questionId: string; runId: string | null }): Promise<{ itemId: string | null }> {
    const parsed = saveLoginProposalSchema.parse(proposal);
    const site = parsed.site;
    const provider = parsed.provider;
    const fail = async (code: SaveLoginError['code'], message: string, reason: string): Promise<never> => {
      await this.events.audit(userId, SECRETS_AUDIT.loginSaveFailed, ctx.questionId, { provider, site, reason }, null, 'question');
      throw new SaveLoginError(code, message);
    };
    // The owner may have switched provider since the card was made: the login goes where the card said, or nowhere.
    if ((await this.policy.activeProvider(userId)) !== provider) {
      return fail('SAVE_DISABLED', provider === 'builtin' ? 'The built-in store is no longer your provider (or it was switched off). Nothing was saved.' : 'Vault is no longer your provider. Nothing was saved.', 'provider_changed');
    }
    const registered = await this.registrar.ensureRegistered(userId, { force: true });
    if (registered === 'not_enabled') return fail('SAVE_DISABLED', 'Saved logins are switched off. Turn them on in Settings → Saved logins, then try again.', 'not_enabled');
    if (registered === 'needs_reconnect' || registered === 'not_connected') return fail('SAVE_RECONNECT', 'Vault needs to be connected again. Reconnect it in Settings → Saved logins, then try again.', registered);
    if (registered !== 'registered') return fail('SAVE_UNAVAILABLE', 'Vault could not be reached. Try again in a moment.', 'unavailable');
    try {
      const saved = await new FabricSession(this.fabric).saveLogin(userId, provider, { handoffId: parsed.handoffId, name, origin: parsed.origin, ...(ctx.runId ? { runId: ctx.runId } : {}), clientLabel: 'Hexactra' });
      await this.events.audit(userId, SECRETS_AUDIT.loginSaved, ctx.questionId, { provider, site }, null, 'question');
      if (provider === 'vault') await this.recordOutcome(userId, true);
      return saved;
    } catch (e) {
      if (e instanceof SecretsProviderError) return provider === 'builtin' ? this.storeFailureOf(e, fail) : this.failureOf(e, fail, userId);
      if (e instanceof FabricError) return fail('SAVE_UNAVAILABLE', 'Hexactra could not reach the browser service to save the login. Try again in a moment.', 'fabric_unreachable');
      throw e;
    }
  }

  private async failureOf(e: SecretsProviderError, fail: (code: SaveLoginError['code'], message: string, reason: string) => Promise<never>, userId: string): Promise<never> {
    switch (e.code) {
      // The fabric no longer holds the password (saved, expired, restarted) or never had one for this handoff.
      case 'secret_unavailable':
      case 'not_found':
        return fail('SAVE_TOO_LATE', 'Too late to save this time; it will be offered at the next sign-in.', e.code);
      case 'name_taken':
        return fail('SAVE_NAME_TAKEN', 'You already have a secret with that name in Vault. Choose another name.', e.code);
      case 'unauthorized':
        await this.recordOutcome(userId, false, 'UNAUTHORIZED');
        return fail('SAVE_RECONNECT', 'Vault refused the connection. Reconnect it in Settings → Saved logins, then try again.', e.code);
      case 'disabled':
        await this.recordOutcome(userId, false, 'DISABLED');
        return fail('SAVE_DISABLED', "Vault's agent access is switched off, so it cannot save logins.", e.code);
      case 'rate_limited':
      case 'unavailable':
      case 'timed_out':
      case 'no_provider':
        return fail('SAVE_UNAVAILABLE', 'Vault could not be reached or is busy. Try again in a moment.', e.code);
      default:
        // Refused (a missing scope, a Vault older than contract 1.3) or unsupported: the card says what to check.
        return fail('SAVE_REFUSED', 'Vault did not accept the login. It needs the "save and change logins" permission and Vault 1.3 or newer.', e.code);
    }
  }

  /** The card's words for a failure of the built-in store (#712). */
  private storeFailureOf(e: SecretsProviderError, fail: (code: SaveLoginError['code'], message: string, reason: string) => Promise<never>): Promise<never> {
    switch (e.code) {
      case 'secret_unavailable':
      case 'not_found':
        return fail('SAVE_TOO_LATE', 'Too late to save this time; it will be offered at the next sign-in.', e.code);
      case 'name_taken':
        return fail('SAVE_NAME_TAKEN', 'You already have a saved login with that name. Choose another name.', e.code);
      case 'disabled':
        return fail('SAVE_DISABLED', 'The built-in store is switched off, so it cannot save logins.', e.code);
      case 'rate_limited':
      case 'unavailable':
      case 'timed_out':
      case 'no_provider':
      case 'unauthorized':
        return fail('SAVE_UNAVAILABLE', 'The built-in store could not be reached. Try again in a moment.', e.code);
      default:
        return fail('SAVE_REFUSED', 'The built-in store did not accept the login.', e.code);
    }
  }

  private async recordOutcome(userId: string, ok: boolean, code?: string): Promise<void> {
    try {
      await this.connection.recordOutcome(userId, ok ? { ok: true } : { ok: false, code: code ?? 'UNAVAILABLE' });
    } catch {
      // A failed report never fails the save.
    }
  }

  /** "Never for this site": the registrable domain is remembered for the owner (a setting, capped), and not offered again. */
  async never(userId: string, domain: string): Promise<void> {
    if (!this.settings) return;
    const site = domain.trim().toLowerCase();
    const current = await this.neverSites(userId);
    if (current.includes(site)) return;
    // The oldest entries fall off when the list is full: the owner can always add a site again.
    const next = [...current, site].slice(-MAX_NEVER_SAVE_SITES);
    await this.settings.patchSettings(userId, { secrets: { neverSaveLoginSites: next } } as never);
    await this.events.audit(userId, SECRETS_AUDIT.loginNeverForSite, userId, { provider: 'vault', site }, null, 'user');
  }
}
