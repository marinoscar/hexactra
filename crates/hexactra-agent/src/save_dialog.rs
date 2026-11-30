//! The native Save dialog on the node (E57.14, #1148;
//! `docs/decisions/agent-files.md`, section 8).
//!
//! Two actions, both run by the agent itself:
//!
//! **`save_dialog_accept`** answers the Save dialog the session's Chrome
//! shows. There are two such dialogs, and the action names neither a path
//! nor a file name:
//!
//! - *A download's own dialog* ("Ask where to save each file" is on in a
//!   person's Chrome; the extension reports the download as
//!   `awaiting_save_dialog`). It already points at the path the download was
//!   routed to, so the agent presses Enter and types nothing. The download
//!   then completes and is pulled like any other.
//! - *The dialog of a page's `showSaveFilePicker`.* The agent reads the name
//!   the dialog proposes, sanitises it to one path component, and types the
//!   path `<staging>/<session>/native-<id>/<name>`: a directory it just
//!   created, named by ids. The page then writes the file there. A name
//!   that is not plain ASCII is typed as `file.<ext>` and the file is
//!   still reported under its own name ([`typed_name`]).
//!
//! Which of the two is on screen is decided from the extension's word on the
//! session's downloads (`save_dialog_state`), never from a window title. A
//! dialog that waits for a download that is **not** this session's (the
//! person's own, or another session's) is left alone: `NO_SAVE_DIALOG`.
//!
//! Unlike a model's `desktop_*` action, this is allowed in a session
//! confined to allowed sites, because it can act only on that session's
//! Chrome: the window must be a dialog of the profile's Chrome process and
//! transient for one of its windows (`hexactra_desktop_input::file_dialog`),
//! keys go through `xdotool` with an argument vector under the node's
//! desktop mutex, and with no such dialog nothing is typed.
//!
//! **`save_pull`** moves the file the page wrote off the node, as
//! `download_pull` moves a download: the same stream to the transfer store,
//! the same resume after `TRANSFER_FAILED`, the same result. While the page
//! is still writing (no file, an empty file, or Chrome's swap file beside
//! it) it answers `SAVE_NOT_WRITTEN` and may be sent again.
//!
//! No byte and no node path leaves this module towards the control plane.

use std::path::Path;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use hexactra_core::downloads::{
    pull_codes, save_codes as codes, DownloadPullResult, SaveDialogKind, SaveDialogResult,
};
use hexactra_core::remote::{sanitize_upload_name, OperationResult, UNSUPPORTED};
use hexactra_desktop_input::file_dialog::{self, DialogError};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::browser_bridge::BrowserBridge;
use crate::download_pull::{PullCtx, PullFailure};
use crate::files::roots::{NativeSave, SWAP_SUFFIX};
use crate::files::{ConfineError, FilesError, NodeFiles};

/// The longest name the agent types, in bytes: Chrome appends its swap
/// suffix to it while the page writes.
pub const MAX_SAVE_NAME_BYTES: usize = 200;
/// The name of a file whose dialog proposed none this agent can use.
pub const DEFAULT_SAVE_NAME: &str = "file";

/// The node's Save dialog, behind a seam so tests need no display.
#[async_trait::async_trait]
pub trait SaveDialogs: Send + Sync {
    /// The one file dialog of Chrome process `chrome_pid`.
    async fn find(&self, chrome_pid: u32) -> Result<u32, DialogError>;
    /// Accept the dialog as it stands (Enter, nothing typed).
    async fn accept(&self, chrome_pid: u32, dialog: u32) -> Result<(), DialogError>;
    /// Select the dialog's name field and read the name it proposes.
    async fn name(&self, dialog: u32) -> Result<Option<String>, DialogError>;
    /// Type `path` over the selected name and accept.
    async fn answer(&self, chrome_pid: u32, dialog: u32, path: &Path) -> Result<(), DialogError>;
    /// Close any file dialog Chrome still shows.
    async fn dismiss(&self, chrome_pid: u32) -> usize;
    /// Whether Chrome's Save picker refuses to write at `path`: the same
    /// directories its Open picker refuses to read from (measured, #1148).
    fn picker_refuses(&self, chrome_pid: u32, path: &Path) -> bool {
        file_dialog::picker_refuses(chrome_pid, path)
    }
}

/// The real dialog: X window properties, keys through `xdotool`.
pub struct XdotoolSaveDialogs;

#[async_trait::async_trait]
impl SaveDialogs for XdotoolSaveDialogs {
    async fn find(&self, chrome_pid: u32) -> Result<u32, DialogError> {
        file_dialog::only_dialog(chrome_pid).await
    }

    async fn accept(&self, chrome_pid: u32, dialog: u32) -> Result<(), DialogError> {
        file_dialog::accept_dialog(chrome_pid, dialog).await
    }

    async fn name(&self, dialog: u32) -> Result<Option<String>, DialogError> {
        file_dialog::select_save_name(dialog).await
    }

    async fn answer(&self, chrome_pid: u32, dialog: u32, path: &Path) -> Result<(), DialogError> {
        file_dialog::answer_save_dialog(chrome_pid, dialog, path).await
    }

    async fn dismiss(&self, chrome_pid: u32) -> usize {
        file_dialog::dismiss_dialogs(chrome_pid).await
    }
}

/// The session's browser, as `save_dialog_accept` asks it: one short frame.
#[async_trait::async_trait]
pub trait SaveBrowser: Send + Sync {
    /// The Chrome browser process, when it can be told.
    fn chrome_pid(&self) -> Option<u32>;
    /// Send the extension-internal `save_dialog_state` for the session.
    async fn state(&self, session: Uuid, deadline: DateTime<Utc>) -> OperationResult;
}

/// The real browser: the profile's bridge.
pub struct BridgeSaveBrowser<'a> {
    pub bridge: &'a BrowserBridge,
    pub allowed_domains: &'a [String],
}

#[async_trait::async_trait]
impl SaveBrowser for BridgeSaveBrowser<'_> {
    fn chrome_pid(&self) -> Option<u32> {
        file_dialog::chrome_pid_of(self.bridge.peer_pid()?, std::process::id())
    }

    async fn state(&self, session: Uuid, deadline: DateTime<Utc>) -> OperationResult {
        if !self.bridge.is_connected() {
            return failed("browser not connected".into());
        }
        self.bridge
            .execute_raw(
                Some(session),
                Uuid::new_v4(),
                &json!({ "type": "save_dialog_state" }),
                deadline,
                self.allowed_domains,
            )
            .await
    }
}

fn failed(error: String) -> OperationResult {
    OperationResult {
        ok: false,
        result: None,
        error: Some(error),
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
    }
}

fn typed(code: &'static str, sentence: &str) -> OperationResult {
    tracing::info!(code, "save dialog action failed");
    failed(format!("{code}: {sentence}"))
}

fn no_dialog(sentence: &str) -> OperationResult {
    typed(codes::NO_SAVE_DIALOG, sentence)
}

/// The name the agent types for a file the dialog proposed as `proposed`:
/// one path component, never empty, never hidden, at most
/// [`MAX_SAVE_NAME_BYTES`] bytes, and never one Chrome would take for its
/// own swap file. Whatever a page suggests (`../../x`, an absolute path,
/// nothing at all), the result names a file directly inside the directory
/// the agent created.
pub fn save_name(proposed: Option<&str>) -> String {
    let cleaned = sanitize_upload_name(proposed.unwrap_or(""));
    let mut name = cleaned.as_str();
    let cut;
    if name.len() > MAX_SAVE_NAME_BYTES {
        // Keep a short extension, cut the stem.
        let (stem, ext) = match name.rfind('.') {
            Some(i) if i > 0 && name.len() - i <= 16 => name.split_at(i),
            _ => (name, ""),
        };
        let mut at = MAX_SAVE_NAME_BYTES - ext.len();
        while !stem.is_char_boundary(at) {
            at -= 1;
        }
        cut = format!("{}{ext}", stem[..at].trim_end());
        name = cut.as_str();
    }
    let unusable = crate::files::confine::segment(name).is_err()
        || name.to_ascii_lowercase().ends_with(SWAP_SUFFIX);
    if unusable {
        DEFAULT_SAVE_NAME.to_string()
    } else {
        name.to_string()
    }
}

/// The name the agent types into the dialog for a file called `name` (a
/// [`save_name`]): `name` itself when it is plain ASCII, else `file` with
/// the name's extension when that is plain ASCII. `xdotool` types an ASCII
/// character with a key the keyboard has; any other character needs a key
/// remapped on the fly, and one such character was seen dropped on real
/// Chrome (a CJK character of a three-character name). The file is still
/// reported under `name`: only its name on the node's disk differs.
pub fn typed_name(name: &str) -> String {
    let plain = |s: &str| s.chars().all(|c| c == ' ' || c.is_ascii_graphic());
    if plain(name) {
        return name.to_string();
    }
    match name.rfind('.') {
        Some(i)
            if i > 0
                && name.len() - i > 1
                && name.len() - i <= 16
                && name[i + 1..].chars().all(|c| c.is_ascii_alphanumeric()) =>
        {
            format!("{DEFAULT_SAVE_NAME}{}", &name[i..])
        }
        _ => DEFAULT_SAVE_NAME.to_string(),
    }
}

/// What one `save_dialog_accept` acts on.
pub struct AcceptRequest<'a> {
    pub profile: &'a str,
    pub session: Uuid,
    pub deadline: DateTime<Utc>,
}

/// Run one `save_dialog_accept`. `desktop` is the node's one keyboard; it
/// is held from the moment the dialog is looked for until it is answered.
pub async fn accept(
    ctx: &PullCtx,
    dialogs: &dyn SaveDialogs,
    browser: &dyn SaveBrowser,
    desktop: &Mutex<()>,
    files: &Arc<NodeFiles>,
    req: &AcceptRequest<'_>,
) -> OperationResult {
    let Some(pid) = browser.chrome_pid() else {
        return no_dialog("this session's browser is not running on the node");
    };
    // The extension's word on what a Save dialog could be waiting for.
    let mut asked = browser.state(req.session, req.deadline).await;
    let (blocked, started) = (
        std::mem::take(&mut asked.navigation_blocked),
        std::mem::take(&mut asked.downloads_started),
    );
    let with_carried = |mut r: OperationResult| {
        r.navigation_blocked = blocked.clone();
        r.downloads_started = started.clone();
        r
    };
    if !asked.ok {
        let text = asked.error.unwrap_or_default();
        return with_carried(if text.contains("unsupported action") {
            failed(format!(
                "{UNSUPPORTED}: this node's browser extension is older than the save_dialog_accept action; update the node (hexactra agent update)"
            ))
        } else if text.contains("not connected") {
            no_dialog("this session's browser is not running on the node")
        } else {
            failed(text)
        });
    }
    let state = asked.result.unwrap_or(Value::Null);
    let awaiting: Vec<u64> = state
        .get("awaiting")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_u64).collect())
        .unwrap_or_default();
    let others = state.get("other").and_then(Value::as_u64).unwrap_or(0);

    let _desk = desktop.lock().await; // one desktop, one keyboard
    let dialog = match dialogs.find(pid).await {
        Ok(d) => d,
        Err(DialogError::Unavailable(why)) => {
            tracing::warn!(%why, "the node's desktop could not be read for a Save dialog");
            return with_carried(no_dialog(
                "the node's desktop could not be read, so no Save dialog was found; nothing was typed",
            ));
        }
        Err(_) => {
            return with_carried(no_dialog(
                "no Save dialog of this session's browser is on the node's desktop (or more than one is); nothing was typed",
            ))
        }
    };
    if others > 0 {
        // A dialog may belong to a download that is not this session's
        // (the person's own, or another session's): it is not answered.
        return with_carried(no_dialog(
            "a Save dialog is open for a download that is not this session's; nothing was typed",
        ));
    }
    if !awaiting.is_empty() {
        // A download's own dialog: it points at the routed path already.
        return with_carried(match dialogs.accept(pid, dialog).await {
            Ok(()) => {
                tracing::info!(
                    downloads = awaiting.len(),
                    "accepted a download's Save dialog"
                );
                done(SaveDialogResult {
                    kind: SaveDialogKind::Download,
                    save_id: None,
                    name: None,
                    download_ids: awaiting,
                })
            }
            Err(_) => no_dialog(
                "the Save dialog did not take the answer; nothing was typed and it was left open",
            ),
        });
    }

    // A page's `showSaveFilePicker`: the agent supplies the whole path.
    let Some(roots) = files.roots(req.profile) else {
        return with_carried(no_dialog(
            "this node has no files directory for the session's profile",
        ));
    };
    {
        let (files, profile) = (files.clone(), req.profile.to_string());
        match tokio::task::spawn_blocking(move || files.check_disk(&profile, 0)).await {
            Ok(Ok(())) => {}
            Ok(Err(FilesError::DiskFull(_))) => return with_carried(typed(
                codes::NODE_DISK_FULL,
                "the node's disk is too full to take a saved file; the Save dialog was left open",
            )),
            Ok(Err(_)) | Err(_) => {
                return with_carried(no_dialog(
                    "the node's files directory cannot be used; nothing was typed",
                ))
            }
        }
    }
    let proposed = match dialogs.name(dialog).await {
        Ok(n) => n,
        Err(_) => {
            return with_carried(no_dialog(
                "the Save dialog did not take the keyboard; nothing was typed",
            ))
        }
    };
    let name = save_name(proposed.as_deref());
    let save_id = Uuid::new_v4();
    let dir = {
        let roots = roots.clone();
        let session = req.session;
        tokio::task::spawn_blocking(move || roots.create_native_save_dir(session, save_id)).await
    };
    let Ok(Ok(dir)) = dir else {
        dialogs.dismiss(pid).await;
        return with_carried(no_dialog(
            "the node could not make a directory for the saved file; the Save dialog was closed",
        ));
    };
    // Typed in plain ASCII (`typed_name`); reported under `name`.
    let path = dir.join(typed_name(&name));
    let remove = || {
        let roots = roots.clone();
        let session = req.session;
        async move {
            let _ = tokio::task::spawn_blocking(move || roots.remove_native_save(session, save_id))
                .await;
        }
    };
    // The path is the agent's own: under the directory it made, one
    // component deeper. Checked here once more, whatever built the name.
    if path.parent() != Some(dir.as_path()) || !path.starts_with(roots.staging_root()) {
        dialogs.dismiss(pid).await;
        remove().await;
        return with_carried(no_dialog(
            "the saved file's path could not be built; the Save dialog was closed",
        ));
    }
    if dialogs.picker_refuses(pid, &path) {
        dialogs.dismiss(pid).await;
        remove().await;
        return with_carried(no_dialog(
            "the browser's Save window refuses the directory this node keeps saved files in (it is inside the browser's profile, cache, settings or data directory); the Save dialog was closed",
        ));
    }
    match dialogs.answer(pid, dialog, &path).await {
        Ok(()) => {}
        Err(e) => {
            remove().await;
            tracing::info!(error = %e, "a Save dialog was not answered");
            return with_carried(no_dialog(
                "the Save dialog on the node did not take the path; it was closed",
            ));
        }
    }
    ctx.tracker.add_save(req.session, save_id, &name);
    tracing::info!("answered a page's Save dialog");
    with_carried(done(SaveDialogResult {
        kind: SaveDialogKind::File,
        save_id: Some(save_id),
        name: Some(name),
        download_ids: Vec::new(),
    }))
}

fn done(result: SaveDialogResult) -> OperationResult {
    OperationResult {
        ok: true,
        result: serde_json::to_value(result).ok(),
        error: None,
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
    }
}

/// What one `save_pull` acts on.
pub struct SavePullRequest<'a> {
    pub profile: &'a str,
    pub session: Uuid,
    pub save_id: Uuid,
    pub deadline: DateTime<Utc>,
}

/// Run one `save_pull`: the file the page wrote behind `save_id` goes to a
/// complete `up` transfer of the session, and then leaves the node.
pub async fn pull(
    ctx: &PullCtx,
    files: &Arc<NodeFiles>,
    req: &SavePullRequest<'_>,
) -> OperationResult {
    match pull_inner(ctx, files, req).await {
        Ok(r) => {
            tracing::info!(size = r.size, "saved file pulled off the node");
            OperationResult {
                ok: true,
                result: serde_json::to_value(r).ok(),
                error: None,
                navigation_blocked: Vec::new(),
                downloads_started: Vec::new(),
            }
        }
        Err(f) => {
            tracing::info!(code = f.code, "save pull failed");
            failed(f.text())
        }
    }
}

async fn pull_inner(
    ctx: &PullCtx,
    files: &Arc<NodeFiles>,
    req: &SavePullRequest<'_>,
) -> Result<DownloadPullResult, PullFailure> {
    let not_found =
        || PullFailure::new(codes::SAVE_NOT_FOUND, "this session has no such saved file");
    let Some((seq, name)) = ctx.tracker.save(req.session, req.save_id) else {
        return Err(not_found());
    };
    let Some(roots) = files.roots(req.profile) else {
        return Err(not_found());
    };
    let key = (req.session, seq);
    let gate = ctx.tracker.gate(key);
    let out = {
        let _one_at_a_time = gate.lock().await;
        // Pulled by the pull that held the gate before this one?
        if ctx.tracker.save(req.session, req.save_id).is_none() {
            Err(not_found())
        } else {
            let opened = {
                let roots = roots.clone();
                let (session, id) = (req.session, req.save_id);
                tokio::task::spawn_blocking(move || roots.open_native_save(session, id)).await
            };
            match opened {
                Ok(Ok(NativeSave::File(file))) => {
                    send_saved(ctx, key, file, name, req).await.inspect(|_| {
                        ctx.tracker.forget_save(req.session, req.save_id);
                    })
                }
                Ok(Ok(NativeSave::NotWritten)) => Err(PullFailure::new(
                    codes::SAVE_NOT_WRITTEN,
                    "the page has not finished writing the file; send the action again",
                )),
                // The session's files are gone (it ended, or the janitor).
                Ok(Err(ConfineError::NotFound)) | Ok(Err(ConfineError::NoRoot)) => {
                    ctx.tracker.forget_save(req.session, req.save_id);
                    Err(not_found())
                }
                Ok(Err(_)) | Err(_) => Err(PullFailure::new(
                    pull_codes::PATH_REFUSED,
                    "what is in the saved file's directory is not one regular file; nothing was read",
                )),
            }
        }
    };
    ctx.tracker.settle(key, &gate);
    if out.is_ok() {
        let (roots, session, id) = (roots.clone(), req.session, req.save_id);
        let removed =
            tokio::task::spawn_blocking(move || roots.remove_native_save(session, id)).await;
        if !matches!(removed, Ok(Ok(_))) {
            // The session's end and the janitor remove it later (#1143).
            tracing::warn!("a pulled saved file could not be deleted from the node now");
        }
    }
    out
}

async fn send_saved(
    ctx: &PullCtx,
    key: (Uuid, u64),
    file: crate::files::ConfinedFile,
    name: String,
    req: &SavePullRequest<'_>,
) -> Result<DownloadPullResult, PullFailure> {
    let size = file.len;
    if size > ctx.max_file_bytes {
        return Err(PullFailure::new(
            pull_codes::FILE_TOO_LARGE,
            "the file is larger than the largest file a node sends",
        ));
    }
    let (transfer_id, sha256) =
        crate::download_pull::send_file(ctx, key, file.file, size, req.deadline).await?;
    Ok(DownloadPullResult {
        transfer_id,
        size,
        sha256,
        // The name the dialog proposed, sanitised: what the agent typed on
        // the node's disk may be a plain ASCII stand-in for it.
        name,
        mime_hint: String::new(),
        origin_domain: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whatever_the_page_suggests_the_name_is_one_component() {
        for (proposed, expected) in [
            (Some("report 2026.csv"), "report 2026.csv"),
            // Chrome shows a hostile suggestion as `_.._x`; unsanitised, it
            // still cannot leave the directory.
            (Some("../../x"), "x"),
            (Some("..\\..\\x.txt"), "x.txt"),
            (Some("/etc/cron.d/job"), "job"),
            (Some("a/b/../../../../etc/passwd"), "passwd"),
            (Some(".."), DEFAULT_SAVE_NAME),
            (Some("."), DEFAULT_SAVE_NAME),
            (Some("../"), DEFAULT_SAVE_NAME),
            (Some(""), DEFAULT_SAVE_NAME),
            (Some("   "), DEFAULT_SAVE_NAME),
            (None, DEFAULT_SAVE_NAME),
            // Hidden files and home shortcuts lose their prefix.
            (Some(".bashrc"), "bashrc"),
            (Some("~/.ssh/authorized_keys"), "authorized_keys"),
            (Some("a\u{0}b\nc.txt"), "abc.txt"),
            (Some("résumé 履歴書.txt"), "résumé 履歴書.txt"),
            // Never a name Chrome takes for its own swap file.
            (Some("x.crswap"), DEFAULT_SAVE_NAME),
            (Some("X.CRSWAP"), DEFAULT_SAVE_NAME),
        ] {
            let name = save_name(proposed);
            assert_eq!(name, expected, "{proposed:?}");
            assert!(!name.contains('/') && !name.contains('\\') && !name.contains('\0'));
            assert!(name != "." && name != ".." && !name.is_empty());
            // Joined to the agent's directory it stays directly inside it.
            let dir = Path::new("/staging/s/native-1");
            let path = dir.join(&name);
            assert_eq!(path.parent(), Some(dir));
        }
        // What is typed is plain ASCII: a key the keyboard has.
        for (name, typed) in [
            ("report 2026.csv", "report 2026.csv"),
            ("a-b_c (1).tar.gz", "a-b_c (1).tar.gz"),
            ("résumé 履歴書.txt", "file.txt"),
            ("履歴書", "file"),
            ("año.報告", "file"),
            ("naïve.", "file"),
            ("x.très-long-extension", "file"),
        ] {
            assert_eq!(typed_name(name), typed, "{name}");
            assert!(typed_name(name).is_ascii());
        }
        let long = format!("{}.xlsx", "é".repeat(400));
        let name = save_name(Some(&long));
        assert!(name.len() <= MAX_SAVE_NAME_BYTES && name.ends_with(".xlsx"));
        assert!(
            name.len() + SWAP_SUFFIX.len() <= crate::files::confine::MAX_SEGMENT_BYTES,
            "Chrome's swap file beside it still fits in a file name"
        );
    }
}
