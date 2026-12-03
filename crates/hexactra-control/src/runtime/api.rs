//! `/v1` HTTP API for remote browser control.
//!
//! Every route except `GET /v1/health`, the handoff answer page and host
//! enrollment requires `Authorization: Bearer <token>`. Tokens are scoped
//! (see [`super::credentials`]): operator (everything), service (client
//! routes), host (only its own host routes).

#[allow(unused_imports)]
use super::openapi::*;
use std::time::Duration;

use axum::{
    extract::{DefaultBodyLimit, Extension, Path, Query, Request, State},
    http::{header, HeaderName, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use hexactra_core::remote::{
    ActionRequest, ApiError, CreateSessionRequest, HostWork, OperationResult, OperationState,
    ProfileStatusReport, RegisterHostRequest, RegisterHostResponse,
};
use serde::Deserialize;
use uuid::Uuid;

use super::credentials::{CredentialError, Credentials, Principal};
use super::store::{NodeReport, RuntimeStore, StoreError};

/// Default time a caller waits for an action result.
pub const DEFAULT_ACTION_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound on any action timeout.
pub const MAX_ACTION_TIMEOUT: Duration = Duration::from_secs(120);
/// Upper bound on a host long-poll.
pub const MAX_HOST_POLL: Duration = Duration::from_secs(30);
/// Results carry screenshots; allow up to 25 MiB.
const RESULT_BODY_LIMIT: usize = 25 * 1024 * 1024;

/// Shared state for the `/v1` router.
#[derive(Clone)]
pub struct ApiState {
    pub store: RuntimeStore,
    pub webhooks: super::webhooks::Webhooks,
    pub credentials: Credentials,
    /// Remote desktop tunnels (#338).
    pub desktop: super::desktop::DesktopTunnels,
    /// Owners' secrets providers (#590); memory only.
    pub secrets: super::secrets::SecretsProviders,
    /// The disk-spooled transfer store (E57.7, #1141). A private temporary
    /// directory unless the server sets `transfer_dir`.
    pub transfers: super::transfers::TransferStore,
}

impl ApiState {
    /// Build state with the bearer token clients and hosts must present and
    /// a memory-only webhook registry.
    pub fn new(store: RuntimeStore, token: &str) -> Self {
        Self::with_webhooks(store, token, super::webhooks::Webhooks::in_memory())
    }

    /// Build state with a configured webhook registry.
    pub fn with_webhooks(
        store: RuntimeStore,
        token: &str,
        webhooks: super::webhooks::Webhooks,
    ) -> Self {
        Self::with_parts(store, webhooks, Credentials::new(token))
    }

    /// Build state from its parts.
    pub fn with_parts(
        store: RuntimeStore,
        webhooks: super::webhooks::Webhooks,
        credentials: Credentials,
    ) -> Self {
        Self {
            store,
            webhooks,
            credentials,
            desktop: Default::default(),
            secrets: Default::default(),
            transfers: Default::default(),
        }
    }

    /// Resolve a bearer token.
    pub(super) fn principal(&self, presented: &str) -> Option<Principal> {
        self.credentials.authenticate(presented)
    }
}

/// API error with a stable machine-readable code.
pub struct AppError(pub StatusCode, pub &'static str, pub String);

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (
            self.0,
            Json(ApiError {
                error: self.1.to_string(),
                message: self.2,
            }),
        )
            .into_response()
    }
}

impl From<StoreError> for AppError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::NotFound(_) => AppError(StatusCode::NOT_FOUND, "not_found", e.to_string()),
            StoreError::Conflict(_) => AppError(StatusCode::CONFLICT, "conflict", e.to_string()),
            StoreError::NoHostAvailable => AppError(
                StatusCode::SERVICE_UNAVAILABLE,
                "no_host_available",
                e.to_string(),
            ),
            StoreError::HandoffPending(_) => {
                AppError(StatusCode::CONFLICT, "handoff_pending", e.to_string())
            }
            StoreError::Invalid(_) => {
                AppError(StatusCode::BAD_REQUEST, "invalid_request", e.to_string())
            }
            StoreError::Forbidden => AppError(StatusCode::FORBIDDEN, "forbidden", e.to_string()),
            StoreError::TakeoverActive(_) => {
                AppError(StatusCode::CONFLICT, "takeover_active", e.to_string())
            }
            StoreError::TakeoverHeld(_) => {
                AppError(StatusCode::CONFLICT, "takeover_held", e.to_string())
            }
            StoreError::ProfileNotFound(_) => {
                AppError(StatusCode::NOT_FOUND, "profile_not_found", e.to_string())
            }
            StoreError::Unprocessable(code, _) => {
                AppError(StatusCode::UNPROCESSABLE_ENTITY, code, e.to_string())
            }
            StoreError::SecretUnavailable(_) => {
                AppError(StatusCode::CONFLICT, "secret_unavailable", e.to_string())
            }
        }
    }
}

fn bearer(req: &Request) -> Option<&str> {
    req.headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
}

fn unauthorized() -> Response {
    AppError(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "missing or invalid bearer token".into(),
    )
    .into_response()
}

/// Authenticate and require an allowed principal kind; the principal is
/// stored as a request extension for handlers.
async fn authorize(
    state: &ApiState,
    mut req: Request,
    next: Next,
    allowed: fn(Principal) -> bool,
    denied: &str,
) -> Response {
    let Some(p) = bearer(&req).and_then(|t| state.principal(t)) else {
        return unauthorized();
    };
    if !allowed(p) {
        return AppError(StatusCode::FORBIDDEN, "forbidden", denied.into()).into_response();
    }
    req.extensions_mut().insert(p);
    next.run(req).await
}

async fn require_client(State(s): State<ApiState>, req: Request, next: Next) -> Response {
    authorize(
        &s,
        req,
        next,
        Principal::is_client,
        "this token cannot call client routes",
    )
    .await
}

async fn require_host(State(s): State<ApiState>, req: Request, next: Next) -> Response {
    authorize(
        &s,
        req,
        next,
        |p| matches!(p, Principal::Operator | Principal::Host(_)),
        "only host credentials (or the operator token) can call host routes",
    )
    .await
}

async fn require_operator(State(s): State<ApiState>, req: Request, next: Next) -> Response {
    authorize(
        &s,
        req,
        next,
        |p| p == Principal::Operator,
        "only the operator token can manage service tokens",
    )
    .await
}

/// A host credential may only act for its own host id.
pub(super) fn check_host(p: Principal, host_id: Uuid) -> Result<(), AppError> {
    match p {
        Principal::Host(id) if id != host_id => Err(AppError(
            StatusCode::FORBIDDEN,
            "forbidden",
            "this host credential belongs to another host".into(),
        )),
        _ => Ok(()),
    }
}

impl From<CredentialError> for AppError {
    fn from(e: CredentialError) -> Self {
        match e {
            CredentialError::InvalidEnrollment => {
                AppError(StatusCode::FORBIDDEN, "invalid_enrollment", e.to_string())
            }
            CredentialError::NotFound(_) => {
                AppError(StatusCode::NOT_FOUND, "not_found", e.to_string())
            }
            CredentialError::Invalid(_) => {
                AppError(StatusCode::BAD_REQUEST, "invalid_request", e.to_string())
            }
        }
    }
}

/// Build the `/v1` router.
pub fn router(state: ApiState) -> Router {
    let host = Router::new()
        .route("/v1/hosts/register", post(register_host))
        .route("/v1/hosts/{host_id}/next", get(next_operation))
        .route("/v1/hosts/{host_id}/offline", post(host_offline))
        .route(
            "/v1/hosts/{host_id}/profile-status",
            post(profile_status).layer(DefaultBodyLimit::max(PROFILE_STATUS_BODY_LIMIT)),
        )
        .route(
            "/v1/hosts/{host_id}/operations/{op_id}/result",
            post(post_result).layer(DefaultBodyLimit::max(RESULT_BODY_LIMIT)),
        )
        .merge(super::host_commands_api::host_routes())
        .merge(super::transfers_api::host_routes())
        .route(
            "/v1/hosts/{host_id}/desktop/{tunnel_id}",
            get(super::desktop::host_connect),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), require_host));
    let client = Router::new()
        .route("/v1/hosts", get(list_hosts))
        .route("/v1/sessions", get(list_sessions).post(create_session))
        .route("/v1/sessions/{id}", get(get_session).delete(end_session))
        .route("/v1/sessions/{id}/actions", post(run_action))
        .route("/v1/operations/{id}", get(get_operation))
        .merge(super::handoff_api::protected_routes())
        .merge(super::webhook_api::routes())
        .merge(super::credentials_api::client_routes())
        .merge(super::secrets_api::routes())
        .merge(super::events_api::routes())
        .merge(super::host_commands_api::client_routes())
        .merge(super::transfers_api::client_routes())
        .route("/v1/artifacts/{id}", get(get_artifact))
        .route(
            "/v1/hosts/{id}/desktop-sessions",
            post(super::desktop::create_desktop_session),
        )
        .route(
            "/v1/hosts/{id}/takeover",
            get(super::takeover::current).post(super::takeover::take_over),
        )
        .route(
            "/v1/hosts/{id}/takeover/{lease_id}/renew",
            post(super::takeover::renew),
        )
        .route(
            "/v1/hosts/{id}/takeover/{lease_id}",
            delete(super::takeover::release),
        )
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_client,
        ));
    let operator = super::credentials_api::operator_routes().route_layer(
        middleware::from_fn_with_state(state.clone(), require_operator),
    );
    Router::new()
        .route("/v1/health", get(health))
        .merge(super::handoff_api::public_routes())
        .merge(super::credentials_api::public_routes())
        // Authenticated by its single-use `hxd_` token, not a client token.
        .route(
            "/v1/desktop/{tunnel_id}/connect",
            get(super::desktop::client_connect),
        )
        .merge(host)
        .merge(client)
        .merge(operator)
        .layer(middleware::from_fn(trace_request))
        .with_state(state)
}

/// One span per request, continuing the caller's trace (`traceparent`).
/// Host long-polls and the event stream get no span of their own unless
/// the caller sends a trace context: they would only add noise.
async fn trace_request(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    let traced = req.headers().contains_key("traceparent");
    let noisy = path.ends_with("/next") || path == "/v1/events";
    if noisy && !traced {
        return next.run(req).await;
    }
    let route = req
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "unmatched".into());
    let span = tracing::info_span!(
        "http.request",
        otel.name = %format!("{} {}", req.method(), route),
        http.request.method = %req.method(),
        http.route = %route,
        http.response.status_code = tracing::field::Empty,
    );
    hexactra_otel::set_parent_from_headers(&span, req.headers());
    let resp = tracing::Instrument::instrument(next.run(req), span.clone()).await;
    span.record("http.response.status_code", resp.status().as_u16());
    resp
}

#[utoipa::path(
    get,
    path = "/v1/health",
    tag = "health",
    security(()),
    responses((status = 200, description = "Liveness and version", body = Object))
)]
async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok", "version": env!("CARGO_PKG_VERSION") }))
}

// ------------------------------------------------------------------ hosts

#[utoipa::path(
    get,
    path = "/v1/hosts",
    tag = "hosts",
    responses((status = 200, body = HostList), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn list_hosts(State(s): State<ApiState>) -> impl IntoResponse {
    Json(serde_json::json!({ "hosts": s.store.list_hosts() }))
}

#[utoipa::path(
    post,
    path = "/v1/hosts/register",
    tag = "agent",
    request_body = RegisterHostRequest,
    responses((status = 200, body = RegisterHostResponse), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn register_host(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Json(mut req): Json<RegisterHostRequest>,
) -> Result<Json<RegisterHostResponse>, AppError> {
    // A host credential always registers its own id.
    if let Principal::Host(id) = p {
        req.host_id = Some(id);
    }
    let name = req.name.trim();
    if name.is_empty() || name.len() > 128 {
        return Err(AppError(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "name must be 1-128 characters".into(),
        ));
    }
    let viewer_url = match req.viewer_url.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(u) => {
            let ok = u.len() <= 2048
                && url::Url::parse(u)
                    .map(|p| matches!(p.scheme(), "http" | "https") && p.host_str().is_some())
                    .unwrap_or(false);
            if !ok {
                return Err(AppError(
                    StatusCode::BAD_REQUEST,
                    "invalid_request",
                    "viewer_url must be an http(s) URL".into(),
                ));
            }
            Some(u.to_string())
        }
    };
    let host_id = s
        .store
        .register_host(req.host_id, name.to_string(), req.version);
    s.store.set_host_viewer_url(host_id, viewer_url)?;
    s.store.set_host_mode(host_id, req.mode, req.desktop)?;
    s.store.set_host_bluetooth(host_id, req.bluetooth)?;
    tracing::info!(%host_id, mode = ?req.mode, desktop = req.desktop, "host registered");
    Ok(Json(RegisterHostResponse { host_id }))
}

#[derive(Deserialize)]
struct PollQuery {
    wait_ms: Option<u64>,
    #[serde(default)]
    browser_connected: bool,
    #[serde(default)]
    on_demand: bool,
    /// Comma-separated profile names the host has.
    profiles: Option<String>,
    /// Comma-separated profile names whose browser is running.
    running: Option<String>,
    /// The agent can run host commands (#213).
    #[serde(default)]
    commands: bool,
    /// The agent wants to hear when a session ends (E57.8, #1142).
    #[serde(default)]
    session_events: bool,
    /// Comma-separated newer actions the agent runs (E57.15, #1149):
    /// `upload_file`, `download_pull` (E57.11), `print_pdf` and `save_dialog`
    /// (E57.14). An agent that names none is
    /// handed none of them.
    caps: Option<String>,
    /// The agent's level and build (#1296); agents older than it send none.
    level: Option<u32>,
    build: Option<String>,
    /// Automatic update: `on`, `paused` or `unavailable`, the last check's
    /// outcome (`current`, `waiting`, `installed`, `failed`) and its time
    /// (Unix seconds). Codes only: never free text in a URL.
    au: Option<String>,
    au_result: Option<String>,
    au_at: Option<i64>,
    /// The agent is installing an update: place no new session here.
    #[serde(default)]
    updating: bool,
}

impl PollQuery {
    fn node_report(&self) -> NodeReport {
        let build = self
            .build
            .as_deref()
            .filter(|b| (7..=40).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_hexdigit()))
            .map(str::to_ascii_lowercase);
        NodeReport {
            level: self.level,
            build,
            auto_update: self
                .au
                .as_deref()
                .and_then(|a| a.parse().ok())
                .unwrap_or_default(),
            last_result: self.au_result.as_deref().and_then(|r| r.parse().ok()),
            last_at: self
                .au_at
                .and_then(|t| chrono::DateTime::<chrono::Utc>::from_timestamp(t, 0)),
            updating: self.updating,
        }
    }
}

/// The poll's `x-hexactra-node` header (#1296): the levels this fabric needs
/// and has, and the sessions open on the host now.
fn node_hint(s: &ApiState, host_id: Uuid) -> (HeaderName, HeaderValue) {
    let v = format!(
        "required={}; latest={}; sessions={}",
        hexactra_core::remote::MIN_NODE_LEVEL,
        hexactra_core::remote::NODE_LEVEL,
        s.store.open_sessions_on(host_id)
    );
    (
        HeaderName::from_static(hexactra_core::remote::NODE_HINT_HEADER),
        HeaderValue::from_str(&v).expect("ascii header"),
    )
}

fn split_list(s: &Option<String>) -> Vec<String> {
    s.as_deref()
        .unwrap_or("")
        .split(',')
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

#[utoipa::path(
    get,
    path = "/v1/hosts/{host_id}/next",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("wait_ms" = Option<u64>, Query,), ("browser_connected" = Option<bool>, Query,), ("on_demand" = Option<bool>, Query,), ("profiles" = Option<String>, Query, description = "Comma-separated profiles the host has"), ("running" = Option<String>, Query, description = "Comma-separated profiles running now"), ("commands" = Option<bool>, Query, description = "The agent accepts host commands"), ("session_events" = Option<bool>, Query, description = "The agent wants to hear when a session ends"), ("caps" = Option<String>, Query, description = "Comma-separated newer actions this agent runs (`upload_file`, `download_pull`, `print_pdf`, `save_dialog`). An action that needs one is never handed to an agent that did not name it: the operation fails `unsupported` at once"), ("level" = Option<u32>, Query, description = "The agent's node level (#1296)"), ("build" = Option<String>, Query, description = "The commit the agent was built from (hex)"), ("au" = Option<String>, Query, description = "Automatic update: `on`, `paused` or `unavailable`"), ("au_result" = Option<String>, Query, description = "The last automatic update check: `current`, `waiting`, `installed` or `failed`"), ("au_at" = Option<i64>, Query, description = "When it ran (Unix seconds)"), ("updating" = Option<bool>, Query, description = "The agent is installing an update: no new session is placed on the host")),
    responses((status = 200, description = "An operation, `{ \"command\": … }` or `{ \"session_closed\": … }`. Every answer carries `x-hexactra-node: required=<level>; latest=<level>; sessions=<open sessions on the host>` (#1296)", body = HostWork), (status = 204, description = "Nothing to do"), (status = 404, description = "Unknown host"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn next_operation(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path(host_id): Path<Uuid>,
    Query(q): Query<PollQuery>,
) -> Result<Response, AppError> {
    check_host(p, host_id)?;
    let wait = Duration::from_millis(q.wait_ms.unwrap_or(25_000)).min(MAX_HOST_POLL);
    s.store.set_host_on_demand(host_id, q.on_demand)?;
    s.store.set_host_session_events(host_id, q.session_events)?;
    s.store.set_host_caps(host_id, split_list(&q.caps))?;
    s.store.set_host_node(host_id, q.node_report())?;
    if q.profiles.is_some() {
        s.store
            .set_host_profiles(host_id, split_list(&q.profiles), split_list(&q.running))?;
    }
    match s
        .store
        .next_work(host_id, q.browser_connected, q.commands, wait)
        .await?
    {
        Some(HostWork::Operation(op)) => {
            tracing::info!(op_id = %op.id, kind = op.action.kind(), "operation dispatched");
            Ok(([node_hint(&s, host_id)], Json(op)).into_response())
        }
        Some(work @ HostWork::Command { .. }) => {
            if let HostWork::Command { command } = &work {
                tracing::info!(command_id = %command.id, kind = command.command.kind(), "host command dispatched");
            }
            Ok(([node_hint(&s, host_id)], Json(work)).into_response())
        }
        Some(work @ HostWork::SessionClosed { .. }) => {
            Ok(([node_hint(&s, host_id)], Json(work)).into_response())
        }
        None => Ok(([node_hint(&s, host_id)], StatusCode::NO_CONTENT).into_response()),
    }
}

#[utoipa::path(
    post,
    path = "/v1/hosts/{host_id}/offline",
    tag = "agent",
    params(("host_id" = Uuid, Path,)),
    responses((status = 204, description = "Marked offline"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_offline(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path(host_id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    check_host(p, host_id)?;
    s.store.set_host_offline(host_id)?;
    tracing::info!(%host_id, "host went offline");
    Ok(StatusCode::NO_CONTENT)
}

/// Largest sign-in status report (100 profiles of a few accounts each).
const PROFILE_STATUS_BODY_LIMIT: usize = 256 * 1024;

/// The agent reports its profiles' sign-in status (E48, #927). A separate
/// route, not the poll's query string, so account emails never appear in a
/// URL or an access log. Only the count is logged; never an email.
#[utoipa::path(
    post,
    path = "/v1/hosts/{host_id}/profile-status",
    tag = "agent",
    params(("host_id" = Uuid, Path,)),
    request_body = ProfileStatusReport,
    responses((status = 204, description = "Recorded"), (status = 404, description = "Unknown host"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn profile_status(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path(host_id): Path<Uuid>,
    Json(report): Json<ProfileStatusReport>,
) -> Result<StatusCode, AppError> {
    check_host(p, host_id)?;
    let kept = s.store.set_profile_signin(host_id, report)?;
    tracing::debug!(%host_id, profiles = kept, "profile sign-in status reported");
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(
    post,
    path = "/v1/hosts/{host_id}/operations/{op_id}/result",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("op_id" = Uuid, Path,)),
    request_body = OperationResult,
    responses((status = 204, description = "Recorded"), (status = 404, description = "Unknown operation"), (status = 409, description = "Not dispatched, or already reported"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn post_result(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, op_id)): Path<(Uuid, Uuid)>,
    Json(result): Json<OperationResult>,
) -> Result<StatusCode, AppError> {
    check_host(p, host_id)?;
    let view = s.store.complete(host_id, op_id, result)?;
    tracing::info!(%op_id, state = ?view.state, "operation completed");
    Ok(StatusCode::NO_CONTENT)
}

// --------------------------------------------------------------- sessions

#[utoipa::path(
    get,
    path = "/v1/sessions",
    tag = "sessions",
    responses((status = 200, body = SessionList), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn list_sessions(State(s): State<ApiState>) -> impl IntoResponse {
    Json(serde_json::json!({ "sessions": s.store.list_sessions() }))
}

#[utoipa::path(
    post,
    path = "/v1/sessions",
    tag = "sessions",
    request_body(content = Option<CreateSessionRequest>),
    responses((status = 201, body = SessionView), (status = 404, description = "Unknown host or profile"), (status = 409, description = "Host is draining"), (status = 503, description = "No host available"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn create_session(
    State(s): State<ApiState>,
    body: Option<Json<CreateSessionRequest>>,
) -> Result<impl IntoResponse, AppError> {
    let req = body.map(|Json(b)| b).unwrap_or_default();
    if req.label.as_deref().map(str::len).unwrap_or(0) > 200 {
        return Err(AppError(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "label longer than 200 characters".into(),
        ));
    }
    if let Some(o) = &req.owner_id {
        hexactra_credential_resolver::OwnerId::new(o.clone())
            .map_err(|m| AppError(StatusCode::BAD_REQUEST, "invalid_request", m))?;
    }
    let session = s.store.create_session_owned(
        req.host_id,
        req.label,
        req.profile,
        req.create_profile,
        &req.allowed_domains,
        req.owner_id,
    )?;
    tracing::info!(session_id = %session.id, host_id = %session.host_id, "session created");
    Ok((StatusCode::CREATED, Json(session)))
}

#[utoipa::path(
    get,
    path = "/v1/sessions/{id}",
    tag = "sessions",
    params(("id" = Uuid, Path,)),
    responses((status = 200, body = SessionView), (status = 404, description = "Unknown session"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn get_session(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
) -> Result<impl IntoResponse, AppError> {
    Ok(Json(s.store.get_session(id)?))
}

#[utoipa::path(
    delete,
    path = "/v1/sessions/{id}",
    tag = "sessions",
    params(("id" = Uuid, Path,)),
    responses((status = 200, body = SessionView), (status = 404, description = "Unknown session"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn end_session(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
) -> Result<impl IntoResponse, AppError> {
    let session = s.store.end_session(id)?;
    tracing::info!(session_id = %id, "session ended");
    Ok(Json(session))
}

// ------------------------------------------------------------- operations

#[derive(Deserialize)]
struct ActionQuery {
    /// Return 202 immediately instead of waiting for the result.
    #[serde(default, rename = "async")]
    is_async: bool,
    /// Keep screenshot bytes inline too (migration; see #214).
    #[serde(default)]
    inline_artifacts: bool,
}

#[utoipa::path(
    post,
    path = "/v1/sessions/{id}/actions",
    tag = "sessions",
    params(("id" = Uuid, Path,), ("async" = Option<bool>, Query, description = "Return 202 at once"), ("inline_artifacts" = Option<bool>, Query, description = "Also return screenshot bytes inline")),
    request_body = ActionRequest,
    description = "Queue an action on the session's host. A `type_secret` action types the answer of a `secret` handoff of this session: the control plane consumes the value once and the operation, events and logs show `[secret]`, never the value. A `type` action with `sensitive: true` is reported the same way. `secrets_lookup`, `type_from_provider`, `type_code_from_provider`, `select_from_provider` and `type_card_field` are answered by the control plane from the session owner's registered secrets provider (`PUT /v1/secrets-providers/{owner_id}/{provider}`): it reads the tab's top-level origin itself, asks the provider with it, and types the value with `sensitive: true` (or, for `select_from_provider`, picks the matching `<select>` option itself); the operation reports `{ typed: true }` or `{ selected: true }`, never the value, never its length. A sensitive identity field (a date of birth, an ID number) is only typed into an `https` page. A failure is `state: failed` with `error: \"<code>: <message>\"` (`no_provider`, `not_found`, `origin_mismatch`, `disabled`, `rate_limited`, `unavailable`, `unauthorized`, `refused`, `origin_unavailable`, `cross_origin_frame`, `typing_failed`, `insecure_origin`, `no_option`, `amount_exceeded`, `currency_mismatch`, `security_code_not_granted`, `grant_expired`, `limit_reached`, `cards_disabled`, `frame_unknown`, `target_not_password`, `timed_out`). Every typing the control plane queues for a provider action carries `expect_origin` (the origin it verified), which the extension checks against the tab's top-level origin at the moment of typing: a navigation in between types nothing and fails with `origin_mismatch`. A login's password is only typed into an `input` of type `password` (or a text input with `autocomplete` of `current-password` or `new-password`): any other target is `target_not_password`, checked before the provider is asked. `type_card_field` (E37.7) types one field of a saved card under the owner's merchant grant: the page must be `https`, the control plane reads the merchant's top-level origin and, for a point inside an embedded frame, that frame's origin (`frame_unknown` when it cannot tell), and passes both with the purchase's `amount` and `currency` to the provider; it reports `{ typed: true, frame_origin? }`.",
    responses((status = 200, description = "Final state (succeeded, failed, timed_out, cancelled)", body = OperationView), (status = 202, description = "Queued (`?async=true`)", body = OperationView), (status = 400, description = "Invalid action"), (status = 404, description = "Unknown session, or (`type_secret`) unknown handoff"), (status = 409, description = "Session ended, a handoff is pending, or (`type_secret`, `secret_unavailable`) the secret is not answered, already used, erased or expired"), (status = 422, description = "`type_secret`: `handoff_wrong_session` or `handoff_not_secret`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn run_action(
    State(s): State<ApiState>,
    Path(session_id): Path<Uuid>,
    Query(q): Query<ActionQuery>,
    Json(req): Json<ActionRequest>,
) -> Result<Response, AppError> {
    req.action
        .validate()
        .map_err(|e| AppError(StatusCode::BAD_REQUEST, "invalid_action", e.0))?;
    // A live picture (#1300) is only ever handed to the caller waiting for
    // it: never left behind for a later `GET /v1/operations/{id}`.
    if q.is_async && req.action.is_live_frame() {
        return Err(AppError(
            StatusCode::BAD_REQUEST,
            "invalid_action",
            "live_frame cannot be queued with async=true".into(),
        ));
    }
    // An upload first fetches its files on the node, so it may ask for longer.
    let max_timeout = req
        .action
        .max_timeout_ms()
        .map(Duration::from_millis)
        .unwrap_or(MAX_ACTION_TIMEOUT);
    let timeout = req
        .timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_ACTION_TIMEOUT)
        .clamp(Duration::from_millis(100), max_timeout);
    let kind = req.action.kind();
    if let RemoteAction::UploadFile { files, .. } = &req.action {
        // Every file must be a complete `down` transfer of this session
        // (E57.15): a session never sets another session's file.
        if let Some(error) = upload_transfers_refusal(&s, session_id, files)? {
            let (op, _rx) = s.store.refuse(session_id, req.action, error)?;
            tracing::info!(op_id = %op.id, %session_id, kind, "upload refused: a transfer is not this session's");
            let status = if q.is_async {
                StatusCode::ACCEPTED
            } else {
                StatusCode::OK
            };
            return Ok((status, Json(op)).into_response());
        }
    }
    if req.action.is_provider_action() {
        // Answered by the control plane from the session owner's secrets
        // provider; never queued for a host as it is (#590).
        let (op, handle) = super::secrets::start(&s, session_id, req.action, timeout)?;
        tracing::info!(op_id = %op.id, %session_id, kind, "provider action started");
        if q.is_async {
            return Ok((StatusCode::ACCEPTED, Json(op)).into_response());
        }
        let done = handle.await.map_err(|_| {
            AppError(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal",
                "the provider action failed unexpectedly".into(),
            )
        })?;
        return Ok(Json(done).into_response());
    }
    let inline = req.inline_artifacts || q.inline_artifacts;
    let live = req.action.is_live_frame();
    let (op, rx) = s
        .store
        .enqueue_with(session_id, req.action, timeout, inline)?;
    if live {
        tracing::debug!(op_id = %op.id, %session_id, kind, "operation queued");
    } else {
        tracing::info!(op_id = %op.id, %session_id, kind, "operation queued");
    }
    if q.is_async {
        // Expire the operation in the background so it cannot sit queued forever.
        let store = s.store.clone();
        let op_id = op.id;
        tokio::spawn(async move {
            let _ = store.wait_for(op_id, rx, timeout, true).await;
        });
        return Ok((StatusCode::ACCEPTED, Json(op)).into_response());
    }
    let done = s.store.wait_for(op.id, rx, timeout, true).await?;
    if done.state == OperationState::TimedOut {
        tracing::warn!(op_id = %done.id, kind, "operation timed out");
    }
    // A live picture (#1300) goes to its caller and nowhere else.
    if live {
        s.store.forget_live_frame(done.id);
    }
    Ok(Json(done).into_response())
}

/// Why an `upload_file` cannot be queued: a file that is not a complete
/// `down` transfer of this session. One sentence for every case, so the
/// answer does not say whether another session's transfer exists.
fn upload_transfers_refusal(
    s: &ApiState,
    session_id: Uuid,
    files: &[hexactra_core::remote::UploadFileRef],
) -> Result<Option<String>, AppError> {
    use hexactra_core::transfer::{TransferDirection, TransferState};
    let actor = super::transfers::TransferActor::Client {
        owner_id: s.store.session_owner(session_id)?,
    };
    let all_ours = files.iter().all(|f| {
        s.transfers.view(f.transfer_id, &actor).is_ok_and(|t| {
            t.session_id == session_id
                && t.direction == TransferDirection::Down
                && t.state == TransferState::Complete
        })
    });
    Ok((!all_ours).then(|| {
        format!(
            "{}: a file's transfer is not a complete transfer to this session's node",
            hexactra_core::remote::upload_error_codes::TRANSFER_FAILED
        )
    }))
}

#[derive(Deserialize)]
struct GetOperationQuery {
    wait_ms: Option<u64>,
}

#[utoipa::path(
    get,
    path = "/v1/operations/{id}",
    tag = "sessions",
    params(("id" = Uuid, Path,), ("wait_ms" = Option<u64>, Query,)),
    responses((status = 200, body = OperationView), (status = 404, description = "Unknown operation"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn get_operation(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
    Query(q): Query<GetOperationQuery>,
) -> Result<impl IntoResponse, AppError> {
    let view = match q.wait_ms {
        Some(ms) if ms > 0 => {
            let rx = s.store.subscribe(id)?;
            let wait = Duration::from_millis(ms).min(MAX_ACTION_TIMEOUT);
            s.store.wait_for(id, rx, wait, false).await?
        }
        _ => s.store.get_operation(id)?,
    };
    Ok(Json(view))
}

// -------------------------------------------------------------- artifacts

#[utoipa::path(
    get,
    path = "/v1/artifacts/{id}",
    tag = "artifacts",
    params(("id" = Uuid, Path,)),
    responses((status = 200, description = "The artifact bytes", content_type = "image/jpeg", body = Vec<u8>), (status = 404, description = "Unknown or expired"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn get_artifact(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
) -> Result<Response, AppError> {
    let a = s.store.artifacts.get(id).ok_or_else(|| {
        AppError(
            StatusCode::NOT_FOUND,
            "not_found",
            "artifact not found or expired".into(),
        )
    })?;
    Ok((
        [
            (header::CONTENT_TYPE, a.mime.clone()),
            (header::CACHE_CONTROL, "no-store".to_string()),
            (
                header::HeaderName::from_static("x-content-type-options"),
                "nosniff".to_string(),
            ),
        ],
        a.bytes.as_ref().clone(),
    )
        .into_response())
}
