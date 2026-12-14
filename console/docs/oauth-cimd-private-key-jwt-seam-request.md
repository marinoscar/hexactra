# Platform seam request (draft): `private_key_jwt` for clients identified by a metadata document

**Status:** draft. To be filed in EnterpriseAppBase with its Seam Request form (`.github/ISSUE_TEMPLATE/seam_request.yml`), then linked from hexactra #1542 (epic E33, #458). Until a platform release adds it, ChatGPT connects with Dynamic Client Registration (below, "The workaround until then").

## The form, field by field

**Title:** `[Seam]: accept confidential clients (private_key_jwt) from a Client ID Metadata Document, and report a refused document as refused`

**App:** Other (Hexactra Console)

**Package:** platform-api

**Slice or module:** identity / oauth-server (`clients/cimd.fetcher.js`, `clients/client-identity.resolver.js`, the token endpoint in `oauth-token.service.js`, the discovery document in `oauth-metadata.js`)

**Need:**

> ChatGPT is one of the two hosted MCP clients the OAuth server exists for. Its custom MCP connector defaults to **Client Identifier Metadata Document (CIMD)**, and its document is a **confidential** client:
>
> ```json
> {
>   "client_id": "https://chatgpt.com/oauth/client.json",
>   "client_name": "ChatGPT",
>   "client_uri": "https://chatgpt.com/",
>   "redirect_uris": ["https://chatgpt.com/connector_platform_oauth_redirect"],
>   "token_endpoint_auth_method": "private_key_jwt",
>   "token_endpoint_auth_methods_supported": ["none", "private_key_jwt"],
>   "grant_types": ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
>   "response_types": ["code"],
>   "token_endpoint_auth_signing_alg": "RS256",
>   "jwks_uri": "https://chatgpt.com/oauth/jwks.json"
> }
> ```
>
> (Fetched 2026-12-14; `200 application/json`, `cache-control: public, max-age=300`.)
>
> In 0.1.0-next.45, `validateCimdDocument` throws `confidential_not_supported` for any `token_endpoint_auth_method` other than `none`. The identity resolver maps every `CimdError` to `unavailable`, so the user lands on `/oauth/error?code=client_metadata_unavailable` ("Could not read the app's details. Try again in a few minutes."). The refusal is permanent, and the message sends the user to retry for nothing. Nothing is logged where an administrator looks: the reason is only a `warn` line in the API log, and Administration → OAuth clients lists refused *hosts* only.
>
> The app needs:
> 1. ChatGPT connects on its default setting, authenticating at the token endpoint with `private_key_jwt` (RFC 7523 §2.2, as profiled by the MCP authorization spec for CIMD clients). The key is verified against the `jwks_uri` named in the document.
> 2. A refused document is reported as refused, with its reason, separately from an unreachable one.

**Rungs tried:**

- [x] 1 Options (`forRoot()`)
- [x] 2 Registries
- [x] 3 Injection tokens
- [ ] 4 Events and hooks
- [x] 5 Composition

**Why the existing rungs fail:**

> 1. **Options.** The OAuth server's settings (`OAuthServerSettingsReader`: enabled, accept metadata documents, allowed hosts, loopback) have no switch for the client authentication methods. `token_endpoint_auth_methods_supported` is a literal in `oauth-metadata.js`.
> 2. **Registries.** There is no registry of client authentication methods. `METHODS` in `client-registration.service.js` and the branch in `oauth-token.service.js` are closed lists.
> 3. **Injection tokens.** No token replaces the CIMD validator or the token endpoint's client authentication.
> 5. **Composition.** The app could stand a proxy route in front of `/api/oauth/token` that verifies ChatGPT's assertion and rewrites it as a public client. That re-implements client authentication outside the platform, forks the security-critical path, and needs the document stored as `none` (which the validator would also have to be bypassed for). Not acceptable.

**Proposed seam:**

> **A. `private_key_jwt` for metadata-document clients** (the fix):
> - `validateCimdDocument` accepts `token_endpoint_auth_method: "private_key_jwt"` when the document has a `jwks_uri` (https, same host as `client_id`, under the same fetch rules: address checked and pinned, no redirect, byte cap, cache honouring `cache-control` with the existing ceiling) or an inline `jwks`. Signing algorithms: `RS256`, `ES256`, `PS256`. `none` stays accepted; `client_secret_*` stays refused for a document (a document cannot hold a secret).
> - The token endpoint, for such a client, requires `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` and a `client_assertion` whose `iss` and `sub` equal the `client_id`, whose `aud` is the token endpoint URL or the issuer, with `exp` at most 5 minutes ahead, and a `jti` not seen before within its lifetime (replay store on the existing rate-limit store, Postgres for multi-replica). Signature verification uses the cached JWKS, with one refetch on an unknown `kid`. Every failure is `401 invalid_client`.
> - Discovery adds `private_key_jwt` to `token_endpoint_auth_methods_supported` and publishes `token_endpoint_auth_signing_alg_values_supported` while metadata documents are accepted.
> - PKCE stays required for every client.
> - The `refresh_token` grant authenticates the same way. The `jwt-bearer` grant listed in ChatGPT's document is **not** needed and stays unsupported.
>
> **B. Honest errors** (small, independent):
> - Keep `client_metadata_unavailable` for a fetch failure (network, status, content type, size, timeout).
> - Add `client_metadata_refused` (with the `CimdError` code as a closed reason: `confidential_not_supported`, `client_id_mismatch`, `invalid_document`) for a document that was read and rejected. The error page says "This app's sign-in details are not supported by this server", not "try again".
> - Record the refusal with its reason next to the refused hosts in Administration → OAuth clients, and as a Doctor hint.
>
> **C. A capability flag** the app can read (`OAuthServerCapabilities.confidentialMetadataClients: boolean`), so the app's "Connect an AI app" guide can stop telling ChatGPT users to choose DCR exactly when the platform supports it, without matching version strings.

**Proposed rung:** 1 Options for the switch (on by default when metadata documents are accepted), with the implementation in the platform's OAuth server. C is an exported read-only capability.

**Urgency:** The app can wait for a platform release. ChatGPT connects today when the user switches its Registration method to DCR (one extra step in ChatGPT's Advanced OAuth settings). But the default path fails with a misleading message, and every app on the platform that serves ChatGPT hits it, so B is worth shipping first.

**Eject ticket:** none (no platform code is edited, patched or copied). Tracking: hexactra #1542, epic #458.

**Tests the platform should add:**
- A CIMD document with `private_key_jwt` and a `jwks_uri` connects: authorize, token with a valid assertion, refresh with a valid assertion.
- Refused at the token endpoint: a wrong `aud`, an expired `exp`, a reused `jti`, an unknown `kid` after one refetch, a `jwks_uri` on another host, `alg: none`, and an HS256 assertion.
- `client_secret_post` in a document is still refused, now as `client_metadata_refused` / `confidential_not_supported`.
- An unreachable document is still `client_metadata_unavailable`.

**Before you submit:**

- [x] I checked the package README's extension-point catalog (identity / oauth-server: `OAuthServerSettingsReader`, the resource and scope registries, `registerOAuthResource`)
- [x] This is not a bug report (B is a wording and error-code correction that rides with A)

## The workaround until then

In ChatGPT: the connector → **Advanced OAuth settings** → **Registration method: Dynamic Client Registration (DCR)**. The console publishes `/api/oauth/register` and accepts `none`, `client_secret_post` and `client_secret_basic` there. ChatGPT's redirect host `chatgpt.com` is already in the allowed client hosts. Hexactra #1542 puts this step in the in-app "Connect an AI app" guide and `docs/hosted-clients.md`, and pins today's refusal in CI. The pin flips to "connects" in the PR that upgrades to the platform release with this seam.
