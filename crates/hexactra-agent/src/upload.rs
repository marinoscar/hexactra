//! The `upload_file` action on the node (E57.15, #1149;
//! `docs/decisions/agent-files.md`, sections 7 and 8).
//!
//! The control message names files by handle. The agent runs the action
//! itself, in three steps:
//!
//! 1. **Stage.** For each file: read the `down` transfer's record, check it
//!    is a complete transfer of this very session, stream its bytes into
//!    `<staging>/<session>/<upload id>/<name>` (0600 in 0700 directories,
//!    #1143) and check the size and the sha256 of what arrived. Nothing is
//!    handed to the browser unless every file passed. The profile's `busy`
//!    lock is **not** held here: a large fetch must not hold up the
//!    browser.
//! 2. **Set.** Ask the extension to put the staged paths on the target
//!    (`upload_set`); when it answers that only the native file dialog can,
//!    type the staged path into that dialog (`xdotool`, an argument vector)
//!    and ask the extension what the field now holds (`upload_check`). The
//!    caller holds the profile's `busy` lock for this step.
//! 3. **Clean up.** When nothing was set (a failure, a timeout, a cancelled
//!    task) the upload's staging directory is deleted at once:
//!    [`StagedUpload`] removes it when dropped. When the files **were** set,
//!    they stay until the session ends ([`StagedUpload::keep`]; the
//!    session's whole staging directory goes at session end, #1143, and the
//!    janitor removes anything older than `files_keep_hours`). Chrome does
//!    not copy a picked file: the page reads it from the staged path when
//!    the site sends it, which for a form is when it is submitted, after
//!    this action has answered. Deleting it earlier made the site's upload
//!    fail (seen on real Chrome: the second of two files was gone before
//!    the page read it). This corrects the issue's "delete when the
//!    extension reports the result".
//!
//! No byte and no node path leaves this module towards the control plane:
//! the result is built here from counts and closed lists, an error is a
//! code with a fixed sentence, and anything the browser said is scrubbed of
//! the staging path. Logs hold counts and sizes, never a name.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use hexactra_client::{ClientError, HostClient};
use hexactra_core::remote::{
    sanitize_upload_name, upload_error_codes as codes, upload_mechanisms as mechanisms,
    BlockedNavigation, OperationResult, RemoteAction, UploadFileRef, UploadFileResult,
    UploadTarget,
};
use hexactra_core::transfer::{TransferDirection, TransferState};
use hexactra_desktop_input::file_dialog::{self, DialogError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::browser_bridge::BrowserBridge;
use crate::files::{FileRoots, FilesError, NodeFiles};

/// How often a broken content read is resumed from where it stopped.
const FETCH_ATTEMPTS: u32 = 4;
/// Kept back from the action's deadline for step 2 and the report.
const STAGE_MARGIN: Duration = Duration::from_secs(8);

/// A typed `upload_file` failure: a code of the closed list and a fixed
/// sentence. Never page text, never a path, never a file name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadFailure {
    pub code: &'static str,
    pub message: String,
}

impl UploadFailure {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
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

fn failed(error: String, navigation_blocked: Vec<BlockedNavigation>) -> OperationResult {
    OperationResult {
        ok: false,
        result: None,
        error: Some(error),
        navigation_blocked,
        downloads_started: Vec::new(),
    }
}

impl From<UploadFailure> for OperationResult {
    fn from(f: UploadFailure) -> Self {
        failed(f.text(), Vec::new())
    }
}

/// The node's native file dialog, behind a seam so tests need no display.
#[async_trait::async_trait]
pub trait FileDialogs: Send + Sync {
    /// Type `path` into the open-file dialog of Chrome process `chrome_pid`.
    async fn answer(&self, chrome_pid: u32, path: &Path) -> Result<(), DialogError>;
    /// Close any file dialog that Chrome still shows. `expected`: a click
    /// is known to have just opened one, so wait for it to appear first.
    /// Returns how many were closed.
    async fn dismiss(&self, chrome_pid: u32, expected: bool) -> usize;
    /// Whether Chrome's own file picker (`showOpenFilePicker`) refuses
    /// `path` for this browser: a file inside its profile, its cache or
    /// its home's settings and data directories (`picker_refused_dirs`).
    /// directory. A file field's dialog has no such rule.
    fn picker_refuses(&self, chrome_pid: u32, path: &Path) -> bool {
        file_dialog::picker_refuses(chrome_pid, path)
    }
}

/// The real dialogs: X window properties, keys through `xdotool`.
pub struct XdotoolDialogs;

#[async_trait::async_trait]
impl FileDialogs for XdotoolDialogs {
    async fn answer(&self, chrome_pid: u32, path: &Path) -> Result<(), DialogError> {
        file_dialog::answer_open_dialog(chrome_pid, path, file_dialog::DIALOG_APPEAR).await
    }

    async fn dismiss(&self, chrome_pid: u32, expected: bool) -> usize {
        if expected {
            file_dialog::dismiss_expected_dialog(chrome_pid, file_dialog::DIALOG_APPEAR).await
        } else {
            file_dialog::dismiss_dialogs(chrome_pid).await
        }
    }
}

/// What an upload needs besides the browser: where the bytes come from.
#[derive(Clone)]
pub struct UploadCtx {
    pub client: HostClient,
    pub host_id: Uuid,
    pub dialogs: Arc<dyn FileDialogs>,
}

impl UploadCtx {
    pub fn new(client: HostClient, host_id: Uuid) -> Self {
        Self {
            client,
            host_id,
            dialogs: Arc::new(XdotoolDialogs),
        }
    }
}

/// One file staged on the node.
#[derive(Debug, Clone)]
pub struct StagedFile {
    /// The canonical path Chrome is given. Never reported.
    pub path: PathBuf,
    /// The sanitised name: the last component of `path`.
    pub name: String,
    pub size: u64,
}

/// The staged files of one upload. Dropping it deletes the upload's
/// staging directory (step 3) unless [`Self::keep`] was called: a failure,
/// a timeout and a cancelled task leave nothing on the node.
pub struct StagedUpload {
    roots: FileRoots,
    session: Uuid,
    upload_id: Uuid,
    pub files: Vec<StagedFile>,
    kept: bool,
}

impl StagedUpload {
    /// The directory the files are in.
    pub fn dir(&self) -> PathBuf {
        self.roots.upload_dir(self.session, self.upload_id)
    }

    /// The page holds these files now and reads them when its site sends
    /// them: leave them until the session ends (#1143 deletes the session's
    /// staging directory then; the janitor, anything older than its keep
    /// time).
    pub fn keep(mut self) {
        self.kept = true;
    }
}

impl Drop for StagedUpload {
    fn drop(&mut self) {
        if self.kept {
            return;
        }
        if let Err(e) = self.roots.remove_upload(self.session, self.upload_id) {
            // The session's end and the janitor remove it later (#1143).
            tracing::warn!(error = %e, files = self.files.len(), "could not delete an upload's staging directory");
        }
    }
}

fn left(deadline: DateTime<Utc>) -> Duration {
    (deadline - Utc::now()).to_std().unwrap_or(Duration::ZERO)
}

fn not_this_sessions() -> UploadFailure {
    UploadFailure::new(
        codes::TRANSFER_FAILED,
        "a file's transfer is not a complete transfer to this session's node",
    )
}

/// Step 1: fetch every file into the upload's staging directory and check
/// it. On any failure nothing stays on disk.
pub async fn stage(
    ctx: &UploadCtx,
    files: &Arc<NodeFiles>,
    profile: &str,
    session: Uuid,
    refs: &[UploadFileRef],
    deadline: DateTime<Utc>,
) -> Result<StagedUpload, UploadFailure> {
    let Some(roots) = files.roots(profile) else {
        return Err(UploadFailure::new(
            codes::TRANSFER_FAILED,
            "this node has no files directory for the session's profile",
        ));
    };
    let total: u64 = refs.iter().map(|f| f.size).sum();
    {
        let files = files.clone();
        let profile = profile.to_string();
        match tokio::task::spawn_blocking(move || files.check_disk(&profile, total)).await {
            Ok(Ok(())) => {}
            Ok(Err(FilesError::DiskFull(_))) => {
                return Err(UploadFailure::new(
                    codes::NODE_DISK_FULL,
                    "the node's disk is too full to stage the files",
                ))
            }
            Ok(Err(_)) | Err(_) => {
                return Err(UploadFailure::new(
                    codes::TRANSFER_FAILED,
                    "the node's staging directory cannot be used",
                ))
            }
        }
    }
    let mut staged = StagedUpload {
        roots,
        session,
        upload_id: Uuid::new_v4(),
        files: Vec::with_capacity(refs.len()),
        kept: false,
    };
    let budget = left(deadline).saturating_sub(STAGE_MARGIN);
    let fetch_all = async {
        for f in refs {
            let file = fetch_one(ctx, &staged, f).await?;
            staged.files.push(file);
        }
        Ok::<(), UploadFailure>(())
    };
    match tokio::time::timeout(budget, fetch_all).await {
        Ok(Ok(())) => {}
        // `staged` is dropped here: the directory is deleted.
        Ok(Err(e)) => return Err(e),
        Err(_) => {
            return Err(UploadFailure::new(
                codes::TRANSFER_FAILED,
                "the files were not fetched to the node in time",
            ))
        }
    }
    tracing::info!(
        files = staged.files.len(),
        bytes = total,
        "upload files staged"
    );
    Ok(staged)
}

async fn fetch_one(
    ctx: &UploadCtx,
    staged: &StagedUpload,
    f: &UploadFileRef,
) -> Result<StagedFile, UploadFailure> {
    let name = sanitize_upload_name(&f.name);
    if name.is_empty() {
        return Err(UploadFailure::new(
            codes::TRANSFER_FAILED,
            "a file has no usable name",
        ));
    }
    // The transfer must be this session's: the host routes only say it is
    // on this host.
    let view = match ctx.client.transfer(ctx.host_id, f.transfer_id).await {
        Ok(v) => v,
        Err(ClientError::Api { status: 404, .. }) => return Err(not_this_sessions()),
        Err(_) => {
            return Err(UploadFailure::new(
                codes::TRANSFER_FAILED,
                "the transfer store could not be reached",
            ))
        }
    };
    if view.session_id != staged.session
        || view.direction != TransferDirection::Down
        || view.state != TransferState::Complete
    {
        return Err(not_this_sessions());
    }
    if view.size != f.size {
        return Err(UploadFailure::new(
            codes::FILE_CORRUPT,
            "a file's size is not the size the action declared",
        ));
    }
    let created = {
        let roots = staged.roots.clone();
        let (session, upload_id, name) = (staged.session, staged.upload_id, name.clone());
        tokio::task::spawn_blocking(move || roots.create_staged(session, upload_id, &name)).await
    };
    let confined = match created {
        Ok(Ok(c)) => c,
        _ => {
            return Err(UploadFailure::new(
                codes::TRANSFER_FAILED,
                "a file could not be staged on the node",
            ))
        }
    };
    let path = confined.path.clone();
    let mut out = tokio::fs::File::from_std(confined.file);
    let mut hasher = Sha256::new();
    let mut written: u64 = 0;
    let mut attempt = 0;
    'fetch: loop {
        attempt += 1;
        let broken = match ctx
            .client
            .transfer_content(ctx.host_id, f.transfer_id, written)
            .await
        {
            Ok(mut resp) => loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        written += chunk.len() as u64;
                        if written > f.size {
                            return Err(UploadFailure::new(
                                codes::FILE_CORRUPT,
                                "a file is larger than the action declared",
                            ));
                        }
                        hasher.update(&chunk);
                        if out.write_all(&chunk).await.is_err() {
                            return Err(UploadFailure::new(
                                codes::NODE_DISK_FULL,
                                "the node could not write a staged file",
                            ));
                        }
                    }
                    Ok(None) => break 'fetch,
                    Err(_) => break true,
                }
            },
            Err(ClientError::Api { status: 404, .. }) => return Err(not_this_sessions()),
            // A complete file read from its end: nothing is left.
            Err(ClientError::Api { status: 416, .. }) if written == f.size => break 'fetch,
            Err(_) => true,
        };
        if broken && (attempt >= FETCH_ATTEMPTS || written >= f.size) {
            if written == f.size {
                break;
            }
            return Err(UploadFailure::new(
                codes::TRANSFER_FAILED,
                "a file could not be read from the transfer store",
            ));
        }
        tokio::time::sleep(Duration::from_millis(300 * attempt as u64)).await;
    }
    if out.flush().await.is_err() {
        return Err(UploadFailure::new(
            codes::NODE_DISK_FULL,
            "the node could not write a staged file",
        ));
    }
    drop(out);
    if written != f.size {
        return Err(UploadFailure::new(
            codes::FILE_CORRUPT,
            "a file is shorter than the action declared",
        ));
    }
    if hex::encode(hasher.finalize()) != f.sha256 {
        return Err(UploadFailure::new(
            codes::FILE_CORRUPT,
            "a file's bytes do not have the sha256 the action declared",
        ));
    }
    Ok(StagedFile {
        path,
        name,
        size: f.size,
    })
}

/// Remove the staging directory from anything the browser said.
fn scrub(text: &str, staged: &StagedUpload) -> String {
    let mut out = text.to_string();
    for f in &staged.files {
        if let Some(p) = f.path.to_str() {
            out = out.replace(p, "[staged file]");
        }
    }
    for dir in [staged.dir(), staged.roots.staging_root().to_path_buf()] {
        if let Some(d) = dir.to_str() {
            out = out.replace(d, "[staging]");
        }
    }
    out
}

/// What the extension's error becomes: a code of the closed list is kept
/// with its sentence; an extension older than the action is `unsupported`;
/// anything else is an ordinary failure, without the staging path.
fn browser_error(error: Option<String>, staged: &StagedUpload) -> String {
    let text = error.unwrap_or_else(|| "the browser did not say why".into());
    if text.contains("unsupported action") {
        return format!(
            "{}: this node's browser extension is older than the upload_file action; update the node (hexactra agent update)",
            codes::UNSUPPORTED
        );
    }
    scrub(&text, staged)
}

fn done(
    set: u64,
    mechanism: &'static str,
    field_accepts: Option<&str>,
    verified: bool,
    navigation_blocked: Vec<BlockedNavigation>,
) -> OperationResult {
    let result = UploadFileResult {
        set: u32::try_from(set).unwrap_or(u32::MAX),
        mechanism: mechanism.to_string(),
        field_accepts: field_accepts
            .map(|a| a.chars().take(500).collect::<String>())
            .filter(|a| !a.is_empty()),
        verified,
    };
    tracing::info!(set = result.set, mechanism, verified, "upload set");
    OperationResult {
        ok: true,
        result: serde_json::to_value(result).ok(),
        error: None,
        navigation_blocked,
        downloads_started: Vec::new(),
    }
}

fn target_json(target: &UploadTarget) -> Value {
    match target {
        UploadTarget::Selector { selector } => json!({ "selector": selector }),
        UploadTarget::Point { x, y } => json!({ "x": x, "y": y }),
    }
}

/// The browser process the bridge's extension runs in.
fn chrome_pid(bridge: &BrowserBridge) -> Option<u32> {
    file_dialog::chrome_pid_of(bridge.peer_pid()?, std::process::id())
}

/// What one upload acts on.
pub struct UploadRequest<'a> {
    pub session: Uuid,
    pub op_id: Uuid,
    pub target: &'a UploadTarget,
    pub tab_id: Option<i64>,
    pub deadline: DateTime<Utc>,
    pub allowed_domains: &'a [String],
}

/// Step 2: put the staged files on the target. The caller holds the
/// profile's `busy` lock; `desktop` is the node's one keyboard, taken only
/// while a native dialog is typed into.
pub async fn set_on_page(
    bridge: &BrowserBridge,
    desktop: &Mutex<()>,
    dialogs: &dyn FileDialogs,
    req: &UploadRequest<'_>,
    staged: &StagedUpload,
) -> OperationResult {
    // The extension announces a download that began for the session once, on
    // whichever frame comes next (#1144): what the upload's own frames
    // carried goes out on the upload's result.
    let mut started = Vec::new();
    let mut out = set_files(bridge, desktop, dialogs, req, staged, &mut started).await;
    started.truncate(hexactra_core::downloads::MAX_DOWNLOADS_STARTED);
    out.downloads_started = started;
    out
}

async fn set_files(
    bridge: &BrowserBridge,
    desktop: &Mutex<()>,
    dialogs: &dyn FileDialogs,
    req: &UploadRequest<'_>,
    staged: &StagedUpload,
    started: &mut Vec<hexactra_core::downloads::DownloadStarted>,
) -> OperationResult {
    let mut action = json!({
        "type": "upload_set",
        "target": target_json(req.target),
        "files": staged.files.iter().map(|f| json!({ "path": f.path, "name": f.name })).collect::<Vec<_>>(),
    });
    if let Some(tab) = req.tab_id {
        action["tab_id"] = json!(tab);
    }
    let r = bridge
        .execute_raw(
            Some(req.session),
            req.op_id,
            &action,
            req.deadline,
            req.allowed_domains,
        )
        .await;
    let chrome = chrome_pid(bridge);
    // A click may have opened a native dialog nobody will answer: close it.
    let close = |expected: bool| async move {
        if let Some(pid) = chrome {
            let _desk = desktop.lock().await;
            let closed = dialogs.dismiss(pid, expected).await;
            if closed > 0 {
                tracing::info!(closed, "closed a file dialog the upload left open");
            }
        }
    };
    let mut blocked = r.navigation_blocked;
    started.extend(r.downloads_started);
    if !r.ok {
        close(false).await;
        return failed(browser_error(r.error, staged), blocked);
    }
    let v = r.result.unwrap_or(Value::Null);
    let accepts = v.get("field_accepts").and_then(Value::as_str);
    if v.get("native_chooser").and_then(Value::as_bool) != Some(true) {
        let mechanism = match v.get("mechanism").and_then(Value::as_str) {
            Some(m) if m == mechanisms::INPUT => mechanisms::INPUT,
            Some(m) if m == mechanisms::CHOOSER => mechanisms::CHOOSER,
            Some(m) if m == mechanisms::DROP => mechanisms::DROP,
            _ => {
                close(false).await;
                return failed(
                    "the browser extension gave an answer this agent does not know; update the node (hexactra agent update)".into(),
                    blocked,
                );
            }
        };
        if mechanism != mechanisms::INPUT {
            close(false).await;
        }
        let set = v.get("set").and_then(Value::as_u64).unwrap_or(0);
        let verified = v.get("verified").and_then(Value::as_bool).unwrap_or(false);
        return done(set, mechanism, accepts, verified, blocked);
    }

    // Mechanism 4: the native dialog is open; only this agent can answer it.
    let access_off = v.get("reason").and_then(Value::as_str) == Some("file_access_off");
    let no_dialog = || {
        if access_off {
            UploadFailure::new(
                codes::FILE_ACCESS_OFF,
                "the extension has no access to file URLs and no file dialog opened: switch on \"Allow access to file URLs\" for the Hexactra extension on this node",
            )
        } else {
            UploadFailure::new(
                codes::CHOOSER_NOT_FOUND,
                "the page opened no file dialog of this session's browser",
            )
        }
    };
    let (Some(pid), [only]) = (chrome, staged.files.as_slice()) else {
        close(true).await;
        return failed(no_dialog().text(), blocked);
    };
    // Chrome's own file picker (`showOpenFilePicker`) refuses a file that
    // is inside the browser's profile directory, its cache directory,
    // `~/.config` or `~/.local/share`: it shows "this folder contains
    // system files" and the page gets nothing (seen on real Chrome 158).
    // A node stages outside all of them (#1174: beside the profiles, or in
    // the state directory), so this is a guard for a node set up some
    // other way (a state directory inside the cache, a Chrome with another
    // home): say so instead of typing a path that cannot work. A file
    // field's own dialog has no such rule.
    if !access_off && dialogs.picker_refuses(pid, &only.path) {
        close(true).await;
        return failed(
            UploadFailure::new(
                codes::CHOOSER_NOT_FOUND,
                "this page reads files through the browser's own file picker, which refuses a file from the directory this node stages uploads in (it is inside the browser's profile, cache, settings or data directory); the picker was closed",
            )
            .text(),
            blocked,
        );
    }
    let answered = {
        let _desk = desktop.lock().await; // one desktop, one keyboard
        dialogs.answer(pid, &only.path).await
    };
    match answered {
        Ok(()) => {}
        Err(DialogError::NotFound) => return failed(no_dialog().text(), blocked),
        Err(DialogError::NotAccepted) => {
            return failed(
                UploadFailure::new(
                    codes::CHOOSER_NOT_FOUND,
                    "the file dialog on the node is not one this agent knows how to answer; it was closed",
                )
                .text(),
                blocked,
            )
        }
        Err(DialogError::Unavailable(why)) => {
            close(true).await;
            return failed(
                UploadFailure::new(
                    codes::CHOOSER_NOT_FOUND,
                    format!(
                        "the node's file dialog could not be driven: {}",
                        scrub(&why, staged)
                    ),
                )
                .text(),
                blocked,
            );
        }
    }
    let mut check = json!({
        "type": "upload_check",
        "names": staged.files.iter().map(|f| f.name.clone()).collect::<Vec<_>>(),
    });
    if let Some(tab) = req.tab_id {
        check["tab_id"] = json!(tab);
    }
    let c = bridge
        .execute_raw(
            Some(req.session),
            Uuid::new_v4(),
            &check,
            req.deadline,
            req.allowed_domains,
        )
        .await;
    blocked.extend(c.navigation_blocked);
    started.extend(c.downloads_started);
    if !c.ok {
        return failed(browser_error(c.error, staged), blocked);
    }
    let cv = c.result.unwrap_or(Value::Null);
    done(
        cv.get("set").and_then(Value::as_u64).unwrap_or(1),
        mechanisms::NATIVE_CHOOSER,
        cv.get("field_accepts").and_then(Value::as_str).or(accepts),
        cv.get("verified").and_then(Value::as_bool).unwrap_or(false),
        blocked,
    )
}

/// The parts of an `upload_file` action, or `None` for any other action.
pub fn parts(action: &RemoteAction) -> Option<(&UploadTarget, &[UploadFileRef], Option<i64>)> {
    match action {
        RemoteAction::UploadFile {
            target,
            files,
            tab_id,
        } => Some((target, files.as_slice(), *tab_id)),
        _ => None,
    }
}

/// Run an `upload_file` action against one bridge (attach mode: the
/// person's own Chrome, whose actions already run one at a time).
#[allow(clippy::too_many_arguments)]
pub async fn run_on_bridge(
    ctx: &UploadCtx,
    files: &Arc<NodeFiles>,
    profile: &str,
    bridge: &BrowserBridge,
    desktop: &Mutex<()>,
    session: Uuid,
    op_id: Uuid,
    action: &RemoteAction,
    deadline: DateTime<Utc>,
    allowed_domains: &[String],
) -> OperationResult {
    let Some((target, refs, tab_id)) = parts(action) else {
        return failed("not an upload_file action".into(), Vec::new());
    };
    let staged = match stage(ctx, files, profile, session, refs, deadline).await {
        Ok(s) => s,
        Err(e) => {
            tracing::info!(code = e.code, "upload refused before the browser");
            return e.into();
        }
    };
    let req = UploadRequest {
        session,
        op_id,
        target,
        tab_id,
        deadline,
        allowed_domains,
    };
    let r = set_on_page(bridge, desktop, ctx.dialogs.as_ref(), &req, &staged).await;
    finish(staged, &r);
    r
}

/// Step 3: keep the staged files when the page took them, delete them now
/// when it did not.
pub fn finish(staged: StagedUpload, result: &OperationResult) {
    if result.ok {
        staged.keep();
    }
    // Otherwise `staged` is dropped here: the staging directory goes.
}
