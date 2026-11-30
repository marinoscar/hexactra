//! The transfer store (E57.7, #1141): files of up to 500 MiB move between a
//! node and the console by handle, in 8 MiB parts, spooled to disk and
//! streamed in both directions (`docs/decisions/agent-files.md`, section 9).
//!
//! - **Never in memory.** Each transfer is one file in a directory only the
//!   control plane can read (0700, files 0600). A part is written at
//!   `n × part_size` with positional writes as its bytes arrive; a read is
//!   streamed from the file in small chunks.
//! - **A handle is a capability for one transfer only.** The spool path is
//!   built from the transfer's own id, never from anything a caller sends.
//! - **Per session.** A host reaches a transfer only of a session on that
//!   host; a client only one whose session belongs to the owner it names.
//!   Anything else is "not found".
//! - **Not durable.** Transfers do not survive a restart: at start every
//!   spool file in the directory is removed, and callers retry.
//!
//! The in-memory artifact store ([`super::artifacts`]: screenshots,
//! recording parts) is a different, older thing and is left as it is.

use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Bytes;
use chrono::{DateTime, Utc};
use futures_util::{Stream, StreamExt};
use hexactra_core::transfer::{
    transfer_part_count, transfer_part_len, TransferDirection, TransferState, TransferView,
    TRANSFER_MAX_BYTES, TRANSFER_PART_SIZE, TRANSFER_TOTAL_BYTES, TRANSFER_TTL_SECS,
};
use sha2::{Digest, Sha256};
use tracing::Instrument;
use uuid::Uuid;

/// Extension of a spool file. Only files with it are ever removed.
const SPOOL_EXT: &str = "transfer";
/// Bytes buffered before a blocking write, and the read chunk's size.
const IO_CHUNK: usize = 1024 * 1024;
const READ_CHUNK: u64 = 256 * 1024;
/// How often the janitor looks for expired transfers.
pub const JANITOR_INTERVAL: Duration = Duration::from_secs(30);
/// A part count beyond this is refused whatever the limits say.
const MAX_PARTS: u64 = 100_000;

/// Limits and place of the store.
#[derive(Debug, Clone)]
pub struct TransferConfig {
    /// `transfer_dir`: the spool directory (created 0700).
    pub dir: PathBuf,
    /// `transfer_max_bytes`: largest declared size of one transfer.
    pub max_bytes: u64,
    /// `transfer_total_bytes`: most declared bytes across live transfers.
    pub total_bytes: u64,
    /// Most declared bytes the live transfers of ONE session may hold
    /// (#1157): one session's files never take the whole store from the
    /// others. `None`: half of `total_bytes`, and never less than one
    /// transfer of `max_bytes` ([`Self::session_share`]).
    pub session_bytes: Option<u64>,
    /// `transfer_ttl`: lifetime of a transfer, from its creation.
    pub ttl: Duration,
    /// Size of every part but the last. 8 MiB; only tests change it.
    pub part_size: u64,
}

impl TransferConfig {
    /// The defaults of #1141 in `dir`.
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            max_bytes: TRANSFER_MAX_BYTES,
            total_bytes: TRANSFER_TOTAL_BYTES,
            session_bytes: None,
            ttl: Duration::from_secs(TRANSFER_TTL_SECS),
            part_size: TRANSFER_PART_SIZE,
        }
    }

    /// The most one session's live transfers may hold together: what
    /// `session_bytes` says, else half of the store, and always room for
    /// one transfer of the largest size (never more than the whole store).
    pub fn session_share(&self) -> u64 {
        self.session_bytes
            .unwrap_or((self.total_bytes / 2).max(self.max_bytes))
            .min(self.total_bytes)
    }
}

/// Why a transfer call was refused. [`Self::code`] is the stable API code.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TransferError {
    #[error("transfer not found or expired")]
    NotFound,
    #[error("{0}")]
    Invalid(String),
    #[error("a {direction} transfer cannot be {verb} from this side")]
    WrongDirection {
        direction: &'static str,
        verb: &'static str,
    },
    #[error("declared size {size} is over the limit of {max} bytes for one transfer")]
    TooLarge { size: u64, max: u64 },
    #[error("the transfer store is full: live transfers already hold {held} of {total} bytes")]
    BudgetExceeded { held: u64, total: u64 },
    /// One session's share of the store is taken (#1157); other sessions
    /// can still create transfers. Same API code as the store being full.
    #[error("this session's live transfers already hold {held} of the {share} bytes one session may use; delete the transfers whose bytes are stored")]
    SessionBudgetExceeded { held: u64, share: u64 },
    #[error("more bytes than the transfer's declared size; the transfer was aborted")]
    SizeExceeded,
    #[error("{0}")]
    PartInvalid(String),
    #[error("part {0} was already received with different bytes")]
    PartConflict(u64),
    #[error("part {0} is being written by another request")]
    PartInProgress(u64),
    #[error("parts are missing: {0}")]
    Incomplete(String),
    #[error("the transfer is not complete yet")]
    NotComplete,
    #[error("the transfer was aborted ({0})")]
    Aborted(String),
    #[error("the bytes do not match the expected sha256; the transfer was aborted")]
    Sha256Mismatch,
    #[error("the requested range is outside the file ({0} bytes)")]
    RangeNotSatisfiable(u64),
    #[error("the transfer store's disk is full; the transfer was aborted")]
    StoreFull,
    #[error("transfer store I/O error: {0}")]
    Io(String),
}

impl TransferError {
    /// The stable machine-readable code (`error` in the API's error body).
    pub fn code(&self) -> &'static str {
        match self {
            TransferError::NotFound => "not_found",
            TransferError::Invalid(_) => "invalid_request",
            TransferError::WrongDirection { .. } => "transfer_wrong_direction",
            TransferError::TooLarge { .. } => "transfer_too_large",
            TransferError::BudgetExceeded { .. } | TransferError::SessionBudgetExceeded { .. } => {
                "transfer_budget_exceeded"
            }
            TransferError::SizeExceeded => "transfer_size_exceeded",
            TransferError::PartInvalid(_) => "transfer_part_invalid",
            TransferError::PartConflict(_) => "transfer_part_conflict",
            TransferError::PartInProgress(_) => "transfer_part_in_progress",
            TransferError::Incomplete(_) => "transfer_incomplete",
            TransferError::NotComplete => "transfer_not_complete",
            TransferError::Aborted(_) => "transfer_aborted",
            TransferError::Sha256Mismatch => "transfer_sha256_mismatch",
            TransferError::RangeNotSatisfiable(_) => "range_not_satisfiable",
            TransferError::StoreFull => "transfer_store_full",
            TransferError::Io(_) => "transfer_io",
        }
    }
}

/// Who is calling. The API layer builds it from the authenticated principal
/// and the route; the store decides what it may reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferActor {
    /// The agent of this host (or the operator acting on its routes).
    Host(Uuid),
    /// A client acting for this owner (`None`: sessions without an owner).
    Client { owner_id: Option<String> },
}

impl TransferActor {
    /// The side that writes `up` is the host; `down`, a client.
    fn writes(&self, direction: TransferDirection) -> bool {
        matches!(
            (self, direction),
            (TransferActor::Host(_), TransferDirection::Up)
                | (TransferActor::Client { .. }, TransferDirection::Down)
        )
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Missing,
    Writing,
    Done([u8; 32]),
}

struct St {
    state: TransferState,
    parts: Vec<Part>,
    received: u64,
    sha256: Option<String>,
    abort_reason: Option<&'static str>,
}

struct Entry {
    id: Uuid,
    session_id: Uuid,
    host_id: Uuid,
    owner_id: Option<String>,
    direction: TransferDirection,
    size: u64,
    part_size: u64,
    expected_sha256: Option<String>,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    path: PathBuf,
    file: Arc<File>,
    st: Mutex<St>,
}

impl Entry {
    fn st(&self) -> MutexGuard<'_, St> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn allows(&self, actor: &TransferActor) -> bool {
        match actor {
            TransferActor::Host(h) => *h == self.host_id,
            TransferActor::Client { owner_id } => *owner_id == self.owner_id,
        }
    }

    fn view(&self) -> TransferView {
        let st = self.st();
        TransferView {
            transfer_id: self.id,
            session_id: self.session_id,
            direction: self.direction,
            state: st.state,
            size: self.size,
            received: st.received,
            part_size: self.part_size,
            parts: st.parts.len() as u32,
            received_parts: st
                .parts
                .iter()
                .enumerate()
                .filter(|(_, p)| matches!(p, Part::Done(_)))
                .map(|(i, _)| i as u32)
                .collect(),
            sha256: st.sha256.clone(),
            abort_reason: st.abort_reason.map(str::to_string),
            created_at: self.created_at,
            expires_at: self.expires_at,
        }
    }
}

struct Inner {
    config: TransferConfig,
    /// The directory is ours alone (a generated temporary one): removed on drop.
    owns_dir: bool,
    dir_ready: AtomicBool,
    by_id: Mutex<HashMap<Uuid, Arc<Entry>>>,
}

impl Drop for Inner {
    fn drop(&mut self) {
        let map = self.by_id.get_mut().unwrap_or_else(|e| e.into_inner());
        for e in map.values() {
            let _ = std::fs::remove_file(&e.path);
        }
        if self.owns_dir && self.dir_ready.load(Ordering::Relaxed) {
            let _ = std::fs::remove_dir(&self.config.dir);
        }
    }
}

/// The transfer store. Cheap to clone.
#[derive(Clone)]
pub struct TransferStore {
    inner: Arc<Inner>,
}

impl Default for TransferStore {
    fn default() -> Self {
        Self::temporary()
    }
}

/// Counters for tests and the janitor's log line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransferStats {
    /// Transfers known (any state).
    pub transfers: usize,
    /// Transfers in state `open`.
    pub open: usize,
    /// Declared bytes of live (not aborted) transfers.
    pub held_bytes: u64,
}

/// A read of a complete transfer's bytes.
pub struct TransferContent {
    /// Size of the whole file.
    pub total: u64,
    /// First byte served.
    pub start: u64,
    /// How many bytes are served.
    pub len: u64,
    /// The caller asked for a range (answer 206).
    pub partial: bool,
    file: Arc<File>,
}

impl TransferContent {
    /// The bytes, read from the spool in chunks of at most 256 KiB.
    pub fn into_stream(self) -> impl Stream<Item = std::io::Result<Bytes>> + Send + 'static {
        let end = self.start + self.len;
        futures_util::stream::unfold((self.file, self.start), move |(file, pos)| async move {
            if pos >= end {
                return None;
            }
            let n = READ_CHUNK.min(end - pos) as usize;
            let f = file.clone();
            let read = tokio::task::spawn_blocking(move || {
                let mut buf = vec![0u8; n];
                read_exact_at(&f, &mut buf, pos).map(|()| Bytes::from(buf))
            })
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e)));
            // After an error the stream ends: the position jumps to the end.
            let next = if read.is_ok() { pos + n as u64 } else { end };
            Some((read, (file, next)))
        })
    }
}

impl TransferStore {
    /// Open the store in `config.dir`: create it (0700) and remove every
    /// spool file a previous process left.
    pub fn open(config: TransferConfig) -> std::io::Result<Self> {
        let removed = prepare_dir(&config.dir)?;
        if removed > 0 {
            tracing::info!(
                removed,
                "removed transfer spool files left by a previous start"
            );
        }
        Ok(Self {
            inner: Arc::new(Inner {
                config,
                owns_dir: false,
                dir_ready: AtomicBool::new(true),
                by_id: Default::default(),
            }),
        })
    }

    /// A store with the default limits in a fresh private directory under
    /// the system's temporary directory, created at the first transfer and
    /// removed with the store. What a server gets when none is configured.
    pub fn temporary() -> Self {
        Self::temporary_with(|_| {})
    }

    /// [`Self::temporary`] with changed limits.
    pub fn temporary_with(change: impl FnOnce(&mut TransferConfig)) -> Self {
        let dir = std::env::temp_dir().join(format!("hexactra-transfers-{}", Uuid::new_v4()));
        let mut config = TransferConfig::new(dir);
        change(&mut config);
        Self {
            inner: Arc::new(Inner {
                config,
                owns_dir: true,
                dir_ready: AtomicBool::new(false),
                by_id: Default::default(),
            }),
        }
    }

    pub fn config(&self) -> &TransferConfig {
        &self.inner.config
    }

    fn map(&self) -> MutexGuard<'_, HashMap<Uuid, Arc<Entry>>> {
        self.inner.by_id.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn ensure_dir(&self) -> Result<(), TransferError> {
        if self.inner.dir_ready.load(Ordering::Acquire) {
            return Ok(());
        }
        prepare_dir(&self.inner.config.dir).map_err(io_error)?;
        self.inner.dir_ready.store(true, Ordering::Release);
        Ok(())
    }

    /// Create a transfer for a session. The caller has already checked that
    /// the session exists, is active, is on `host_id` and belongs to
    /// `owner_id`.
    pub fn create(
        &self,
        session_id: Uuid,
        host_id: Uuid,
        owner_id: Option<String>,
        direction: TransferDirection,
        size: u64,
        sha256: Option<String>,
    ) -> Result<TransferView, TransferError> {
        let cfg = &self.inner.config;
        let expected_sha256 = sha256.map(|s| normalize_sha256(&s)).transpose()?;
        if size > cfg.max_bytes {
            return Err(TransferError::TooLarge {
                size,
                max: cfg.max_bytes,
            });
        }
        let parts = transfer_part_count(size, cfg.part_size);
        if parts > MAX_PARTS {
            return Err(TransferError::Invalid("too many parts".into()));
        }
        self.ensure_dir()?;
        let now = Utc::now();
        let id = Uuid::new_v4();
        let path = cfg.dir.join(format!("{id}.{SPOOL_EXT}"));
        let mut map = self.map();
        let live = || {
            map.values()
                .filter(|e| e.expires_at > now && e.st().state != TransferState::Aborted)
        };
        let held: u64 = live().map(|e| e.size).sum();
        if held.saturating_add(size) > cfg.total_bytes {
            return Err(TransferError::BudgetExceeded {
                held,
                total: cfg.total_bytes,
            });
        }
        let share = cfg.session_share();
        let session_held: u64 = live()
            .filter(|e| e.session_id == session_id)
            .map(|e| e.size)
            .sum();
        if session_held.saturating_add(size) > share {
            return Err(TransferError::SessionBudgetExceeded {
                held: session_held,
                share,
            });
        }
        let file = create_spool(&path).map_err(io_error)?;
        let entry = Arc::new(Entry {
            id,
            session_id,
            host_id,
            owner_id,
            direction,
            size,
            part_size: cfg.part_size,
            expected_sha256,
            created_at: now,
            expires_at: now + chrono::Duration::from_std(cfg.ttl).unwrap_or_default(),
            path,
            file: Arc::new(file),
            st: Mutex::new(St {
                state: TransferState::Open,
                parts: vec![Part::Missing; parts as usize],
                received: 0,
                sha256: None,
                abort_reason: None,
            }),
        });
        map.insert(id, entry.clone());
        drop(map);
        super::metrics::transfers_open(1);
        tracing::info!(transfer_id = %id, %session_id, direction = direction.as_str(), size_bucket = size_bucket(size), "transfer created");
        Ok(entry.view())
    }

    /// The live transfer `id`, if `actor` may reach it. A transfer of
    /// another host or owner, an unknown one and an expired one are all
    /// "not found".
    fn lookup(&self, id: Uuid, actor: &TransferActor) -> Result<Arc<Entry>, TransferError> {
        let entry = self
            .map()
            .get(&id)
            .cloned()
            .ok_or(TransferError::NotFound)?;
        if entry.expires_at <= Utc::now() {
            self.drop_entry(id);
            return Err(TransferError::NotFound);
        }
        if !entry.allows(actor) {
            return Err(TransferError::NotFound);
        }
        Ok(entry)
    }

    /// Forget a transfer and remove its spool file.
    fn drop_entry(&self, id: Uuid) {
        let removed = self.map().remove(&id);
        if let Some(e) = removed {
            release(&e, None);
        }
    }

    /// The transfer's state.
    pub fn view(&self, id: Uuid, actor: &TransferActor) -> Result<TransferView, TransferError> {
        Ok(self.lookup(id, actor)?.view())
    }

    /// Write part `n` from `body`, as it arrives. Only the writing side may.
    ///
    /// - A part has an exact length (`part_size`, or what is left for the
    ///   last one). A shorter body is refused and the part stays missing.
    /// - Bytes beyond the declared size abort the transfer.
    /// - A part already received is not written again: the body is only
    ///   compared, and different bytes are refused.
    pub async fn put_part<S, E>(
        &self,
        id: Uuid,
        actor: &TransferActor,
        n: u64,
        body: S,
    ) -> Result<TransferView, TransferError>
    where
        S: Stream<Item = Result<Bytes, E>>,
        E: std::fmt::Display,
    {
        let span = tracing::info_span!(
            "transfer.part",
            transfer.direction = tracing::field::Empty,
            transfer.size_bucket = tracing::field::Empty,
            transfer.outcome = tracing::field::Empty,
        );
        let result = self
            .put_part_inner(id, actor, n, body)
            .instrument(span.clone())
            .await;
        record_outcome(&span, result.as_ref().map(|_| ()));
        result
    }

    async fn put_part_inner<S, E>(
        &self,
        id: Uuid,
        actor: &TransferActor,
        n: u64,
        body: S,
    ) -> Result<TransferView, TransferError>
    where
        S: Stream<Item = Result<Bytes, E>>,
        E: std::fmt::Display,
    {
        let entry = self.lookup(id, actor)?;
        record_transfer(&tracing::Span::current(), &entry);
        if !actor.writes(entry.direction) {
            return Err(TransferError::WrongDirection {
                direction: entry.direction.as_str(),
                verb: "written",
            });
        }
        let Some(expected) = transfer_part_len(entry.size, entry.part_size, n) else {
            // A part past the declared size is more bytes than declared.
            if matches!(entry.st().state, TransferState::Open) {
                abort(&entry, "transfer_size_exceeded");
            }
            return Err(TransferError::SizeExceeded);
        };
        let idx = n as usize;
        let offset = n * entry.part_size;
        // Decide under the lock: write a missing part, or compare a known one.
        let known = {
            let mut st = entry.st();
            if st.state == TransferState::Aborted {
                return Err(aborted(&st));
            }
            match st.parts[idx] {
                Part::Writing => return Err(TransferError::PartInProgress(n)),
                Part::Done(h) => Some(h),
                Part::Missing => {
                    st.parts[idx] = Part::Writing;
                    None
                }
            }
        };
        // Until the part is stored, a failure or a dropped request puts it
        // back to missing.
        let mut guard = WritingGuard {
            entry: (known.is_none()).then(|| entry.clone()),
            idx,
        };

        let mut body = std::pin::pin!(body);
        let mut hasher = Sha256::new();
        let mut got: u64 = 0;
        let mut pending: Vec<Bytes> = Vec::new();
        let mut pending_len: usize = 0;
        let mut written: u64 = 0;
        while let Some(chunk) = body.next().await {
            let chunk = chunk.map_err(|e| {
                TransferError::PartInvalid(format!("the part's body ended early: {e}"))
            })?;
            if chunk.is_empty() {
                continue;
            }
            got += chunk.len() as u64;
            if got > expected {
                drop(guard);
                abort(&entry, "transfer_size_exceeded");
                return Err(TransferError::SizeExceeded);
            }
            if known.is_some() {
                hasher.update(&chunk);
                continue;
            }
            pending_len += chunk.len();
            pending.push(chunk);
            if pending_len >= IO_CHUNK {
                let batch = std::mem::take(&mut pending);
                let len = std::mem::take(&mut pending_len) as u64;
                hasher = match spool(&entry, hasher, batch, offset + written).await {
                    Ok(h) => h,
                    Err(e) => {
                        drop(guard);
                        return Err(write_failed(&entry, e));
                    }
                };
                written += len;
            }
        }
        if known.is_none() && !pending.is_empty() {
            hasher = match spool(&entry, hasher, pending, offset + written).await {
                Ok(h) => h,
                Err(e) => {
                    drop(guard);
                    return Err(write_failed(&entry, e));
                }
            };
        }
        if got != expected {
            return Err(TransferError::PartInvalid(format!(
                "part {n} must be exactly {expected} bytes, got {got}"
            )));
        }
        let digest: [u8; 32] = hasher.finalize().into();
        if let Some(h) = known {
            if h != digest {
                return Err(TransferError::PartConflict(n));
            }
            return Ok(entry.view());
        }
        {
            let mut st = entry.st();
            if st.state == TransferState::Aborted {
                return Err(aborted(&st));
            }
            st.parts[idx] = Part::Done(digest);
            st.received += expected;
        }
        guard.entry = None;
        super::metrics::transfer_bytes(entry.direction.as_str(), expected);
        Ok(entry.view())
    }

    /// Finish a transfer: every part must be there; the control plane
    /// hashes the spooled bytes and refuses a sha256 that differs from the
    /// one given at creation or here. Only the writing side may. Completing
    /// a complete transfer again answers its state.
    pub async fn complete(
        &self,
        id: Uuid,
        actor: &TransferActor,
        sha256: Option<String>,
    ) -> Result<TransferView, TransferError> {
        let span = tracing::info_span!(
            "transfer.complete",
            transfer.direction = tracing::field::Empty,
            transfer.size_bucket = tracing::field::Empty,
            transfer.outcome = tracing::field::Empty,
        );
        let result = self
            .complete_inner(id, actor, sha256)
            .instrument(span.clone())
            .await;
        record_outcome(&span, result.as_ref().map(|_| ()));
        result
    }

    async fn complete_inner(
        &self,
        id: Uuid,
        actor: &TransferActor,
        sha256: Option<String>,
    ) -> Result<TransferView, TransferError> {
        let entry = self.lookup(id, actor)?;
        record_transfer(&tracing::Span::current(), &entry);
        if !actor.writes(entry.direction) {
            return Err(TransferError::WrongDirection {
                direction: entry.direction.as_str(),
                verb: "completed",
            });
        }
        let given = sha256.map(|s| normalize_sha256(&s)).transpose()?;
        {
            let st = entry.st();
            match st.state {
                TransferState::Aborted => return Err(aborted(&st)),
                TransferState::Complete => {
                    if given.is_some() && given != st.sha256 {
                        return Err(TransferError::Sha256Mismatch);
                    }
                    drop(st);
                    return Ok(entry.view());
                }
                TransferState::Open => {}
            }
            let missing: Vec<String> = st
                .parts
                .iter()
                .enumerate()
                .filter(|(_, p)| !matches!(p, Part::Done(_)))
                .map(|(i, _)| i.to_string())
                .collect();
            if !missing.is_empty() {
                let shown = missing.iter().take(20).cloned().collect::<Vec<_>>();
                let more = missing.len() - shown.len();
                let mut list = shown.join(", ");
                if more > 0 {
                    list.push_str(&format!(" and {more} more"));
                }
                return Err(TransferError::Incomplete(list));
            }
        }
        // Every part is stored and a stored part is never rewritten, so the
        // file no longer changes: hash it outside the lock.
        let file = entry.file.clone();
        let size = entry.size;
        let actual = tokio::task::spawn_blocking(move || hash_file(&file, size))
            .await
            .map_err(|e| TransferError::Io(e.to_string()))?
            .map_err(io_error)?;
        for expected in [entry.expected_sha256.as_ref(), given.as_ref()]
            .into_iter()
            .flatten()
        {
            if *expected != actual {
                abort(&entry, "transfer_sha256_mismatch");
                return Err(TransferError::Sha256Mismatch);
            }
        }
        let newly = {
            let mut st = entry.st();
            match st.state {
                TransferState::Aborted => return Err(aborted(&st)),
                TransferState::Complete => false,
                TransferState::Open => {
                    st.state = TransferState::Complete;
                    st.sha256 = Some(actual);
                    true
                }
            }
        };
        if newly {
            super::metrics::transfers_open(-1);
            tracing::info!(transfer_id = %id, direction = entry.direction.as_str(), size_bucket = size_bucket(size), "transfer complete");
        }
        Ok(entry.view())
    }

    /// Read a complete transfer's bytes, all or from a `Range` header
    /// (`bytes=a-`, `bytes=a-b`, `bytes=-n`). Only the reading side may.
    pub fn read(
        &self,
        id: Uuid,
        actor: &TransferActor,
        range: Option<&str>,
    ) -> Result<TransferContent, TransferError> {
        let entry = self.lookup(id, actor)?;
        if actor.writes(entry.direction) {
            return Err(TransferError::WrongDirection {
                direction: entry.direction.as_str(),
                verb: "read",
            });
        }
        {
            let st = entry.st();
            match st.state {
                TransferState::Aborted => return Err(aborted(&st)),
                TransferState::Open => return Err(TransferError::NotComplete),
                TransferState::Complete => {}
            }
        }
        let total = entry.size;
        let (start, len, partial) = match range.and_then(parse_range) {
            None => (0, total, false),
            Some(r) => {
                let (start, end) = r
                    .resolve(total)
                    .ok_or(TransferError::RangeNotSatisfiable(total))?;
                (start, end - start + 1, true)
            }
        };
        Ok(TransferContent {
            total,
            start,
            len,
            partial,
            file: entry.file.clone(),
        })
    }

    /// The writing host gives up: the transfer becomes `aborted` and its
    /// bytes are removed. The record stays until it expires, so the other
    /// side reads why.
    pub fn abort(&self, id: Uuid, actor: &TransferActor) -> Result<TransferView, TransferError> {
        let entry = self.lookup(id, actor)?;
        if !actor.writes(entry.direction) {
            return Err(TransferError::WrongDirection {
                direction: entry.direction.as_str(),
                verb: "aborted",
            });
        }
        abort(&entry, "aborted_by_writer");
        Ok(entry.view())
    }

    /// Delete a transfer and its bytes (a client, once it has what it needs).
    pub fn remove(&self, id: Uuid, actor: &TransferActor) -> Result<(), TransferError> {
        self.lookup(id, actor)?;
        self.drop_entry(id);
        Ok(())
    }

    /// The janitor's pass: forget expired transfers (any state) and remove
    /// their spool files. Returns how many were removed.
    pub fn sweep(&self) -> usize {
        let now = Utc::now();
        let expired: Vec<Arc<Entry>> = {
            let mut map = self.map();
            let ids: Vec<Uuid> = map
                .values()
                .filter(|e| e.expires_at <= now)
                .map(|e| e.id)
                .collect();
            ids.iter().filter_map(|id| map.remove(id)).collect()
        };
        for e in &expired {
            release(e, Some("expired"));
        }
        if !expired.is_empty() {
            tracing::info!(removed = expired.len(), "expired transfers removed");
        }
        expired.len()
    }

    /// Run [`Self::sweep`] every `every`, for as long as the store lives.
    pub fn spawn_janitor(&self, every: Duration) {
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(every);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                let Some(inner) = weak.upgrade() else { break };
                TransferStore { inner }.sweep();
            }
        });
    }

    pub fn stats(&self) -> TransferStats {
        let map = self.map();
        let mut s = TransferStats {
            transfers: map.len(),
            open: 0,
            held_bytes: 0,
        };
        for e in map.values() {
            let state = e.st().state;
            if state == TransferState::Open {
                s.open += 1;
            }
            if state != TransferState::Aborted {
                s.held_bytes += e.size;
            }
        }
        s
    }
}

/// Puts a part being written back to missing unless it was stored.
struct WritingGuard {
    entry: Option<Arc<Entry>>,
    idx: usize,
}

impl Drop for WritingGuard {
    fn drop(&mut self) {
        if let Some(e) = self.entry.take() {
            let mut st = e.st();
            if st.parts[self.idx] == Part::Writing {
                st.parts[self.idx] = Part::Missing;
            }
        }
    }
}

fn aborted(st: &St) -> TransferError {
    TransferError::Aborted(st.abort_reason.unwrap_or("aborted").to_string())
}

/// Mark a transfer aborted and remove its bytes. The record stays.
fn abort(entry: &Entry, reason: &'static str) {
    let was_open = {
        let mut st = entry.st();
        if st.state == TransferState::Aborted {
            return;
        }
        let was_open = st.state == TransferState::Open;
        st.state = TransferState::Aborted;
        st.abort_reason = Some(reason);
        st.sha256 = None;
        was_open
    };
    let _ = std::fs::remove_file(&entry.path);
    if was_open {
        super::metrics::transfers_open(-1);
    }
    tracing::info!(transfer_id = %entry.id, reason, "transfer aborted");
}

/// A transfer leaves the store: remove its file and settle the open gauge.
fn release(entry: &Entry, reason: Option<&'static str>) {
    let was_open = {
        let mut st = entry.st();
        let was_open = st.state == TransferState::Open;
        if st.state != TransferState::Aborted {
            st.state = TransferState::Aborted;
            st.abort_reason = reason.or(Some("deleted"));
        }
        was_open
    };
    let _ = std::fs::remove_file(&entry.path);
    if was_open {
        super::metrics::transfers_open(-1);
    }
}

fn io_error(e: std::io::Error) -> TransferError {
    if e.kind() == std::io::ErrorKind::StorageFull || e.kind() == std::io::ErrorKind::QuotaExceeded
    {
        TransferError::StoreFull
    } else {
        TransferError::Io(e.kind().to_string())
    }
}

/// A spool write failed: the transfer cannot be finished here.
fn write_failed(entry: &Entry, e: std::io::Error) -> TransferError {
    let err = io_error(e);
    abort(entry, err.code());
    err
}

/// Write `chunks` at `offset` and feed them to the part's hash, off the
/// async threads.
async fn spool(
    entry: &Entry,
    mut hasher: Sha256,
    chunks: Vec<Bytes>,
    offset: u64,
) -> std::io::Result<Sha256> {
    let file = entry.file.clone();
    tokio::task::spawn_blocking(move || {
        let mut at = offset;
        for c in &chunks {
            write_all_at(&file, c, at)?;
            hasher.update(c);
            at += c.len() as u64;
        }
        Ok(hasher)
    })
    .await
    .unwrap_or_else(|e| Err(std::io::Error::other(e)))
}

fn hash_file(file: &File, size: u64) -> std::io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; IO_CHUNK];
    let mut pos = 0u64;
    while pos < size {
        let n = (IO_CHUNK as u64).min(size - pos) as usize;
        read_exact_at(file, &mut buf[..n], pos)?;
        hasher.update(&buf[..n]);
        pos += n as u64;
    }
    Ok(hex::encode(hasher.finalize()))
}

fn normalize_sha256(s: &str) -> Result<String, TransferError> {
    let s = s.trim();
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(s.to_ascii_lowercase())
    } else {
        Err(TransferError::Invalid(
            "sha256 must be 64 hexadecimal characters".into(),
        ))
    }
}

/// A size as a label: never the exact number.
pub fn size_bucket(size: u64) -> &'static str {
    const MIB: u64 = 1024 * 1024;
    match size {
        0 => "0",
        s if s <= MIB => "le_1m",
        s if s <= 10 * MIB => "le_10m",
        s if s <= 100 * MIB => "le_100m",
        s if s <= 500 * MIB => "le_500m",
        _ => "gt_500m",
    }
}

fn record_transfer(span: &tracing::Span, entry: &Entry) {
    span.record("transfer.direction", entry.direction.as_str());
    span.record("transfer.size_bucket", size_bucket(entry.size));
}

fn record_outcome(span: &tracing::Span, result: Result<(), &TransferError>) {
    span.record(
        "transfer.outcome",
        match result {
            Ok(()) => "ok",
            Err(e) => e.code(),
        },
    );
}

/// One `Range` header value this store understands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ByteRange {
    /// `bytes=a-` or `bytes=a-b`.
    From(u64, Option<u64>),
    /// `bytes=-n`: the last `n` bytes.
    Suffix(u64),
}

impl ByteRange {
    /// First and last byte (inclusive) within a file of `total` bytes.
    fn resolve(self, total: u64) -> Option<(u64, u64)> {
        match self {
            ByteRange::From(start, end) => {
                if start >= total {
                    return None;
                }
                let end = end.unwrap_or(u64::MAX).min(total - 1);
                (end >= start).then_some((start, end))
            }
            ByteRange::Suffix(n) => {
                (n > 0 && total > 0).then(|| (total.saturating_sub(n), total - 1))
            }
        }
    }
}

/// A single byte range. Anything else (several ranges, another unit, bad
/// syntax) is `None`, and the whole file is served, as HTTP allows.
fn parse_range(header: &str) -> Option<ByteRange> {
    let spec = header.trim().strip_prefix("bytes=")?.trim();
    if spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    let num = |s: &str| {
        (!s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))
            .then(|| s.parse::<u64>().ok())
            .flatten()
    };
    if a.is_empty() {
        return num(b).map(ByteRange::Suffix);
    }
    let start = num(a)?;
    if b.is_empty() {
        return Some(ByteRange::From(start, None));
    }
    Some(ByteRange::From(start, Some(num(b)?)))
}

/// Create the spool directory (0700) and remove the spool files in it.
/// Only files this store names (`<id>.transfer`) are removed: a wrong
/// `transfer_dir` must never delete anything else.
fn prepare_dir(dir: &Path) -> std::io::Result<usize> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let mut removed = 0;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let is_spool = path.extension().and_then(|e| e.to_str()) == Some(SPOOL_EXT)
            && entry.file_type().map(|t| t.is_file()).unwrap_or(false);
        if is_spool && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

fn create_spool(path: &Path) -> std::io::Result<File> {
    let mut o = std::fs::OpenOptions::new();
    o.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600);
    }
    o.open(path)
}

#[cfg(unix)]
fn write_all_at(file: &File, buf: &[u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::write_all_at(file, buf, offset)
}

#[cfg(unix)]
fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, buf, offset)
}

#[cfg(windows)]
fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_write(buf, offset)?;
        if n == 0 {
            return Err(std::io::ErrorKind::WriteZero.into());
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_read(buf, offset)?;
        if n == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::TryStreamExt;

    const PART: u64 = 16;

    fn store(dir: &Path) -> TransferStore {
        let mut c = TransferConfig::new(dir);
        c.part_size = PART;
        c.max_bytes = 100;
        c.total_bytes = 150;
        // One session may use the whole store here; the share has its own test.
        c.session_bytes = Some(150);
        TransferStore::open(c).unwrap()
    }

    fn body(bytes: &[u8]) -> impl Stream<Item = Result<Bytes, std::io::Error>> {
        // Several small chunks, as a network body arrives.
        let chunks: Vec<_> = bytes
            .chunks(5)
            .map(|c| Ok(Bytes::copy_from_slice(c)))
            .collect();
        futures_util::stream::iter(chunks)
    }

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn files(dir: &Path) -> usize {
        std::fs::read_dir(dir).unwrap().count()
    }

    async fn read_all(c: TransferContent) -> Vec<u8> {
        c.into_stream()
            .try_fold(Vec::new(), |mut acc, b| async move {
                acc.extend_from_slice(&b);
                Ok(acc)
            })
            .await
            .unwrap()
    }

    struct Ids {
        host: TransferActor,
        client: TransferActor,
        host_id: Uuid,
        session: Uuid,
    }

    fn ids() -> Ids {
        let host_id = Uuid::new_v4();
        Ids {
            host: TransferActor::Host(host_id),
            client: TransferActor::Client {
                owner_id: Some("owner-a".into()),
            },
            host_id,
            session: Uuid::new_v4(),
        }
    }

    fn create(s: &TransferStore, i: &Ids, d: TransferDirection, size: u64) -> TransferView {
        s.create(i.session, i.host_id, Some("owner-a".into()), d, size, None)
            .unwrap()
    }

    #[tokio::test]
    async fn up_parts_in_any_order_then_complete_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let data: Vec<u8> = (0..40u8).collect();
        let t = create(&s, &i, TransferDirection::Up, 40);
        assert_eq!(
            (t.parts, t.part_size, t.state),
            (3, PART, TransferState::Open)
        );
        let id = t.transfer_id;
        // Out of order; the last part is the short one.
        s.put_part(id, &i.host, 2, body(&data[32..])).await.unwrap();
        s.put_part(id, &i.host, 0, body(&data[..16])).await.unwrap();
        // Not complete yet: no read, no complete.
        assert_eq!(
            s.read(id, &i.client, None).err(),
            Some(TransferError::NotComplete)
        );
        assert!(matches!(
            s.complete(id, &i.host, None).await,
            Err(TransferError::Incomplete(m)) if m == "1"
        ));
        let v = s
            .put_part(id, &i.host, 1, body(&data[16..32]))
            .await
            .unwrap();
        assert_eq!((v.received, v.received_parts.clone()), (40, vec![0, 1, 2]));
        let done = s.complete(id, &i.host, Some(sha(&data))).await.unwrap();
        assert_eq!(done.state, TransferState::Complete);
        assert_eq!(done.sha256.as_deref(), Some(sha(&data).as_str()));
        // Completing again answers the same state.
        assert_eq!(s.complete(id, &i.host, None).await.unwrap(), done);
        assert_eq!(read_all(s.read(id, &i.client, None).unwrap()).await, data);
        // The client deletes it: the file goes.
        assert_eq!(files(dir.path()), 1);
        s.remove(id, &i.client).unwrap();
        assert_eq!(files(dir.path()), 0);
        assert_eq!(s.view(id, &i.client).err(), Some(TransferError::NotFound));
    }

    #[tokio::test]
    async fn a_repeated_part_is_accepted_only_with_the_same_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let data = [7u8; 20];
        let id = create(&s, &i, TransferDirection::Down, 20).transfer_id;
        s.put_part(id, &i.client, 0, body(&data[..16]))
            .await
            .unwrap();
        // Same bytes again: fine, and counted once.
        let v = s
            .put_part(id, &i.client, 0, body(&data[..16]))
            .await
            .unwrap();
        assert_eq!(v.received, 16);
        // Different bytes: refused, and the stored part is untouched.
        let mut other = data[..16].to_vec();
        other[3] ^= 1;
        assert_eq!(
            s.put_part(id, &i.client, 0, body(&other)).await.err(),
            Some(TransferError::PartConflict(0))
        );
        s.put_part(id, &i.client, 1, body(&data[16..]))
            .await
            .unwrap();
        let done = s.complete(id, &i.client, None).await.unwrap();
        assert_eq!(done.sha256.as_deref(), Some(sha(&data).as_str()));
        // Also after complete: same bytes pass, different bytes do not.
        s.put_part(id, &i.client, 1, body(&data[16..]))
            .await
            .unwrap();
        assert_eq!(
            s.put_part(id, &i.client, 1, body(&[1, 2, 3, 4]))
                .await
                .err(),
            Some(TransferError::PartConflict(1))
        );
        assert_eq!(read_all(s.read(id, &i.host, None).unwrap()).await, data);
    }

    #[tokio::test]
    async fn a_short_part_is_refused_and_can_be_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let id = create(&s, &i, TransferDirection::Up, 20).transfer_id;
        assert!(matches!(
            s.put_part(id, &i.host, 0, body(&[1u8; 10])).await,
            Err(TransferError::PartInvalid(_))
        ));
        // A body that breaks half way.
        let broken = futures_util::stream::iter(vec![
            Ok(Bytes::from_static(&[1u8; 8])),
            Err(std::io::Error::other("connection reset")),
        ]);
        assert!(matches!(
            s.put_part(id, &i.host, 0, broken).await,
            Err(TransferError::PartInvalid(_))
        ));
        let v = s.view(id, &i.host).unwrap();
        assert_eq!((v.state, v.received), (TransferState::Open, 0));
        s.put_part(id, &i.host, 0, body(&[2u8; 16])).await.unwrap();
        s.put_part(id, &i.host, 1, body(&[2u8; 4])).await.unwrap();
        let done = s.complete(id, &i.host, None).await.unwrap();
        assert_eq!(done.sha256.as_deref(), Some(sha(&[2u8; 20]).as_str()));
    }

    #[tokio::test]
    async fn over_the_declared_size_aborts_and_removes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        // A last part longer than what is left.
        let id = create(&s, &i, TransferDirection::Up, 20).transfer_id;
        s.put_part(id, &i.host, 0, body(&[1u8; 16])).await.unwrap();
        assert_eq!(files(dir.path()), 1);
        assert_eq!(
            s.put_part(id, &i.host, 1, body(&[1u8; 5])).await.err(),
            Some(TransferError::SizeExceeded)
        );
        assert_eq!(files(dir.path()), 0);
        let v = s.view(id, &i.client).unwrap();
        assert_eq!(v.state, TransferState::Aborted);
        assert_eq!(v.abort_reason.as_deref(), Some("transfer_size_exceeded"));
        // Nothing more is accepted, and its bytes no longer count.
        assert!(matches!(
            s.put_part(id, &i.host, 0, body(&[1u8; 16])).await,
            Err(TransferError::Aborted(_))
        ));
        assert!(matches!(
            s.complete(id, &i.host, None).await,
            Err(TransferError::Aborted(_))
        ));
        assert!(matches!(
            s.read(id, &i.client, None),
            Err(TransferError::Aborted(_))
        ));
        assert_eq!(s.stats().held_bytes, 0);

        // A part number past the end.
        let id = create(&s, &i, TransferDirection::Up, 32).transfer_id;
        assert_eq!(
            s.put_part(id, &i.host, 2, body(&[1u8; 1])).await.err(),
            Some(TransferError::SizeExceeded)
        );
        assert_eq!(files(dir.path()), 0);
    }

    #[tokio::test]
    async fn over_the_cap_or_the_total_budget_is_refused_with_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        assert_eq!(
            s.create(i.session, i.host_id, None, TransferDirection::Up, 101, None)
                .err(),
            Some(TransferError::TooLarge {
                size: 101,
                max: 100
            })
        );
        assert_eq!(files(dir.path()), 0);
        let a = create(&s, &i, TransferDirection::Up, 100).transfer_id;
        assert_eq!(
            s.create(
                i.session,
                i.host_id,
                None,
                TransferDirection::Down,
                51,
                None
            )
            .err(),
            Some(TransferError::BudgetExceeded {
                held: 100,
                total: 150
            })
        );
        assert_eq!(files(dir.path()), 1);
        // Exactly the budget fits; freeing a transfer frees its bytes.
        let b = create(&s, &i, TransferDirection::Down, 50).transfer_id;
        s.remove(a, &i.client).unwrap();
        create(&s, &i, TransferDirection::Up, 100);
        s.abort(b, &i.client).unwrap();
        create(&s, &i, TransferDirection::Up, 50);
        assert_eq!(s.stats().held_bytes, 150);
    }

    // #1157: one session's transfers never take the whole store from the
    // others; each session's share is counted on its own.
    #[tokio::test]
    async fn one_session_cannot_take_the_whole_store_from_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = TransferConfig::new(dir.path());
        c.part_size = PART;
        c.max_bytes = 100;
        c.total_bytes = 300;
        let s = TransferStore::open(c).unwrap();
        assert_eq!(s.config().session_share(), 150);
        let i = ids();
        let greedy = Uuid::new_v4();
        let other = Uuid::new_v4();
        let mk = |session: Uuid, size: u64| {
            s.create(
                session,
                i.host_id,
                Some("owner-a".into()),
                TransferDirection::Up,
                size,
                None,
            )
        };
        let first = mk(greedy, 100).unwrap().transfer_id;
        mk(greedy, 50).unwrap();
        // Its share is full: refused with the store's code, and no file.
        let refused = mk(greedy, 1).err().unwrap();
        assert_eq!(
            refused,
            TransferError::SessionBudgetExceeded {
                held: 150,
                share: 150
            }
        );
        assert_eq!(refused.code(), "transfer_budget_exceeded");
        assert_eq!(files(dir.path()), 2);
        // Another session still has its own share of what is left.
        mk(other, 100).unwrap();
        mk(other, 50).unwrap();
        // The store as a whole is now full for everyone.
        assert!(matches!(
            mk(Uuid::new_v4(), 1).err(),
            Some(TransferError::BudgetExceeded {
                held: 300,
                total: 300
            })
        ));
        // Deleting what is stored frees the session's share again.
        s.remove(first, &i.client).unwrap();
        mk(greedy, 100).unwrap();
    }

    #[test]
    fn the_session_share_is_half_the_store_and_always_fits_one_file() {
        let mut c = TransferConfig::new("/nowhere");
        assert_eq!(c.session_share(), TRANSFER_TOTAL_BYTES / 2);
        assert!(c.session_share() >= TRANSFER_MAX_BYTES);
        c.total_bytes = TRANSFER_MAX_BYTES + 10;
        assert_eq!(c.session_share(), TRANSFER_MAX_BYTES);
        c.total_bytes = 10;
        assert_eq!(c.session_share(), 10);
        c.session_bytes = Some(5);
        assert_eq!(c.session_share(), 5);
    }

    #[tokio::test]
    async fn a_wrong_sha256_aborts_at_complete() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        // Declared at creation.
        let t = s
            .create(
                i.session,
                i.host_id,
                None,
                TransferDirection::Up,
                4,
                Some(sha(b"good")),
            )
            .unwrap();
        s.put_part(t.transfer_id, &i.host, 0, body(b"evil"))
            .await
            .unwrap();
        assert_eq!(
            s.complete(t.transfer_id, &i.host, None).await.err(),
            Some(TransferError::Sha256Mismatch)
        );
        assert_eq!(files(dir.path()), 0);
        // Given at complete; upper case is accepted.
        let t = s
            .create(i.session, i.host_id, None, TransferDirection::Up, 4, None)
            .unwrap();
        s.put_part(t.transfer_id, &i.host, 0, body(b"good"))
            .await
            .unwrap();
        assert!(matches!(
            s.complete(t.transfer_id, &i.host, Some("zz".into())).await,
            Err(TransferError::Invalid(_))
        ));
        let done = s
            .complete(t.transfer_id, &i.host, Some(sha(b"good").to_uppercase()))
            .await
            .unwrap();
        assert_eq!(done.state, TransferState::Complete);
        // A different sha256 on a second complete is refused; the file stays.
        assert_eq!(
            s.complete(t.transfer_id, &i.host, Some(sha(b"evil")))
                .await
                .err(),
            Some(TransferError::Sha256Mismatch)
        );
        assert_eq!(files(dir.path()), 1);
    }

    #[tokio::test]
    async fn only_the_session_s_host_and_owner_reach_a_transfer() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let id = create(&s, &i, TransferDirection::Up, 4).transfer_id;
        let other_host = TransferActor::Host(Uuid::new_v4());
        let other_owner = TransferActor::Client {
            owner_id: Some("owner-b".into()),
        };
        let no_owner = TransferActor::Client { owner_id: None };
        for stranger in [&other_host, &other_owner, &no_owner] {
            assert_eq!(s.view(id, stranger).err(), Some(TransferError::NotFound));
            assert_eq!(
                s.put_part(id, stranger, 0, body(b"abcd")).await.err(),
                Some(TransferError::NotFound)
            );
            assert_eq!(
                s.complete(id, stranger, None).await.err(),
                Some(TransferError::NotFound)
            );
            assert_eq!(
                s.read(id, stranger, None).err(),
                Some(TransferError::NotFound)
            );
            assert_eq!(s.abort(id, stranger).err(), Some(TransferError::NotFound));
            assert_eq!(s.remove(id, stranger).err(), Some(TransferError::NotFound));
        }
        // Each side has one role per direction.
        assert!(matches!(
            s.put_part(id, &i.client, 0, body(b"abcd")).await,
            Err(TransferError::WrongDirection { .. })
        ));
        assert!(matches!(
            s.complete(id, &i.client, None).await,
            Err(TransferError::WrongDirection { .. })
        ));
        s.put_part(id, &i.host, 0, body(b"abcd")).await.unwrap();
        s.complete(id, &i.host, None).await.unwrap();
        assert!(matches!(
            s.read(id, &i.host, None),
            Err(TransferError::WrongDirection { .. })
        ));
        assert_eq!(
            read_all(s.read(id, &i.client, None).unwrap()).await,
            b"abcd"
        );
        // Nothing a stranger did changed it.
        assert_eq!(
            s.view(id, &i.client).unwrap().state,
            TransferState::Complete
        );
    }

    #[tokio::test]
    async fn expired_transfers_and_their_files_are_removed() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = TransferConfig::new(dir.path());
        c.ttl = Duration::from_millis(40);
        let s = TransferStore::open(c).unwrap();
        let i = ids();
        let open = create(&s, &i, TransferDirection::Up, 4).transfer_id;
        let done = create(&s, &i, TransferDirection::Up, 4).transfer_id;
        s.put_part(done, &i.host, 0, body(b"abcd")).await.unwrap();
        s.complete(done, &i.host, None).await.unwrap();
        let gone = create(&s, &i, TransferDirection::Up, 4).transfer_id;
        s.abort(gone, &i.host).unwrap();
        assert_eq!(files(dir.path()), 2);
        assert_eq!(s.sweep(), 0);
        tokio::time::sleep(Duration::from_millis(80)).await;
        // Expired is not found even before the janitor runs.
        assert_eq!(s.view(open, &i.host).err(), Some(TransferError::NotFound));
        assert_eq!(s.sweep(), 2);
        assert_eq!(files(dir.path()), 0);
        assert_eq!(
            s.stats(),
            TransferStats {
                transfers: 0,
                open: 0,
                held_bytes: 0
            }
        );
        assert_eq!(
            s.read(done, &i.client, None).err(),
            Some(TransferError::NotFound)
        );
    }

    #[tokio::test]
    async fn the_janitor_runs_by_itself() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = TransferConfig::new(dir.path());
        c.ttl = Duration::from_millis(30);
        let s = TransferStore::open(c).unwrap();
        let i = ids();
        create(&s, &i, TransferDirection::Up, 4);
        s.spawn_janitor(Duration::from_millis(20));
        for _ in 0..100 {
            if files(dir.path()) == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(files(dir.path()), 0);
        assert_eq!(s.stats().transfers, 0);
    }

    #[tokio::test]
    async fn a_restart_empties_the_directory_and_touches_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let i = ids();
        {
            let s = store(dir.path());
            let id = create(&s, &i, TransferDirection::Up, 4).transfer_id;
            s.put_part(id, &i.host, 0, body(b"abcd")).await.unwrap();
            create(&s, &i, TransferDirection::Down, 8);
            // A crash: the files stay behind.
            std::mem::forget(s);
        }
        std::fs::write(dir.path().join("notes.txt"), "not ours").unwrap();
        assert_eq!(files(dir.path()), 3);
        let s = store(dir.path());
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(left, vec!["notes.txt"]);
        assert_eq!(s.stats().transfers, 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(dir.path()), 0o700);
            let id = create(&s, &i, TransferDirection::Up, 4).transfer_id;
            assert_eq!(mode(&dir.path().join(format!("{id}.transfer"))), 0o600);
        }
    }

    #[tokio::test]
    async fn range_reads() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let data: Vec<u8> = (0..40u8).collect();
        let id = create(&s, &i, TransferDirection::Down, 40).transfer_id;
        for (n, part) in data.chunks(16).enumerate() {
            s.put_part(id, &i.client, n as u64, body(part))
                .await
                .unwrap();
        }
        s.complete(id, &i.client, None).await.unwrap();
        let read = |r: &'static str| s.read(id, &i.host, Some(r));
        let c = read("bytes=10-").unwrap();
        assert_eq!((c.start, c.len, c.total, c.partial), (10, 30, 40, true));
        assert_eq!(read_all(c).await, data[10..]);
        assert_eq!(read_all(read("bytes=5-9").unwrap()).await, data[5..10]);
        assert_eq!(read_all(read("bytes=30-999").unwrap()).await, data[30..]);
        assert_eq!(read_all(read("bytes=-4").unwrap()).await, data[36..]);
        assert_eq!(read_all(read("bytes=-999").unwrap()).await, data);
        assert_eq!(
            read("bytes=40-").err(),
            Some(TransferError::RangeNotSatisfiable(40))
        );
        assert_eq!(
            read("bytes=9-5").err(),
            Some(TransferError::RangeNotSatisfiable(40))
        );
        // Not a single byte range: the whole file.
        for r in ["bytes=0-1,5-6", "items=0-1", "bytes=a-b", "bytes=-"] {
            let c = read(r).unwrap();
            assert!(!c.partial, "{r}");
            assert_eq!(c.len, 40);
        }
    }

    #[tokio::test]
    async fn an_empty_file_has_no_parts() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let t = create(&s, &i, TransferDirection::Up, 0);
        assert_eq!(t.parts, 0);
        let done = s.complete(t.transfer_id, &i.host, None).await.unwrap();
        assert_eq!(done.sha256.as_deref(), Some(sha(b"").as_str()));
        assert!(read_all(s.read(t.transfer_id, &i.client, None).unwrap())
            .await
            .is_empty());
    }

    #[tokio::test]
    async fn a_part_being_written_refuses_a_second_writer_and_recovers_when_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let i = ids();
        let id = create(&s, &i, TransferDirection::Up, 16).transfer_id;
        // A body that never ends: the first request hangs in the write.
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(1);
        let s2 = s.clone();
        let host = i.host.clone();
        let first = tokio::spawn(async move {
            s2.put_part(
                id,
                &host,
                0,
                tokio_stream::wrappers::ReceiverStream::new(rx),
            )
            .await
        });
        tx.send(Ok(Bytes::from_static(&[9u8; 4]))).await.unwrap();
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            s.put_part(id, &i.host, 0, body(&[9u8; 16])).await.err(),
            Some(TransferError::PartInProgress(0))
        );
        // The first request goes away (a dropped connection).
        first.abort();
        let _ = first.await;
        s.put_part(id, &i.host, 0, body(&[9u8; 16])).await.unwrap();
        assert_eq!(s.view(id, &i.host).unwrap().received, 16);
    }

    #[test]
    fn a_temporary_store_makes_its_directory_only_when_used_and_removes_it() {
        let s = TransferStore::temporary();
        let dir = s.config().dir.clone();
        assert!(!dir.exists());
        let i = ids();
        create(&s, &i, TransferDirection::Up, 4);
        assert_eq!(files(&dir), 1);
        drop(s);
        assert!(!dir.exists());
    }

    #[test]
    fn size_buckets_never_show_the_size() {
        assert_eq!(size_bucket(0), "0");
        assert_eq!(size_bucket(1), "le_1m");
        assert_eq!(size_bucket(1024 * 1024 + 1), "le_10m");
        assert_eq!(size_bucket(500 * 1024 * 1024), "le_500m");
        assert_eq!(size_bucket(u64::MAX), "gt_500m");
    }

    #[test]
    fn codes_are_stable() {
        assert_eq!(TransferError::SizeExceeded.code(), "transfer_size_exceeded");
        assert_eq!(
            TransferError::TooLarge { size: 1, max: 0 }.code(),
            "transfer_too_large"
        );
        assert_eq!(
            TransferError::BudgetExceeded { held: 0, total: 0 }.code(),
            "transfer_budget_exceeded"
        );
        assert_eq!(
            TransferError::SessionBudgetExceeded { held: 0, share: 0 }.code(),
            "transfer_budget_exceeded"
        );
        assert_eq!(
            TransferError::PartConflict(0).code(),
            "transfer_part_conflict"
        );
        assert_eq!(
            TransferError::Sha256Mismatch.code(),
            "transfer_sha256_mismatch"
        );
    }
}
