//! The `download_pull` action on the node (E57.11, #1145), against the real
//! control plane over HTTP (its transfer store), a fake browser extension
//! on the bridge socket that keeps a download registry per session, and a
//! fabric wrapper that can be throttled or broken.
//!
//! Real Chrome is covered by `tests/e2e/remote-control.e2e.mjs`; the
//! profile's `busy` lock by `pool::tests`; flat memory on 500 MiB by
//! `tests/download_pull_large.rs`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use chrono::Utc;
use hexactra_agent::browser_bridge::BrowserBridge;
use hexactra_agent::download_pull::{
    self, BridgeBrowser, HostFabric, PullCtx, PullFabric, PullRequest, PullTracker,
};
use hexactra_agent::files::{FileRoots, FilesConfig, NodeFiles};
use hexactra_client::{ClientError, ControlClient, HostClient, HostPollStatus};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::bridge::{read_frame, write_frame};
use hexactra_core::downloads::{pull_codes as codes, DownloadPullResult};
use hexactra_core::remote::{
    CreateSessionRequest, HostWork, OperationResult, OperationState, RegisterHostRequest,
    RemoteAction, HOST_CAP_DOWNLOAD_PULL, HOST_CAP_UPLOAD_FILE,
};
use hexactra_core::transfer::{TransferState, TransferView, TRANSFER_PART_SIZE};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::UnixStream;
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
const SHORT: Duration = Duration::from_millis(20);
const PART: usize = TRANSFER_PART_SIZE as usize;

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Bytes that differ from part to part.
fn pattern(len: usize) -> Vec<u8> {
    (0..len)
        .map(|i| (i % 251) as u8 ^ (i / PART) as u8)
        .collect()
}

/// The fake extension's registry: each session's downloads, as
/// `downloads_poll` reports them.
type Registry = Arc<Mutex<HashMap<String, Vec<Value>>>>;

/// The transfer store, with faults a test switches on.
struct TestFabric {
    inner: HostFabric,
    /// Part numbers that fail (503) while set.
    broken_parts: Mutex<Vec<u32>>,
    /// Every `put_part` call, by part number (failed ones too).
    puts: Mutex<Vec<u32>>,
    creates: AtomicU32,
    aborts: AtomicU32,
    /// `complete` answers a transport-like failure once, after the store
    /// did complete (a lost answer).
    lose_complete_answer: AtomicBool,
    /// Parts wait here while set (a slow line).
    hold: tokio::sync::Semaphore,
    held: AtomicBool,
    /// Run once, when part 0 is sent.
    on_first_part: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

fn unavailable() -> ClientError {
    ClientError::Api {
        status: 503,
        code: "unavailable".into(),
        message: "test".into(),
    }
}

#[async_trait::async_trait]
impl PullFabric for TestFabric {
    async fn create(&self, session: Uuid, size: u64) -> Result<TransferView, ClientError> {
        self.creates.fetch_add(1, Ordering::SeqCst);
        self.inner.create(session, size).await
    }

    async fn state(&self, transfer: Uuid) -> Result<TransferView, ClientError> {
        self.inner.state(transfer).await
    }

    async fn put_part(&self, transfer: Uuid, n: u32, bytes: Bytes) -> Result<(), ClientError> {
        self.puts.lock().unwrap().push(n);
        if n == 0 {
            if let Some(f) = self.on_first_part.lock().unwrap().take() {
                f();
            }
        }
        if self.held.load(Ordering::SeqCst) {
            let _slow = self.hold.acquire().await.unwrap();
        }
        if self.broken_parts.lock().unwrap().contains(&n) {
            return Err(unavailable());
        }
        self.inner.put_part(transfer, n, bytes).await
    }

    async fn complete(&self, transfer: Uuid, sha256: String) -> Result<TransferView, ClientError> {
        let done = self.inner.complete(transfer, sha256).await?;
        if self.lose_complete_answer.swap(false, Ordering::SeqCst) {
            return Err(unavailable());
        }
        Ok(done)
    }

    async fn abort(&self, transfer: Uuid) -> Result<(), ClientError> {
        self.aborts.fetch_add(1, Ordering::SeqCst);
        self.inner.abort(transfer).await
    }
}

struct Node {
    url: String,
    host: HostClient,
    client: ControlClient,
    host_id: Uuid,
    session: Uuid,
    other_session: Uuid,
    bridge: BrowserBridge,
    files: Arc<NodeFiles>,
    roots: FileRoots,
    fabric: Arc<TestFabric>,
    tracker: Arc<PullTracker>,
    registry: Registry,
    /// Every request the extension received.
    frames: Arc<Mutex<Vec<Value>>>,
    max_file_bytes: u64,
    _dir: tempfile::TempDir,
}

fn status() -> HostPollStatus {
    HostPollStatus {
        browser_connected: true,
        on_demand: true,
        profiles: Some((vec!["default".into()], vec!["default".into()])),
        accepts_commands: true,
        session_events: true,
    }
}

async fn start_control() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(runtime::serve(
        listener,
        ApiState::new(RuntimeStore::new(), OPERATOR),
        std::future::pending(),
    ));
    url
}

async fn new_session(client: &ControlClient, host_id: Uuid) -> Uuid {
    client
        .create_session(&CreateSessionRequest {
            host_id: Some(host_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .id
}

/// A node: the control plane, a registered host with two sessions, the
/// agent's files and bridge, and a fake extension with a download registry.
async fn node() -> Node {
    let url = start_control().await;
    let host = HostClient::new(&url, OPERATOR)
        .unwrap()
        .with_caps(&[HOST_CAP_UPLOAD_FILE, HOST_CAP_DOWNLOAD_PULL]);
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let host_id = host
        .register(&RegisterHostRequest {
            name: "node".into(),
            version: "0".into(),
            host_id: None,
            viewer_url: None,
            mode: None,
            desktop: false,
            bluetooth: None,
        })
        .await
        .unwrap()
        .host_id;
    assert_eq!(host.poll(host_id, &status(), SHORT).await.unwrap(), None);
    let session = new_session(&client, host_id).await;
    let other_session = new_session(&client, host_id).await;

    let dir = tempfile::tempdir().unwrap();
    let profiles = dir.path().join("profiles");
    let files = Arc::new(NodeFiles::per_profile(
        &profiles,
        FilesConfig {
            files_keep_hours: 24,
            files_min_free_bytes: 0,
        },
    ));
    let roots = files.roots("default").unwrap();
    std::fs::create_dir_all(roots.download_root()).unwrap();

    let sock = dir.path().join("run/bridge.sock");
    let bridge = BrowserBridge::bind(&sock).await.unwrap();
    let ext = UnixStream::connect(&sock).await.unwrap();
    let (mut rd, mut wr) = ext.into_split();
    write_frame(&mut wr, br#"{"type":"hello","version":"9.9"}"#, 1 << 20)
        .await
        .unwrap();
    assert!(bridge.wait_connected(Duration::from_secs(5)).await);
    let frames: Arc<Mutex<Vec<Value>>> = Default::default();
    let registry: Registry = Default::default();
    {
        let (frames, registry) = (frames.clone(), registry.clone());
        tokio::spawn(async move {
            while let Ok(Some(f)) = read_frame(&mut rd, 1 << 20).await {
                let req: Value = serde_json::from_slice(&f).unwrap();
                if req["type"] != "request" {
                    continue;
                }
                frames.lock().unwrap().push(req.clone());
                let session = req["session_id"].as_str().unwrap_or("").to_string();
                let mut resp = {
                    let mut reg = registry.lock().unwrap();
                    let mine = reg.entry(session).or_default();
                    match req["action"]["type"].as_str() {
                        Some("downloads_poll") => json!({
                            "ok": true,
                            "result": { "downloads": mine.clone(), "cursor": 9, "unattributed_total": 2 },
                        }),
                        Some("download_release") => {
                            let id = req["action"]["download_id"].clone();
                            let before = mine.len();
                            mine.retain(|d| d["download_id"] != id);
                            if mine.len() < before {
                                json!({ "ok": true, "result": { "download_id": id, "released": true, "file_removed": false } })
                            } else {
                                json!({ "ok": false, "error": "DOWNLOAD_NOT_FOUND: this session has no such download" })
                            }
                        }
                        _ => json!({ "ok": true, "result": {} }),
                    }
                };
                resp["type"] = json!("response");
                resp["id"] = req["id"].clone();
                let _ = write_frame(&mut wr, resp.to_string().as_bytes(), 1 << 20).await;
            }
        });
    }
    let fabric = Arc::new(TestFabric {
        inner: HostFabric {
            client: host.clone(),
            host_id,
        },
        broken_parts: Mutex::new(Vec::new()),
        puts: Mutex::new(Vec::new()),
        creates: AtomicU32::new(0),
        aborts: AtomicU32::new(0),
        lose_complete_answer: AtomicBool::new(false),
        hold: tokio::sync::Semaphore::new(0),
        held: AtomicBool::new(false),
        on_first_part: Mutex::new(None),
    });
    Node {
        url,
        host,
        client,
        host_id,
        session,
        other_session,
        bridge,
        files,
        roots,
        fabric,
        tracker: PullTracker::new(),
        registry,
        frames,
        max_file_bytes: hexactra_core::transfer::TRANSFER_FILE_MAX_BYTES,
        _dir: dir,
    }
}

impl Node {
    fn ctx(&self) -> PullCtx {
        PullCtx {
            fabric: self.fabric.clone(),
            tracker: self.tracker.clone(),
            max_file_bytes: self.max_file_bytes,
        }
    }

    /// Where Chrome routes a download of `session`.
    fn path_of(&self, session: Uuid, id: u64, name: &str) -> PathBuf {
        self.roots.download_dir(session, id).join(name)
    }

    /// Write a finished download's file, as Chrome does.
    fn write_file(&self, session: Uuid, id: u64, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.path_of(session, id, name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    /// Put a download into the fake extension's registry.
    fn report(&self, session: Uuid, download: Value) {
        self.registry
            .lock()
            .unwrap()
            .entry(session.to_string())
            .or_default()
            .push(download);
    }

    /// A finished download of `session`: the file on disk and the
    /// extension's entry for it.
    fn finished(&self, session: Uuid, id: u64, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.write_file(session, id, name, bytes);
        self.report(
            session,
            json!({
                "download_id": id, "state": "complete", "rule": "request_tab", "name": name,
                "mime": "text/csv", "bytes_received": bytes.len(), "total_bytes": bytes.len(),
                "started_at": "2026-11-29T10:00:00.000Z", "path": path, "origin_domain": "files.example.com",
                "changed": 3,
            }),
        );
        path
    }

    async fn pull_as(&self, session: Uuid, id: u64) -> OperationResult {
        let browser = BridgeBrowser {
            bridge: &self.bridge,
            session,
            allowed_domains: &[],
        };
        let req = PullRequest {
            profile: "default",
            session,
            op_id: Uuid::new_v4(),
            download_id: id,
            deadline: Utc::now() + chrono::Duration::seconds(60),
        };
        download_pull::run(&self.ctx(), &browser, &self.files, &req).await
    }

    async fn pull(&self, id: u64) -> OperationResult {
        self.pull_as(self.session, id).await
    }

    /// The bytes of a complete `up` transfer, as the console reads them.
    async fn content(&self, transfer: Uuid) -> Vec<u8> {
        let mut resp = self
            .client
            .transfer_content(transfer, None, 0)
            .await
            .unwrap();
        let mut out = Vec::new();
        while let Some(chunk) = resp.chunk().await.unwrap() {
            out.extend_from_slice(&chunk);
        }
        out
    }

    fn kinds(&self) -> Vec<String> {
        self.frames
            .lock()
            .unwrap()
            .iter()
            .map(|f| f["action"]["type"].as_str().unwrap_or("").to_string())
            .collect()
    }

    fn registered(&self, session: Uuid) -> usize {
        self.registry
            .lock()
            .unwrap()
            .get(&session.to_string())
            .map_or(0, Vec::len)
    }
}

fn result_of(r: &OperationResult) -> DownloadPullResult {
    assert!(r.ok, "{:?}", r.error);
    serde_json::from_value(r.result.clone().unwrap()).unwrap()
}

/// The code a failed pull reports, and that nothing else is in its text.
fn code_of(r: &OperationResult) -> String {
    assert!(!r.ok, "{:?}", r.result);
    assert!(r.result.is_none());
    let text = r.error.clone().unwrap();
    assert!(!text.contains('/'), "an error never holds a path: {text}");
    text.split(':').next().unwrap().to_string()
}

#[tokio::test]
async fn a_finished_download_leaves_the_node_as_a_transfer() {
    let n = node().await;
    let bytes = b"id,amount\n1,20.00\n2,7.50\n";
    let path = n.finished(n.session, 7, "report.csv", bytes);

    let r = n.pull(7).await;
    let got = result_of(&r);
    assert_eq!(got.size, bytes.len() as u64);
    assert_eq!(got.sha256, sha(bytes));
    assert_eq!(got.name, "report.csv");
    assert_eq!(got.mime_hint, "text/csv");
    assert_eq!(got.origin_domain.as_deref(), Some("files.example.com"));

    // The result is a handle and metadata: no bytes, no node path.
    let json = r.result.clone().unwrap();
    let mut keys: Vec<&str> = json
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "mime_hint",
            "name",
            "origin_domain",
            "sha256",
            "size",
            "transfer_id"
        ]
    );
    let text = json.to_string();
    assert!(!text.contains("Hexactra"), "{text}");
    assert!(
        !text.contains(n.roots.download_root().to_str().unwrap()),
        "{text}"
    );

    // The transfer is complete, the session's, and holds the file.
    let view = n.client.transfer(got.transfer_id, None).await.unwrap();
    assert_eq!(view.state, TransferState::Complete);
    assert_eq!(view.session_id, n.session);
    assert_eq!(view.sha256.as_deref(), Some(got.sha256.as_str()));
    assert_eq!(n.content(got.transfer_id).await, bytes);

    // The node let go: the file and its directory are gone, the extension
    // was told to forget the download, and nothing is remembered.
    assert!(!path.exists());
    assert!(!n.roots.download_dir(n.session, 7).exists());
    assert_eq!(n.kinds(), ["downloads_poll", "download_release"]);
    for f in n.frames.lock().unwrap().iter() {
        assert_eq!(f["session_id"], json!(n.session.to_string()));
    }
    assert_eq!(n.registered(n.session), 0);
    assert_eq!(n.tracker.open_transfers(), 0);
    assert_eq!(n.tracker.bytes_total(), bytes.len() as u64);
    assert_eq!(n.tracker.unattributed_total(), 2);

    // A second pull of the same download finds nothing.
    assert_eq!(code_of(&n.pull(7).await), codes::DOWNLOAD_NOT_FOUND);
    assert_eq!(n.tracker.failures_total(codes::DOWNLOAD_NOT_FOUND), 1);
}

#[tokio::test]
async fn a_file_of_several_parts_and_an_empty_file_arrive_whole() {
    let n = node().await;
    let big = pattern(2 * PART + 12_345);
    n.finished(n.session, 1, "big.bin", &big);
    let got = result_of(&n.pull(1).await);
    assert_eq!(got.size, big.len() as u64);
    assert_eq!(got.sha256, sha(&big));
    assert_eq!(*n.fabric.puts.lock().unwrap(), [0, 1, 2]);
    assert_eq!(sha(&n.content(got.transfer_id).await), sha(&big));

    // An empty file has no part; its transfer still completes.
    let path = n.finished(n.session, 2, "empty.txt", b"");
    let got = result_of(&n.pull(2).await);
    assert_eq!(got.size, 0);
    assert_eq!(got.sha256, sha(b""));
    assert!(!path.exists());
}

#[tokio::test]
async fn a_download_that_is_not_there_or_not_finished_is_typed() {
    let n = node().await;
    // Unknown to the extension.
    assert_eq!(code_of(&n.pull(41).await), codes::DOWNLOAD_NOT_FOUND);

    // Still arriving, cancelled, interrupted: not complete.
    for (id, state) in [(1, "in_progress"), (2, "cancelled"), (3, "too_large")] {
        n.report(
            n.session,
            json!({ "download_id": id, "state": state, "rule": "request_tab", "name": "a.bin" }),
        );
        let r = n.pull(id).await;
        assert_eq!(code_of(&r), codes::DOWNLOAD_NOT_COMPLETE);
        assert!(r.error.unwrap().ends_with(&format!("(state: {state})")));
    }
    n.report(
        n.session,
        json!({ "download_id": 4, "state": "interrupted", "reason": "network", "rule": "request_tab" }),
    );
    assert_eq!(code_of(&n.pull(4).await), codes::DOWNLOAD_NOT_COMPLETE);

    // The node's disk refused it.
    n.report(
        n.session,
        json!({ "download_id": 5, "state": "interrupted", "reason": "disk", "rule": "request_tab", "error": "FILE_NO_SPACE" }),
    );
    assert_eq!(code_of(&n.pull(5).await), codes::NODE_DISK_FULL);

    // Complete for the extension, but the file is gone from the node.
    let path = n.finished(n.session, 6, "gone.csv", b"abc");
    std::fs::remove_file(&path).unwrap();
    assert_eq!(code_of(&n.pull(6).await), codes::DOWNLOAD_NOT_FOUND);

    // None of these opened a transfer or released anything.
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 0);
    assert!(!n.kinds().contains(&"download_release".to_string()));
    assert_eq!(n.tracker.failures_total(codes::DOWNLOAD_NOT_COMPLETE), 4);
    assert_eq!(n.tracker.failures_total(codes::NODE_DISK_FULL), 1);
}

/// A hostile extension names a file outside the session's directory.
#[tokio::test]
async fn a_path_outside_the_sessions_download_directory_is_refused_unread() {
    let n = node().await;
    let outside = n._dir.path().join("secret.txt");
    std::fs::write(&outside, b"the owner's own file").unwrap();
    // A real download of the other session, and a link to the outside file
    // planted inside this session's directory.
    let theirs = n.write_file(n.other_session, 3, "theirs.csv", b"theirs");
    let link = n.path_of(n.session, 20, "link.txt");
    std::fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    let shallow = n.roots.session_downloads(n.session).join("shallow.txt");
    std::fs::write(&shallow, b"x").unwrap();
    let deep = n.roots.download_dir(n.session, 21).join("sub/deep.txt");
    std::fs::create_dir_all(deep.parent().unwrap()).unwrap();
    std::fs::write(&deep, b"x").unwrap();
    let root = n.roots.download_root();

    let hostile: Vec<(u64, String)> = vec![
        (10, "/etc/passwd".into()),
        (11, outside.to_str().unwrap().into()),
        (12, format!("{}/../../../secret.txt", root.display())),
        (13, theirs.to_str().unwrap().into()),
        (14, link.to_str().unwrap().into()),
        (15, shallow.to_str().unwrap().into()),
        (16, deep.to_str().unwrap().into()),
        (
            17,
            n.roots.download_dir(n.session, 20).to_str().unwrap().into(),
        ),
        (18, "".into()),
    ];
    for (id, path) in &hostile {
        n.report(
            n.session,
            json!({ "download_id": id, "state": "complete", "rule": "request_tab", "name": "x", "path": path }),
        );
    }
    // And one with no path at all.
    n.report(
        n.session,
        json!({ "download_id": 19, "state": "complete", "rule": "request_tab", "name": "x" }),
    );
    for id in (10..=19).collect::<Vec<u64>>() {
        let r = n.pull(id).await;
        assert_eq!(code_of(&r), codes::PATH_REFUSED, "download {id}");
    }
    // Nothing was read: no transfer was opened, no byte sent, nothing
    // deleted, nothing released.
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 0);
    assert!(n.fabric.puts.lock().unwrap().is_empty());
    assert_eq!(std::fs::read(&outside).unwrap(), b"the owner's own file");
    assert!(theirs.exists() && shallow.exists() && deep.exists());
    assert!(!n.kinds().contains(&"download_release".to_string()));
    assert_eq!(n.tracker.failures_total(codes::PATH_REFUSED), 10);
}

#[tokio::test]
async fn a_session_cannot_pull_another_sessions_download() {
    let n = node().await;
    let bytes = b"only for the first session";
    let path = n.finished(n.session, 7, "mine.csv", bytes);

    // The extension answers each session from its own registry: the other
    // session has no download 7.
    assert_eq!(
        code_of(&n.pull_as(n.other_session, 7).await),
        codes::DOWNLOAD_NOT_FOUND
    );
    // And when an extension wrongly hands it the first session's file, the
    // node refuses the path.
    n.report(
        n.other_session,
        json!({ "download_id": 7, "state": "complete", "rule": "request_tab", "name": "mine.csv", "path": path }),
    );
    assert_eq!(
        code_of(&n.pull_as(n.other_session, 7).await),
        codes::PATH_REFUSED
    );
    assert!(path.exists());
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 0);

    // Its owner still gets it.
    assert_eq!(result_of(&n.pull(7).await).sha256, sha(bytes));
}

#[tokio::test]
async fn a_file_over_the_cap_or_of_another_size_is_refused() {
    let mut n = node().await;
    n.max_file_bytes = 10;
    let path = n.finished(n.session, 1, "big.bin", b"eleven byte");
    assert_eq!(code_of(&n.pull(1).await), codes::FILE_TOO_LARGE);
    assert!(path.exists(), "a failed pull keeps the file");

    // The extension reported another size than the file has.
    n.max_file_bytes = 1 << 20;
    let path = n.write_file(n.session, 2, "short.bin", b"12345");
    n.report(
        n.session,
        json!({ "download_id": 2, "state": "complete", "rule": "request_tab", "name": "short.bin",
                "bytes_received": 9, "total_bytes": 9, "path": path }),
    );
    assert_eq!(code_of(&n.pull(2).await), codes::FILE_CHANGED);
    assert!(path.exists());
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 0);
    assert!(!n.kinds().contains(&"download_release".to_string()));
}

#[tokio::test]
async fn a_file_that_changes_while_it_is_read_is_not_sent() {
    let n = node().await;
    let bytes = pattern(PART + 100);
    let path = n.finished(n.session, 1, "growing.bin", &bytes);
    {
        // Something appends to the file while its first part is on the way.
        let path = path.clone();
        *n.fabric.on_first_part.lock().unwrap() = Some(Box::new(move || {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(path).unwrap();
            f.write_all(b"more").unwrap();
        }));
    }
    assert_eq!(code_of(&n.pull(1).await), codes::FILE_CHANGED);
    // The file stays, the half-sent transfer is aborted and forgotten.
    assert!(path.exists());
    assert_eq!(n.fabric.aborts.load(Ordering::SeqCst), 1);
    assert_eq!(n.tracker.open_transfers(), 0);
    assert_eq!(n.registered(n.session), 1);

    // Shrinking is seen too.
    let path = n.finished(n.session, 2, "shrinking.bin", &bytes);
    {
        let path = path.clone();
        *n.fabric.on_first_part.lock().unwrap() = Some(Box::new(move || {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(PART as u64 + 10)
                .unwrap();
        }));
    }
    assert_eq!(code_of(&n.pull(2).await), codes::FILE_CHANGED);
    assert!(path.exists());
}

#[tokio::test]
async fn a_broken_transfer_keeps_the_file_and_the_next_pull_resumes() {
    let n = node().await;
    let bytes = pattern(2 * PART + 777);
    let path = n.finished(n.session, 7, "report.bin", &bytes);

    // The line breaks on the second part, however often it is sent.
    n.fabric.broken_parts.lock().unwrap().push(1);
    let r = n.pull(7).await;
    assert_eq!(code_of(&r), codes::TRANSFER_FAILED);
    assert!(r.error.unwrap().contains("again to resume"));
    assert_eq!(*n.fabric.puts.lock().unwrap(), [0, 1, 1, 1]);
    // The file is still there, the extension still knows the download, and
    // the open transfer is remembered.
    assert!(path.exists());
    assert_eq!(n.registered(n.session), 1);
    assert!(!n.kinds().contains(&"download_release".to_string()));
    assert_eq!(n.tracker.open_transfers(), 1);
    assert_eq!(n.tracker.failures_total(codes::TRANSFER_FAILED), 1);
    assert_eq!(n.tracker.bytes_total(), 0);

    // The line is back: the same action sends only what is missing, into
    // the same transfer.
    n.fabric.broken_parts.lock().unwrap().clear();
    n.fabric.puts.lock().unwrap().clear();
    let got = result_of(&n.pull(7).await);
    assert_eq!(*n.fabric.puts.lock().unwrap(), [1, 2]);
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 1);
    assert_eq!(got.sha256, sha(&bytes));
    assert_eq!(sha(&n.content(got.transfer_id).await), sha(&bytes));
    assert!(!path.exists());
    assert_eq!(n.registered(n.session), 0);
    assert_eq!(n.tracker.open_transfers(), 0);
}

#[tokio::test]
async fn a_transfer_the_store_gave_up_is_started_again() {
    let n = node().await;
    let bytes = pattern(PART + 5);
    let path = n.finished(n.session, 7, "report.bin", &bytes);
    n.fabric.broken_parts.lock().unwrap().push(1);
    assert_eq!(code_of(&n.pull(7).await), codes::TRANSFER_FAILED);
    assert_eq!(n.tracker.open_transfers(), 1);

    // The store gives the transfer up meanwhile (its TTL, or its budget).
    let first = n.pull_transfer_id();
    n.fabric.inner.abort(first).await.unwrap();
    n.fabric.broken_parts.lock().unwrap().clear();
    n.fabric.puts.lock().unwrap().clear();
    let got = result_of(&n.pull(7).await);
    assert_ne!(got.transfer_id, first);
    assert_eq!(*n.fabric.puts.lock().unwrap(), [0, 1]);
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 2);
    assert_eq!(sha(&n.content(got.transfer_id).await), sha(&bytes));
    assert!(!path.exists());
}

#[tokio::test]
async fn a_lost_answer_to_complete_is_not_sent_twice() {
    let n = node().await;
    let bytes = pattern(1000);
    let path = n.finished(n.session, 7, "report.bin", &bytes);
    n.fabric.lose_complete_answer.store(true, Ordering::SeqCst);
    assert_eq!(code_of(&n.pull(7).await), codes::TRANSFER_FAILED);
    assert!(path.exists());

    // The store did complete it: the next pull finds that, checks the
    // file is still the one it sent, and finishes without sending a byte.
    n.fabric.puts.lock().unwrap().clear();
    let got = result_of(&n.pull(7).await);
    assert!(n.fabric.puts.lock().unwrap().is_empty());
    assert_eq!(n.fabric.creates.load(Ordering::SeqCst), 1);
    assert_eq!(n.content(got.transfer_id).await, bytes);
    assert!(!path.exists());
}

/// A slow pull does not hold up the bridge: the session's other actions,
/// and another session's, are answered meanwhile (attach mode; the
/// profile's `busy` lock of launch mode is covered in `pool::tests`).
#[tokio::test]
async fn other_actions_are_answered_during_a_slow_pull() {
    let n = Arc::new(node().await);
    let bytes = pattern(PART + 9);
    let path = n.finished(n.session, 7, "slow.bin", &bytes);
    n.fabric.held.store(true, Ordering::SeqCst);
    let pulling = {
        let n = n.clone();
        tokio::spawn(async move { n.pull(7).await })
    };
    // Wait until the first part is on the (stalled) line.
    for _ in 0..500 {
        if !n.fabric.puts.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(*n.fabric.puts.lock().unwrap(), [0]);
    for session in [n.session, n.other_session] {
        let r = tokio::time::timeout(
            Duration::from_secs(5),
            n.bridge.execute_for(
                Some(session),
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(5),
                &[],
            ),
        )
        .await
        .expect("an action waited for the pull");
        assert!(r.ok, "{:?}", r.error);
    }
    assert!(!pulling.is_finished());
    assert!(
        path.exists(),
        "the file stays until the transfer is complete"
    );
    // The line recovers.
    n.fabric.held.store(false, Ordering::SeqCst);
    n.fabric.hold.add_permits(8);
    let got = result_of(&pulling.await.unwrap());
    assert_eq!(got.sha256, sha(&bytes));
    assert!(!path.exists());
}

#[tokio::test]
async fn a_sessions_end_aborts_the_transfers_its_pulls_left_open() {
    let n = node().await;
    let bytes = pattern(PART + 1);
    let path = n.finished(n.session, 7, "a.bin", &bytes);
    let kept = n.finished(n.other_session, 8, "b.bin", &bytes);
    n.fabric.broken_parts.lock().unwrap().push(1);
    assert_eq!(code_of(&n.pull(7).await), codes::TRANSFER_FAILED);
    assert_eq!(
        code_of(&n.pull_as(n.other_session, 8).await),
        codes::TRANSFER_FAILED
    );
    assert_eq!(n.tracker.open_transfers(), 2);
    let mine = n.pull_transfer_id();

    // The first session ends: its open transfer is aborted, the other
    // session's is not.
    let aborted = download_pull::end_session(&n.tracker, n.fabric.as_ref(), n.session).await;
    assert_eq!(aborted, 1);
    assert_eq!(n.tracker.open_transfers(), 1);
    let view = n.client.transfer(mine, None).await;
    assert!(
        matches!(&view, Ok(v) if v.state == TransferState::Aborted)
            || matches!(&view, Err(e) if e.status() == Some(404)),
        "{view:?}"
    );
    // Ending it again finds nothing.
    assert_eq!(
        download_pull::end_session(&n.tracker, n.fabric.as_ref(), n.session).await,
        0
    );
    // The other session resumes as if nothing happened.
    n.fabric.broken_parts.lock().unwrap().clear();
    let got = result_of(&n.pull_as(n.other_session, 8).await);
    assert_eq!(got.sha256, sha(&bytes));
    assert!(!kept.exists());
    // (The first session's file is #1143's to delete at session end.)
    assert!(path.exists());
}

#[tokio::test]
async fn an_extension_older_than_the_action_is_unsupported() {
    let n = node().await;
    // An extension that knows no download action answers every frame of
    // another session with "unsupported action": model it by a session
    // the registry answers nothing for, through a second bridge.
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("old.sock");
    let bridge = BrowserBridge::bind(&sock).await.unwrap();
    let ext = UnixStream::connect(&sock).await.unwrap();
    let (mut rd, mut wr) = ext.into_split();
    write_frame(&mut wr, br#"{"type":"hello","version":"0.1"}"#, 1 << 20)
        .await
        .unwrap();
    assert!(bridge.wait_connected(Duration::from_secs(5)).await);
    tokio::spawn(async move {
        while let Ok(Some(f)) = read_frame(&mut rd, 1 << 20).await {
            let req: Value = serde_json::from_slice(&f).unwrap();
            let resp = json!({ "type": "response", "id": req["id"], "ok": false,
                "error": format!("unsupported action {}", req["action"]["type"].as_str().unwrap()) });
            let _ = write_frame(&mut wr, resp.to_string().as_bytes(), 1 << 20).await;
        }
    });
    let browser = BridgeBrowser {
        bridge: &bridge,
        session: n.session,
        allowed_domains: &[],
    };
    let req = PullRequest {
        profile: "default",
        session: n.session,
        op_id: Uuid::new_v4(),
        download_id: 7,
        deadline: Utc::now() + chrono::Duration::seconds(10),
    };
    let r = download_pull::run(&n.ctx(), &browser, &n.files, &req).await;
    let text = r.error.unwrap();
    assert!(text.starts_with("unsupported: "), "{text}");
    assert!(text.contains("hexactra agent update"), "{text}");
}

/// Through the control plane: the action is queued for a host that named
/// the capability and refused at once for one that did not.
#[tokio::test]
async fn the_control_plane_hands_the_action_only_to_a_capable_host() {
    let n = node().await;
    let action = RemoteAction::DownloadPull { download_id: 7 };
    let acting = {
        let (client, session, action) = (n.client.clone(), n.session, action.clone());
        tokio::spawn(async move {
            client
                .act(session, action, Some(Duration::from_secs(30)))
                .await
                .unwrap()
        })
    };
    let work = n
        .host
        .poll(n.host_id, &status(), Duration::from_secs(5))
        .await
        .unwrap();
    let Some(HostWork::Operation(dispatched)) = work else {
        panic!("no operation: {work:?}");
    };
    assert_eq!(dispatched.action, action);
    assert_eq!(dispatched.action.download_pull_id(), Some(7));
    // The node runs it and reports what the pull answered.
    let browser = BridgeBrowser {
        bridge: &n.bridge,
        session: dispatched.session_id,
        allowed_domains: &dispatched.allowed_domains,
    };
    let bytes = b"through the whole fabric";
    n.finished(n.session, 7, "report.csv", bytes);
    let req = PullRequest {
        profile: &dispatched.profile,
        session: dispatched.session_id,
        op_id: dispatched.id,
        download_id: 7,
        deadline: dispatched.deadline,
    };
    let result = download_pull::run(&n.ctx(), &browser, &n.files, &req).await;
    n.host
        .report(n.host_id, dispatched.id, &result)
        .await
        .unwrap();
    let op = acting.await.unwrap();
    assert_eq!(op.state, OperationState::Succeeded, "{:?}", op.error);
    let got: DownloadPullResult = serde_json::from_value(op.result.unwrap()).unwrap();
    assert_eq!(got.sha256, sha(bytes));
    assert_eq!(n.content(got.transfer_id).await, bytes);

    // An older agent (no `caps=download_pull`) never sees it.
    let old = HostClient::new(&n.url, OPERATOR)
        .unwrap()
        .with_caps(&[HOST_CAP_UPLOAD_FILE]);
    let old_id = old
        .register(&RegisterHostRequest {
            name: "old node".into(),
            version: "0".into(),
            host_id: None,
            viewer_url: None,
            mode: None,
            desktop: false,
            bluetooth: None,
        })
        .await
        .unwrap()
        .host_id;
    assert_eq!(old.poll(old_id, &status(), SHORT).await.unwrap(), None);
    let session = new_session(&n.client, old_id).await;
    let refused = n
        .client
        .act(session, action.clone(), Some(Duration::from_secs(5)))
        .await
        .unwrap();
    assert_eq!(refused.state, OperationState::Failed);
    let text = refused.error.unwrap();
    assert!(text.starts_with("unsupported: "), "{text}");
    assert!(text.contains("download_pull"), "{text}");
    assert_eq!(old.poll(old_id, &status(), SHORT).await.unwrap(), None);
}

impl Node {
    /// The one transfer the first session's failed pull left open.
    fn pull_transfer_id(&self) -> Uuid {
        let open = self.tracker.open_transfers_of(self.session);
        assert_eq!(open.len(), 1, "{open:?}");
        open[0]
    }
}
