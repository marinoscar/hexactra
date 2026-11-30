//! `save_dialog_accept` and `save_pull` on the node (E57.14, #1148), against
//! the real control plane over HTTP (its transfer store), with the node's
//! desktop and the browser extension behind their seams: a fake dialog that
//! records every key it would have been sent, and a fake extension that
//! says which downloads wait behind a Save dialog.
//!
//! Real Chrome, a real GTK dialog and real `xdotool` are covered by
//! `tests/e2e/files-save.e2e.mjs`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use hexactra_agent::download_pull::{HostFabric, PullCtx, PullTracker};
use hexactra_agent::files::{FileRoots, FilesConfig, NodeFiles};
use hexactra_agent::save_dialog::{self, AcceptRequest, SaveBrowser, SaveDialogs, SavePullRequest};
use hexactra_client::{ClientError, ControlClient, HostClient, HostPollStatus};
use hexactra_control::runtime::{self, ApiState, RuntimeStore};
use hexactra_core::downloads::{
    save_codes as codes, DownloadPullResult, SaveDialogKind, SaveDialogResult,
};
use hexactra_core::remote::{
    CreateSessionRequest, HostWork, OperationResult, OperationState, RegisterHostRequest,
    RemoteAction, HOST_CAP_DOWNLOAD_PULL, HOST_CAP_PRINT_PDF, HOST_CAP_SAVE_DIALOG,
    HOST_CAP_UPLOAD_FILE,
};
use hexactra_desktop_input::file_dialog::DialogError;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

const OPERATOR: &str = "operator-token-0123456789abcdefgh";
const SHORT: Duration = Duration::from_millis(20);
const CHROME: u32 = 4242;
const DIALOG: u32 = 77;

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// The node's desktop: at most one dialog, and a record of what was done.
#[derive(Default)]
struct FakeDesktop {
    /// Whether a dialog of the session's Chrome is on screen.
    open: Mutex<bool>,
    /// The name the dialog's name field proposes.
    proposes: Mutex<Option<String>>,
    /// Every path typed, in order.
    typed: Mutex<Vec<PathBuf>>,
    /// Enter pressed on a dialog as it stood.
    accepted: Mutex<u32>,
    dismissed: Mutex<u32>,
    /// The Save picker refuses the path.
    refuses: Mutex<bool>,
    /// The dialog does not close after the answer.
    stuck: Mutex<bool>,
}

#[async_trait::async_trait]
impl SaveDialogs for FakeDesktop {
    async fn find(&self, chrome_pid: u32) -> Result<u32, DialogError> {
        assert_eq!(chrome_pid, CHROME, "only the session's Chrome is looked at");
        if *self.open.lock().unwrap() {
            Ok(DIALOG)
        } else {
            Err(DialogError::NotFound)
        }
    }

    async fn accept(&self, _chrome_pid: u32, dialog: u32) -> Result<(), DialogError> {
        assert_eq!(dialog, DIALOG);
        *self.accepted.lock().unwrap() += 1;
        if *self.stuck.lock().unwrap() {
            return Err(DialogError::NotAccepted);
        }
        *self.open.lock().unwrap() = false;
        Ok(())
    }

    async fn name(&self, dialog: u32) -> Result<Option<String>, DialogError> {
        assert_eq!(dialog, DIALOG);
        Ok(self.proposes.lock().unwrap().clone())
    }

    async fn answer(&self, _chrome_pid: u32, dialog: u32, path: &Path) -> Result<(), DialogError> {
        assert_eq!(dialog, DIALOG);
        self.typed.lock().unwrap().push(path.to_path_buf());
        if *self.stuck.lock().unwrap() {
            return Err(DialogError::NotAccepted);
        }
        *self.open.lock().unwrap() = false;
        Ok(())
    }

    async fn dismiss(&self, _chrome_pid: u32) -> usize {
        *self.dismissed.lock().unwrap() += 1;
        std::mem::replace(&mut *self.open.lock().unwrap(), false) as usize
    }

    fn picker_refuses(&self, _chrome_pid: u32, _path: &Path) -> bool {
        *self.refuses.lock().unwrap()
    }
}

/// The session's browser: what its extension answers to `save_dialog_state`.
struct FakeBrowser {
    pid: Option<u32>,
    answer: Mutex<OperationResult>,
    asked: Mutex<Vec<Uuid>>,
}

impl FakeBrowser {
    fn new(state: Value) -> Self {
        Self {
            pid: Some(CHROME),
            answer: Mutex::new(OperationResult {
                ok: true,
                result: Some(state),
                error: None,
                navigation_blocked: Vec::new(),
                downloads_started: Vec::new(),
            }),
            asked: Mutex::new(Vec::new()),
        }
    }

    fn failing(error: &str) -> Self {
        let b = Self::new(Value::Null);
        *b.answer.lock().unwrap() = OperationResult {
            ok: false,
            result: None,
            error: Some(error.into()),
            navigation_blocked: Vec::new(),
            downloads_started: Vec::new(),
        };
        b
    }
}

#[async_trait::async_trait]
impl SaveBrowser for FakeBrowser {
    fn chrome_pid(&self) -> Option<u32> {
        self.pid
    }

    async fn state(&self, session: Uuid, _deadline: chrono::DateTime<Utc>) -> OperationResult {
        self.asked.lock().unwrap().push(session);
        self.answer.lock().unwrap().clone()
    }
}

struct Node {
    url: String,
    host: HostClient,
    client: ControlClient,
    host_id: Uuid,
    session: Uuid,
    other_session: Uuid,
    files: Arc<NodeFiles>,
    roots: FileRoots,
    tracker: Arc<PullTracker>,
    desktop: Arc<FakeDesktop>,
    keyboard: AsyncMutex<()>,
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

async fn register(host: &HostClient, name: &str) -> Uuid {
    let id = host
        .register(&RegisterHostRequest {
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
        .host_id;
    assert_eq!(host.poll(id, &status(), SHORT).await.unwrap(), None);
    id
}

async fn new_session(client: &ControlClient, host_id: Uuid, allowed: &[&str]) -> Uuid {
    client
        .create_session(&CreateSessionRequest {
            host_id: Some(host_id),
            allowed_domains: allowed.iter().map(|d| d.to_string()).collect(),
            ..Default::default()
        })
        .await
        .unwrap()
        .id
}

async fn node() -> Node {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(runtime::serve(
        listener,
        ApiState::new(RuntimeStore::new(), OPERATOR),
        std::future::pending(),
    ));
    let host = HostClient::new(&url, OPERATOR).unwrap().with_caps(&[
        HOST_CAP_UPLOAD_FILE,
        HOST_CAP_DOWNLOAD_PULL,
        HOST_CAP_PRINT_PDF,
        HOST_CAP_SAVE_DIALOG,
    ]);
    let client = ControlClient::new(&url, OPERATOR).unwrap();
    let host_id = register(&host, "node").await;
    // A session confined to allowed sites: the model's desktop actions are
    // refused in it, this typed step is not.
    let session = new_session(&client, host_id, &["example.com"]).await;
    let other_session = new_session(&client, host_id, &[]).await;
    let dir = tempfile::tempdir().unwrap();
    let files = Arc::new(NodeFiles::per_profile(
        &dir.path().join("profiles"),
        FilesConfig {
            files_keep_hours: 24,
            files_min_free_bytes: 0,
        },
    ));
    let roots = files.roots("default").unwrap();
    Node {
        url,
        host,
        client,
        host_id,
        session,
        other_session,
        files,
        roots,
        tracker: PullTracker::new(),
        desktop: Arc::new(FakeDesktop::default()),
        keyboard: AsyncMutex::new(()),
        _dir: dir,
    }
}

impl Node {
    fn ctx(&self) -> PullCtx {
        PullCtx {
            fabric: Arc::new(HostFabric {
                client: self.host.clone(),
                host_id: self.host_id,
            }),
            tracker: self.tracker.clone(),
            max_file_bytes: hexactra_core::transfer::TRANSFER_FILE_MAX_BYTES,
        }
    }

    async fn accept_as(&self, session: Uuid, browser: &FakeBrowser) -> OperationResult {
        save_dialog::accept(
            &self.ctx(),
            self.desktop.as_ref(),
            browser,
            &self.keyboard,
            &self.files,
            &AcceptRequest {
                profile: "default",
                session,
                deadline: Utc::now() + chrono::Duration::seconds(30),
            },
        )
        .await
    }

    async fn accept(&self, browser: &FakeBrowser) -> OperationResult {
        self.accept_as(self.session, browser).await
    }

    async fn pull_as(&self, session: Uuid, save_id: Uuid) -> OperationResult {
        save_dialog::pull(
            &self.ctx(),
            &self.files,
            &SavePullRequest {
                profile: "default",
                session,
                save_id,
                deadline: Utc::now() + chrono::Duration::seconds(60),
            },
        )
        .await
    }

    /// A page's Save dialog with `proposes` in its name field.
    fn picker(&self, proposes: Option<&str>) {
        *self.desktop.open.lock().unwrap() = true;
        *self.desktop.proposes.lock().unwrap() = proposes.map(String::from);
    }

    fn typed(&self) -> Vec<PathBuf> {
        self.desktop.typed.lock().unwrap().clone()
    }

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

    /// Whatever is left under the node's staging directory.
    fn staged(&self) -> Vec<PathBuf> {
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
        walk(self.roots.staging_root(), &mut out);
        out
    }
}

fn nothing_waits() -> Value {
    json!({ "awaiting": [], "other": 0 })
}

fn accepted(r: &OperationResult) -> SaveDialogResult {
    assert!(r.ok, "{:?}", r.error);
    serde_json::from_value(r.result.clone().unwrap()).unwrap()
}

fn pulled(r: &OperationResult) -> DownloadPullResult {
    assert!(r.ok, "{:?}", r.error);
    serde_json::from_value(r.result.clone().unwrap()).unwrap()
}

/// The code a failure reports; its text never holds a path.
fn code_of(r: &OperationResult) -> String {
    assert!(!r.ok, "{:?}", r.result);
    assert!(r.result.is_none());
    let text = r.error.clone().unwrap();
    assert!(!text.contains('/'), "an error never holds a path: {text}");
    text.split(':').next().unwrap().to_string()
}

#[tokio::test]
async fn with_no_dialog_on_screen_nothing_is_typed() {
    let n = node().await;
    let r = n.accept(&FakeBrowser::new(nothing_waits())).await;
    assert_eq!(code_of(&r), codes::NO_SAVE_DIALOG);
    assert!(n.typed().is_empty());
    assert_eq!(*n.desktop.accepted.lock().unwrap(), 0);
    assert!(n.staged().is_empty(), "no directory is made for nothing");
    assert_eq!(n.tracker.open_saves(), 0);

    // No browser process to own a dialog: the same answer, and the
    // extension is not even asked.
    *n.desktop.open.lock().unwrap() = true;
    let mut gone = FakeBrowser::new(nothing_waits());
    gone.pid = None;
    assert_eq!(code_of(&n.accept(&gone).await), codes::NO_SAVE_DIALOG);
    assert!(gone.asked.lock().unwrap().is_empty());
    assert!(n.typed().is_empty());
}

#[tokio::test]
async fn a_downloads_own_dialog_is_accepted_with_enter_and_no_path() {
    let n = node().await;
    *n.desktop.open.lock().unwrap() = true;
    let browser = FakeBrowser::new(json!({ "awaiting": [12, 14], "other": 0 }));
    let r = accepted(&n.accept(&browser).await);
    assert_eq!(r.kind, SaveDialogKind::Download);
    assert_eq!(r.download_ids, vec![12, 14]);
    assert_eq!((r.save_id, r.name), (None, None));
    assert_eq!(*n.desktop.accepted.lock().unwrap(), 1);
    // Nothing was typed, and nothing is kept for a `save_pull`.
    assert!(n.typed().is_empty());
    assert!(n.staged().is_empty());
    assert_eq!(n.tracker.open_saves(), 0);
    // The extension was asked for this session only.
    assert_eq!(*browser.asked.lock().unwrap(), vec![n.session]);

    // A dialog that does not close is left open: closing it would cancel
    // the download.
    *n.desktop.open.lock().unwrap() = true;
    *n.desktop.stuck.lock().unwrap() = true;
    assert_eq!(code_of(&n.accept(&browser).await), codes::NO_SAVE_DIALOG);
    assert_eq!(*n.desktop.dismissed.lock().unwrap(), 0);
    assert!(n.typed().is_empty());
}

#[tokio::test]
async fn a_dialog_of_a_download_that_is_not_the_sessions_is_left_alone() {
    let n = node().await;
    *n.desktop.open.lock().unwrap() = true;
    for state in [
        json!({ "awaiting": [], "other": 1 }),
        // One of the session's waits too: which dialog is whose cannot be told.
        json!({ "awaiting": [3], "other": 1 }),
    ] {
        let r = n.accept(&FakeBrowser::new(state)).await;
        assert_eq!(code_of(&r), codes::NO_SAVE_DIALOG);
    }
    assert!(n.typed().is_empty());
    assert_eq!(*n.desktop.accepted.lock().unwrap(), 0);
    assert_eq!(*n.desktop.dismissed.lock().unwrap(), 0);
    assert!(
        *n.desktop.open.lock().unwrap(),
        "the dialog is still theirs"
    );
}

#[tokio::test]
async fn a_pages_save_dialog_gets_a_path_the_agent_built() {
    let n = node().await;
    // Whatever the page suggests, the typed path is directly inside the
    // session's own directory.
    for proposes in [
        Some("../../x"),
        Some("/etc/cron.d/job"),
        Some("..\\..\\boot.ini"),
        Some(".."),
        Some("~/.ssh/authorized_keys"),
        Some("report 2026.csv"),
        None,
    ] {
        n.picker(proposes);
        let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
        assert_eq!(r.kind, SaveDialogKind::File);
        let id = r.save_id.expect("a save id");
        let name = r.name.expect("a name");
        let typed = n.typed().pop().unwrap();
        let dir = n.roots.native_save_dir(n.session, id);
        assert_eq!(typed, dir.join(&name), "{proposes:?}");
        assert_eq!(typed.parent(), Some(dir.as_path()), "{proposes:?}");
        assert!(typed.starts_with(n.roots.session_staging(n.session)));
        assert!(
            typed.components().all(|c| !matches!(
                c,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )),
            "{typed:?}"
        );
        assert!(
            dir.is_dir(),
            "the directory exists before the path is typed"
        );
        // Outside everything Chrome's picker refuses: not in a profile.
        assert!(!typed.starts_with(n._dir.path().join("profiles")));
    }
    assert_eq!(n.typed().len(), 7);
    assert_eq!(*n.desktop.accepted.lock().unwrap(), 0);
}

/// `xdotool` types a character the keyboard has no key for through a key
/// remapped on the fly, and one such character was seen dropped on real
/// Chrome. So only plain ASCII is typed; the file keeps its own name in
/// what the node reports.
#[tokio::test]
async fn a_name_that_is_not_plain_ascii_is_typed_as_a_plain_one_and_reported_as_itself() {
    let n = node().await;
    n.picker(Some("résumé 履歴書.txt"));
    let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
    let id = r.save_id.unwrap();
    assert_eq!(r.name.as_deref(), Some("résumé 履歴書.txt"));
    let dir = n.roots.native_save_dir(n.session, id);
    let typed = n.typed().pop().unwrap();
    assert_eq!(typed, dir.join("file.txt"));
    assert!(typed.to_str().unwrap().is_ascii());
    // The page writes where the dialog was pointed; the pull names the
    // file as the dialog proposed it.
    std::fs::write(&typed, "cv").unwrap();
    let got = pulled(&n.pull_as(n.session, id).await);
    assert_eq!(got.name, "résumé 履歴書.txt");
    assert_eq!(got.sha256, sha(b"cv"));
    assert_eq!(n.content(got.transfer_id).await, b"cv");
}

#[tokio::test]
async fn the_saved_file_is_pulled_once_the_page_has_written_it() {
    let n = node().await;
    n.picker(Some("export.csv"));
    let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
    let (id, name) = (r.save_id.unwrap(), r.name.unwrap());
    assert_eq!(name, "export.csv");
    let dir = n.roots.native_save_dir(n.session, id);
    let file = dir.join(&name);

    // Nothing written yet; then the empty file the picker creates; then
    // Chrome's swap file while the page writes.
    assert_eq!(
        code_of(&n.pull_as(n.session, id).await),
        codes::SAVE_NOT_WRITTEN
    );
    std::fs::write(&file, b"").unwrap();
    assert_eq!(
        code_of(&n.pull_as(n.session, id).await),
        codes::SAVE_NOT_WRITTEN
    );
    let swap = dir.join(format!("{name}.crswap"));
    std::fs::write(&swap, b"a,b\n1,").unwrap();
    assert_eq!(
        code_of(&n.pull_as(n.session, id).await),
        codes::SAVE_NOT_WRITTEN
    );

    // Another session cannot name it, and an unknown id is nobody's.
    assert_eq!(
        code_of(&n.pull_as(n.other_session, id).await),
        codes::SAVE_NOT_FOUND
    );
    assert_eq!(
        code_of(&n.pull_as(n.session, Uuid::new_v4()).await),
        codes::SAVE_NOT_FOUND
    );

    // The page closes its writer: Chrome renames the swap file.
    let bytes = b"a,b\n1,2\n";
    std::fs::write(&swap, bytes).unwrap();
    std::fs::rename(&swap, &file).unwrap();
    let got = pulled(&n.pull_as(n.session, id).await);
    assert_eq!(got.name, "export.csv");
    assert_eq!(got.size, bytes.len() as u64);
    assert_eq!(got.sha256, sha(bytes));
    assert_eq!(got.mime_hint, "");
    assert_eq!(got.origin_domain, None);
    assert_eq!(n.content(got.transfer_id).await, bytes);
    // The file and its directory left the node, and it is pulled once.
    assert!(!dir.exists());
    assert!(n.staged().is_empty());
    assert_eq!(
        code_of(&n.pull_as(n.session, id).await),
        codes::SAVE_NOT_FOUND
    );
    assert_eq!(n.tracker.open_saves(), 0);
}

#[tokio::test]
async fn a_directory_that_holds_anything_but_one_file_is_refused_unread() {
    let n = node().await;
    let outside = n._dir.path().join("secret.txt");
    std::fs::write(&outside, b"not the session's").unwrap();

    // A link where the file should be.
    n.picker(Some("a.txt"));
    let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
    let id = r.save_id.unwrap();
    let dir = n.roots.native_save_dir(n.session, id);
    std::os::unix::fs::symlink(&outside, dir.join("a.txt")).unwrap();
    assert_eq!(code_of(&n.pull_as(n.session, id).await), "PATH_REFUSED");

    // Two files: the agent typed one path.
    n.picker(Some("b.txt"));
    let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
    let id = r.save_id.unwrap();
    let dir = n.roots.native_save_dir(n.session, id);
    std::fs::write(dir.join("b.txt"), b"one").unwrap();
    std::fs::write(dir.join("c.txt"), b"two").unwrap();
    assert_eq!(code_of(&n.pull_as(n.session, id).await), "PATH_REFUSED");

    // The session ended and its files were swept: there is nothing to pull.
    n.picker(Some("d.txt"));
    let r = accepted(&n.accept(&FakeBrowser::new(nothing_waits())).await);
    let id = r.save_id.unwrap();
    n.files.end_session(n.session);
    assert_eq!(
        code_of(&n.pull_as(n.session, id).await),
        codes::SAVE_NOT_FOUND
    );
    assert!(n.staged().is_empty());
}

#[tokio::test]
async fn a_dialog_that_cannot_take_the_path_leaves_nothing_behind() {
    let n = node().await;
    // The Save picker would refuse the node's directory: say so, close it.
    n.picker(Some("a.txt"));
    *n.desktop.refuses.lock().unwrap() = true;
    let r = n.accept(&FakeBrowser::new(nothing_waits())).await;
    assert_eq!(code_of(&r), codes::NO_SAVE_DIALOG);
    assert!(n.typed().is_empty());
    assert_eq!(*n.desktop.dismissed.lock().unwrap(), 1);
    assert_eq!(n.tracker.open_saves(), 0);
    let dirs = std::fs::read_dir(n.roots.session_staging(n.session))
        .map(|d| d.count())
        .unwrap_or(0);
    assert_eq!(dirs, 0, "the directory made for the file is removed");

    // A dialog that did not close after the answer (not a Save dialog).
    *n.desktop.refuses.lock().unwrap() = false;
    *n.desktop.stuck.lock().unwrap() = true;
    n.picker(Some("a.txt"));
    let r = n.accept(&FakeBrowser::new(nothing_waits())).await;
    assert_eq!(code_of(&r), codes::NO_SAVE_DIALOG);
    assert_eq!(n.tracker.open_saves(), 0);
    let dirs = std::fs::read_dir(n.roots.session_staging(n.session))
        .map(|d| d.count())
        .unwrap_or(0);
    assert_eq!(dirs, 0);
}

#[tokio::test]
async fn an_extension_older_than_the_action_is_unsupported() {
    let n = node().await;
    n.picker(Some("a.txt"));
    let old = FakeBrowser::failing("unsupported action save_dialog_state");
    let r = n.accept(&old).await;
    assert!(!r.ok);
    let text = r.error.unwrap();
    assert!(text.starts_with("unsupported: "), "{text}");
    assert!(text.contains("hexactra agent update"), "{text}");
    assert!(n.typed().is_empty());
}

/// Through the control plane: both actions reach a host that named the
/// capability, also for a session with allowed sites, and are refused at
/// once for a host that did not.
#[tokio::test]
async fn the_control_plane_hands_the_actions_only_to_a_capable_host() {
    let n = node().await;
    n.picker(Some("x.bin"));
    let acting = {
        let (client, session) = (n.client.clone(), n.session);
        tokio::spawn(async move {
            client
                .act(
                    session,
                    RemoteAction::SaveDialogAccept {},
                    Some(Duration::from_secs(30)),
                )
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
    assert_eq!(dispatched.action, RemoteAction::SaveDialogAccept {});
    // The session is confined to allowed sites, and the step still runs.
    assert_eq!(dispatched.allowed_domains, vec!["example.com".to_string()]);
    let result = n
        .accept_as(dispatched.session_id, &FakeBrowser::new(nothing_waits()))
        .await;
    n.host
        .report(n.host_id, dispatched.id, &result)
        .await
        .unwrap();
    let op = acting.await.unwrap();
    assert_eq!(op.state, OperationState::Succeeded, "{:?}", op.error);
    let got: SaveDialogResult = serde_json::from_value(op.result.unwrap()).unwrap();
    assert_eq!(got.kind, SaveDialogKind::File);
    // The operation's result holds an id and a name: never the node's path.
    let text = serde_json::to_string(&got).unwrap();
    assert!(
        !text.contains("native-") && !text.contains("staging"),
        "{text}"
    );

    let old = HostClient::new(&n.url, OPERATOR)
        .unwrap()
        .with_caps(&[HOST_CAP_UPLOAD_FILE, HOST_CAP_DOWNLOAD_PULL]);
    let old_id = register(&old, "old node").await;
    let session = new_session(&n.client, old_id, &[]).await;
    for action in [
        RemoteAction::SaveDialogAccept {},
        RemoteAction::SavePull {
            save_id: Uuid::new_v4(),
        },
        RemoteAction::PrintPdf {
            landscape: None,
            background: None,
            tab_id: None,
        },
    ] {
        let kind = action.kind();
        let refused = n
            .client
            .act(session, action, Some(Duration::from_secs(5)))
            .await
            .unwrap();
        assert_eq!(refused.state, OperationState::Failed, "{kind}");
        let error = refused.error.unwrap();
        assert!(error.starts_with("unsupported: "), "{kind}: {error}");
        assert!(error.contains("hexactra agent update"), "{kind}: {error}");
    }
    assert_eq!(old.poll(old_id, &status(), SHORT).await.unwrap(), None);
}

/// The page as a PDF is a picture of the page, and answering a dialog acts
/// on the desktop: neither runs while the session waits for its person.
#[tokio::test]
async fn an_open_handoff_refuses_the_pdf_and_the_dialog_step() {
    let n = node().await;
    for input in ["secret", "confirm"] {
        let req: hexactra_core::remote::CreateHandoffRequest = serde_json::from_value(json!({
            "kind": "other",
            "prompt": "Type the code",
            "input": input,
        }))
        .unwrap();
        let h = n.client.create_handoff(n.session, &req).await.unwrap();
        for action in [
            RemoteAction::PrintPdf {
                landscape: None,
                background: None,
                tab_id: None,
            },
            RemoteAction::SaveDialogAccept {},
        ] {
            let kind = action.kind();
            let refused = n
                .client
                .act(n.session, action, Some(Duration::from_secs(5)))
                .await
                .unwrap_err();
            assert!(
                matches!(&refused, ClientError::Api { status: 409, code, .. } if code == "handoff_pending"),
                "{input} {kind}: {refused:?}"
            );
        }
        n.client.cancel_handoff(h.handoff.id).await.unwrap();
    }
    assert_eq!(
        n.host.poll(n.host_id, &status(), SHORT).await.unwrap(),
        None
    );
}
