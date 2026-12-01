//! Agent side of the local browser bridge (#176).
//!
//! Listens on a Unix socket (see [`hexactra_core::bridge::bridge_socket_path`]).
//! The native messaging host that Chrome spawns for the Hexactra extension
//! connects here; the agent sends `request` frames and receives `response`
//! frames correlated by id.
//!
//! Security: the socket directory is created with mode 0700, the socket with
//! 0600, and connections from any other Unix user are refused (SO_PEERCRED).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use hexactra_core::bridge::{read_frame, write_frame, MAX_FROM_EXTENSION, MAX_TO_EXTENSION};
use hexactra_core::downloads::{BrowserMode, DownloadPolicy, DownloadStarted};
use hexactra_core::remote::{BlockedNavigation, OperationResult, RemoteAction};
use serde::{Deserialize, Serialize};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::signin::{live_unknown_reason, parse_live_frame, SigninCheck};

#[derive(Serialize)]
struct RequestFrame<'a, A: Serialize + ?Sized> {
    #[serde(rename = "type")]
    kind: &'static str,
    id: String,
    action: &'a A,
    deadline_ms: i64,
    /// The session's allowed sites (#508). Always sent, so an empty list
    /// lifts the previous session's confinement on this browser.
    allowed_domains: &'a [String],
    /// The session the action belongs to (E57.8, #1142), so the extension
    /// knows which session owns which tab. Absent for an action the agent
    /// runs for itself. An extension that does not know the field ignores it.
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    /// How this node's Chrome is run (E57.10, #1144): `unattended` or
    /// `attended`. It decides what the extension does with a download no
    /// session owns. Absent until the daemon set it: the extension then
    /// leaves such a download alone, as in attended mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    browser_mode: Option<BrowserMode>,
    /// The largest file a session may download here, in bytes (#1144): the
    /// extension cancels a larger one at the source.
    #[serde(skip_serializing_if = "Option::is_none")]
    max_file_bytes: Option<u64>,
}

/// `{"type":"session_closed","session_id":…}`: the session ended, so the
/// extension forgets its tabs (#1142). An older extension ignores the frame.
#[derive(Serialize)]
struct SessionClosedFrame {
    #[serde(rename = "type")]
    kind: &'static str,
    session_id: String,
}

#[derive(Deserialize)]
struct IncomingFrame {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    ok: Option<bool>,
    #[serde(default)]
    result: Option<serde_json::Value>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    version: Option<String>,
    /// Top-level navigations the extension blocked since the last action.
    #[serde(default)]
    navigation_blocked: Vec<BlockedNavigation>,
    /// Downloads that began for the request's session since its previous
    /// action (#1144).
    #[serde(default)]
    downloads_started: Vec<DownloadStarted>,
}

struct Connection {
    id: u64,
    tx: mpsc::Sender<Vec<u8>>,
    hello: bool,
    /// The native messaging host's process, from the socket's credentials:
    /// Chrome starts it, so its parent is the browser this bridge drives.
    peer_pid: Option<u32>,
}

#[derive(Default)]
struct Inner {
    conn: Option<Connection>,
    next_conn_id: u64,
    pending: HashMap<String, (u64, oneshot::Sender<OperationResult>)>,
    extension_version: Option<String>,
    /// Receives the extension's live sign-in checks (E48, #928).
    signin_sink: Option<SigninSink>,
    /// What every request frame tells the extension about downloads (#1144).
    downloads: Option<DownloadPolicy>,
    /// The profile this bridge serves, for the log (#1255).
    profile: Option<String>,
}

/// Where a bridge hands the extension's live sign-in checks.
pub type SigninSink = Arc<dyn Fn(SigninCheck) + Send + Sync>;

/// Handle to the bridge. Cheap to clone.
#[derive(Clone)]
pub struct BrowserBridge {
    inner: Arc<Mutex<Inner>>,
    socket: PathBuf,
}

/// The agent stops waiting for the browser this long before an action's
/// deadline, so its report reaches the control plane before the control plane
/// times the action out as "not reported in time" (#382).
pub const REPORT_MARGIN: Duration = Duration::from_secs(2);

/// How long to wait for the extension's answer: the time left, minus a
/// margin to report it (at most a fifth of the time left).
pub fn reply_wait(deadline: DateTime<Utc>, now: DateTime<Utc>) -> Duration {
    let left = (deadline - now).to_std().unwrap_or(Duration::ZERO);
    (left - REPORT_MARGIN.min(left / 5)).max(Duration::from_millis(100))
}

fn failure(msg: impl Into<String>) -> OperationResult {
    OperationResult {
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
        ok: false,
        result: None,
        error: Some(msg.into()),
    }
}

#[cfg(unix)]
fn secure_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(dir).with_context(|| format!("creating {}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        .with_context(|| format!("securing {}", dir.display()))?;
    Ok(())
}

impl BrowserBridge {
    /// Bind the socket and start accepting the native host's connections.
    pub async fn bind(socket: &Path) -> Result<Self> {
        if let Some(dir) = socket.parent() {
            secure_dir(dir)?;
        }
        if socket.exists() {
            // A live agent would still accept; a stale socket refuses.
            if UnixStream::connect(socket).await.is_ok() {
                anyhow::bail!(
                    "another host agent is already listening on {}",
                    socket.display()
                );
            }
            std::fs::remove_file(socket)
                .with_context(|| format!("removing stale {}", socket.display()))?;
        }
        let listener =
            UnixListener::bind(socket).with_context(|| format!("binding {}", socket.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
        }
        let bridge = Self {
            inner: Arc::new(Mutex::new(Inner::default())),
            socket: socket.to_path_buf(),
        };
        let b = bridge.clone();
        tokio::spawn(async move { b.accept_loop(listener).await });
        tracing::info!(socket = %socket.display(), "browser bridge listening");
        Ok(bridge)
    }

    /// Socket path.
    pub fn socket(&self) -> &Path {
        &self.socket
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Tell the extension, with every action from now on, how this node's
    /// Chrome is run and the largest file a session may download (#1144).
    /// The daemon calls it once, right after binding the bridge.
    pub fn set_download_policy(&self, policy: DownloadPolicy) {
        self.lock().downloads = Some(policy);
    }

    /// True when the extension is connected and has said hello.
    pub fn is_connected(&self) -> bool {
        self.lock().conn.as_ref().map(|c| c.hello).unwrap_or(false)
    }

    /// Version reported by the connected extension.
    pub fn extension_version(&self) -> Option<String> {
        self.lock().extension_version.clone()
    }

    async fn accept_loop(self, listener: UnixListener) {
        loop {
            let stream = match listener.accept().await {
                Ok((s, _)) => s,
                Err(e) => {
                    tracing::warn!(error = %e, "bridge accept failed");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            };
            #[cfg(unix)]
            {
                let own = unsafe { libc::getuid() };
                match stream.peer_cred() {
                    Ok(c) if c.uid() == own => {}
                    Ok(c) => {
                        tracing::warn!(
                            peer_uid = c.uid(),
                            "refused bridge connection from another user"
                        );
                        continue;
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "could not verify bridge peer; refusing");
                        continue;
                    }
                }
            }
            #[cfg(unix)]
            let peer_pid = stream
                .peer_cred()
                .ok()
                .and_then(|c| c.pid())
                .and_then(|p| u32::try_from(p).ok());
            #[cfg(not(unix))]
            let peer_pid = None;
            self.attach(stream, peer_pid);
        }
    }

    /// The process of the connected native messaging host (E57.15): the
    /// native file dialog check finds the browser's own process from it.
    pub fn peer_pid(&self) -> Option<u32> {
        self.lock().conn.as_ref().and_then(|c| c.peer_pid)
    }

    fn attach(&self, stream: UnixStream, peer_pid: Option<u32>) {
        let (mut rd, mut wr) = stream.into_split();
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(64);
        let conn_id = {
            let mut inner = self.lock();
            inner.next_conn_id += 1;
            let id = inner.next_conn_id;
            if inner.conn.is_some() {
                tracing::info!("replacing previous native host connection");
            }
            inner.conn = Some(Connection {
                id,
                tx,
                hello: false,
                peer_pid,
            });
            id
        };
        tracing::info!(conn_id, "native host connected");

        tokio::spawn(async move {
            while let Some(f) = rx.recv().await {
                if let Err(e) = write_frame(&mut wr, &f, MAX_TO_EXTENSION).await {
                    tracing::warn!(error = %e, "writing to native host failed");
                    break;
                }
            }
        });

        let bridge = self.clone();
        tokio::spawn(async move {
            loop {
                match read_frame(&mut rd, MAX_FROM_EXTENSION).await {
                    Ok(Some(f)) => bridge.on_frame(conn_id, &f),
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!(error = %e, "reading from native host failed");
                        break;
                    }
                }
            }
            bridge.detach(conn_id);
        });
    }

    fn on_frame(&self, conn_id: u64, frame: &[u8]) {
        // The live sign-in check (E48): only state and email cross, and the
        // frame is never logged (it holds the email).
        if let Some(check) = parse_live_frame(frame) {
            // Why a check could not tell: a fixed value, never frame text.
            if let Some(reason) = live_unknown_reason(frame) {
                tracing::info!(reason = %reason, "live sign-in check could not tell");
            } else if check.signin == hexactra_core::remote::SigninState::Unknown {
                tracing::info!(reason = "inconsistent", "live sign-in check could not tell");
            }
            let sink = self.lock().signin_sink.clone();
            match sink {
                Some(sink) => sink(check),
                None => tracing::debug!("ignoring a sign-in status: nobody tracks it"),
            }
            return;
        }
        let msg: IncomingFrame = match serde_json::from_slice(frame) {
            Ok(m) => m,
            Err(e) => {
                tracing::warn!(error = %e, "ignoring malformed frame from extension");
                return;
            }
        };
        let mut inner = self.lock();
        match msg.kind.as_str() {
            "hello" => {
                if let Some(c) = inner.conn.as_mut().filter(|c| c.id == conn_id) {
                    c.hello = true;
                }
                inner.extension_version = msg.version;
                // `hexactra agent doctor` reads the version per profile from this line.
                match inner.profile.as_deref() {
                    Some(p) => {
                        tracing::info!(version = ?inner.extension_version, profile = %p, "browser extension connected")
                    }
                    None => {
                        tracing::info!(version = ?inner.extension_version, "browser extension connected")
                    }
                }
            }
            "response" => {
                let Some(id) = msg.id else { return };
                match inner.pending.remove(&id) {
                    Some((_, tx)) => {
                        let ok = msg.ok.unwrap_or(false);
                        let _ = tx.send(OperationResult {
                            ok,
                            result: msg.result,
                            error: if ok {
                                None
                            } else {
                                let e = msg.error.unwrap_or_else(|| "action failed".into());
                                // An extension older than this agent does not
                                // know the action: the typed `unsupported`.
                                Some(hexactra_core::remote::unsupported_error(&e).unwrap_or(e))
                            },
                            navigation_blocked: msg
                                .navigation_blocked
                                .into_iter()
                                .take(50)
                                .collect(),
                            downloads_started: msg
                                .downloads_started
                                .into_iter()
                                .take(hexactra_core::downloads::MAX_DOWNLOADS_STARTED)
                                .collect(),
                        });
                    }
                    None => tracing::debug!(%id, "response for unknown or expired request"),
                }
            }
            "pong" => {}
            // The answer to `check_update` (#1255): Chrome's word, logged.
            "update_check" => {
                let status = msg
                    .result
                    .as_ref()
                    .and_then(|r| r.get("status"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("unknown")
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .take(40)
                    .collect::<String>();
                tracing::info!(status = %status, version = ?msg.version, "extension update check");
            }
            other => tracing::debug!(kind = other, "ignoring frame"),
        }
    }

    /// Forget the current connection: its browser was stopped. Requests
    /// still waiting on it fail; its late end-of-stream changes nothing.
    pub fn drop_connection(&self) {
        let id = self.lock().conn.as_ref().map(|c| c.id);
        if let Some(id) = id {
            self.detach(id);
        }
    }

    fn detach(&self, conn_id: u64) {
        let mut inner = self.lock();
        if inner.conn.as_ref().map(|c| c.id) == Some(conn_id) {
            inner.conn = None;
            tracing::info!(conn_id, "native host disconnected");
        }
        let stale: Vec<String> = inner
            .pending
            .iter()
            .filter(|(_, (c, _))| *c == conn_id)
            .map(|(k, _)| k.clone())
            .collect();
        for k in stale {
            if let Some((_, tx)) = inner.pending.remove(&k) {
                let _ = tx.send(failure("browser disconnected before replying"));
            }
        }
    }

    /// Wait up to `max` for the extension to connect.
    pub async fn wait_connected(&self, max: Duration) -> bool {
        let end = tokio::time::Instant::now() + max;
        loop {
            if self.is_connected() {
                return true;
            }
            if tokio::time::Instant::now() >= end {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Hand the extension's live sign-in checks to `sink`.
    pub fn on_signin(&self, sink: SigninSink) {
        self.lock().signin_sink = Some(sink);
    }

    /// Name the profile this bridge serves, for the log (#1255).
    pub fn set_profile(&self, profile: &str) {
        self.lock().profile = Some(profile.to_string());
    }

    /// Ask the extension to have Chrome check for an extension update now,
    /// and to reload itself into one that arrives before the next request
    /// (#1255). An extension older than that ignores it. Returns false if
    /// the request could not be sent.
    pub async fn request_update_check(&self) -> bool {
        self.send_bare(br#"{"type":"check_update"}"#).await
    }

    async fn send_bare(&self, frame: &[u8]) -> bool {
        let sender = {
            let inner = self.lock();
            match inner.conn.as_ref().filter(|c| c.hello) {
                Some(c) => c.tx.clone(),
                None => return false,
            }
        };
        sender.send(frame.to_vec()).await.is_ok()
    }

    /// Ask the extension to check the Google sign-in now (E48). Returns
    /// false if the request could not be sent.
    pub async fn request_signin_check(&self) -> bool {
        let sender = {
            let inner = self.lock();
            match inner.conn.as_ref().filter(|c| c.hello) {
                Some(c) => c.tx.clone(),
                None => return false,
            }
        };
        sender
            .send(br#"{"type":"check_signin"}"#.to_vec())
            .await
            .is_ok()
    }

    /// Tell the extension that a session ended (#1142), so it forgets the
    /// tabs the session owned. Returns false if the frame could not be sent
    /// (no browser is connected: its tab map went with it).
    pub async fn session_closed(&self, session_id: Uuid) -> bool {
        let sender = {
            let inner = self.lock();
            match inner.conn.as_ref().filter(|c| c.hello) {
                Some(c) => c.tx.clone(),
                None => return false,
            }
        };
        let frame = SessionClosedFrame {
            kind: "session_closed",
            session_id: session_id.to_string(),
        };
        match serde_json::to_vec(&frame) {
            Ok(payload) => sender.send(payload).await.is_ok(),
            Err(_) => false,
        }
    }

    /// Ask the extension to close the browser's windows (graceful
    /// shutdown). Returns false if the request could not be sent.
    pub async fn request_shutdown(&self) -> bool {
        let sender = {
            let inner = self.lock();
            match inner.conn.as_ref().filter(|c| c.hello) {
                Some(c) => c.tx.clone(),
                None => return false,
            }
        };
        sender
            .send(br#"{"type":"shutdown"}"#.to_vec())
            .await
            .is_ok()
    }

    /// Execute one action in the browser, waiting until `deadline`. If the
    /// extension is momentarily disconnected (for example right after an
    /// agent restart), wait up to 5 seconds for it to reconnect first.
    pub async fn execute(
        &self,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        self.execute_in(op_id, action, deadline, &[]).await
    }

    /// [`Self::execute`] in a session confined to `allowed_domains` (#508):
    /// the extension applies the list before the action and keeps it until
    /// the next one.
    pub async fn execute_in(
        &self,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        self.execute_for(None, op_id, action, deadline, allowed_domains)
            .await
    }

    /// [`Self::execute_in`] for an action of session `session_id` (#1142):
    /// the frame names the session, so the extension can tell which session
    /// owns the tab the action lands on.
    pub async fn execute_for(
        &self,
        session_id: Option<Uuid>,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        self.execute_raw(session_id, op_id, action, deadline, allowed_domains)
            .await
    }

    /// [`Self::execute_for`] with an action of the agent's own that is not
    /// a [`RemoteAction`]: a step the agent asks of the extension inside an
    /// action it runs itself (E57.15: `upload_set` and `upload_check`, with
    /// the staged paths no API caller can name).
    pub async fn execute_raw<A: Serialize + ?Sized>(
        &self,
        session_id: Option<Uuid>,
        op_id: Uuid,
        action: &A,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        let grace = (deadline - Utc::now())
            .to_std()
            .unwrap_or(Duration::ZERO)
            .min(Duration::from_secs(5));
        self.wait_connected(grace).await;
        let id = op_id.to_string();
        let downloads = self.lock().downloads;
        let frame = RequestFrame {
            kind: "request",
            id: id.clone(),
            action,
            deadline_ms: deadline.timestamp_millis(),
            allowed_domains,
            session_id: session_id.map(|s| s.to_string()),
            browser_mode: downloads.map(|d| d.mode),
            max_file_bytes: downloads.map(|d| d.max_file_bytes),
        };
        let payload = match serde_json::to_vec(&frame) {
            Ok(p) => p,
            Err(e) => return failure(format!("cannot encode action: {e}")),
        };
        let (tx, rx) = oneshot::channel();
        let sender = {
            let mut inner = self.lock();
            let Some(conn) = inner.conn.as_ref().filter(|c| c.hello) else {
                return failure("browser extension is not connected to this host");
            };
            let (cid, sender) = (conn.id, conn.tx.clone());
            inner.pending.insert(id.clone(), (cid, tx));
            sender
        };
        if sender.send(payload).await.is_err() {
            self.lock().pending.remove(&id);
            return failure("browser disconnected");
        }
        match tokio::time::timeout(reply_wait(deadline, Utc::now()), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => failure("browser disconnected before replying"),
            Err(_) => {
                self.lock().pending.remove(&id);
                failure("browser did not reply before the deadline (the page may be busy, or showing a dialog)")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    async fn fake_extension(socket: &Path) -> UnixStream {
        let mut s = UnixStream::connect(socket).await.unwrap();
        write_frame(&mut s, br#"{"type":"hello","version":"9.9"}"#, 1 << 20)
            .await
            .unwrap();
        s
    }

    async fn wait_connected(b: &BrowserBridge) {
        for _ in 0..100 {
            if b.is_connected() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("bridge never connected");
    }

    #[tokio::test]
    async fn not_connected_fails_fast() {
        let dir = tempfile::tempdir().unwrap();
        let b = BrowserBridge::bind(&dir.path().join("b.sock"))
            .await
            .unwrap();
        let r = b
            .execute(Uuid::new_v4(), &RemoteAction::Tabs, Utc::now())
            .await;
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("not connected"));
    }

    #[tokio::test]
    async fn request_response_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("sub/b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(sock.parent().unwrap())
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        assert_eq!(b.extension_version().as_deref(), Some("9.9"));

        let ext_task = tokio::spawn(async move {
            let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
            let req: Value = serde_json::from_slice(&f).unwrap();
            assert_eq!(req["type"], "request");
            assert_eq!(req["action"]["type"], "tabs");
            let resp =
                json!({"type": "response", "id": req["id"], "ok": true, "result": {"tabs": []}});
            write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                .await
                .unwrap();
            ext
        });
        let r = b
            .execute(
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
            )
            .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap(), json!({"tabs": []}));
        let _ext = ext_task.await.unwrap();
    }

    #[tokio::test]
    async fn allowed_domains_go_out_and_blocked_navigations_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        let ext_task = tokio::spawn(async move {
            let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
            let req: Value = serde_json::from_slice(&f).unwrap();
            assert_eq!(req["allowed_domains"], json!(["example.com"]));
            let resp = json!({"type": "response", "id": req["id"], "ok": false,
                "error": "navigation_blocked: evil.test is not in this session's allowed sites",
                "navigation_blocked": [{"host": "evil.test", "at": "2026-11-18T10:00:00Z"}]});
            write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                .await
                .unwrap();
            // An unconfined action still sends the (empty) list, to lift it.
            let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
            let req: Value = serde_json::from_slice(&f).unwrap();
            assert_eq!(req["allowed_domains"], json!([]));
            let resp = json!({"type": "response", "id": req["id"], "ok": true});
            write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                .await
                .unwrap();
            ext
        });
        let r = b
            .execute_in(
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
                &["example.com".to_string()],
            )
            .await;
        assert!(!r.ok);
        assert_eq!(r.navigation_blocked.len(), 1);
        assert_eq!(r.navigation_blocked[0].host, "evil.test");
        let r = b
            .execute(
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
            )
            .await;
        assert!(r.ok && r.navigation_blocked.is_empty());
        let _ext = ext_task.await.unwrap();
    }

    #[tokio::test]
    async fn disconnect_fails_pending_and_deadline_is_enforced() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();

        // Extension that never answers -> deadline.
        let ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        let r = b
            .execute(
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::milliseconds(200),
            )
            .await;
        assert!(r.error.unwrap().contains("deadline"));

        // Extension that disconnects mid-request.
        let b2 = b.clone();
        let pending = tokio::spawn(async move {
            b2.execute(
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(ext);
        let r = pending.await.unwrap();
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("disconnected"));
    }

    /// E57.8 (#1142): every action of a session names the session in its
    /// frame; an action the agent runs for itself names none; the end of a
    /// session is its own frame.
    #[tokio::test]
    async fn the_session_id_goes_out_on_every_request_frame() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        let (a, z) = (Uuid::new_v4(), Uuid::new_v4());
        let ext_task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..5 {
                let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
                let req: Value = serde_json::from_slice(&f).unwrap();
                if req["type"] == "request" {
                    let resp = json!({"type": "response", "id": req["id"], "ok": true});
                    write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                        .await
                        .unwrap();
                }
                seen.push(req);
            }
            (ext, seen)
        });
        let soon = || Utc::now() + chrono::Duration::seconds(5);
        let nav = RemoteAction::NewTab { url: None };
        for (session, action) in [
            (Some(a), &RemoteAction::Tabs),
            (Some(a), &nav),
            (Some(z), &RemoteAction::Tabs),
            (None, &RemoteAction::Tabs),
        ] {
            let r = b
                .execute_for(session, Uuid::new_v4(), action, soon(), &[])
                .await;
            assert!(r.ok, "{:?}", r.error);
        }
        assert!(b.session_closed(a).await);
        let (_ext, seen) = ext_task.await.unwrap();
        assert_eq!(seen[0]["session_id"], json!(a.to_string()));
        assert_eq!(seen[1]["session_id"], json!(a.to_string()));
        assert_eq!(seen[1]["action"]["type"], "new_tab");
        assert_eq!(seen[2]["session_id"], json!(z.to_string()));
        // No session: the field is absent, as before #1142.
        assert!(seen[3].get("session_id").is_none());
        assert_eq!(
            seen[4],
            json!({"type": "session_closed", "session_id": a.to_string()})
        );
    }

    /// An extension from before #1142 reads the frame it always read: the
    /// fields it knows are unchanged, and it answers as it always did.
    #[tokio::test]
    async fn an_older_extension_still_reads_the_frame_and_ignores_session_closed() {
        #[derive(Deserialize)]
        struct OldRequest {
            #[serde(rename = "type")]
            kind: String,
            id: String,
            action: Value,
            deadline_ms: i64,
            allowed_domains: Vec<String>,
        }
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        let ext_task = tokio::spawn(async move {
            loop {
                let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
                let any: Value = serde_json::from_slice(&f).unwrap();
                // What the old extension did with a type it does not know.
                if any["type"] != "request" {
                    continue;
                }
                let req: OldRequest = serde_json::from_slice(&f).unwrap();
                assert_eq!(req.kind, "request");
                assert_eq!(req.action["type"], "tabs");
                assert!(req.deadline_ms > 0 && req.allowed_domains.is_empty());
                let resp = json!({"type": "response", "id": req.id, "ok": true});
                write_frame(&mut ext, resp.to_string().as_bytes(), 1 << 20)
                    .await
                    .unwrap();
                return ext;
            }
        });
        let session = Uuid::new_v4();
        assert!(b.session_closed(session).await);
        let r = b
            .execute_for(
                Some(session),
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
                &[],
            )
            .await;
        assert!(r.ok, "{:?}", r.error);
        let _ext = ext_task.await.unwrap();
    }

    // #1144: the frame carries the download policy; `downloads_started`
    // comes back; an old extension's answer is the typed `unsupported`.
    #[tokio::test]
    async fn the_download_policy_goes_out_and_started_downloads_come_back() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        let server = tokio::spawn(async move {
            // 1: before the daemon set a policy, the frame names none.
            let req: serde_json::Value =
                serde_json::from_slice(&read_frame(&mut ext, 1 << 20).await.unwrap().unwrap())
                    .unwrap();
            assert!(req.get("browser_mode").is_none() && req.get("max_file_bytes").is_none());
            let resp = json!({"type": "response", "id": req["id"], "ok": true});
            write_frame(&mut ext, &serde_json::to_vec(&resp).unwrap(), 1 << 20)
                .await
                .unwrap();
            // 2: with a policy; the answer names a started download.
            let req: serde_json::Value =
                serde_json::from_slice(&read_frame(&mut ext, 1 << 20).await.unwrap().unwrap())
                    .unwrap();
            assert_eq!(req["browser_mode"], "unattended");
            assert_eq!(req["max_file_bytes"], json!(500u64 * 1024 * 1024));
            assert_eq!(req["action"], json!({"type": "downloads_poll", "since": 4}));
            let resp = json!({"type": "response", "id": req["id"], "ok": true,
                "result": {"downloads": [], "cursor": 4, "unattributed_total": 0},
                "downloads_started": [{"download_id": 9, "name": "report.csv", "total_bytes": 19}]});
            write_frame(&mut ext, &serde_json::to_vec(&resp).unwrap(), 1 << 20)
                .await
                .unwrap();
            // 3: an extension that does not know the action.
            let req: serde_json::Value =
                serde_json::from_slice(&read_frame(&mut ext, 1 << 20).await.unwrap().unwrap())
                    .unwrap();
            assert_eq!(req["action"]["type"], "download_url");
            let resp = json!({"type": "response", "id": req["id"], "ok": false,
                "error": "unsupported action download_url"});
            write_frame(&mut ext, &serde_json::to_vec(&resp).unwrap(), 1 << 20)
                .await
                .unwrap();
            ext
        });
        let deadline = || Utc::now() + chrono::Duration::seconds(5);
        let session = Uuid::new_v4();
        let r = b
            .execute_for(
                Some(session),
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                deadline(),
                &[],
            )
            .await;
        assert!(r.ok && r.downloads_started.is_empty());
        b.set_download_policy(DownloadPolicy::new(BrowserMode::Unattended));
        let r = b
            .execute_for(
                Some(session),
                Uuid::new_v4(),
                &RemoteAction::DownloadsPoll { since: Some(4) },
                deadline(),
                &[],
            )
            .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.downloads_started.len(), 1);
        assert_eq!(r.downloads_started[0].download_id, 9);
        assert_eq!(r.downloads_started[0].name, "report.csv");
        let poll: hexactra_core::downloads::DownloadsPollResult =
            serde_json::from_value(r.result.unwrap()).unwrap();
        assert_eq!(poll.cursor, 4);
        let r = b
            .execute_for(
                Some(session),
                Uuid::new_v4(),
                &RemoteAction::DownloadUrl {
                    url: "https://example.com/a.pdf".into(),
                },
                deadline(),
                &[],
            )
            .await;
        assert!(!r.ok);
        let e = r.error.unwrap();
        assert!(
            e.starts_with(&format!("{}: ", hexactra_core::remote::UNSUPPORTED)),
            "{e}"
        );
        assert!(e.contains("unsupported action download_url"), "{e}");
        drop(server.await.unwrap());
    }

    #[tokio::test]
    async fn session_closed_without_a_browser_is_not_sent() {
        let dir = tempfile::tempdir().unwrap();
        let b = BrowserBridge::bind(&dir.path().join("b.sock"))
            .await
            .unwrap();
        assert!(!b.session_closed(Uuid::new_v4()).await);
    }

    #[test]
    fn reply_wait_leaves_time_to_report() {
        let now = Utc::now();
        // 45 s: the browser has 43 s, the agent 2 s to report.
        assert_eq!(
            reply_wait(now + chrono::Duration::seconds(45), now),
            Duration::from_secs(43)
        );
        // Short deadlines keep four fifths.
        assert_eq!(
            reply_wait(now + chrono::Duration::seconds(5), now),
            Duration::from_secs(4)
        );
        // Past the deadline: a token wait, never a panic.
        assert_eq!(
            reply_wait(now - chrono::Duration::seconds(1), now),
            Duration::from_millis(100)
        );
    }

    #[tokio::test]
    async fn signin_checks_are_requested_and_reach_the_sink() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let b = BrowserBridge::bind(&sock).await.unwrap();
        assert!(!b.request_signin_check().await, "nobody connected yet");
        let (tx, mut rx) = mpsc::unbounded_channel();
        b.on_signin(Arc::new(move |c| {
            let _ = tx.send(c);
        }));
        let mut ext = fake_extension(&sock).await;
        wait_connected(&b).await;
        assert!(b.request_signin_check().await);
        let f = read_frame(&mut ext, 1 << 20).await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&f).unwrap(),
            json!({"type": "check_signin"})
        );
        let status = json!({"type": "profile_status", "signin": "signed_in",
            "accounts": [{"provider": "google", "email": "a@example.com", "state": "signed_in"}]});
        write_frame(&mut ext, status.to_string().as_bytes(), 1 << 20)
            .await
            .unwrap();
        let c = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(c.signin, hexactra_core::remote::SigninState::SignedIn);
        assert_eq!(c.accounts[0].email, "a@example.com");
    }

    #[tokio::test]
    async fn second_agent_refuses_live_socket() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("b.sock");
        let _b = BrowserBridge::bind(&sock).await.unwrap();
        assert!(BrowserBridge::bind(&sock).await.is_err());
    }
}
