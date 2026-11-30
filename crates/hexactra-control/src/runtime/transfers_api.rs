//! `/v1` routes of the transfer store (E57.7, #1141).
//!
//! The same store behind two doors:
//! - **client routes** (service or operator token), on the private network:
//!   the console creates a transfer for a session, sends the parts of a
//!   `down` transfer, reads the content of an `up` one and deletes it;
//! - **host routes** (the host's own credential), published through the
//!   console's nginx: the node creates an `up` transfer for a session on
//!   it and sends its parts, or reads the content of a `down` one.
//!
//! A body is never buffered: a part is spooled as it arrives and content is
//! streamed from the spool file.

#[allow(unused_imports)]
use super::openapi::*;

use axum::{
    body::Body,
    extract::{Extension, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post, put},
    Json, Router,
};
use hexactra_core::remote::{RemoteSessionStatus, SessionView};
use hexactra_core::transfer::{
    CompleteTransferRequest, CreateTransferRequest, HostCreateTransferRequest, TransferDirection,
    TransferView,
};
use serde::Deserialize;
use uuid::Uuid;

use super::api::{check_host, ApiState, AppError};
use super::credentials::Principal;
use super::transfers::{TransferActor, TransferContent, TransferError};

/// Client routes (service or operator token).
pub(super) fn client_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/sessions/{id}/transfers", post(create))
        .route("/v1/transfers/{id}", get(read).delete(remove))
        .route("/v1/transfers/{id}/parts/{n}", put(put_part))
        .route("/v1/transfers/{id}/content", get(content))
        .route("/v1/transfers/{id}/complete", post(complete))
}

/// Host routes (the host's own token).
pub(super) fn host_routes() -> Router<ApiState> {
    Router::new()
        .route(
            "/v1/hosts/{host_id}/sessions/{session_id}/transfers",
            post(host_create),
        )
        .route(
            "/v1/hosts/{host_id}/transfers/{id}",
            get(host_read).delete(host_abort),
        )
        .route(
            "/v1/hosts/{host_id}/transfers/{id}/parts/{n}",
            put(host_put_part),
        )
        .route(
            "/v1/hosts/{host_id}/transfers/{id}/content",
            get(host_content),
        )
        .route(
            "/v1/hosts/{host_id}/transfers/{id}/complete",
            post(host_complete),
        )
}

impl From<TransferError> for AppError {
    fn from(e: TransferError) -> Self {
        let status = match &e {
            TransferError::NotFound => StatusCode::NOT_FOUND,
            TransferError::Invalid(_) | TransferError::PartInvalid(_) => StatusCode::BAD_REQUEST,
            TransferError::TooLarge { .. } | TransferError::SizeExceeded => {
                StatusCode::PAYLOAD_TOO_LARGE
            }
            TransferError::BudgetExceeded { .. }
            | TransferError::SessionBudgetExceeded { .. }
            | TransferError::StoreFull => StatusCode::INSUFFICIENT_STORAGE,
            TransferError::WrongDirection { .. }
            | TransferError::PartConflict(_)
            | TransferError::PartInProgress(_)
            | TransferError::Incomplete(_)
            | TransferError::NotComplete
            | TransferError::Aborted(_) => StatusCode::CONFLICT,
            TransferError::Sha256Mismatch => StatusCode::UNPROCESSABLE_ENTITY,
            TransferError::RangeNotSatisfiable(_) => StatusCode::RANGE_NOT_SATISFIABLE,
            TransferError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        AppError(status, e.code(), e.to_string())
    }
}

/// The owner a client acts for, on every client route but the create
/// (which takes it in the body).
#[derive(Deserialize)]
struct OwnerQuery {
    owner_id: Option<String>,
}

impl OwnerQuery {
    fn actor(self) -> TransferActor {
        TransferActor::Client {
            owner_id: self.owner_id.filter(|o| !o.is_empty()),
        }
    }
}

fn active_session(s: &ApiState, session_id: Uuid) -> Result<SessionView, AppError> {
    let session = s.store.get_session(session_id)?;
    if session.status != RemoteSessionStatus::Active {
        return Err(AppError(
            StatusCode::CONFLICT,
            "conflict",
            "session has ended".into(),
        ));
    }
    Ok(session)
}

fn session_not_found() -> AppError {
    AppError(
        StatusCode::NOT_FOUND,
        "not_found",
        "session not found".into(),
    )
}

/// The content response: the stream, with the range headers.
fn content_response(c: TransferContent) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(c.len));
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    let status = if c.partial {
        let range = format!("bytes {}-{}/{}", c.start, c.start + c.len - 1, c.total);
        if let Ok(v) = HeaderValue::from_str(&range) {
            headers.insert(header::CONTENT_RANGE, v);
        }
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };
    (status, headers, Body::from_stream(c.into_stream())).into_response()
}

fn read_content(
    s: &ApiState,
    id: Uuid,
    actor: &TransferActor,
    headers: &HeaderMap,
) -> Result<Response, AppError> {
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    match s.transfers.read(id, actor, range) {
        Ok(c) => Ok(content_response(c)),
        Err(e @ TransferError::RangeNotSatisfiable(total)) => {
            let mut resp = AppError::from(e).into_response();
            if let Ok(v) = HeaderValue::from_str(&format!("bytes */{total}")) {
                resp.headers_mut().insert(header::CONTENT_RANGE, v);
            }
            Ok(resp)
        }
        Err(e) => Err(e.into()),
    }
}

/// Most bytes of a refused part still read before answering (one part and
/// what nginx lets through on top of it).
const DRAIN_MAX: usize = 9 * 1024 * 1024;
/// Longest that reading takes.
const DRAIN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// Spool one part. When it is refused before its body was read to the end
/// (an unknown transfer, an aborted one, bytes past the declared size), the
/// rest of the body is read and dropped first: closing a connection with
/// unread bytes can cost the sender the answer, and with it the error code.
async fn receive_part(
    s: &ApiState,
    id: Uuid,
    actor: &TransferActor,
    n: u32,
    body: Body,
) -> Result<Json<TransferView>, AppError> {
    use futures_util::StreamExt;
    let mut stream = body.into_data_stream();
    let result = s.transfers.put_part(id, actor, n.into(), &mut stream).await;
    if result.is_err() {
        let _ = tokio::time::timeout(DRAIN_TIMEOUT, async {
            let mut left = DRAIN_MAX;
            while let Some(Ok(chunk)) = stream.next().await {
                left = left.saturating_sub(chunk.len());
                if left == 0 {
                    break;
                }
            }
        })
        .await;
    }
    Ok(Json(result?))
}

// ----------------------------------------------------------------- client

#[utoipa::path(
    post,
    path = "/v1/sessions/{id}/transfers",
    tag = "transfers",
    params(("id" = Uuid, Path, description = "The session")),
    request_body = CreateTransferRequest,
    description = "Create a transfer for a session: `down` (the client then sends the parts and the session's host reads the content) or `up` (the session's host sends the parts and the client reads the content). `owner_id` must equal the session's owner. Refused with `transfer_too_large` (413) when `size` is over the limit for one transfer and `transfer_budget_exceeded` (507) when the live transfers together would be over the store's budget, or this session's would be over one session's share of it (half the store by default, #1157); nothing is stored in either case.",
    responses((status = 201, body = TransferView), (status = 400, description = "Invalid sha256"), (status = 403, description = "`owner_id` is not the session's owner, or the token is not allowed here"), (status = 404, description = "Unknown session"), (status = 409, description = "Session ended"), (status = 413, description = "`transfer_too_large`"), (status = 507, description = "`transfer_budget_exceeded`"), (status = 401, description = "Missing or invalid token"))
)]
async fn create(
    State(s): State<ApiState>,
    Path(session_id): Path<Uuid>,
    Json(req): Json<CreateTransferRequest>,
) -> Result<impl IntoResponse, AppError> {
    let session = active_session(&s, session_id)?;
    let owner = req.owner_id.filter(|o| !o.is_empty());
    if owner != session.owner_id {
        return Err(AppError(
            StatusCode::FORBIDDEN,
            "forbidden",
            "owner_id is not this session's owner".into(),
        ));
    }
    let view = s.transfers.create(
        session.id,
        session.host_id,
        session.owner_id,
        req.direction,
        req.size,
        req.sha256,
    )?;
    Ok((StatusCode::CREATED, Json(view)))
}

#[utoipa::path(
    get,
    path = "/v1/transfers/{id}",
    tag = "transfers",
    params(("id" = Uuid, Path,), ("owner_id" = Option<String>, Query, description = "The owner the caller acts for; must be the session's owner")),
    responses((status = 200, body = TransferView), (status = 404, description = "Unknown, expired or another owner's"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn read(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
    Query(q): Query<OwnerQuery>,
) -> Result<Json<TransferView>, AppError> {
    Ok(Json(s.transfers.view(id, &q.actor())?))
}

#[utoipa::path(
    put,
    path = "/v1/transfers/{id}/parts/{n}",
    tag = "transfers",
    params(("id" = Uuid, Path,), ("n" = u32, Path, description = "Part number, from 0; part `n` starts at `n × part_size`"), ("owner_id" = Option<String>, Query, description = "The owner the caller acts for")),
    request_body(content = Vec<u8>, content_type = "application/octet-stream", description = "The part's bytes: exactly `part_size` (8 MiB), or what is left for the last part"),
    description = "Send one part of a `down` transfer. Parts may arrive in any order and are idempotent by number: a part sent again with the same bytes succeeds, with different bytes it is `transfer_part_conflict` (409). A body shorter than the part is `transfer_part_invalid` (400) and can be sent again. Bytes beyond the declared size abort the transfer: `transfer_size_exceeded` (413).",
    responses((status = 200, body = TransferView), (status = 400, description = "`transfer_part_invalid`"), (status = 404, description = "Unknown, expired or another owner's"), (status = 409, description = "`transfer_wrong_direction`, `transfer_part_conflict`, `transfer_part_in_progress` or `transfer_aborted`"), (status = 413, description = "`transfer_size_exceeded`"), (status = 507, description = "`transfer_store_full`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn put_part(
    State(s): State<ApiState>,
    Path((id, n)): Path<(Uuid, u32)>,
    Query(q): Query<OwnerQuery>,
    body: Body,
) -> Result<Json<TransferView>, AppError> {
    receive_part(&s, id, &q.actor(), n, body).await
}

#[utoipa::path(
    get,
    path = "/v1/transfers/{id}/content",
    tag = "transfers",
    params(("id" = Uuid, Path,), ("owner_id" = Option<String>, Query, description = "The owner the caller acts for"), ("Range" = Option<String>, Header, description = "`bytes=a-`, `bytes=a-b` or `bytes=-n`, to resume a broken download")),
    description = "The bytes of a complete `up` transfer, streamed. With `Range` the answer is `206` with `Content-Range`.",
    responses((status = 200, description = "The whole file", content_type = "application/octet-stream", body = Vec<u8>), (status = 206, description = "The requested range", content_type = "application/octet-stream", body = Vec<u8>), (status = 404, description = "Unknown, expired or another owner's"), (status = 409, description = "`transfer_not_complete`, `transfer_wrong_direction` or `transfer_aborted`"), (status = 416, description = "`range_not_satisfiable`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn content(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
    Query(q): Query<OwnerQuery>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    read_content(&s, id, &q.actor(), &headers)
}

#[utoipa::path(
    post,
    path = "/v1/transfers/{id}/complete",
    tag = "transfers",
    params(("id" = Uuid, Path,), ("owner_id" = Option<String>, Query, description = "The owner the caller acts for")),
    request_body(content = Option<CompleteTransferRequest>),
    description = "Finish a `down` transfer. Every part must be there (`transfer_incomplete`, 409, names the missing ones). The control plane hashes the spooled bytes and compares them with the sha256 given at creation or here: a difference aborts the transfer (`transfer_sha256_mismatch`, 422).",
    responses((status = 200, body = TransferView), (status = 404, description = "Unknown, expired or another owner's"), (status = 409, description = "`transfer_incomplete`, `transfer_wrong_direction` or `transfer_aborted`"), (status = 422, description = "`transfer_sha256_mismatch`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn complete(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
    Query(q): Query<OwnerQuery>,
    body: Option<Json<CompleteTransferRequest>>,
) -> Result<Json<TransferView>, AppError> {
    let sha256 = body.and_then(|Json(b)| b.sha256);
    Ok(Json(s.transfers.complete(id, &q.actor(), sha256).await?))
}

#[utoipa::path(
    delete,
    path = "/v1/transfers/{id}",
    tag = "transfers",
    params(("id" = Uuid, Path,), ("owner_id" = Option<String>, Query, description = "The owner the caller acts for")),
    description = "Delete a transfer and its bytes, in any state. Do this as soon as the bytes are stored elsewhere: a transfer counts against the store's budget until it is deleted, aborted or expired.",
    responses((status = 204, description = "Deleted"), (status = 404, description = "Unknown, expired or another owner's"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn remove(
    State(s): State<ApiState>,
    Path(id): Path<Uuid>,
    Query(q): Query<OwnerQuery>,
) -> Result<StatusCode, AppError> {
    s.transfers.remove(id, &q.actor())?;
    Ok(StatusCode::NO_CONTENT)
}

// ------------------------------------------------------------------- host

#[utoipa::path(
    post,
    path = "/v1/hosts/{host_id}/sessions/{session_id}/transfers",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("session_id" = Uuid, Path, description = "A session on this host")),
    request_body = HostCreateTransferRequest,
    description = "The node opens an `up` transfer for a session on it (a finished download leaving the node). Limits as for `POST /v1/sessions/{id}/transfers`.",
    responses((status = 201, body = TransferView), (status = 400, description = "Invalid sha256"), (status = 404, description = "Unknown session, or a session on another host"), (status = 409, description = "Session ended"), (status = 413, description = "`transfer_too_large`"), (status = 507, description = "`transfer_budget_exceeded`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_create(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, session_id)): Path<(Uuid, Uuid)>,
    Json(req): Json<HostCreateTransferRequest>,
) -> Result<impl IntoResponse, AppError> {
    check_host(p, host_id)?;
    // A session on another host is unknown to this one.
    let session = s
        .store
        .get_session(session_id)
        .ok()
        .filter(|v| v.host_id == host_id)
        .ok_or_else(session_not_found)?;
    let session = active_session(&s, session.id)?;
    let view = s.transfers.create(
        session.id,
        host_id,
        session.owner_id,
        TransferDirection::Up,
        req.size,
        req.sha256,
    )?;
    Ok((StatusCode::CREATED, Json(view)))
}

#[utoipa::path(
    get,
    path = "/v1/hosts/{host_id}/transfers/{id}",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("id" = Uuid, Path,)),
    description = "A transfer of a session on this host: its state, size, sha256 and the parts received (to resume a broken send).",
    responses((status = 200, body = TransferView), (status = 404, description = "Unknown, expired or of a session on another host"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_read(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, id)): Path<(Uuid, Uuid)>,
) -> Result<Json<TransferView>, AppError> {
    check_host(p, host_id)?;
    Ok(Json(s.transfers.view(id, &TransferActor::Host(host_id))?))
}

#[utoipa::path(
    put,
    path = "/v1/hosts/{host_id}/transfers/{id}/parts/{n}",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("id" = Uuid, Path,), ("n" = u32, Path, description = "Part number, from 0; part `n` starts at `n × part_size`")),
    request_body(content = Vec<u8>, content_type = "application/octet-stream", description = "The part's bytes: exactly `part_size` (8 MiB), or what is left for the last part"),
    description = "Send one part of an `up` transfer. Same rules as `PUT /v1/transfers/{id}/parts/{n}`.",
    responses((status = 200, body = TransferView), (status = 400, description = "`transfer_part_invalid`"), (status = 404, description = "Unknown, expired or of a session on another host"), (status = 409, description = "`transfer_wrong_direction`, `transfer_part_conflict`, `transfer_part_in_progress` or `transfer_aborted`"), (status = 413, description = "`transfer_size_exceeded`"), (status = 507, description = "`transfer_store_full`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_put_part(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, id, n)): Path<(Uuid, Uuid, u32)>,
    body: Body,
) -> Result<Json<TransferView>, AppError> {
    check_host(p, host_id)?;
    receive_part(&s, id, &TransferActor::Host(host_id), n, body).await
}

#[utoipa::path(
    get,
    path = "/v1/hosts/{host_id}/transfers/{id}/content",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("id" = Uuid, Path,), ("Range" = Option<String>, Header, description = "`bytes=a-`, `bytes=a-b` or `bytes=-n`, to resume a broken download")),
    description = "The bytes of a complete `down` transfer, streamed. With `Range` the answer is `206` with `Content-Range`.",
    responses((status = 200, description = "The whole file", content_type = "application/octet-stream", body = Vec<u8>), (status = 206, description = "The requested range", content_type = "application/octet-stream", body = Vec<u8>), (status = 404, description = "Unknown, expired or of a session on another host"), (status = 409, description = "`transfer_not_complete`, `transfer_wrong_direction` or `transfer_aborted`"), (status = 416, description = "`range_not_satisfiable`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_content(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    check_host(p, host_id)?;
    read_content(&s, id, &TransferActor::Host(host_id), &headers)
}

#[utoipa::path(
    post,
    path = "/v1/hosts/{host_id}/transfers/{id}/complete",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("id" = Uuid, Path,)),
    request_body(content = Option<CompleteTransferRequest>),
    description = "Finish an `up` transfer. Same rules as `POST /v1/transfers/{id}/complete`; the answer's `sha256` is the control plane's own.",
    responses((status = 200, body = TransferView), (status = 404, description = "Unknown, expired or of a session on another host"), (status = 409, description = "`transfer_incomplete`, `transfer_wrong_direction` or `transfer_aborted`"), (status = 422, description = "`transfer_sha256_mismatch`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_complete(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, id)): Path<(Uuid, Uuid)>,
    body: Option<Json<CompleteTransferRequest>>,
) -> Result<Json<TransferView>, AppError> {
    check_host(p, host_id)?;
    let sha256 = body.and_then(|Json(b)| b.sha256);
    Ok(Json(
        s.transfers
            .complete(id, &TransferActor::Host(host_id), sha256)
            .await?,
    ))
}

#[utoipa::path(
    delete,
    path = "/v1/hosts/{host_id}/transfers/{id}",
    tag = "agent",
    params(("host_id" = Uuid, Path,), ("id" = Uuid, Path,)),
    description = "The node gives up an `up` transfer (the file changed or could not be read): it becomes `aborted`, its bytes are removed and it no longer counts against the budget. A `down` transfer is the client's to delete: `transfer_wrong_direction`.",
    responses((status = 200, body = TransferView), (status = 404, description = "Unknown, expired or of a session on another host"), (status = 409, description = "`transfer_wrong_direction`"), (status = 401, description = "Missing or invalid token"), (status = 403, description = "Token not allowed here"))
)]
async fn host_abort(
    State(s): State<ApiState>,
    Extension(p): Extension<Principal>,
    Path((host_id, id)): Path<(Uuid, Uuid)>,
) -> Result<Json<TransferView>, AppError> {
    check_host(p, host_id)?;
    Ok(Json(s.transfers.abort(id, &TransferActor::Host(host_id))?))
}
