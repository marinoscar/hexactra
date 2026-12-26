// Connecting an account (E39.2, #599): OAuth 2.1 authorization code with PKCE against the provider's own consent screen, run by
// the console with the deployment's app (bring your own app).
//
//   start      a PKCE verifier (encrypted in the credential store) and `state` + a browser-binding value (only their SHA-256 on the
//              flow row, single use, 10 minutes), then the provider's authorize URL. The same flow serves a new account, a
//              reconnect (same account: the row is updated, never duplicated) and an added capability (the account is the
//              login hint). A consent always asks for everything the connection will have on, because the new grant replaces the
//              old one and covers only what was asked (E39.13, #1618).
//   callback   public (the browser arrives from the provider without our bearer token), so the flow is bound to the browser that
//              started it: `state` must match a flow row AND the HttpOnly binding cookie set on `start` must match its hash.
//              The flow row is deleted before anything is exchanged, so a code is used once. Then: exchange, read the account,
//              upsert by (user, provider, account id), store the tokens, switch on what was both requested and granted.
//
// A token, a code, a verifier and a client secret never reach a log line, a span, an audit event or an API response.
import { Injectable, Logger } from '@nestjs/common';
import type { Connection } from '@prisma/client';

import { OAuthClientError, codeChallengeS256, newCodeVerifier, randomToken, safeEqual, sha256Hex } from '../oauth-client';
import { DiagnosticsHistory } from '../diagnostics/diagnostics-history.service';
import { PrismaService } from '../prisma/prisma.service';
import { CAPABILITIES, CONNECT_TTL_MS, DEFAULT_RETURN_TO, MAX_CONNECTIONS_PER_USER, groupsOf, isProviderId, keepSupported, normalizeCapabilities, type Capability, type ConnectionProviderId } from './connections.constants';
import { ConnectionError } from './connections.errors';
import { CONNECTION_AUDIT, ConnectionEvents } from './connections.events';
import { ConnectionApps } from './connection-apps.service';
import { APPROVAL_STATES, isApprovalState } from './connections.approval';
import { defaultLabel, uniqueLabel } from './connection-labels';
import { ConnectionProviderRegistry } from './connection-provider.registry';
import { ConnectionTokenStore } from './connection-token.store';
import { capabilitiesOf } from './connection-view';
import { DRIVE_FULL_SCOPE } from './drive-scope';
import { REFUSAL_KINDS, type ConnectionProviderAdapter, type ProviderApp, type RefusalKind, type TokenSet } from './provider';

/** What the callback tells the browser (query values on the return page): a closed set. */
export type CallbackOutcome = 'connected' | 'state_invalid' | 'expired' | 'binding_invalid' | 'denied' | 'refused' | 'exchange_failed' | 'no_refresh_token' | 'account_mismatch' | 'nothing_granted' | 'provider_unavailable' | 'limit' | Exclude<RefusalKind, 'denied'> | 'admin_approved' | 'admin_declined';

export interface CallbackResult {
  outcome: CallbackOutcome;
  returnTo: string;
  connectionId?: string;
  /** Capabilities that were asked for and not granted: they are off. */
  missing?: Capability[];
}

export interface StartInput {
  provider: ConnectionProviderId;
  capabilities: readonly Capability[];
  label?: string | null;
  loginHint?: string | null;
  returnTo?: string | null;
  /** A consent for this connection, to add a capability (its account is the login hint). */
  connectionId?: string | null;
}

export interface StartResult {
  authorizeUrl: string;
  expiresAt: Date;
  /** The HttpOnly cookie to set on the response: named after the flow so two flows in two tabs do not clobber each other. */
  cookie: { name: string; value: string; maxAgeSeconds: number };
}

/** A path on this console, or the default: never an absolute URL (no open redirect). */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw || raw.length > 200 || !/^\/[A-Za-z0-9/_\-.?=&%#]*$/.test(raw) || raw.startsWith('//')) return DEFAULT_RETURN_TO;
  return raw;
}

/** The binding cookie of a flow, derived from its `state` (the callback reads `state` before it can know anything else). */
export const bindingCookieName = (state: string): string => `hx_conn_${sha256Hex(state).slice(0, 16)}`;

const sameSet = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((x) => b.includes(x));

/** How long a callback that claimed its flow is remembered, so a duplicate delivery answers the same outcome (#672). */
const SEEN_WINDOW_MS = 2 * 60_000;
const SEEN_MAX = 500;
/** The outcomes of a callback that claimed (consumed) its flow: a repeat answers the same. `binding_invalid` and `state_invalid` did not. */
const CLAIMED_OUTCOMES: ReadonlySet<CallbackOutcome> = new Set<CallbackOutcome>(['connected', 'expired', 'denied', 'refused', 'exchange_failed', 'no_refresh_token', 'account_mismatch', 'nothing_granted', 'provider_unavailable', 'limit', ...REFUSAL_KINDS]);

const refusalOf = (e: unknown): RefusalKind | null => (e instanceof OAuthClientError ? (REFUSAL_KINDS.find((k) => k === e.oauthError) ?? null) : null);

/** What is recorded about a failed connect besides its reason: closed values only (#670). */
type FailureCause = { cause?: string; oauthError?: string; status?: number; error?: string; code?: string };
const SAFE_CODE = /^[A-Za-z0-9_]{1,60}$/;

/** The closed, content-free facts of an error: never its message (a provider's text, a value, a token). */
function causeOf(e: unknown): FailureCause {
  if (e instanceof OAuthClientError) {
    return {
      cause: e.kind,
      ...(e.oauthError && /^[a-z_]{1,40}$/.test(e.oauthError) ? { oauthError: e.oauthError } : {}),
      ...(typeof e.status === 'number' ? { status: e.status } : {}),
    };
  }
  const name = e instanceof Error && SAFE_CODE.test(e.name) ? e.name : 'Error';
  const code = (e as { code?: unknown } | null)?.code;
  return { cause: 'error', error: name, ...(typeof code === 'string' && SAFE_CODE.test(code) ? { code } : {}) };
}

@Injectable()
export class ConnectionFlowService {
  private readonly log = new Logger(ConnectionFlowService.name);

  /** The wall clock; tests replace it. */
  clock: () => number = Date.now;
  /** Callbacks that claimed their flow, by provider and state hash: what a repeat of the same callback answers (#672). */
  private readonly seen = new Map<string, { at: number; result: Promise<CallbackResult> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ConnectionProviderRegistry,
    private readonly apps: ConnectionApps,
    private readonly store: ConnectionTokenStore,
    private readonly events: ConnectionEvents,
    private readonly history: DiagnosticsHistory,
  ) {}

  /**
   * E58.4: an administrator who switched Google back to `narrow` is honoured at the next reconnect: the full `drive` scope is no
   * longer recorded (Google may still return it), as long as dropping it loses no capability (a reconnect
   * that asked for mail only keeps `drive` until one asks for `drive.file` again).
   */
  private async honourDriveScope(provider: ConnectionProviderId, adapter: ConnectionProviderAdapter, scopes: string[]): Promise<string[]> {
    if (provider !== 'google' || !scopes.includes(DRIVE_FULL_SCOPE)) return scopes;
    if ((await this.apps.system()).google.driveScope !== 'narrow') return scopes;
    const narrowed = scopes.filter((s) => s !== DRIVE_FULL_SCOPE);
    return sameSet(adapter.capabilitiesGranted(narrowed), adapter.capabilitiesGranted(scopes)) ? narrowed : scopes;
  }

  // ---- starting ----

  async start(userId: string, input: StartInput): Promise<StartResult> {
    const adapter = this.registry.get(input.provider);
    const readiness = await this.apps.readiness(input.provider);
    if (!adapter || readiness !== 'ready') throw new ConnectionError('CONNECTION_PROVIDER_UNAVAILABLE', 'This provider cannot be connected on this deployment.', { reason: adapter ? readiness : 'not_installed' });
    const app = await this.apps.app(input.provider);
    if (!app) throw new ConnectionError('CONNECTION_PROVIDER_UNAVAILABLE', 'This provider cannot be connected on this deployment.', { reason: 'not_configured' });

    const capabilities = normalizeCapabilities([...input.capabilities, ...(await this.keptOn(userId, input))]);
    // E58.4: Google's Drive permission is the administrator's choice (`full` by default); the adapter swaps `drive.file` for `drive`.
    const driveScope = input.provider === 'google' ? (await this.apps.system()).google.driveScope : undefined;
    const scopes = adapter.scopesFor(capabilities, driveScope ? { driveScope } : {});
    await this.assertLabelUsable(userId, input);

    const state = randomToken(32);
    const binding = randomToken(32);
    const verifier = newCodeVerifier();
    const expiresAt = new Date(this.clock() + CONNECT_TTL_MS);
    const flow = await this.prisma.connectionFlow.create({
      data: {
        userId,
        provider: input.provider,
        stateHash: sha256Hex(state),
        bindingHash: sha256Hex(binding),
        capabilities,
        label: input.label?.trim() || null,
        loginHint: input.loginHint?.trim() || null,
        connectionId: input.connectionId ?? null,
        returnTo: safeReturnTo(input.returnTo),
        expiresAt,
      },
    });
    try {
      await this.store.setVerifier(userId, flow.id, verifier);
    } catch (e) {
      await this.prisma.connectionFlow.deleteMany({ where: { id: flow.id } });
      throw e;
    }
    const authorizeUrl = adapter.authorizeUrl({ app, state, codeChallenge: codeChallengeS256(verifier), scopes, loginHint: input.loginHint?.trim() || null });
    await this.events.audit(userId, CONNECTION_AUDIT.connectStarted, input.connectionId ?? flow.id, { provider: input.provider, capabilities, incremental: Boolean(input.connectionId) }, input.connectionId ? 'connection' : 'connection_flow');
    return { authorizeUrl, expiresAt, cookie: { name: bindingCookieName(state), value: binding, maxAgeSeconds: Math.floor(CONNECT_TTL_MS / 1000) } };
  }

  /** What the account being signed in to again has on: asked again too, or the new grant would not cover it. */
  private async keptOn(userId: string, input: StartInput): Promise<Capability[]> {
    const hint = input.loginHint?.trim();
    if (input.connectionId || !hint) return []; // a change of a connection already names the full set
    const row = await this.prisma.connection.findFirst({ where: { userId, provider: input.provider, accountEmail: { equals: hint, mode: 'insensitive' } } });
    return row ? capabilitiesOf(row) : [];
  }

  /** A label the owner typed must be free, unless this is the reconnect of the account that has it. */
  private async assertLabelUsable(userId: string, input: StartInput): Promise<void> {
    const label = input.label?.trim();
    if (!label || input.connectionId) return;
    const mine = await this.prisma.connection.findMany({ where: { userId }, select: { label: true, accountEmail: true } });
    const holder = mine.find((c) => c.label.toLowerCase() === label.toLowerCase());
    if (holder && holder.accountEmail.toLowerCase() !== (input.loginHint ?? '').trim().toLowerCase()) throw new ConnectionError('CONNECTION_LABEL_TAKEN', 'You already have a connection with this name.');
  }

  // ---- the callback ----

  /**
   * The callback of the authorization (public route). Never throws for a bad request: it answers with a closed outcome the
   * controller puts on the redirect to the return page. Never echoes the provider's parameters.
   */
  async handleCallback(provider: string, params: { code?: string; state?: string; error?: string; errorDescription?: string; adminConsent?: string }, bindingFor: (cookieName: string) => string | undefined): Promise<CallbackResult> {
    const state = params.state;
    // An administrator's approval of the app, not a sign-in: nothing is exchanged, stored or recorded (anyone can open this address).
    if (provider === 'microsoft' && state && isApprovalState(state)) return { outcome: !params.error && /^true$/i.test(params.adminConsent ?? '') ? 'admin_approved' : 'admin_declined', returnTo: APPROVAL_STATES[state] };
    if (!isProviderId(provider) || !state || state.length > 200) return this.handleCallbackOnce(provider, params, bindingFor);
    // One callback per state at a time (#672). A phone can deliver the same return twice at once (the in-app browser and the app link):
    // the first claims the single-use flow and exchanges the code; the second used to find the flow gone, answer `state_invalid` after
    // 28 ms, and the page showed an error for a connect that succeeded. A repeat of a callback that claimed the flow now waits for it
    // and answers the same outcome (never the connection's id, never a second exchange). A callback that did NOT claim it (another
    // browser, an unknown state) is judged on its own and leaves nothing behind, so the owner can still finish.
    const key = `${provider}:${sha256Hex(state)}`;
    this.sweepSeen(this.clock());
    for (;;) {
      const earlier = this.seen.get(key);
      if (!earlier) break;
      const result = await earlier.result.catch(() => null);
      if (result && CLAIMED_OUTCOMES.has(result.outcome)) return { outcome: result.outcome, returnTo: result.returnTo, ...(result.missing ? { missing: result.missing } : {}) };
      if (this.seen.get(key) === earlier) this.seen.delete(key);
    }
    const entry = { at: this.clock(), result: this.handleCallbackOnce(provider, params, bindingFor) };
    this.seen.set(key, entry);
    try {
      const result = await entry.result;
      if (!CLAIMED_OUTCOMES.has(result.outcome) && this.seen.get(key) === entry) this.seen.delete(key);
      return result;
    } catch (e) {
      if (this.seen.get(key) === entry) this.seen.delete(key);
      throw e;
    }
  }

  /** Forgets callbacks older than the window, and the oldest beyond the bound. */
  private sweepSeen(now: number): void {
    for (const [key, entry] of this.seen) {
      if (now - entry.at > SEEN_WINDOW_MS) this.seen.delete(key);
      else break; // insertion order is arrival order: the rest are younger
    }
    while (this.seen.size > SEEN_MAX) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  private async handleCallbackOnce(provider: string, params: { code?: string; state?: string; error?: string; errorDescription?: string }, bindingFor: (cookieName: string) => string | undefined): Promise<CallbackResult> {
    const fail = (outcome: CallbackOutcome, returnTo = DEFAULT_RETURN_TO): CallbackResult => ({ outcome, returnTo });
    if (!isProviderId(provider)) return fail('state_invalid');
    if (!params.state || params.state.length > 200) return fail('state_invalid');
    const flow = await this.prisma.connectionFlow.findUnique({ where: { stateHash: sha256Hex(params.state) } });
    if (!flow || flow.provider !== provider) return fail('state_invalid');
    if (flow.expiresAt.getTime() < this.clock()) {
      await this.discard(flow.userId, flow.id);
      return fail('expired');
    }
    // The flow is bound to the browser that started it: a state alone (a copied link, another user's session) is not enough.
    const binding = bindingFor(bindingCookieName(params.state));
    if (!binding || !safeEqual(sha256Hex(binding), flow.bindingHash)) return this.failed(flow.userId, flow.id, provider, 'binding_invalid', DEFAULT_RETURN_TO);
    // Single use: claim (delete) the flow atomically before anything is exchanged.
    const claimed = await this.prisma.connectionFlow.deleteMany({ where: { id: flow.id } });
    if (claimed.count !== 1) return fail('state_invalid');
    const verifier = await this.store.verifier(flow.userId, flow.id).catch(() => null);
    await this.store.clearVerifier(flow.userId, flow.id).catch(() => undefined);
    const back = safeReturnTo(flow.returnTo);
    if (!verifier) return this.failed(flow.userId, flow.id, provider, 'state_invalid', back, undefined, { cause: 'verifier_missing' });

    if (params.error) {
      const code = /^[a-z_]{1,40}$/.test(params.error) ? params.error : 'refused';
      await this.events.audit(flow.userId, CONNECTION_AUDIT.connectFailed, flow.connectionId ?? flow.id, { provider, reason: code });
      // Told apart by the provider's adapter (Microsoft: the owner declined, an administrator has to approve the app, or a rule of the organization).
      const kind = this.registry.get(provider)?.classifyAuthorizationError?.(code, params.errorDescription?.slice(0, 1000) ?? null) ?? null;
      const outcome: CallbackOutcome = kind ?? (code === 'access_denied' ? 'denied' : 'refused');
      this.events.count(provider, outcome === 'denied' ? 'denied' : 'failed');
      return fail(outcome, back);
    }
    if (!params.code || params.code.length > 4096) return this.failed(flow.userId, flow.id, provider, 'exchange_failed', back);

    const adapter = this.registry.get(provider);
    const app = adapter ? await this.apps.app(provider, { ignoreSwitch: true }) : null;
    if (!adapter || !app) return this.failed(flow.userId, flow.id, provider, 'provider_unavailable', back);

    let tokens: TokenSet & { accountId: string; email: string; name: string | null };
    try {
      tokens = await adapter.exchangeCode({ app, code: params.code, verifier });
    } catch (e) {
      // The consent screen was passed but the organization requires an administrator's approval, or its rules refuse: not a failure of the owner's.
      return this.failed(flow.userId, flow.id, provider, refusalOf(e) ?? 'exchange_failed', back, undefined, causeOf(e));
    }

    try {
      return await this.complete({ ...flow, provider }, adapter, app, tokens, back);
    } catch (e) {
      await this.dropGrant(adapter, app, tokens);
      return this.failed(flow.userId, flow.id, provider, 'exchange_failed', back, undefined, { ...causeOf(e), cause: 'save_failed' });
    }
  }

  private async complete(flow: { id: string; userId: string; provider: ConnectionProviderId; capabilities: string[]; label: string | null; connectionId: string | null }, adapter: ConnectionProviderAdapter, app: ProviderApp, tokens: TokenSet & { accountId: string; email: string; name: string | null }, back: string): Promise<CallbackResult> {
    const userId = flow.userId;
    const provider = flow.provider;
    const requested = normalizeCapabilities(flow.capabilities.filter((c): c is Capability => (CAPABILITIES as readonly string[]).includes(c)));

    const existing = flow.connectionId
      ? await this.prisma.connection.findFirst({ where: { id: flow.connectionId, userId } })
      : await this.prisma.connection.findUnique({ where: { userId_provider_accountId: { userId, provider, accountId: tokens.accountId } } });
    if (flow.connectionId && !existing) {
      await this.dropGrant(adapter, app, tokens);
      return this.failed(userId, flow.id, provider, 'state_invalid', back);
    }
    // A consent for a connection must be for its account: a different one would graft its permissions onto it.
    if (existing && flow.connectionId && existing.accountId !== tokens.accountId) {
      await this.dropGrant(adapter, app, tokens);
      return this.failed(userId, flow.id, provider, 'account_mismatch', back, existing.id);
    }

    // Without a refresh token the new permissions would last an hour: nothing is changed, and an earlier grant keeps working.
    const refreshToken = tokens.refreshToken;
    if (!refreshToken) {
      await this.dropGrant(adapter, app, tokens);
      return this.failed(userId, flow.id, provider, 'no_refresh_token', back, existing?.id);
    }

    // What the provider says THIS grant covers, never a union with the old one it replaces (E39.13). Nothing assumed: an empty answer grants nothing (an adapter fills in the requested scopes when its provider omits `scope`, RFC 6749 §5.1).
    const grantedScopes = await this.honourDriveScope(provider, adapter, [...new Set(tokens.scopes)]);
    const granted = adapter.capabilitiesGranted(grantedScopes);
    const desired = existing ? normalizeCapabilities([...requested, ...capabilitiesOf(existing)]) : requested;
    const capabilities = keepSupported(desired, granted);
    const missing = desired.filter((c) => !capabilities.includes(c));

    if (!existing) {
      if (capabilities.length === 0) {
        await this.dropGrant(adapter, app, tokens);
        return this.failed(userId, flow.id, provider, 'nothing_granted', back);
      }
      if ((await this.prisma.connection.count({ where: { userId } })) >= MAX_CONNECTIONS_PER_USER) {
        await this.dropGrant(adapter, app, tokens);
        return this.failed(userId, flow.id, provider, 'limit', back);
      }
    }

    const now = new Date(this.clock());
    let row: Connection;
    let created = false;
    if (existing) {
      // The tokens first, then the row: a failure to store leaves the row as it was.
      await this.store.setRefreshToken(userId, existing.id, refreshToken);
      await this.store.setAccessToken(userId, existing.id, tokens.accessToken);
      row = await this.prisma.connection.update({
        where: { id: existing.id },
        data: {
          accountEmail: tokens.email,
          accountName: tokens.name,
          capabilities,
          grantedScopes,
          defaultFor: this.keepDefaults(existing.defaultFor, capabilities),
          status: 'active',
          statusReason: null,
          accessExpiresAt: tokens.expiresAt,
          lastRefreshAt: now,
          refreshLeaseUntil: null,
          reconnectNotifiedAt: null,
        },
      });
    } else {
      const taken = (await this.prisma.connection.findMany({ where: { userId }, select: { label: true } })).map((c) => c.label);
      const label = uniqueLabel((flow.label?.trim() || defaultLabel(provider, tokens.email)).slice(0, 60), taken);
      try {
        row = await this.prisma.connection.create({
          data: { userId, provider, accountId: tokens.accountId, accountEmail: tokens.email, accountName: tokens.name, label, capabilities, grantedScopes, status: 'active', accessExpiresAt: tokens.expiresAt, lastRefreshAt: now },
        });
        created = true;
      } catch (e) {
        if ((e as { code?: string }).code !== 'P2002') throw e;
        // Another flow for the same account finished first: this one updates it.
        const again = await this.prisma.connection.findUnique({ where: { userId_provider_accountId: { userId, provider, accountId: tokens.accountId } } });
        if (!again) throw e;
        row = again;
      }
      try {
        await this.store.setRefreshToken(userId, row.id, refreshToken);
        await this.store.setAccessToken(userId, row.id, tokens.accessToken);
      } catch (e) {
        if (created) await this.prisma.connection.deleteMany({ where: { id: row.id } });
        throw e;
      }
    }
    // The replaced refresh token is only forgotten here, never revoked: at Google, revoking one token of an account can revoke
    // everything the account granted this app, the new grant included (E39.13). Disconnect revokes.
    // Earlier reports speak of the replaced sign-in ("Sign-in rejected"): the next test writes a new one.
    if (!created) await this.history.clear(userId, 'connection', row.id).catch(() => undefined);

    await this.events.audit(userId, created ? CONNECTION_AUDIT.created : CONNECTION_AUDIT.updated, row.id, { provider, capabilities, missing, change: created ? 'connected' : flow.connectionId ? 'consent_added' : 'reconnected' });
    this.events.count(provider, created ? 'connected' : flow.connectionId ? 'consent_added' : 'reconnected');
    return { outcome: 'connected', returnTo: back, connectionId: row.id, ...(missing.length > 0 ? { missing } : {}) };
  }

  /** The groups an account stays the default for: those that still have a capability switched on. */
  private keepDefaults(defaultFor: readonly string[], capabilities: readonly Capability[]): string[] {
    const groups = groupsOf(capabilities) as string[];
    return defaultFor.filter((g) => groups.includes(g));
  }

  /**
   * A failed connect: audited with the closed reason and, when there is one, the closed cause (an `OAuthClientError`'s kind, the
   * provider's RFC 6749 code and HTTP status, or an error name): enough to tell a wrong client secret from a redirect mismatch, an
   * unreachable token endpoint or a save failure, never a message, a code, a state, a token or any text from the provider (#670).
   */
  private async failed(userId: string, flowId: string, provider: ConnectionProviderId, outcome: CallbackOutcome, returnTo: string, connectionId?: string, cause?: FailureCause): Promise<CallbackResult> {
    await this.events.audit(userId, CONNECTION_AUDIT.connectFailed, connectionId ?? flowId, { provider, reason: outcome, ...(cause ?? {}) });
    this.log.warn(`connect failed: provider=${provider} reason=${outcome}${cause ? ` ${Object.entries(cause).map(([k, v]) => `${k}=${v}`).join(' ')}` : ''}`);
    this.events.count(provider, 'failed');
    return { outcome, returnTo, ...(connectionId ? { connectionId } : {}) };
  }

  /**
   * Revokes a grant that is not kept, unless its account is connected here: at Google that would end the connection's own grant too
   * (the owner picked their other account by mistake, or a save failed).
   */
  private async dropGrant(adapter: ConnectionProviderAdapter, app: ProviderApp, tokens: TokenSet & { accountId: string }): Promise<void> {
    const connected = await this.prisma.connection.count({ where: { provider: adapter.id, accountId: tokens.accountId } }).catch(() => 1);
    if (connected > 0) return;
    await this.revokeQuietly(adapter, app, tokens.refreshToken ?? tokens.accessToken, tokens.refreshToken ? 'refresh_token' : 'access_token');
  }

  private async revokeQuietly(adapter: ConnectionProviderAdapter, app: ProviderApp, token: string, hint: 'access_token' | 'refresh_token'): Promise<void> {
    try {
      await adapter.revoke({ app, token, hint });
    } catch {
      // best effort
    }
  }

  /** Deletes a flow and its verifier (expired or abandoned). */
  async discard(userId: string, flowId: string): Promise<void> {
    await this.prisma.connectionFlow.deleteMany({ where: { id: flowId } });
    await this.store.clearVerifier(userId, flowId).catch(() => undefined);
  }

  /** Housekeeping (the health job): flows past their expiry. */
  async purgeExpired(now = new Date(this.clock()), limit = 200): Promise<number> {
    const rows = await this.prisma.connectionFlow.findMany({ where: { expiresAt: { lt: now } }, select: { id: true, userId: true }, take: limit });
    for (const r of rows) await this.discard(r.userId, r.id);
    return rows.length;
  }
}

