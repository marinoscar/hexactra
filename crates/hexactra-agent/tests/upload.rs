//! The `upload_file` action on the node (E57.15, #1149), against the real
//! control plane over HTTP (its transfer store and its session
//! authorization) and a fake browser extension on the bridge socket.
//!
//! Real Chrome is covered by `tests/e2e/files-upload.e2e.mjs`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use hexactra_agent::browser_bridge::BrowserBridge;
use hexactra_agent::files::{AttendedEnv, FilesConfig, NodeFiles};
use hexactra_agent::upload::{self, FileDialogs, UploadCtx};
use hexactra_client::{ControlClient, HostClient, HostPollStatus};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::bridge::{read_frame, write_frame};
use hexactra_core::remote::{
    upload_error_codes as codes, CreateSessionRequest, HostWork, OperationResult, OperationState,
    RegisterHostRequest, RemoteAction, UploadFileRef, UploadTarget, HOST_CAP_UPLOAD_FILE,
};
use hexactra_core::transfer::{CreateTransferRequest, TransferDirection, TRANSFER_PART_SIZE};
use hexactra_desktop_input::file_dialog::DialogError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::UnixStream;
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
const SHORT: Duration = Duration::from_millis(20);

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// What the fake extension answers to one request frame.
type Answer = Box<dyn FnMut(&Value) -> Value + Send>;

struct Node {
    url: String,
    host: HostClient,
    client: ControlClient,
    host_id: Uuid,
    session: Uuid,
    bridge: BrowserBridge,
    files: Arc<NodeFiles>,
    profiles: PathBuf,
    /// Where this node stages uploads.
    staging_root: PathBuf,
    /// Every request the extension received.
    frames: Arc<Mutex<Vec<Value>>>,
    dialogs: Arc<FakeDialogs>,
    _dir: tempfile::TempDir,
}

#[derive(Default)]
struct FakeDialogs {
    /// What `answer` returns; `None`: the dialog takes the path.
    fail: Mutex<Option<DialogError>>,
    typed: Mutex<Vec<PathBuf>>,
    dismissed: Mutex<u32>,
    /// Of those, how many waited for a dialog a click had just opened.
    dismissed_expected: Mutex<u32>,
    /// Whether this browser's own picker refuses the staging directory.
    picker_refuses: Mutex<bool>,
}

#[async_trait::async_trait]
impl FileDialogs for FakeDialogs {
    async fn answer(&self, _chrome_pid: u32, path: &Path) -> Result<(), DialogError> {
        if let Some(e) = self.fail.lock().unwrap().clone() {
            return Err(e);
        }
        // The file must still be there, readable, when the dialog is typed into.
        assert!(path.is_file(), "the staged file is gone before the dialog");
        self.typed.lock().unwrap().push(path.to_path_buf());
        Ok(())
    }

    async fn dismiss(&self, _chrome_pid: u32, expected: bool) -> usize {
        *self.dismissed.lock().unwrap() += 1;
        if expected {
            *self.dismissed_expected.lock().unwrap() += 1;
        }
        0
    }

    fn picker_refuses(&self, _chrome_pid: u32, _path: &Path) -> bool {
        *self.picker_refuses.lock().unwrap()
    }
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

async fn register(host: &HostClient, name: &str) -> Uuid {
    host.register(&RegisterHostRequest {
        name: name.into(),
        version: "0".into(),
        host_id: None,
        viewer_url: None,
        mode: None,
        desktop: false,
        bluetooth: None,
    })
    .await
    .unwrap()
    .host_id
}

/// A node: the control plane, a registered host with a session, the agent's
/// files and bridge, and a fake extension that answers with `answer`. An
/// unattended node (it stages beside its profiles directory).
async fn node(min_free: u64, answer: Answer) -> Node {
    node_in(false, min_free, answer).await
}

/// An attended node: the person's own Chrome, staging in their state directory.
async fn attended_node(answer: Answer) -> Node {
    node_in(true, 0, answer).await
}

async fn node_in(attended: bool, min_free: u64, mut answer: Answer) -> Node {
    let url = start_control().await;
    let host = HostClient::new(&url, OPERATOR)
        .unwrap()
        .with_caps(&[HOST_CAP_UPLOAD_FILE]);
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let host_id = register(&host, "node").await;
    assert_eq!(host.poll(host_id, &status(), SHORT).await.unwrap(), None);
    let session = client
        .create_session(&CreateSessionRequest {
            host_id: Some(host_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .id;

    let dir = tempfile::tempdir().unwrap();
    let profiles = dir.path().join("profiles");
    let cfg = FilesConfig {
        files_keep_hours: 24,
        files_min_free_bytes: min_free,
    };
    let (files, staging_root) = if attended {
        let env = AttendedEnv {
            home: dir.path().join("home"),
            xdg_config_home: None,
            xdg_cache_home: Some(dir.path().join("cache")),
            xdg_state_home: None,
            chrome_user_data_dir: None,
            downloads_override: None,
        };
        (
            NodeFiles::attended(&env, cfg),
            dir.path().join("home/.local/state/hexactra/staging"),
        )
    } else {
        (
            NodeFiles::per_profile(&profiles, cfg),
            dir.path().join("hexactra-staging/default"),
        )
    };
    let files = Arc::new(files);
    let sock = dir.path().join("run/bridge.sock");
    let bridge = BrowserBridge::bind(&sock).await.unwrap();
    let ext = UnixStream::connect(&sock).await.unwrap();
    let (mut rd, mut wr) = ext.into_split();
    write_frame(&mut wr, br#"{"type":"hello","version":"9.9"}"#, 1 << 20)
        .await
        .unwrap();
    assert!(bridge.wait_connected(Duration::from_secs(5)).await);
    let frames: Arc<Mutex<Vec<Value>>> = Default::default();
    {
        let frames = frames.clone();
        tokio::spawn(async move {
            while let Ok(Some(f)) = read_frame(&mut rd, 1 << 20).await {
                let req: Value = serde_json::from_slice(&f).unwrap();
                if req["type"] != "request" {
                    continue;
                }
                frames.lock().unwrap().push(req.clone());
                let mut resp = answer(&req);
                // `null`: this extension says nothing.
                if resp.is_null() {
                    continue;
                }
                resp["type"] = json!("response");
                resp["id"] = req["id"].clone();
                let _ = write_frame(&mut wr, resp.to_string().as_bytes(), 1 << 20).await;
            }
        });
    }
    Node {
        url,
        host,
        client,
        host_id,
        session,
        bridge,
        files,
        profiles,
        staging_root,
        frames,
        dialogs: Arc::new(FakeDialogs::default()),
        _dir: dir,
    }
}

impl Node {
    fn ctx(&self) -> UploadCtx {
        UploadCtx {
            client: self.host.clone(),
            host_id: self.host_id,
            dialogs: self.dialogs.clone(),
        }
    }

    /// A complete `down` transfer of `session` holding `bytes`.
    async fn transfer_for(&self, session: Uuid, bytes: &[u8]) -> Uuid {
        let t = self
            .client
            .create_transfer(
                session,
                &CreateTransferRequest {
                    direction: TransferDirection::Down,
                    size: bytes.len() as u64,
                    sha256: None,
                    owner_id: None,
                },
            )
            .await
            .unwrap();
        for (n, part) in bytes.chunks(TRANSFER_PART_SIZE as usize).enumerate() {
            self.client
                .put_transfer_part(t.transfer_id, None, n as u32, part.to_vec())
                .await
                .unwrap();
        }
        self.client
            .complete_transfer(t.transfer_id, None, None)
            .await
            .unwrap();
        t.transfer_id
    }

    async fn file(&self, name: &str, bytes: &[u8]) -> UploadFileRef {
        UploadFileRef {
            transfer_id: self.transfer_for(self.session, bytes).await,
            name: name.into(),
            size: bytes.len() as u64,
            sha256: sha(bytes),
        }
    }

    fn action(files: Vec<UploadFileRef>) -> RemoteAction {
        RemoteAction::UploadFile {
            target: UploadTarget::Selector {
                selector: "#cv".into(),
            },
            files,
            tab_id: Some(7),
        }
    }

    /// Run the action as the agent does, straight on the bridge.
    async fn run(&self, files: Vec<UploadFileRef>) -> OperationResult {
        self.run_within(files, Duration::from_secs(30)).await
    }

    async fn run_within(&self, files: Vec<UploadFileRef>, within: Duration) -> OperationResult {
        upload::run_on_bridge(
            &self.ctx(),
            &self.files,
            "default",
            &self.bridge,
            &tokio::sync::Mutex::new(()),
            self.session,
            Uuid::new_v4(),
            &Self::action(files),
            Utc::now() + chrono::Duration::from_std(within).unwrap(),
            &[],
        )
        .await
    }

    fn staging(&self) -> PathBuf {
        self.staging_root.clone()
    }

    /// Every regular file under the staging directory.
    fn staged_files(&self) -> Vec<PathBuf> {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else {
                    out.push(p);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.staging(), &mut out);
        out
    }

    /// No file and no upload directory is left (the session's own, empty
    /// directory stays until the session ends).
    fn assert_clean(&self) {
        assert_eq!(self.staged_files(), Vec::<PathBuf>::new());
        let session_dir = self.staging().join(self.session.to_string());
        let left: Vec<_> = std::fs::read_dir(&session_dir)
            .map(|d| d.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        assert_eq!(left, Vec::<PathBuf>::new(), "an upload directory was left");
    }

    /// After a successful upload: the page holds the files and reads them
    /// when its site sends them, so they stay (private) until the session
    /// ends. Then everything goes.
    fn assert_kept_until_session_end(&self, names: &[&str]) {
        use std::os::unix::fs::PermissionsExt;
        let mut kept: Vec<String> = self
            .staged_files()
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        kept.sort();
        let mut want: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        want.sort();
        assert_eq!(kept, want);
        for p in self.staged_files() {
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&p), mode(p.parent().unwrap())), (0o600, 0o700));
        }
        // The session ends (#1143's hook): its staging directory goes.
        self.files.end_session(self.session);
        assert_eq!(self.staged_files(), Vec::<PathBuf>::new());
        assert!(!self.staging().join(self.session.to_string()).exists());
    }

    fn frames(&self) -> Vec<Value> {
        self.frames.lock().unwrap().clone()
    }
}

fn ok_input(n: u64) -> Value {
    json!({ "ok": true, "result": { "set": n, "mechanism": "input", "verified": true } })
}

fn code_of(r: &OperationResult) -> String {
    let e = r.error.clone().unwrap_or_default();
    e.split(':').next().unwrap_or("").to_string()
}

fn assert_no_path(r: &OperationResult, n: &Node) {
    let text = serde_json::to_string(r).unwrap();
    assert!(!text.contains("staging/"), "a node path leaked: {text}");
    assert!(
        !text.contains(n._dir.path().to_str().unwrap()),
        "a node path leaked: {text}"
    );
    assert!(
        !text.contains(n.profiles.to_str().unwrap()),
        "a node path leaked: {text}"
    );
}

#[tokio::test]
async fn stages_checks_sets_and_keeps_the_files_until_the_session_ends() {
    // The extension reads the staged files while it holds them.
    /// A staged file as the browser found it: name, bytes, its mode and its directory's.
    type Seen = (String, Vec<u8>, u32, u32);
    let seen: Arc<Mutex<Vec<Seen>>> = Default::default();
    let n = {
        let seen = seen.clone();
        node(
            0,
            Box::new(move |req| {
                use std::os::unix::fs::PermissionsExt;
                let files = req["action"]["files"].as_array().unwrap();
                for f in files {
                    let path = PathBuf::from(f["path"].as_str().unwrap());
                    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
                    seen.lock().unwrap().push((
                        f["name"].as_str().unwrap().to_string(),
                        std::fs::read(&path).unwrap(),
                        mode(&path),
                        mode(path.parent().unwrap()),
                    ));
                }
                json!({ "ok": true, "result": { "set": files.len(), "mechanism": "input", "verified": true, "field_accepts": ".pdf,.txt" } })
            }),
        )
        .await
    };
    let big = vec![7u8; TRANSFER_PART_SIZE as usize + 4321]; // two parts
    let files = vec![
        n.file("cv.pdf", b"%PDF-1.7 hello").await,
        // The name is sanitised again on the node: no directory, no control character.
        n.file("../../etc/big\u{7}.txt", &big).await,
    ];
    let r = n.run(files).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(
        r.result,
        Some(
            json!({ "set": 2, "mechanism": "input", "field_accepts": ".pdf,.txt", "verified": true })
        )
    );
    assert_no_path(&r, &n);

    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].0, "cv.pdf");
    assert_eq!(seen[0].1, b"%PDF-1.7 hello");
    assert_eq!(seen[1].0, "big.txt");
    assert_eq!(sha(&seen[1].1), sha(&big));
    // Readable only by the Chrome user: 0600 in a 0700 directory.
    for s in &seen {
        assert_eq!((s.2, s.3), (0o600, 0o700));
    }

    // The frame names the session, the target and paths inside this
    // session's staging directory, in order.
    let frames = n.frames();
    assert_eq!(frames.len(), 1);
    let a = &frames[0]["action"];
    assert_eq!(a["type"], "upload_set");
    assert_eq!(a["target"], json!({ "selector": "#cv" }));
    assert_eq!(a["tab_id"], 7);
    assert_eq!(frames[0]["session_id"], n.session.to_string());
    let paths: Vec<PathBuf> = a["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| PathBuf::from(f["path"].as_str().unwrap()))
        .collect();
    let session_dir = std::fs::canonicalize(n.staging())
        .unwrap()
        .join(n.session.to_string());
    for (p, name) in paths.iter().zip(["cv.pdf", "big.txt"]) {
        assert!(p.starts_with(&session_dir), "{p:?}");
        assert_eq!(p.file_name().unwrap(), name);
        // <staging>/<session>/<upload id>/<name>
        assert_eq!(p.parent().unwrap().parent().unwrap(), session_dir);
    }
    assert_eq!(paths[0].parent(), paths[1].parent());

    // Step 3: the page took the files, so they stay until the session ends.
    n.assert_kept_until_session_end(&["cv.pdf", "big.txt"]);
}

#[tokio::test]
async fn each_upload_has_its_own_directory_and_a_failed_one_leaves_the_earlier_files() {
    let fail_next = Arc::new(Mutex::new(false));
    let n = {
        let fail_next = fail_next.clone();
        node(
            0,
            Box::new(move |_| {
                if *fail_next.lock().unwrap() {
                    json!({ "ok": false, "error": "NO_FILE_FIELD: nothing takes a file here" })
                } else {
                    ok_input(1)
                }
            }),
        )
        .await
    };
    // The same name twice in one session: two uploads, two directories.
    assert!(n.run(vec![n.file("cv.pdf", b"first").await]).await.ok);
    assert!(n.run(vec![n.file("cv.pdf", b"second").await]).await.ok);
    let kept = n.staged_files();
    assert_eq!(kept.len(), 2);
    assert_ne!(kept[0].parent(), kept[1].parent());
    let mut bodies: Vec<Vec<u8>> = kept.iter().map(|p| std::fs::read(p).unwrap()).collect();
    bodies.sort();
    assert_eq!(bodies, vec![b"first".to_vec(), b"second".to_vec()]);
    // A third upload that fails deletes its own files and no others.
    *fail_next.lock().unwrap() = true;
    let r = n.run(vec![n.file("other.txt", b"third").await]).await;
    assert_eq!(code_of(&r), codes::NO_FILE_FIELD);
    assert_eq!(n.staged_files().len(), 2);
    n.assert_kept_until_session_end(&["cv.pdf", "cv.pdf"]);
}

#[tokio::test]
async fn a_file_with_the_wrong_hash_is_refused_and_nothing_is_set() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    // A hostile transfer: the bytes are not the ones the action declares.
    let mut f = n.file("invoice.pdf", b"what the owner chose").await;
    f.transfer_id = n.transfer_for(n.session, b"something else here!").await;
    assert_eq!(f.size, 20);
    let r = n.run(vec![f]).await;
    assert!(!r.ok);
    assert_eq!(code_of(&r), codes::FILE_CORRUPT);
    assert_eq!(
        r.error.as_deref(),
        Some("FILE_CORRUPT: a file's bytes do not have the sha256 the action declared")
    );
    // The browser was never asked, and the bytes are gone from the node.
    assert_eq!(n.frames(), Vec::<Value>::new());
    n.assert_clean();
}

#[tokio::test]
async fn one_bad_file_refuses_the_whole_upload() {
    let n = node(0, Box::new(|_| ok_input(2))).await;
    let good = n.file("a.txt", b"aaaa").await;
    let mut bad = n.file("b.txt", b"bbbb").await;
    bad.sha256 = sha(b"not b");
    let r = n.run(vec![good, bad]).await;
    assert_eq!(code_of(&r), codes::FILE_CORRUPT);
    assert_eq!(n.frames(), Vec::<Value>::new());
    // The good file, already staged, is deleted too.
    n.assert_clean();
}

#[tokio::test]
async fn a_wrong_declared_size_is_file_corrupt() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    let mut f = n.file("a.txt", b"12345").await;
    f.size = 4;
    let r = n.run(vec![f]).await;
    assert_eq!(code_of(&r), codes::FILE_CORRUPT);
    assert_eq!(n.frames(), Vec::<Value>::new());
    n.assert_clean();
}

#[tokio::test]
async fn a_session_cannot_use_another_sessions_transfer() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    // Another session on the same host, same owner: its file is not ours.
    let other = n
        .client
        .create_session(&CreateSessionRequest {
            host_id: Some(n.host_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .id;
    let bytes = b"the other session's payroll";
    let foreign = UploadFileRef {
        transfer_id: n.transfer_for(other, bytes).await,
        name: "payroll.csv".into(),
        size: bytes.len() as u64,
        sha256: sha(bytes),
    };

    // The agent's own check (the host routes only say "on this host").
    let r = n.run(vec![foreign.clone()]).await;
    assert_eq!(code_of(&r), codes::TRANSFER_FAILED);
    assert_eq!(n.frames(), Vec::<Value>::new());
    n.assert_clean();

    // And the control plane refuses before any host hears of it.
    let op = n
        .client
        .act(
            n.session,
            Node::action(vec![foreign]),
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    assert_eq!(op.state, OperationState::Failed);
    assert_eq!(
        op.error.as_deref(),
        Some(
            "TRANSFER_FAILED: a file's transfer is not a complete transfer to this session's node"
        )
    );
    assert_eq!(
        n.host.poll(n.host_id, &status(), SHORT).await.unwrap(),
        None
    );

    // An unknown handle answers the same sentence: it does not say which exists.
    let unknown = UploadFileRef {
        transfer_id: Uuid::new_v4(),
        name: "x".into(),
        size: 1,
        sha256: sha(b"x"),
    };
    let op2 = n
        .client
        .act(
            n.session,
            Node::action(vec![unknown.clone()]),
            Some(Duration::from_secs(5)),
        )
        .await
        .unwrap();
    assert_eq!(op2.error, op.error);
    let r2 = n.run(vec![unknown]).await;
    assert_eq!(r2.error, r.error);
}

#[tokio::test]
async fn an_unfinished_or_upward_transfer_is_refused() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    // Open, never completed.
    let open = n
        .client
        .create_transfer(
            n.session,
            &CreateTransferRequest {
                direction: TransferDirection::Down,
                size: 3,
                sha256: None,
                owner_id: None,
            },
        )
        .await
        .unwrap();
    // The node's own `up` transfer (a download leaving the node).
    let up = n
        .host
        .create_transfer(n.host_id, n.session, 3, None)
        .await
        .unwrap();
    for id in [open.transfer_id, up.transfer_id] {
        let r = n
            .run(vec![UploadFileRef {
                transfer_id: id,
                name: "a.txt".into(),
                size: 3,
                sha256: sha(b"abc"),
            }])
            .await;
        assert_eq!(code_of(&r), codes::TRANSFER_FAILED);
    }
    assert_eq!(n.frames(), Vec::<Value>::new());
    n.assert_clean();
}

#[tokio::test]
async fn a_full_disk_is_refused_before_anything_is_fetched() {
    // A floor no disk has free.
    let n = node(u64::MAX / 2, Box::new(|_| ok_input(1))).await;
    let r = n.run(vec![n.file("a.txt", b"abc").await]).await;
    assert_eq!(
        r.error.as_deref(),
        Some("NODE_DISK_FULL: the node's disk is too full to stage the files")
    );
    assert_eq!(n.frames(), Vec::<Value>::new());
    assert_eq!(n.staged_files(), Vec::<PathBuf>::new());
}

#[tokio::test]
async fn a_fetch_that_does_not_finish_in_time_cleans_up() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    let f = n.file("a.txt", b"abc").await;
    // Less time than the agent keeps back for the browser step.
    let r = n.run_within(vec![f], Duration::from_secs(2)).await;
    assert_eq!(
        r.error.as_deref(),
        Some("TRANSFER_FAILED: the files were not fetched to the node in time")
    );
    assert_eq!(n.frames(), Vec::<Value>::new());
    n.assert_clean();
}

#[tokio::test]
async fn a_browser_that_never_answers_times_out_and_cleans_up() {
    // The extension receives the request and says nothing.
    let n = node(0, Box::new(|_| Value::Null)).await;
    let f = n.file("a.txt", b"abc").await;
    let started = std::time::Instant::now();
    let r = n.run_within(vec![f], Duration::from_secs(11)).await;
    assert!(!r.ok);
    assert!(
        r.error
            .as_deref()
            .unwrap()
            .contains("did not reply before the deadline"),
        "{:?}",
        r.error
    );
    assert!(started.elapsed() < Duration::from_secs(11));
    assert_no_path(&r, &n);
    n.assert_clean();
}

#[tokio::test]
async fn a_dropped_action_still_cleans_up() {
    // The task that runs the action is cancelled while the browser holds the files.
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let tx = Mutex::new(Some(tx));
    let n = Arc::new(
        node(
            0,
            Box::new(move |_| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                Value::Null
            }),
        )
        .await,
    );
    let f = n.file("a.txt", b"abc").await;
    let task = {
        let n = n.clone();
        tokio::spawn(async move { n.run(vec![f]).await })
    };
    rx.await.unwrap();
    assert_eq!(
        n.staged_files().len(),
        1,
        "the file is staged while the browser works"
    );
    task.abort();
    let _ = task.await;
    n.assert_clean();
}

#[tokio::test]
async fn every_extension_failure_keeps_its_code_and_loses_the_path() {
    for code in [
        codes::NO_FILE_FIELD,
        codes::FIELD_SINGLE,
        codes::FIELD_DISABLED,
        codes::FILES_NOT_SET,
        codes::FILE_ACCESS_OFF,
    ] {
        let n = node(
            0,
            Box::new(move |req| {
                // A browser that quotes the path it was given.
                let path = req["action"]["files"][0]["path"].as_str().unwrap();
                json!({ "ok": false, "error": format!("{code}: could not use {path}") })
            }),
        )
        .await;
        let r = n.run(vec![n.file("a.txt", b"abc").await]).await;
        assert!(!r.ok);
        assert_eq!(code_of(&r), code);
        assert_eq!(
            r.error.as_deref(),
            Some(format!("{code}: could not use [staged file]").as_str())
        );
        assert_no_path(&r, &n);
        n.assert_clean();
        // A stray native dialog would have been closed.
        assert_eq!(*n.dialogs.dismissed.lock().unwrap(), 1);
    }
}

#[tokio::test]
async fn an_old_extension_answers_unsupported() {
    let n = node(
        0,
        Box::new(|_| json!({ "ok": false, "error": "unsupported action upload_set" })),
    )
    .await;
    let r = n.run(vec![n.file("a.txt", b"abc").await]).await;
    assert_eq!(code_of(&r), codes::UNSUPPORTED);
    assert!(r.error.unwrap().contains("hexactra agent update"));
    n.assert_clean();
}

#[tokio::test]
async fn an_old_agent_answers_unsupported_without_being_handed_the_action() {
    let url = start_control().await;
    // An agent older than the action names no capability on its poll.
    let old = HostClient::new(&url, OPERATOR).unwrap();
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let host_id = register(&old, "old-node").await;
    assert_eq!(old.poll(host_id, &status(), SHORT).await.unwrap(), None);
    let session = client
        .create_session(&CreateSessionRequest {
            host_id: Some(host_id),
            ..Default::default()
        })
        .await
        .unwrap()
        .id;
    let bytes = b"abc";
    let t = client
        .create_transfer(
            session,
            &CreateTransferRequest {
                direction: TransferDirection::Down,
                size: 3,
                sha256: None,
                owner_id: None,
            },
        )
        .await
        .unwrap();
    client
        .put_transfer_part(t.transfer_id, None, 0, bytes.to_vec())
        .await
        .unwrap();
    client
        .complete_transfer(t.transfer_id, None, None)
        .await
        .unwrap();
    let action = Node::action(vec![UploadFileRef {
        transfer_id: t.transfer_id,
        name: "a.txt".into(),
        size: 3,
        sha256: sha(bytes),
    }]);
    let started = std::time::Instant::now();
    let op = client
        .act(session, action.clone(), Some(Duration::from_secs(20)))
        .await
        .unwrap();
    // At once, not at the deadline.
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(op.state, OperationState::Failed);
    let error = op.error.unwrap();
    assert!(error.starts_with("unsupported: "), "{error}");
    assert!(error.contains("hexactra agent update"), "{error}");
    // The old agent is never handed an action it could not even read.
    assert_eq!(old.poll(host_id, &status(), SHORT).await.unwrap(), None);
    // Its other actions still reach it.
    let queued = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .act(
                    session,
                    RemoteAction::Tabs,
                    Some(Duration::from_millis(400)),
                )
                .await
        })
    };
    let work = old
        .poll(host_id, &status(), Duration::from_secs(2))
        .await
        .unwrap();
    assert!(matches!(work, Some(HostWork::Operation(op)) if op.action == RemoteAction::Tabs));
    let _ = queued.await;

    // Once the agent is updated and names the capability, the action is handed over.
    let new = HostClient::new(&url, OPERATOR)
        .unwrap()
        .with_caps(&[HOST_CAP_UPLOAD_FILE]);
    assert_eq!(new.poll(host_id, &status(), SHORT).await.unwrap(), None);
    let queued = {
        let client = client.clone();
        tokio::spawn(async move {
            client
                .act(session, action, Some(Duration::from_millis(400)))
                .await
        })
    };
    let work = new
        .poll(host_id, &status(), Duration::from_secs(2))
        .await
        .unwrap();
    assert!(
        matches!(&work, Some(HostWork::Operation(op)) if op.action.kind() == "upload_file" && op.session_id == session),
        "{work:?}"
    );
    let _ = queued.await;
}

#[tokio::test]
async fn the_native_dialog_is_typed_by_the_agent_and_then_checked() {
    let n = node(
        0,
        Box::new(|req| match req["action"]["type"].as_str().unwrap() {
            "upload_set" => json!({ "ok": true, "result": { "native_chooser": true, "reason": "file_access_off", "field_accepts": ".pdf" } }),
            "upload_check" => json!({ "ok": true, "result": { "set": 1, "verified": true } }),
            other => panic!("unexpected {other}"),
        }),
    )
    .await;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(
        r.result,
        Some(
            json!({ "set": 1, "mechanism": "native_chooser", "field_accepts": ".pdf", "verified": true })
        )
    );
    assert_no_path(&r, &n);
    // The agent typed the path it built: the staged file, nothing else.
    let typed = n.dialogs.typed.lock().unwrap().clone();
    assert_eq!(typed.len(), 1);
    let frames = n.frames();
    assert_eq!(frames.len(), 2);
    assert_eq!(
        typed[0],
        PathBuf::from(frames[0]["action"]["files"][0]["path"].as_str().unwrap())
    );
    assert!(typed[0].starts_with(std::fs::canonicalize(n.staging()).unwrap()));
    // The check names the file, never the path, and belongs to the session.
    assert_eq!(
        frames[1]["action"],
        json!({ "type": "upload_check", "names": ["cv.pdf"], "tab_id": 7 })
    );
    assert_eq!(frames[1]["session_id"], n.session.to_string());
    n.assert_kept_until_session_end(&["cv.pdf"]);
}

#[tokio::test]
async fn a_picker_page_reports_what_is_known() {
    let n = attended_node(Box::new(|req| {
        match req["action"]["type"].as_str().unwrap() {
            "upload_set" => {
                json!({ "ok": true, "result": { "native_chooser": true, "reason": "picker" } })
            }
            _ => json!({ "ok": true, "result": { "set": 1, "verified": false } }),
        }
    }))
    .await;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert_eq!(
        r.result,
        Some(json!({ "set": 1, "mechanism": "native_chooser", "verified": false }))
    );
    n.assert_kept_until_session_end(&["cv.pdf"]);
}

/// #1174: an unattended node stages beside its profiles directory, which
/// Chrome's own picker (`showOpenFilePicker`) takes a file from: the agent
/// types the staged path into the dialog, as on an attended node.
#[tokio::test]
async fn a_picker_page_on_an_unattended_node_is_given_the_staged_file() {
    let n = node(
        0,
        Box::new(|req| match req["action"]["type"].as_str().unwrap() {
            "upload_set" => {
                json!({ "ok": true, "result": { "native_chooser": true, "reason": "picker" } })
            }
            _ => json!({ "ok": true, "result": { "set": 1, "verified": false } }),
        }),
    )
    .await;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(
        r.result,
        Some(json!({ "set": 1, "mechanism": "native_chooser", "verified": false }))
    );
    assert_no_path(&r, &n);
    let typed = n.dialogs.typed.lock().unwrap().clone();
    assert_eq!(typed.len(), 1);
    // The typed path is outside the profile and everything Chrome's picker
    // refuses for a browser on that profile.
    let profile = std::fs::canonicalize(&n.profiles).unwrap().join("default");
    assert!(!typed[0].starts_with(&profile));
    assert!(typed[0].starts_with(std::fs::canonicalize(n.staging()).unwrap()));
    let cmdline = format!("chrome\0--user-data-dir={}\0", profile.display());
    let environ = format!("HOME={}\0", n._dir.path().join("home").display());
    assert!(!hexactra_desktop_input::file_dialog::picker_refuses_in(
        cmdline.as_bytes(),
        environ.as_bytes(),
        &typed[0]
    ));
    n.assert_kept_until_session_end(&["cv.pdf"]);
}

/// A node whose staging directory is one Chrome's own picker refuses (set
/// up some other way: a state directory inside the cache, say): the agent
/// says so, closes the dialog and types nothing.
#[tokio::test]
async fn a_picker_page_the_browser_would_refuse_is_refused_honestly() {
    let n = node(
        0,
        Box::new(
            |_| json!({ "ok": true, "result": { "native_chooser": true, "reason": "picker" } }),
        ),
    )
    .await;
    *n.dialogs.picker_refuses.lock().unwrap() = true;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert!(!r.ok);
    assert_eq!(code_of(&r), codes::CHOOSER_NOT_FOUND);
    assert!(r.error.as_deref().unwrap().contains("file picker"));
    assert_no_path(&r, &n);
    assert_eq!(n.dialogs.typed.lock().unwrap().len(), 0);
    // The click had just opened the dialog: the agent waits for it, then closes it.
    assert_eq!(*n.dialogs.dismissed_expected.lock().unwrap(), 1);
    assert_eq!(n.frames().len(), 1);
    n.assert_clean();
    // An attended node is refused the same way.
    let n = attended_node(Box::new(
        |_| json!({ "ok": true, "result": { "native_chooser": true, "reason": "picker" } }),
    ))
    .await;
    *n.dialogs.picker_refuses.lock().unwrap() = true;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert_eq!(code_of(&r), codes::CHOOSER_NOT_FOUND);
    assert_eq!(n.dialogs.typed.lock().unwrap().len(), 0);
    n.assert_clean();
    // The same node answers a file field's own dialog (no picker involved).
    let n = node(
        0,
        Box::new(|req| match req["action"]["type"].as_str().unwrap() {
            "upload_set" => json!({ "ok": true, "result": { "native_chooser": true, "reason": "file_access_off" } }),
            _ => json!({ "ok": true, "result": { "set": 1, "verified": true } }),
        }),
    )
    .await;
    let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(n.dialogs.typed.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn native_dialog_failures_are_typed() {
    let cases: [(&str, DialogError, &str); 4] = [
        // No dialog and no file access: the owner learns what to switch on.
        (
            "file_access_off",
            DialogError::NotFound,
            codes::FILE_ACCESS_OFF,
        ),
        ("picker", DialogError::NotFound, codes::CHOOSER_NOT_FOUND),
        ("picker", DialogError::NotAccepted, codes::CHOOSER_NOT_FOUND),
        (
            "file_access_off",
            DialogError::Unavailable("xdotool is not installed on this node".into()),
            codes::CHOOSER_NOT_FOUND,
        ),
    ];
    for (reason, error, code) in cases {
        let n = attended_node(Box::new(
            move |_| json!({ "ok": true, "result": { "native_chooser": true, "reason": reason } }),
        ))
        .await;
        *n.dialogs.fail.lock().unwrap() = Some(error);
        let r = n.run(vec![n.file("cv.pdf", b"%PDF").await]).await;
        assert!(!r.ok);
        assert_eq!(code_of(&r), code, "{reason}: {:?}", r.error);
        assert_no_path(&r, &n);
        // No check is asked for a dialog that was never answered.
        assert_eq!(n.frames().len(), 1);
        n.assert_clean();
    }
}

#[tokio::test]
async fn the_native_dialog_takes_one_file() {
    // An extension that asks for the dialog with two files staged (it
    // refuses this itself; the agent does not rely on that).
    let n = attended_node(Box::new(
        |_| json!({ "ok": true, "result": { "native_chooser": true, "reason": "picker" } }),
    ))
    .await;
    let r = n
        .run(vec![
            n.file("a.txt", b"a").await,
            n.file("b.txt", b"b").await,
        ])
        .await;
    assert_eq!(code_of(&r), codes::CHOOSER_NOT_FOUND);
    assert_eq!(n.dialogs.typed.lock().unwrap().len(), 0);
    n.assert_clean();
}

#[tokio::test]
async fn an_answer_the_agent_does_not_know_is_a_failure_not_a_success() {
    let n = node(
        0,
        Box::new(|_| json!({ "ok": true, "result": { "set": 1, "mechanism": "telepathy" } })),
    )
    .await;
    let r = n.run(vec![n.file("a.txt", b"a").await]).await;
    assert!(!r.ok);
    n.assert_clean();
}

/// An upload changes the page, so it waits like any such action while the
/// session waits for its person (also for a secret).
#[tokio::test]
async fn an_open_handoff_refuses_the_upload() {
    let n = node(0, Box::new(|_| ok_input(1))).await;
    let f = n.file("a.txt", b"abc").await;
    for input in ["secret", "confirm"] {
        let req: hexactra_core::remote::CreateHandoffRequest = serde_json::from_value(json!({
            "kind": "other",
            "prompt": "Type the code",
            "input": input,
        }))
        .unwrap();
        let h = n.client.create_handoff(n.session, &req).await.unwrap();
        let refused = n
            .client
            .act(
                n.session,
                Node::action(vec![f.clone()]),
                Some(Duration::from_secs(5)),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(&refused, hexactra_client::ClientError::Api { status: 409, code, .. } if code == "handoff_pending"),
            "{input}: {refused:?}"
        );
        n.client.cancel_handoff(h.handoff.id).await.unwrap();
    }
    assert_eq!(
        n.host.poll(n.host_id, &status(), SHORT).await.unwrap(),
        None
    );
    assert_eq!(n.frames(), Vec::<Value>::new());
}

/// The whole chain: a client queues the action, the agent's loop takes it
/// from its poll, runs it and reports. No byte and no node path is in the
/// control messages, the result or the log.
#[tokio::test]
async fn end_to_end_through_the_control_plane_with_nothing_leaking() {
    // Capture what the agent logs.
    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Log {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let log = Log::default();
    let subscriber = {
        let log = log.clone();
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_ansi(false)
            .with_writer(move || log.clone())
            .finish()
    };
    // Process-wide (a scoped subscriber misses call sites another test's
    // thread registered first): the other tests' lines land here too, and
    // must be as free of names and paths.
    tracing::subscriber::set_global_default(subscriber).expect("the one global subscriber");

    let n = node(0, Box::new(|_| ok_input(1))).await;
    let secret = b"MARKER-BYTES-0123456789 the file's content";
    let f = n.file("Q3 salary review MARKERNAME.pdf", secret).await;
    let action = Node::action(vec![f]);
    let queued = {
        let (client, session, action) = (n.client.clone(), n.session, action.clone());
        tokio::spawn(async move {
            client
                .act(session, action, Some(Duration::from_secs(60)))
                .await
        })
    };
    // The agent's loop.
    let work = n
        .host
        .poll(n.host_id, &status(), Duration::from_secs(5))
        .await
        .unwrap();
    let Some(HostWork::Operation(op)) = work else {
        panic!("no operation: {work:?}");
    };
    // The control message: handles and metadata only.
    let wire = serde_json::to_string(&op).unwrap();
    assert!(!wire.contains("MARKER-BYTES"));
    assert!(!wire.contains("staging"));
    assert_eq!(op.action, action);
    let result = upload::run_on_bridge(
        &n.ctx(),
        &n.files,
        &op.profile,
        &n.bridge,
        &tokio::sync::Mutex::new(()),
        op.session_id,
        op.id,
        &op.action,
        op.deadline,
        &op.allowed_domains,
    )
    .await;
    n.host.report(n.host_id, op.id, &result).await.unwrap();
    let done = queued.await.unwrap().unwrap();
    assert_eq!(done.state, OperationState::Succeeded, "{:?}", done.error);
    assert_eq!(
        done.result,
        Some(json!({ "set": 1, "mechanism": "input", "verified": true }))
    );
    let reported =
        serde_json::to_string(&done.result).unwrap() + &serde_json::to_string(&result).unwrap();
    for needle in ["staging", "MARKER-BYTES", n.profiles.to_str().unwrap()] {
        assert!(!reported.contains(needle), "{needle} is in the result");
    }
    n.assert_kept_until_session_end(&["Q3 salary review MARKERNAME.pdf"]);

    // The log: counts and sizes, never a name, a path or a byte.
    let text = String::from_utf8_lossy(&log.0.lock().unwrap()).to_string();
    assert!(text.contains("upload files staged"), "{text}");
    assert!(text.contains("upload set"), "{text}");
    for needle in [
        "MARKERNAME",
        "MARKER-BYTES",
        "staging/",
        n.profiles.to_str().unwrap(),
    ] {
        assert!(!text.contains(needle), "{needle} is in the log:\n{text}");
    }
    let _ = n.url;
}
