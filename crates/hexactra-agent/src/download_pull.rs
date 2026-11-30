//! The `download_pull` action on the node (E57.11, #1145;
//! `docs/decisions/agent-files.md`, sections 9 and 10).
//!
//! A finished download leaves the node as a stream to the fabric transfer
//! store and is then removed from the node. The agent runs the action
//! itself; the extension never carries the bytes:
//!
//! 1. **Ask.** `downloads_poll` to the extension, for this session: the
//!    download must be the session's and `complete`. (The profile's `busy`
//!    lock is held only for this frame and for the one in step 6.)
//! 2. **Confine.** The path the extension reports is untrusted. It must be
//!    `<download root>/<session>/<directory>/<name>`, a regular file reached
//!    without following a link (#1143); anything else is `PATH_REFUSED` and
//!    nothing is read.
//! 3. **Check.** Its size against the node's cap and against the size the
//!    extension reported.
//! 4. **Stream.** An `up` transfer of the session (#1141), sent in 8 MiB
//!    parts while a sha256 is computed. One part is in memory at a time.
//! 5. **Complete** the transfer: the store checks the size and the sha256.
//! 6. **Remove.** Only now is the file deleted and the extension told to
//!    forget the download (`download_release`: in attended mode this also
//!    takes the entry out of the person's download list).
//!
//! A failure before step 6 leaves the file where it is. After
//! `TRANSFER_FAILED` the open transfer is remembered ([`PullTracker`]): the
//! same action sent again sends only the parts the store does not have, or
//! starts again when the store gave the transfer up. A file never pulled is
//! removed by the janitor and at session end (#1143); the session's open
//! transfers are aborted at session end ([`end_session`]).
//!
//! The result is a handle and metadata. No byte and no node path leaves
//! this module towards the control plane; an error is a code of the closed
//! list with a fixed sentence. Logs hold counts and sizes, never a name.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use chrono::{DateTime, Utc};
use hexactra_client::{ClientError, HostClient};
use hexactra_core::downloads::{
    pull_codes as codes, DownloadInterruptReason, DownloadPullResult, DownloadStarted,
    DownloadState, DownloadView, DownloadsPollResult, MAX_DOWNLOADS_STARTED,
};
use hexactra_core::remote::{BlockedNavigation, OperationResult, RemoteAction, UNSUPPORTED};
use hexactra_core::transfer::{
    TransferDirection, TransferState, TransferView, TRANSFER_FILE_MAX_BYTES, TRANSFER_PART_SIZE,
};
use hexactra_otel::{global, KeyValue};
use opentelemetry::metrics::Counter;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::browser_bridge::BrowserBridge;
use crate::files::confine::Root;
use crate::files::{ConfineError, ConfinedFile, FileRoots, NodeFiles};

/// Where the slot numbers of natively saved files start (#1148): above any
/// download id, which is at most `i32::MAX`.
const SAVE_SLOT_BASE: u64 = 1 << 40;
/// How often one part is sent before the pull gives up (and can be resumed).
const PART_ATTEMPTS: u32 = 3;
/// Kept back from the action's deadline for step 6 and the report.
const PULL_MARGIN: Duration = Duration::from_secs(8);
/// At least this long is given to the extension's `download_release`.
const RELEASE_WAIT: Duration = Duration::from_secs(10);

/// A typed `download_pull` failure: a code of the closed list and a fixed
/// sentence. Never page text, never a path, never a file name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullFailure {
    pub code: &'static str,
    pub message: String,
}

impl PullFailure {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// `"<CODE>: <sentence>"`, as the operation reports it.
    pub fn text(&self) -> String {
        format!("{}: {}", self.code, self.message)
    }
}

/// Why a pull ended without a result.
enum Stop {
    /// One of the closed codes.
    Typed(PullFailure),
    /// The browser could not be asked (not connected, no reply, an
    /// extension older than the action): its own sentence, uncoded.
    Browser(String),
}

impl From<PullFailure> for Stop {
    fn from(f: PullFailure) -> Self {
        Stop::Typed(f)
    }
}

// ------------------------------------------------------------------------
// Seams: the transfer store and the browser.

/// The transfer store, as a pull uses it. [`HostFabric`] is the real one;
/// tests wrap it to throttle or break it.
#[async_trait::async_trait]
pub trait PullFabric: Send + Sync {
    /// Open an `up` transfer of `size` bytes for `session`.
    async fn create(&self, session: Uuid, size: u64) -> Result<TransferView, ClientError>;
    async fn state(&self, transfer: Uuid) -> Result<TransferView, ClientError>;
    async fn put_part(&self, transfer: Uuid, n: u32, bytes: Bytes) -> Result<(), ClientError>;
    async fn complete(&self, transfer: Uuid, sha256: String) -> Result<TransferView, ClientError>;
    async fn abort(&self, transfer: Uuid) -> Result<(), ClientError>;
}

/// The control plane's host transfer routes (#1141).
#[derive(Clone)]
pub struct HostFabric {
    pub client: HostClient,
    pub host_id: Uuid,
}

#[async_trait::async_trait]
impl PullFabric for HostFabric {
    async fn create(&self, session: Uuid, size: u64) -> Result<TransferView, ClientError> {
        self.client
            .create_transfer(self.host_id, session, size, None)
            .await
    }

    async fn state(&self, transfer: Uuid) -> Result<TransferView, ClientError> {
        self.client.transfer(self.host_id, transfer).await
    }

    async fn put_part(&self, transfer: Uuid, n: u32, bytes: Bytes) -> Result<(), ClientError> {
        self.client
            .put_transfer_part(self.host_id, transfer, n, bytes)
            .await
            .map(|_| ())
    }

    async fn complete(&self, transfer: Uuid, sha256: String) -> Result<TransferView, ClientError> {
        self.client
            .complete_transfer(self.host_id, transfer, Some(sha256))
            .await
    }

    async fn abort(&self, transfer: Uuid) -> Result<(), ClientError> {
        self.client
            .abort_transfer(self.host_id, transfer)
            .await
            .map(|_| ())
    }
}

/// The session's browser, as a pull uses it: two short frames
/// (`downloads_poll`, `download_release`). In launch mode the implementation
/// holds the profile's `busy` lock for each frame and for nothing else.
#[async_trait::async_trait]
pub trait PullBrowser: Send + Sync {
    async fn ask(
        &self,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> OperationResult;
}

/// Attach mode: the person's own Chrome, on the one bridge.
pub struct BridgeBrowser<'a> {
    pub bridge: &'a BrowserBridge,
    pub session: Uuid,
    pub allowed_domains: &'a [String],
}

#[async_trait::async_trait]
impl PullBrowser for BridgeBrowser<'_> {
    async fn ask(
        &self,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        self.bridge
            .execute_for(
                Some(self.session),
                op_id,
                action,
                deadline,
                self.allowed_domains,
            )
            .await
    }
}

// ------------------------------------------------------------------------
// What the agent remembers between pulls.

struct Slot {
    /// One pull of a download at a time.
    gate: Arc<tokio::sync::Mutex<()>>,
    /// The transfer a failed pull left open, and the size it was opened for.
    transfer: Option<(Uuid, u64)>,
}

/// Counts of what the pulls did (also exported as metrics).
#[derive(Default)]
struct Stats {
    bytes: AtomicU64,
    failures: Mutex<HashMap<&'static str, u64>>,
    unattributed: AtomicU64,
}

/// The agent's memory of pulls: which download is being pulled, the open
/// transfer a failed pull can resume, and the counters. One per agent.
#[derive(Default)]
pub struct PullTracker {
    slots: Mutex<HashMap<(Uuid, u64), Slot>>,
    /// Files saved through a native Save dialog and not pulled yet (#1148):
    /// `(session, save id)` to the slot number its pull uses and the name
    /// the file is reported under.
    saves: Mutex<HashMap<(Uuid, Uuid), (u64, String)>>,
    next_save: AtomicU64,
    /// The extension's `unattributed_total` as last seen, per profile.
    unattributed_seen: Mutex<HashMap<String, u64>>,
    stats: Stats,
}

impl PullTracker {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn slots(&self) -> std::sync::MutexGuard<'_, HashMap<(Uuid, u64), Slot>> {
        self.slots.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn saves(&self) -> std::sync::MutexGuard<'_, HashMap<(Uuid, Uuid), (u64, String)>> {
        self.saves.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Remember a file `session` saved through a native Save dialog
    /// (#1148). Its pull shares the slots of the downloads' pulls, under a
    /// number no download id can have (Chrome's ids are 32-bit). `name` is
    /// the name the file is reported under (sanitised by the caller): it
    /// need not be the name on the node's disk.
    pub fn add_save(&self, session: Uuid, save_id: Uuid, name: &str) -> u64 {
        let seq = SAVE_SLOT_BASE + self.next_save.fetch_add(1, Ordering::Relaxed);
        self.saves()
            .insert((session, save_id), (seq, name.to_string()));
        seq
    }

    /// The slot number and the name of one of `session`'s saved files;
    /// `None` for an unknown id, another session's, or one already pulled.
    pub fn save(&self, session: Uuid, save_id: Uuid) -> Option<(u64, String)> {
        self.saves().get(&(session, save_id)).cloned()
    }

    /// The saved file left the node (or its directory is gone).
    pub fn forget_save(&self, session: Uuid, save_id: Uuid) {
        self.saves().remove(&(session, save_id));
    }

    /// Saved files not pulled yet.
    pub fn open_saves(&self) -> usize {
        self.saves().len()
    }

    pub(crate) fn gate(&self, key: (Uuid, u64)) -> Arc<tokio::sync::Mutex<()>> {
        self.slots()
            .entry(key)
            .or_insert_with(|| Slot {
                gate: Arc::new(tokio::sync::Mutex::new(())),
                transfer: None,
            })
            .gate
            .clone()
    }

    fn transfer(&self, key: (Uuid, u64)) -> Option<(Uuid, u64)> {
        self.slots().get(&key).and_then(|s| s.transfer)
    }

    /// Remember the open transfer of a pull. `false`: the session ended
    /// meanwhile (its slot is gone), and the transfer must be aborted.
    fn remember(&self, key: (Uuid, u64), transfer: Uuid, size: u64) -> bool {
        match self.slots().get_mut(&key) {
            Some(s) => {
                s.transfer = Some((transfer, size));
                true
            }
            None => false,
        }
    }

    /// Whether `transfer` is still the pull's (the session has not ended).
    fn holds(&self, key: (Uuid, u64), transfer: Uuid) -> bool {
        self.transfer(key).is_some_and(|(t, _)| t == transfer)
    }

    fn forget_transfer(&self, key: (Uuid, u64)) {
        if let Some(s) = self.slots().get_mut(&key) {
            s.transfer = None;
        }
    }

    /// A pull ended: drop its slot unless it holds a transfer to resume or
    /// another pull of the same download waits on it.
    pub(crate) fn settle(&self, key: (Uuid, u64), gate: &Arc<tokio::sync::Mutex<()>>) {
        let mut slots = self.slots();
        if let Some(s) = slots.get(&key) {
            // The map's copy and the caller's.
            if s.transfer.is_none() && Arc::ptr_eq(&s.gate, gate) && Arc::strong_count(gate) <= 2 {
                slots.remove(&key);
            }
        }
    }

    /// The session's slots, removed: the open transfers to abort.
    fn take_session(&self, session: Uuid) -> Vec<Uuid> {
        self.saves().retain(|k, _| k.0 != session);
        let mut slots = self.slots();
        let keys: Vec<(Uuid, u64)> = slots.keys().filter(|k| k.0 == session).copied().collect();
        keys.into_iter()
            .filter_map(|k| slots.remove(&k).and_then(|s| s.transfer.map(|t| t.0)))
            .collect()
    }

    /// Open transfers remembered for a resume.
    pub fn open_transfers(&self) -> usize {
        self.slots()
            .values()
            .filter(|s| s.transfer.is_some())
            .count()
    }

    /// The open transfers remembered for `session`'s downloads.
    pub fn open_transfers_of(&self, session: Uuid) -> Vec<Uuid> {
        self.slots()
            .iter()
            .filter(|(k, _)| k.0 == session)
            .filter_map(|(_, s)| s.transfer.map(|t| t.0))
            .collect()
    }

    /// `node_download_bytes_total`: bytes of the downloads that left the node.
    pub fn bytes_total(&self) -> u64 {
        self.stats.bytes.load(Ordering::Relaxed)
    }

    /// `node_download_pull_failures_total{code}`.
    pub fn failures_total(&self, code: &str) -> u64 {
        let f = self
            .stats
            .failures
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        f.get(code).copied().unwrap_or(0)
    }

    /// `downloads_unattributed_total`: downloads no session owned, as the
    /// extensions counted them (#1144), summed over the profiles.
    pub fn unattributed_total(&self) -> u64 {
        self.stats.unattributed.load(Ordering::Relaxed)
    }

    fn count_bytes(&self, n: u64) {
        self.stats.bytes.fetch_add(n, Ordering::Relaxed);
        instruments().bytes.add(n, &[]);
    }

    fn count_failure(&self, code: &'static str) {
        *self
            .stats
            .failures
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(code)
            .or_insert(0) += 1;
        instruments()
            .failures
            .add(1, &[KeyValue::new("code", code)]);
    }

    /// A `downloads_poll` answer of `profile`'s browser, whoever asked it
    /// (#1157: the console's polls, not only a pull's): its
    /// `unattributed_total` is counted. Returns what it grew by.
    pub fn see_poll(&self, profile: &str, result: Option<&serde_json::Value>) -> u64 {
        let Some(total) = result
            .and_then(|r| r.get("unattributed_total"))
            .and_then(serde_json::Value::as_u64)
        else {
            return 0;
        };
        self.see_unattributed(profile, total)
    }

    /// The extension's counter is per browser and starts again with it: add
    /// what it grew by since this profile was last asked. Returns that.
    fn see_unattributed(&self, profile: &str, total: u64) -> u64 {
        let grew = {
            let mut seen = self
                .unattributed_seen
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let last = seen.insert(profile.to_string(), total).unwrap_or(0);
            if total >= last {
                total - last
            } else {
                total
            }
        };
        if grew > 0 {
            self.stats.unattributed.fetch_add(grew, Ordering::Relaxed);
            instruments().unattributed.add(grew, &[]);
        }
        grew
    }
}

struct Instruments {
    bytes: Counter<u64>,
    failures: Counter<u64>,
    unattributed: Counter<u64>,
}

/// No-ops unless metric export is configured (`hexactra_otel`). Labels are
/// codes of the closed list only.
fn instruments() -> &'static Instruments {
    static I: OnceLock<Instruments> = OnceLock::new();
    I.get_or_init(|| {
        let m = global::meter("hexactra-agent");
        Instruments {
            bytes: m
                .u64_counter("node_download_bytes_total")
                .with_unit("By")
                .with_description("Bytes of finished downloads streamed off the node")
                .build(),
            failures: m
                .u64_counter("node_download_pull_failures_total")
                .with_description("download_pull actions that failed, by code")
                .build(),
            unattributed: m
                .u64_counter("downloads_unattributed_total")
                .with_description(
                    "Downloads that belonged to no session, as the browser extension counted them",
                )
                .build(),
        }
    })
}

/// What a pull needs besides the browser.
#[derive(Clone)]
pub struct PullCtx {
    pub fabric: Arc<dyn PullFabric>,
    pub tracker: Arc<PullTracker>,
    /// The node's cap on one file ([`TRANSFER_FILE_MAX_BYTES`], 500 MiB).
    pub max_file_bytes: u64,
}

impl PullCtx {
    pub fn new(client: HostClient, host_id: Uuid, tracker: Arc<PullTracker>) -> Self {
        Self {
            fabric: Arc::new(HostFabric { client, host_id }),
            tracker,
            max_file_bytes: TRANSFER_FILE_MAX_BYTES,
        }
    }
}

// ------------------------------------------------------------------------
// The action.

fn left(deadline: DateTime<Utc>) -> Duration {
    (deadline - Utc::now()).to_std().unwrap_or(Duration::ZERO)
}

/// A size as a span attribute: a bucket, never the number.
pub fn size_bucket(size: u64) -> &'static str {
    const MIB: u64 = 1024 * 1024;
    match size {
        0 => "0",
        s if s < MIB => "lt_1mib",
        s if s < 10 * MIB => "lt_10mib",
        s if s < 100 * MIB => "lt_100mib",
        s if s <= 500 * MIB => "le_500mib",
        _ => "gt_500mib",
    }
}

fn api_code(e: &ClientError) -> Option<&str> {
    match e {
        ClientError::Api { code, .. } => Some(code.as_str()),
        _ => None,
    }
}

/// Whether the store no longer has the transfer (gone, aborted, expired).
fn transfer_is_gone(e: &ClientError) -> bool {
    e.status() == Some(404) || api_code(e) == Some("transfer_aborted")
}

/// Whether sending the same part again can help.
fn worth_retrying(e: &ClientError) -> bool {
    match e {
        ClientError::Transport(_) => true,
        ClientError::Api { status, code, .. } => {
            *status >= 500 || *status == 429 || code == "transfer_part_in_progress"
        }
        _ => false,
    }
}

fn transfer_failed(sentence: &str) -> PullFailure {
    PullFailure::new(codes::TRANSFER_FAILED, sentence)
}

/// A content type that is a plain `type/subtype`, or `""`.
fn clean_mime(mime: &str) -> String {
    let ok = mime.len() <= 127
        && mime.split('/').count() == 2
        && mime.split('/').all(|p| {
            !p.is_empty()
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-' | '_'))
        });
    if ok {
        mime.to_ascii_lowercase()
    } else {
        String::new()
    }
}

/// A host name (with an optional port), or nothing: never a URL.
fn clean_origin(origin: Option<&str>) -> Option<String> {
    let o = origin?;
    let ok = !o.is_empty()
        && o.len() <= 261
        && o.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']'));
    ok.then(|| o.to_string())
}

/// What steps 1 to 3 found: the open file and what to report about it.
struct Found {
    file: ConfinedFile,
    /// The directory of the download under the root: `<session>/<dir>`.
    dir: String,
    name: String,
    mime_hint: String,
    origin_domain: Option<String>,
}

/// Steps 2 and 3 for the download the extension described.
async fn open_reported(
    roots: &FileRoots,
    session: Uuid,
    view: &DownloadView,
    max_file_bytes: u64,
) -> Result<Found, PullFailure> {
    let refused = || {
        PullFailure::new(
            codes::PATH_REFUSED,
            "the browser reported a file that is not inside this session's download directory; nothing was read",
        )
    };
    let Some(reported) = view.path.clone().filter(|p| !p.is_empty()) else {
        return Err(refused());
    };
    let opened = {
        let roots = roots.clone();
        tokio::task::spawn_blocking(move || {
            let reported = Path::new(&reported);
            // `<session>/<directory>/<name>`, nothing shallower or deeper.
            let dir = {
                let root = Root::open(&roots.download_root())?;
                let parts = root.relative(reported)?;
                let [_, dir, _] = parts.as_slice() else {
                    return Err(ConfineError::Escapes);
                };
                dir.to_str().ok_or(ConfineError::BadName)?.to_string()
            };
            let file = roots.open_session_download(session, reported)?;
            Ok((file, dir))
        })
        .await
    };
    let (file, dir) = match opened {
        Ok(Ok(f)) => f,
        // The download root does not exist yet, or the file is gone (the
        // janitor, or a person in attended mode): there is no download.
        Ok(Err(ConfineError::NotFound)) | Ok(Err(ConfineError::NoRoot)) => {
            return Err(PullFailure::new(
                codes::DOWNLOAD_NOT_FOUND,
                "the download's file is no longer on the node",
            ))
        }
        Ok(Err(_)) | Err(_) => return Err(refused()),
    };
    if file.len > max_file_bytes {
        return Err(PullFailure::new(
            codes::FILE_TOO_LARGE,
            "the file is larger than the largest file a node sends",
        ));
    }
    let reported_size = view
        .total_bytes
        .or(Some(view.bytes_received).filter(|b| *b > 0));
    if reported_size.is_some_and(|s| s != file.len) {
        return Err(PullFailure::new(
            codes::FILE_CHANGED,
            "the file on the node does not have the size the browser reported",
        ));
    }
    let name = file
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Found {
        file,
        dir,
        name,
        mime_hint: clean_mime(&view.mime),
        origin_domain: clean_origin(view.origin_domain.as_deref()),
    })
}

/// The transfer a pull writes to, and the parts the store already holds.
struct Target {
    id: Uuid,
    have: HashSet<u32>,
    /// The store already completed it (a `complete` whose answer was lost):
    /// its sha256.
    completed: Option<String>,
}

/// Step 4, first half: the remembered transfer when it can be resumed,
/// else a new one.
async fn target(
    ctx: &PullCtx,
    key: (Uuid, u64),
    size: u64,
    resumed: &mut bool,
) -> Result<Target, PullFailure> {
    if let Some((id, opened_for)) = ctx.tracker.transfer(key) {
        let state = if opened_for == size {
            ctx.fabric.state(id).await
        } else {
            // A different file now: the old parts are of no use.
            let _ = ctx.fabric.abort(id).await;
            ctx.tracker.forget_transfer(key);
            Err(ClientError::Decode("size changed".into()))
        };
        match state {
            Ok(v)
                if v.session_id == key.0
                    && v.direction == TransferDirection::Up
                    && v.size == size =>
            {
                match v.state {
                    TransferState::Open => {
                        *resumed = true;
                        return Ok(Target {
                            id,
                            have: v.received_parts.into_iter().collect(),
                            completed: None,
                        });
                    }
                    TransferState::Complete => {
                        *resumed = true;
                        return Ok(Target {
                            id,
                            have: HashSet::new(),
                            completed: Some(v.sha256.unwrap_or_default()),
                        });
                    }
                    TransferState::Aborted => ctx.tracker.forget_transfer(key),
                }
            }
            Ok(_) => ctx.tracker.forget_transfer(key),
            Err(e) if transfer_is_gone(&e) => ctx.tracker.forget_transfer(key),
            Err(ClientError::Decode(_)) => {}
            // The store cannot be asked now: keep the transfer for later.
            Err(_) => return Err(transfer_failed("the transfer store could not be reached")),
        }
    }
    let view = match ctx.fabric.create(key.0, size).await {
        Ok(v) => v,
        Err(e) if api_code(&e) == Some("transfer_too_large") => {
            return Err(PullFailure::new(
                codes::FILE_TOO_LARGE,
                "the file is larger than the transfer store takes",
            ))
        }
        Err(e) => {
            tracing::info!(
                code = api_code(&e).unwrap_or("transport"),
                "no transfer for a download"
            );
            return Err(transfer_failed(
                "the transfer store did not open a transfer",
            ));
        }
    };
    if !ctx.tracker.remember(key, view.transfer_id, size) {
        // The session ended while the transfer was opened.
        let _ = ctx.fabric.abort(view.transfer_id).await;
        return Err(transfer_failed("the session ended"));
    }
    Ok(Target {
        id: view.transfer_id,
        have: HashSet::new(),
        completed: None,
    })
}

/// Step 4, second half: read the file once, part by part, hashing every
/// byte and sending the parts the store does not have. Returns the sha256.
async fn stream(
    ctx: &PullCtx,
    key: (Uuid, u64),
    file: std::fs::File,
    size: u64,
    target: &Target,
) -> Result<String, PullFailure> {
    let changed = || PullFailure::new(codes::FILE_CHANGED, "the file changed while it was read");
    let mut file = tokio::fs::File::from_std(file);
    let mut hasher = Sha256::new();
    let mut read: u64 = 0;
    let mut n: u32 = 0;
    while read < size {
        let want = (size - read).min(TRANSFER_PART_SIZE) as usize;
        let mut part = BytesMut::zeroed(want);
        let mut got = 0;
        while got < want {
            match file.read(&mut part[got..]).await {
                Ok(0) => return Err(changed()), // shorter than it was
                Ok(k) => got += k,
                Err(_) => {
                    return Err(transfer_failed("the file could not be read on the node"));
                }
            }
        }
        hasher.update(&part);
        let part = part.freeze();
        if target.completed.is_none() && !target.have.contains(&n) {
            if !ctx.tracker.holds(key, target.id) {
                return Err(transfer_failed("the session ended"));
            }
            let mut attempt = 0;
            loop {
                attempt += 1;
                match ctx.fabric.put_part(target.id, n, part.clone()).await {
                    Ok(()) => break,
                    Err(e) if transfer_is_gone(&e) => {
                        ctx.tracker.forget_transfer(key);
                        return Err(transfer_failed(
                            "the transfer store gave the transfer up; send the action again to start over",
                        ));
                    }
                    Err(e) if attempt < PART_ATTEMPTS && worth_retrying(&e) => {
                        tokio::time::sleep(Duration::from_millis(300 * attempt as u64)).await;
                    }
                    Err(e) => {
                        tracing::info!(
                            part = n,
                            code = api_code(&e).unwrap_or("transport"),
                            "a download part was not sent"
                        );
                        return Err(transfer_failed(
                            "a part of the file did not reach the transfer store; send the action again to resume",
                        ));
                    }
                }
            }
        }
        read += want as u64;
        n += 1;
    }
    // Longer than it was?
    let mut one = [0u8; 1];
    match file.read(&mut one).await {
        Ok(0) => {}
        _ => return Err(changed()),
    }
    match file.metadata().await {
        Ok(m) if m.len() == size => {}
        _ => return Err(changed()),
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Steps 4 and 5: the file reaches a complete transfer.
async fn send(
    ctx: &PullCtx,
    key: (Uuid, u64),
    file: std::fs::File,
    size: u64,
    resumed: &mut bool,
) -> Result<(Uuid, String), PullFailure> {
    let target = target(ctx, key, size, resumed).await?;
    let sha256 = match stream(ctx, key, file, size, &target).await {
        Ok(s) => s,
        Err(e) => {
            if e.code == codes::FILE_CHANGED {
                // These parts are of a file that is no more.
                let _ = ctx.fabric.abort(target.id).await;
                ctx.tracker.forget_transfer(key);
            }
            return Err(e);
        }
    };
    if let Some(stored) = &target.completed {
        if *stored == sha256 {
            return Ok((target.id, sha256));
        }
        // Complete, but of other bytes: it cannot be the file's transfer.
        ctx.tracker.forget_transfer(key);
        return Err(PullFailure::new(
            codes::FILE_CHANGED,
            "the file changed since it was sent",
        ));
    }
    if !ctx.tracker.holds(key, target.id) {
        let _ = ctx.fabric.abort(target.id).await;
        return Err(transfer_failed("the session ended"));
    }
    match ctx.fabric.complete(target.id, sha256.clone()).await {
        Ok(v) if v.state == TransferState::Complete => Ok((target.id, sha256)),
        Ok(_) => {
            ctx.tracker.forget_transfer(key);
            Err(transfer_failed(
                "the transfer store did not complete the transfer",
            ))
        }
        Err(e) if transfer_is_gone(&e) || api_code(&e) == Some("transfer_sha256_mismatch") => {
            // Parts of an earlier attempt were of other bytes, or the store
            // gave the transfer up: the next pull starts over.
            let _ = ctx.fabric.abort(target.id).await;
            ctx.tracker.forget_transfer(key);
            Err(transfer_failed(
                "the transfer store refused the file; send the action again to start over",
            ))
        }
        Err(e) => {
            tracing::info!(
                code = api_code(&e).unwrap_or("transport"),
                "a download's transfer was not completed"
            );
            Err(transfer_failed(
                "the transfer could not be completed; send the action again to resume",
            ))
        }
    }
}

/// Steps 4 and 5 for a file that is not a Chrome download (a natively
/// saved file, #1148), inside the action's time: the same stream, the same
/// resume. Returns the complete transfer and the file's sha256.
pub(crate) async fn send_file(
    ctx: &PullCtx,
    key: (Uuid, u64),
    file: std::fs::File,
    size: u64,
    deadline: DateTime<Utc>,
) -> Result<(Uuid, String), PullFailure> {
    let mut resumed = false;
    let budget = left(deadline).saturating_sub(PULL_MARGIN);
    let sent = match tokio::time::timeout(budget, send(ctx, key, file, size, &mut resumed)).await {
        Ok(r) => r,
        Err(_) => Err(transfer_failed(
            "the file did not reach the transfer store in time; send the action again to resume",
        )),
    };
    match sent {
        Ok(done) => {
            ctx.tracker.forget_transfer(key);
            ctx.tracker.count_bytes(size);
            Ok(done)
        }
        Err(f) => {
            ctx.tracker.count_failure(f.code);
            Err(f)
        }
    }
}

/// What the extension's own failure becomes: an extension older than the
/// downloads actions is `unsupported`; anything else is its sentence (a
/// fixed sentence of the fabric's: "browser did not reply ...", a download
/// code).
fn browser_error(error: Option<String>) -> String {
    let text = error.unwrap_or_else(|| "the browser did not say why".into());
    if text.contains("unsupported action") {
        return format!(
            "{UNSUPPORTED}: this node's browser extension is older than the download_pull action; update the node (hexactra agent update)"
        );
    }
    text
}

/// What one pull acts on.
pub struct PullRequest<'a> {
    pub profile: &'a str,
    pub session: Uuid,
    pub op_id: Uuid,
    pub download_id: u64,
    pub deadline: DateTime<Utc>,
}

/// Announcements the pull's own frames carried (#1144): they go out on the
/// pull's result.
#[derive(Default)]
struct Carried {
    started: Vec<DownloadStarted>,
    blocked: Vec<BlockedNavigation>,
}

impl Carried {
    fn take(&mut self, r: &mut OperationResult) {
        self.started.append(&mut r.downloads_started);
        self.blocked.append(&mut r.navigation_blocked);
    }
}

async fn pull(
    ctx: &PullCtx,
    browser: &dyn PullBrowser,
    files: &Arc<NodeFiles>,
    req: &PullRequest<'_>,
    carried: &mut Carried,
    size_seen: &mut Option<u64>,
    resumed: &mut bool,
) -> Result<DownloadPullResult, Stop> {
    let key = (req.session, req.download_id);
    let Some(roots) = files.roots(req.profile) else {
        return Err(PullFailure::new(
            codes::DOWNLOAD_NOT_FOUND,
            "this node has no files directory for the session's profile",
        )
        .into());
    };

    // Step 1: the extension's word on the download, for this session only.
    let mut polled = browser
        .ask(
            req.op_id,
            &RemoteAction::DownloadsPoll { since: None },
            req.deadline,
        )
        .await;
    carried.take(&mut polled);
    if !polled.ok {
        return Err(Stop::Browser(browser_error(polled.error)));
    }
    let Ok(list) = serde_json::from_value::<DownloadsPollResult>(polled.result.unwrap_or_default())
    else {
        return Err(Stop::Browser(
            "the browser extension gave an answer this agent does not know; update the node (hexactra agent update)".into(),
        ));
    };
    let grew = ctx
        .tracker
        .see_unattributed(req.profile, list.unattributed_total);
    files.count_unattributed(req.profile, grew, Utc::now());
    let Some(view) = list
        .downloads
        .into_iter()
        .find(|d| d.download_id == req.download_id)
    else {
        return Err(PullFailure::new(
            codes::DOWNLOAD_NOT_FOUND,
            "this session has no such download",
        )
        .into());
    };
    match (view.state, view.reason) {
        (DownloadState::Complete, _) => {}
        (DownloadState::Interrupted, Some(DownloadInterruptReason::Disk)) => {
            return Err(PullFailure::new(
                codes::NODE_DISK_FULL,
                "the node's disk refused the download; there is no complete file",
            )
            .into())
        }
        (state, _) => {
            return Err(PullFailure::new(
                codes::DOWNLOAD_NOT_COMPLETE,
                format!("the download is not complete (state: {})", state.as_str()),
            )
            .into())
        }
    }

    // Steps 2 and 3.
    let found = open_reported(&roots, req.session, &view, ctx.max_file_bytes).await?;
    let size = found.file.len;
    *size_seen = Some(size);

    // Steps 4 and 5, inside the action's time. A pull cut short keeps its
    // transfer: the next one resumes it.
    let budget = left(req.deadline).saturating_sub(PULL_MARGIN);
    let (transfer_id, sha256) = match tokio::time::timeout(
        budget,
        send(ctx, key, found.file.file, size, resumed),
    )
    .await
    {
        Ok(r) => r?,
        Err(_) => return Err(transfer_failed(
            "the file did not reach the transfer store in time; send the action again to resume",
        )
        .into()),
    };
    ctx.tracker.forget_transfer(key);
    ctx.tracker.count_bytes(size);

    // Step 6: the bytes are in the store; the node lets go of them.
    let removed = {
        let (roots, path, dir) = (roots.clone(), found.file.path.clone(), found.dir.clone());
        let session = req.session.to_string();
        tokio::task::spawn_blocking(move || {
            let file = roots.remove_download(&path);
            let dir = Root::open(&roots.download_root())
                .and_then(|r| r.remove_dir_all(&[session.as_str(), dir.as_str()]));
            file.and(dir)
        })
        .await
    };
    if !matches!(removed, Ok(Ok(_))) {
        // The session's end and the janitor remove it later (#1143).
        tracing::warn!("a pulled download could not be deleted from the node now");
    }
    let release_by = req
        .deadline
        .max(Utc::now() + chrono::Duration::from_std(RELEASE_WAIT).unwrap_or_default());
    let mut released = browser
        .ask(
            Uuid::new_v4(),
            &RemoteAction::DownloadRelease {
                download_id: req.download_id,
            },
            release_by,
        )
        .await;
    carried.take(&mut released);
    if !released.ok {
        // The extension forgets it at session end at the latest (#1144).
        tracing::warn!("the browser did not release a pulled download");
    }
    Ok(DownloadPullResult {
        transfer_id,
        size,
        sha256,
        name: found.name,
        mime_hint: found.mime_hint,
        origin_domain: found.origin_domain,
    })
}

/// Run one `download_pull`. Never holds a browser lock while the file is
/// streamed: `browser` is asked two short questions.
pub async fn run(
    ctx: &PullCtx,
    browser: &dyn PullBrowser,
    files: &Arc<NodeFiles>,
    req: &PullRequest<'_>,
) -> OperationResult {
    use tracing::Instrument;
    let span = tracing::info_span!(
        "download.pull",
        size_bucket = tracing::field::Empty,
        outcome = tracing::field::Empty,
        resumed = tracing::field::Empty,
    );
    async {
        let key = (req.session, req.download_id);
        let gate = ctx.tracker.gate(key);
        let mut carried = Carried::default();
        let mut size_seen = None;
        let mut resumed = false;
        let done = {
            let _one_at_a_time = gate.lock().await;
            pull(
                ctx,
                browser,
                files,
                req,
                &mut carried,
                &mut size_seen,
                &mut resumed,
            )
            .await
        };
        ctx.tracker.settle(key, &gate);
        let span = tracing::Span::current();
        if let Some(size) = size_seen {
            span.record("size_bucket", size_bucket(size));
        }
        span.record("resumed", resumed);
        carried.started.truncate(MAX_DOWNLOADS_STARTED);
        let (ok, result, error) = match done {
            Ok(r) => {
                span.record("outcome", "ok");
                tracing::info!(size = r.size, resumed, "download pulled off the node");
                (true, serde_json::to_value(r).ok(), None)
            }
            Err(Stop::Typed(f)) => {
                span.record("outcome", f.code);
                ctx.tracker.count_failure(f.code);
                tracing::info!(code = f.code, "download pull failed");
                (false, None, Some(f.text()))
            }
            Err(Stop::Browser(text)) => {
                span.record("outcome", "browser");
                tracing::info!("download pull could not ask the browser");
                (false, None, Some(text))
            }
        };
        OperationResult {
            ok,
            result,
            error,
            navigation_blocked: carried.blocked,
            downloads_started: carried.started,
        }
    }
    .instrument(span)
    .await
}

/// A session ended: abort the `up` transfers its pulls left open (the
/// transfer store does not, #1141). A pull still running finds its
/// transfer gone and stops. Returns how many were aborted.
pub async fn end_session(tracker: &PullTracker, fabric: &dyn PullFabric, session: Uuid) -> usize {
    let open = tracker.take_session(session);
    let mut aborted = 0;
    for id in open {
        match fabric.abort(id).await {
            Ok(()) => aborted += 1,
            // Already complete, aborted or expired: nothing is left open.
            Err(e) => tracing::debug!(
                code = api_code(&e).unwrap_or("transport"),
                "a session's transfer was not aborted"
            ),
        }
    }
    aborted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_reported_as_buckets() {
        const MIB: u64 = 1024 * 1024;
        assert_eq!(size_bucket(0), "0");
        assert_eq!(size_bucket(1), "lt_1mib");
        assert_eq!(size_bucket(MIB), "lt_10mib");
        assert_eq!(size_bucket(99 * MIB), "lt_100mib");
        assert_eq!(size_bucket(500 * MIB), "le_500mib");
        assert_eq!(size_bucket(500 * MIB + 1), "gt_500mib");
    }

    #[test]
    fn only_a_plain_type_and_a_host_leave_the_node() {
        assert_eq!(clean_mime("Text/CSV"), "text/csv");
        assert_eq!(
            clean_mime("application/vnd.ms-excel"),
            "application/vnd.ms-excel"
        );
        assert_eq!(clean_mime("text/csv; charset=utf-8"), "");
        assert_eq!(clean_mime("/etc/passwd"), "");
        assert_eq!(clean_mime(""), "");
        assert_eq!(
            clean_origin(Some("files.example.com")),
            Some("files.example.com".into())
        );
        assert_eq!(
            clean_origin(Some("127.0.0.1:8080")),
            Some("127.0.0.1:8080".into())
        );
        assert_eq!(clean_origin(Some("https://example.com/a?b")), None);
        assert_eq!(clean_origin(Some("/home/me")), None);
        assert_eq!(clean_origin(None), None);
    }

    #[test]
    fn the_tracker_keeps_a_transfer_until_the_session_ends() {
        let t = PullTracker::default();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let (ta, tb) = (Uuid::new_v4(), Uuid::new_v4());
        // No slot: the session is not pulling (or has ended).
        assert!(!t.remember((a, 1), ta, 5));
        let gate = t.gate((a, 1));
        assert!(t.remember((a, 1), ta, 5));
        let _gb = t.gate((b, 1));
        assert!(t.remember((b, 1), tb, 6));
        assert!(t.holds((a, 1), ta));
        // A slot that holds a transfer outlives its pull.
        t.settle((a, 1), &gate);
        assert_eq!(t.open_transfers(), 2);
        assert_eq!(t.take_session(a), vec![ta]);
        assert!(!t.holds((a, 1), ta));
        assert!(t.holds((b, 1), tb));
        // One with nothing to resume does not.
        t.forget_transfer((b, 1));
        let gate = t.gate((b, 1));
        drop(_gb);
        t.settle((b, 1), &gate);
        assert!(t.slots().is_empty());
    }

    #[test]
    fn the_unattributed_counter_adds_what_each_browser_grew_by() {
        let t = PullTracker::default();
        t.see_unattributed("default", 3);
        t.see_unattributed("default", 3);
        t.see_unattributed("work", 2);
        t.see_unattributed("default", 5);
        // The browser restarted: its counter began again.
        t.see_unattributed("default", 1);
        assert_eq!(t.unattributed_total(), 3 + 2 + 2 + 1);
    }

    // #1157: any `downloads_poll` answer counts, not only a pull's.
    #[test]
    fn a_poll_answer_is_counted_and_says_what_it_grew_by() {
        let t = PullTracker::default();
        let answer = |n: u64| serde_json::json!({ "downloads": [], "cursor": 1, "unattributed_total": n, "unmatched": 0 });
        assert_eq!(t.see_poll("default", Some(&answer(2))), 2);
        assert_eq!(t.see_poll("default", Some(&answer(2))), 0);
        assert_eq!(t.see_poll("default", Some(&answer(3))), 1);
        // An answer without the counter (an older extension), or none, counts nothing.
        assert_eq!(
            t.see_poll("default", Some(&serde_json::json!({ "downloads": [] }))),
            0
        );
        assert_eq!(t.see_poll("default", None), 0);
        assert_eq!(t.unattributed_total(), 3);
    }

    #[test]
    fn a_saved_file_is_its_sessions_until_pulled_or_the_session_ends() {
        let t = PullTracker::default();
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let (s1, s2) = (Uuid::new_v4(), Uuid::new_v4());
        let n1 = t.add_save(a, s1, "a.csv");
        let n2 = t.add_save(b, s2, "b.csv");
        // Slot numbers no download id can have, and never the same twice.
        assert!(n1 > hexactra_core::downloads::MAX_DOWNLOAD_ID && n2 > n1);
        assert_eq!(t.save(a, s1), Some((n1, "a.csv".to_string())));
        // Another session cannot name it.
        assert_eq!(t.save(b, s1), None);
        assert_eq!(t.save(a, Uuid::new_v4()), None);
        t.forget_save(a, s1);
        assert_eq!(t.save(a, s1), None);
        // The session's end forgets its saved files.
        assert!(t.take_session(b).is_empty());
        assert_eq!(t.open_saves(), 0);
    }
}
