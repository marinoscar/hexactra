// The contract of a connection provider (E39.2, #599). The real adapters (Google: E39.3, Microsoft: E39.4) implement it and
// register with the ConnectionProviderRegistry; this issue ships the contract and a fake adapter for tests
// (test/support/fake-connection-provider.ts). The adapters call the provider through `OAuthClientService`
// (`src/oauth-client/`), so a refused grant surfaces as an `OAuthClientError` of kind `invalid_grant`.
//
// An adapter never stores anything: the connections module keeps the state, the verifier and the tokens. What an
// adapter receives it must not log, and what it returns must not carry a provider message.
import type { OAuthTokens } from '../oauth-client';
import type { Capability, ConnectionProviderId } from './connections.constants';
import type { DiagnosticStage } from '../diagnostics/diagnostic-report';

/** The deployment's registered app at the provider (bring your own app: the administrator creates it). */
export interface ProviderApp {
  clientId: string;
  /** Empty when the app signs in with a certificate. */
  clientSecret: string;
  /** Microsoft only (E39.14): the certificate that replaces the client secret. Server side only: it holds the private key. */
  certificate?: { privateKeyPem: string; certificatePem: string } | null;
  /** Microsoft only: `common`, `organizations`, `consumers` or a tenant id. */
  tenant?: string | null;
  /** `<APP_URL>/api/connections/callback/<provider>`: what the provider must have registered. */
  redirectUri: string;
}

/**
 * The tokens of one exchange or refresh. `refreshToken` is null when the provider did not send one (a refresh may rotate it).
 * `scopes` must list what the provider GRANTED: the console assumes nothing for an empty list (an adapter whose provider omits
 * `scope` because it equals the request, RFC 6749 §5.1, fills in the requested ones).
 */
export type TokenSet = OAuthTokens;

/** Who the account is at the provider. `accountId` is its stable id (never the email, which can change). */
export interface AccountIdentity {
  accountId: string;
  email: string;
  name: string | null;
}

export interface AuthorizeInput {
  app: ProviderApp;
  state: string;
  codeChallenge: string;
  /** Everything the new grant must cover: it replaces the old one. */
  scopes: readonly string[];
  /** The account to pre-select (a consent for a connected account always sets it). */
  loginHint?: string | null;
}

export interface ExchangeInput {
  app: ProviderApp;
  code: string;
  verifier: string;
}

export interface RefreshInput {
  app: ProviderApp;
  refreshToken: string;
}

export interface RevokeInput {
  app: ProviderApp;
  token: string;
  hint: 'access_token' | 'refresh_token';
}

/**
 * The answer of one cheap read call. `code` is a closed, data-free vocabulary (`UNAUTHORIZED`, `FORBIDDEN`, `UNAVAILABLE`, ...).
 * `api` (E50.11, #981): with `API_DISABLED`, the provider's service id from a closed list (`gmail.googleapis.com`), never its text.
 */
export type ProbeResult = { ok: true } | { ok: false; code: string; api?: string };

export interface ProbeInput {
  capability: Capability;
  accessToken: string;
}

/** What a provider's own diagnostic gets (E50.10, #980; decision record docs/decisions/web-search.md §4). */
export interface ConnectionDiagnoseInput {
  /** The capabilities switched on for the connection. */
  capabilities: readonly Capability[];
  /** What the provider granted (permission ids, never shown to anyone as text from the provider). */
  grantedScopes: readonly string[];
  /**
   * The connection's access token, refreshed through the normal path when due. Throws `ConnectionError`. `rejected` (E58.8): the
   * provider answered 401 to the last one, so it is refreshed now (a refused refresh marks the connection `needs_reconnect`).
   */
  accessToken(opts?: { rejected?: boolean }): Promise<string>;
  /** E58.8: a 401 to a token refreshed just before: marks the connection `needs_reconnect` (`TOKEN_REJECTED`). */
  tokenRejected?(): Promise<unknown>;
  signal: AbortSignal;
  /**
   * E50.11 (#981): the deployment's app as the refresh uses it (also while the switch is off), or null when its client id or secret
   * is missing. Undefined: not known to the caller (the `app_config` stage then passes on what `provider_installed` already said).
   */
  app?: ProviderApp | null;
  /** The administrator's switch for the provider. */
  providerEnabled?: boolean;
  /** Google only (E58.4): the Drive permission the administrator asks for now (`full` by default). */
  driveScopeWanted?: 'narrow' | 'full';
  /** The token's times as stored when the report started (before `sign_in` refreshed it). Never the token. */
  token?: { expiresAt: Date | null; lastRefreshAt: Date | null; createdAt: Date };
  /** The server's clock (tests replace it). */
  clock?: () => number;
}

/** What a provider's check of the deployment's app gets (E50.11, #981): no user, no token. */
export interface ProviderAppDiagnoseInput {
  /** The client id, the secret (server side only: never in a stage) and the redirect address. */
  app: ProviderApp;
  /** The public address the administrator reached the console on (`https://console.example.test`), or null when not known. */
  publicOrigin?: string | null;
  /** Google only: the Picker API key the administrator saved (not a secret), or null. */
  pickerApiKey?: string | null;
  signal: AbortSignal;
}

/** E58.4 (#1211): how a consent asks. `driveScope` (Google only): `full` asks for the whole Drive instead of `drive.file`. */
export interface ScopeOptions {
  driveScope?: 'narrow' | 'full';
}

/** Refusals an adapter tells apart (E39.14 added the last three: a company's own rules). Each is a callback outcome. */
export const REFUSAL_KINDS = ['denied', 'admin_consent_required', 'wrong_tenant', 'blocked_by_policy', 'not_assigned'] as const;
export type RefusalKind = (typeof REFUSAL_KINDS)[number];

export interface ConnectionProviderAdapter {
  readonly id: ConnectionProviderId;
  /** The least permissions the capabilities need (scopes at Google, permissions at Microsoft), from the decision record (E39.1). */
  scopesFor(capabilities: readonly Capability[], opts?: ScopeOptions): string[];
  /** The URL the owner's browser is sent to: PKCE (S256), `state`, a login hint. The scopes are the full set the connection needs, also when one is added (E39.13). */
  authorizeUrl(input: AuthorizeInput): string;
  /** Exchanges the code and reads the account's stable id and email. Throws `OAuthClientError`. */
  exchangeCode(input: ExchangeInput): Promise<TokenSet & AccountIdentity>;
  /** Presents the refresh token. May return a rotated one. Throws `OAuthClientError` (`invalid_grant`: revoked, expired, password changed, the 7-day test rule). */
  refresh(input: RefreshInput): Promise<TokenSet>;
  /** Best effort; a token already gone is not an error. Throws only when the provider could not be asked. */
  revoke(input: RevokeInput): Promise<void>;
  /** Which capabilities a set of granted scopes covers. */
  capabilitiesGranted(scopes: readonly string[]): Capability[];
  /** One cheap read call for a capability (`POST /api/connections/{id}/test`). Never throws for a provider answer. */
  probe(input: ProbeInput): Promise<ProbeResult>;
  /**
   * Optional (E50.10; the stages are E50.11): the provider's own ordered diagnostic stages (sign-in, permissions, each capability),
   * read calls only. Never throws for a provider answer: a failure is a stage. Without it, a report falls back to {@link probe} per
   * capability. `diagnosticCodes` lists every code it can return (each has a remedy entry).
   */
  diagnose?(input: ConnectionDiagnoseInput): Promise<DiagnosticStage[]>;
  readonly diagnosticCodes?: readonly string[];
  /**
   * Optional (E50.11, #981): the stages of the deployment's app with no user (`redirect_uri`, `discovery`, `client_check`, and the
   * provider's own), from the client id, the secret and the redirect address. Read calls only; never throws for a provider answer.
   * `appDiagnosticCodes` lists every code it can return. The `app_config` stage before them is the console's
   * (connection-app-diagnostics.service.ts).
   */
  diagnoseApp?(input: ProviderAppDiagnoseInput): Promise<DiagnosticStage[]>;
  readonly appDiagnosticCodes?: readonly string[];
  /**
   * Optional (E39.4): tells apart the refusals the provider sends back on the authorization redirect (`error` and `error_description`):
   * the owner declined, an administrator has to approve the app, or a rule of the organization refused. `null` leaves it to the generic handling.
   */
  classifyAuthorizationError?(error: string, description: string | null): RefusalKind | null;
  /** Optional (E39.4): the address an administrator of the owner's organization opens to approve the app for everyone (Microsoft). */
  adminConsentUrl?(app: ProviderApp, state: string): string | null;
  /** Optional (E39.14): whether the app's tenant setting lets this account be used. Without it every account is. */
  accountAllowed?(tenant: string | null, accountId: string): boolean;
  /** Optional (E39.14): a domain as the id of its tenant; an id or a kind of account as it is. Null: no such tenant. Throws `OAuthClientError` when the provider could not be asked. */
  resolveTenant?(tenant: string): Promise<string | null>;
  /** Optional (E39.14): whether the provider accepts the app's credential, asked in a way that cannot be mistaken for another refusal. */
  verifyCredential?(app: ProviderApp): Promise<'accepted' | 'refused' | 'unavailable'>;
}
