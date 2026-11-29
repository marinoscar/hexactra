//! The native file dialog of one Chrome (E57.15, #1149;
//! `docs/decisions/agent-files.md`, section 8).
//!
//! A page that calls `showOpenFilePicker`, or a file field when the
//! extension has no access to file URLs, can only be answered through the
//! node's native "Open File" dialog. The host agent answers it itself: it
//! types a path **it built** (a staged file) and presses Enter.
//!
//! This is allowed also for a session confined to allowed sites, because it
//! can act only on that session's Chrome:
//!
//! 1. the window must be a dialog (`_NET_WM_WINDOW_TYPE_DIALOG`) whose
//!    `_NET_WM_PID` is the Chrome process of the session's profile and whose
//!    `WM_TRANSIENT_FOR` is a window of that same process. Never a title:
//!    titles depend on the language;
//! 2. keys are sent only while that dialog holds the keyboard focus;
//! 3. keys go through `xdotool` with an argument vector, never a shell;
//! 4. a dialog left open is closed with Escape.
//!
//! Window properties are read from the X server directly (no extra tool on
//! the node). A dialog this module does not know how to answer (a portal or
//! KDE dialog of another process, a display that is not X11) is "not found".

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::xdotool::run;

/// Why the dialog could not be answered.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DialogError {
    /// No dialog of that Chrome appeared, or it never took the focus.
    #[error("no file dialog of this session's Chrome was found on the node's desktop")]
    NotFound,
    /// The dialog took the keys and did not close: not one this agent knows.
    #[error("the file dialog did not accept the path; it was closed")]
    NotAccepted,
    /// The display or `xdotool` could not be used. The text never holds a path.
    #[error("{0}")]
    Unavailable(String),
}

/// How long a dialog gets to appear after the click that opens it.
pub const DIALOG_APPEAR: Duration = Duration::from_secs(8);
/// How long a dialog gets to close after Enter.
pub const DIALOG_CLOSE: Duration = Duration::from_secs(6);
const POLL: Duration = Duration::from_millis(150);
const TOOL_TIMEOUT: Duration = Duration::from_secs(10);
/// Delay between typed characters, in milliseconds.
const TYPE_DELAY_MS: &str = "8";

/// The Chrome browser process a native messaging host belongs to: its
/// nearest ancestor that is not a shell (a wrapper script) and not `stop_at`
/// or above (the agent itself, in launch mode). `None` when it cannot be
/// told.
pub fn chrome_pid_of(native_host_pid: u32, stop_at: u32) -> Option<u32> {
    let mut pid = parent_pid(native_host_pid)?;
    for _ in 0..8 {
        if pid <= 1 || pid == stop_at {
            return None;
        }
        let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
        if !matches!(comm.trim(), "sh" | "bash" | "dash" | "env") {
            return Some(pid);
        }
        pid = parent_pid(pid)?;
    }
    None
}

/// The parent of a process, from `/proc/<pid>/stat`.
fn parent_pid(pid: u32) -> Option<u32> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    parse_ppid(&stat)
}

/// Field 4 of a `/proc/<pid>/stat` line; the command (field 2) may hold
/// spaces and parentheses, so fields are counted from the last `)`.
pub fn parse_ppid(stat: &str) -> Option<u32> {
    let rest = &stat[stat.rfind(')')? + 1..];
    rest.split_whitespace().nth(1)?.parse().ok()
}

/// The directories Chrome's own file picker (`showOpenFilePicker`) refuses,
/// with everything under them, for a browser whose `$HOME` is `home`:
/// Chrome answers "can't open files in this folder because it contains
/// system files" and the page gets nothing. Seen on real Chrome 158
/// (`tests/e2e/spikes/files/picker-dirs.mjs`, #1174):
///
/// - the browser's profile directory (`--user-data-dir`);
/// - `$HOME/.cache`, also when `XDG_CACHE_HOME` names another directory,
///   and `XDG_CACHE_HOME` itself;
/// - `$HOME/.config` and `$HOME/.local/share` (not the directories
///   `XDG_CONFIG_HOME` or `XDG_DATA_HOME` name, when those are elsewhere).
///
/// `$HOME/.local/state`, any other folder under `$HOME` and a folder
/// beside the profile are taken. A file field's own dialog has no such
/// rule.
pub fn picker_refused_dirs(
    home: Option<&Path>,
    xdg_cache_home: Option<&Path>,
    user_data_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut blocked: Vec<PathBuf> = Vec::new();
    if let Some(dir) = user_data_dir {
        blocked.push(dir.to_path_buf());
    }
    if let Some(cache) = xdg_cache_home {
        blocked.push(cache.to_path_buf());
    }
    if let Some(home) = home {
        for sub in [".cache", ".config", ".local/share"] {
            blocked.push(home.join(sub));
        }
    }
    blocked
}

/// Whether `path` is inside one of `dirs`, as written or with links
/// resolved (`path` need not exist yet: its deepest existing ancestor is
/// resolved).
pub fn inside_any(dirs: &[PathBuf], path: &Path) -> bool {
    let real = resolve_existing(path);
    dirs.iter().any(|dir| {
        let real_dir = resolve_existing(dir);
        real.starts_with(&real_dir) || path.starts_with(dir)
    })
}

/// `path` with links resolved as far as it exists.
fn resolve_existing(path: &Path) -> PathBuf {
    let mut rest: Vec<&std::ffi::OsStr> = Vec::new();
    let mut at = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(at) {
            return rest.iter().rev().fold(real, |p, part| p.join(part));
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name);
                at = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Whether Chrome's own file picker (`showOpenFilePicker`) refuses `path`
/// for the browser process `chrome_pid` ([`picker_refused_dirs`]). Read
/// from the process itself: its `--user-data-dir` argument, and `HOME` and
/// `XDG_CACHE_HOME` in its environment. `false` when none can be read.
pub fn picker_refuses(chrome_pid: u32, path: &Path) -> bool {
    let read = |what: &str| std::fs::read(format!("/proc/{chrome_pid}/{what}")).unwrap_or_default();
    picker_refuses_in(&read("cmdline"), &read("environ"), path)
}

/// [`picker_refuses`] from a process's NUL-separated `cmdline` and `environ`.
pub fn picker_refuses_in(cmdline: &[u8], environ: &[u8], path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let fields = |raw: &[u8]| -> Vec<Vec<u8>> {
        raw.split(|b| *b == 0)
            .filter(|f| !f.is_empty())
            .map(<[u8]>::to_vec)
            .collect()
    };
    let value = |list: &[Vec<u8>], key: &[u8]| -> Option<PathBuf> {
        list.iter()
            .find_map(|f| f.strip_prefix(key))
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(std::ffi::OsStr::from_bytes(v)))
    };
    let args = fields(cmdline);
    let env = fields(environ);
    let blocked = picker_refused_dirs(
        value(&env, b"HOME=").as_deref(),
        value(&env, b"XDG_CACHE_HOME=").as_deref(),
        value(&args, b"--user-data-dir=").as_deref(),
    );
    inside_any(&blocked, path)
}

#[cfg(target_os = "linux")]
mod x {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt, MapState, Window};
    use x11rb::rust_connection::RustConnection;

    /// Most windows looked at in one search.
    const MAX_WINDOWS: usize = 4_000;
    /// A reparenting window manager puts a client one or two levels under
    /// the root.
    const MAX_DEPTH: usize = 4;

    pub struct Display {
        conn: RustConnection,
        root: Window,
        net_wm_pid: Atom,
        net_wm_window_type: Atom,
        dialog: Atom,
        net_supported: Atom,
        net_active_window: Atom,
    }

    fn err(e: impl std::fmt::Display) -> String {
        format!("the node's X display cannot be read: {e}")
    }

    impl Display {
        pub fn open() -> Result<Self, String> {
            let (conn, screen) = x11rb::connect(None).map_err(err)?;
            let root = conn.setup().roots.get(screen).ok_or("no X screen")?.root;
            let atom = |name: &str| -> Result<Atom, String> {
                Ok(conn
                    .intern_atom(false, name.as_bytes())
                    .map_err(err)?
                    .reply()
                    .map_err(err)?
                    .atom)
            };
            Ok(Self {
                net_wm_pid: atom("_NET_WM_PID")?,
                net_wm_window_type: atom("_NET_WM_WINDOW_TYPE")?,
                dialog: atom("_NET_WM_WINDOW_TYPE_DIALOG")?,
                net_supported: atom("_NET_SUPPORTED")?,
                net_active_window: atom("_NET_ACTIVE_WINDOW")?,
                root,
                conn,
            })
        }

        fn prop32(&self, w: Window, prop: Atom) -> Vec<u32> {
            self.conn
                .get_property(false, w, prop, AtomEnum::ANY, 0, 64)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| r.value32().map(|v| v.collect()))
                .unwrap_or_default()
        }

        fn pid(&self, w: Window) -> Option<u32> {
            self.prop32(w, self.net_wm_pid).first().copied()
        }

        fn viewable(&self, w: Window) -> bool {
            self.conn
                .get_window_attributes(w)
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|a| a.map_state == MapState::VIEWABLE)
        }

        fn children(&self, w: Window) -> Vec<Window> {
            self.conn
                .query_tree(w)
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| r.children)
                .unwrap_or_default()
        }

        fn parent(&self, w: Window) -> Option<Window> {
            self.conn
                .query_tree(w)
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| r.parent)
                .filter(|p| *p != 0)
        }

        /// The viewable dialogs of process `pid` that are transient for a
        /// window of the same process, oldest first.
        pub fn dialogs_of(&self, pid: u32) -> Vec<Window> {
            let mut out = Vec::new();
            let mut level = vec![self.root];
            let mut seen = 0usize;
            for _ in 0..MAX_DEPTH {
                let mut next = Vec::new();
                for parent in level {
                    for w in self.children(parent) {
                        seen += 1;
                        if seen > MAX_WINDOWS {
                            return out;
                        }
                        if self.is_dialog_of(w, pid) {
                            out.push(w);
                        } else {
                            next.push(w);
                        }
                    }
                }
                level = next;
            }
            out
        }

        fn is_dialog_of(&self, w: Window, pid: u32) -> bool {
            if self.pid(w) != Some(pid) {
                return false;
            }
            if !self
                .prop32(w, self.net_wm_window_type)
                .contains(&self.dialog)
            {
                return false;
            }
            let owner = self.prop32(w, AtomEnum::WM_TRANSIENT_FOR.into());
            let Some(owner) = owner.first().copied().filter(|o| *o != 0 && *o != w) else {
                return false;
            };
            self.pid(owner) == Some(pid) && self.viewable(w)
        }

        /// Whether the keyboard focus is on `dialog` or a window inside it.
        pub fn focus_in(&self, dialog: Window) -> bool {
            let Some(mut w) = self
                .conn
                .get_input_focus()
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| r.focus)
            else {
                return false;
            };
            for _ in 0..16 {
                if w == dialog {
                    return true;
                }
                if w == self.root || w <= 1 {
                    return false;
                }
                match self.parent(w) {
                    Some(p) => w = p,
                    None => return false,
                }
            }
            false
        }

        /// Whether a window manager that can activate windows is running.
        pub fn can_activate(&self) -> bool {
            self.prop32_all(self.root, self.net_supported)
                .contains(&self.net_active_window)
        }

        fn prop32_all(&self, w: Window, prop: Atom) -> Vec<u32> {
            self.conn
                .get_property(false, w, prop, AtomEnum::ANY, 0, 4096)
                .ok()
                .and_then(|c| c.reply().ok())
                .and_then(|r| r.value32().map(|v| v.collect()))
                .unwrap_or_default()
        }
    }
}

/// What this module asks of the display; `None` when it cannot be opened.
#[cfg(target_os = "linux")]
async fn with_display<T: Send + 'static>(
    f: impl FnOnce(&x::Display) -> T + Send + 'static,
) -> Result<T, DialogError> {
    tokio::task::spawn_blocking(move || x::Display::open().map(|d| f(&d)))
        .await
        .map_err(|e| DialogError::Unavailable(format!("reading the display failed: {e}")))?
        .map_err(DialogError::Unavailable)
}

/// The open file dialogs of Chrome process `chrome_pid` (X window ids).
#[cfg(target_os = "linux")]
pub async fn dialogs_of(chrome_pid: u32) -> Result<Vec<u32>, DialogError> {
    with_display(move |d| d.dialogs_of(chrome_pid)).await
}

#[cfg(not(target_os = "linux"))]
pub async fn dialogs_of(_chrome_pid: u32) -> Result<Vec<u32>, DialogError> {
    Err(DialogError::Unavailable(
        "native file dialogs are only driven on Linux (X11)".into(),
    ))
}

#[cfg(target_os = "linux")]
async fn focus_in(dialog: u32) -> bool {
    with_display(move |d| d.focus_in(dialog))
        .await
        .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
async fn focus_in(_dialog: u32) -> bool {
    false
}

#[cfg(target_os = "linux")]
async fn can_activate() -> bool {
    with_display(|d| d.can_activate()).await.unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
async fn can_activate() -> bool {
    false
}

async fn xdotool(args: &[&str]) -> Result<(), DialogError> {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    run("xdotool", &args, TOOL_TIMEOUT)
        .await
        .map(|_| ())
        // xdotool's own words never hold the typed text.
        .map_err(DialogError::Unavailable)
}

/// The `xdotool` arguments that type `path` into the focused dialog's
/// location field: Ctrl+L opens it, the path follows as one argument after
/// `--` (never interpreted), Enter accepts.
pub fn open_dialog_keys(path: &str) -> [Vec<String>; 3] {
    let s = |v: &str| v.to_string();
    [
        vec![s("key"), s("--clearmodifiers"), s("--"), s("ctrl+l")],
        vec![
            s("type"),
            s("--clearmodifiers"),
            s("--delay"),
            s(TYPE_DELAY_MS),
            s("--"),
            path.to_string(),
        ],
        vec![s("key"), s("--clearmodifiers"), s("--"), s("Return")],
    ]
}

/// Give the dialog the keyboard and wait until it has it.
async fn focus(dialog: u32) -> bool {
    let id = dialog.to_string();
    for attempt in 0..3 {
        if focus_in(dialog).await {
            return true;
        }
        // With a window manager the window is activated; without one (a
        // bare virtual display) the focus is set on it directly.
        let verb = if can_activate().await && attempt < 2 {
            "windowactivate"
        } else {
            "windowfocus"
        };
        let _ = xdotool(&[verb, &id]).await;
        for _ in 0..8 {
            if focus_in(dialog).await {
                return true;
            }
            tokio::time::sleep(POLL).await;
        }
    }
    false
}

async fn wait_dialog(chrome_pid: u32, wait: Duration) -> Result<Option<u32>, DialogError> {
    let end = tokio::time::Instant::now() + wait;
    loop {
        // The newest dialog is the one the click just opened.
        if let Some(w) = dialogs_of(chrome_pid).await?.last().copied() {
            return Ok(Some(w));
        }
        if tokio::time::Instant::now() >= end {
            return Ok(None);
        }
        tokio::time::sleep(POLL).await;
    }
}

async fn wait_closed(chrome_pid: u32, dialog: u32, wait: Duration) -> bool {
    let end = tokio::time::Instant::now() + wait;
    loop {
        match dialogs_of(chrome_pid).await {
            Ok(open) if !open.contains(&dialog) => return true,
            _ => {}
        }
        if tokio::time::Instant::now() >= end {
            return false;
        }
        tokio::time::sleep(POLL).await;
    }
}

/// Answer the "Open File" dialog of Chrome process `chrome_pid` with `path`:
/// wait up to `appear` for the dialog, give it the focus, type the path into
/// its location field and press Enter. A dialog that does not close is
/// closed with Escape and reported as [`DialogError::NotAccepted`].
///
/// `path` is the caller's own (a staged file); it is passed to `xdotool` as
/// one argument and never appears in an error.
pub async fn answer_open_dialog(
    chrome_pid: u32,
    path: &Path,
    appear: Duration,
) -> Result<(), DialogError> {
    let Some(text) = path.to_str() else {
        return Err(DialogError::Unavailable(
            "the staged path is not valid UTF-8".into(),
        ));
    };
    let Some(dialog) = wait_dialog(chrome_pid, appear).await? else {
        return Err(DialogError::NotFound);
    };
    if !focus(dialog).await {
        dismiss_dialogs(chrome_pid).await;
        return Err(DialogError::NotFound);
    }
    let [open_location, type_path, accept] = open_dialog_keys(text);
    run("xdotool", &open_location, TOOL_TIMEOUT)
        .await
        .map_err(DialogError::Unavailable)?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Keys go to whatever holds the focus: only to this dialog.
    if !focus_in(dialog).await {
        dismiss_dialogs(chrome_pid).await;
        return Err(DialogError::NotFound);
    }
    let typed = run("xdotool", &type_path, Duration::from_secs(60)).await;
    if typed.is_err() || !focus_in(dialog).await {
        dismiss_dialogs(chrome_pid).await;
        return Err(DialogError::Unavailable(
            "xdotool could not type into the file dialog".into(),
        ));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    run("xdotool", &accept, TOOL_TIMEOUT)
        .await
        .map_err(DialogError::Unavailable)?;
    if wait_closed(chrome_pid, dialog, DIALOG_CLOSE).await {
        return Ok(());
    }
    dismiss_dialogs(chrome_pid).await;
    Err(DialogError::NotAccepted)
}

/// [`dismiss_dialogs`] for a dialog a click is known to have just opened:
/// wait up to `appear` for it first, so it is not left behind.
pub async fn dismiss_expected_dialog(chrome_pid: u32, appear: Duration) -> usize {
    let _ = wait_dialog(chrome_pid, appear).await;
    dismiss_dialogs(chrome_pid).await
}

/// Close every open file dialog of Chrome process `chrome_pid` with Escape.
/// Returns how many were open. Never fails: a display that cannot be read
/// has no dialog this agent could have opened.
pub async fn dismiss_dialogs(chrome_pid: u32) -> usize {
    let Ok(open) = dialogs_of(chrome_pid).await else {
        return 0;
    };
    for dialog in open.iter().rev() {
        if focus(*dialog).await {
            let _ = xdotool(&["key", "--clearmodifiers", "--", "Escape"]).await;
            wait_closed(chrome_pid, *dialog, Duration::from_secs(2)).await;
        }
    }
    open.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_path_is_one_argument_after_a_double_dash() {
        // A name that a shell would interpret stays one argument.
        let path = "/staging/s/u/$(rm -rf ~); `id` 'a' \"b\".txt";
        let [open, typed, accept] = open_dialog_keys(path);
        assert_eq!(open, ["key", "--clearmodifiers", "--", "ctrl+l"]);
        assert_eq!(typed.len(), 6);
        assert_eq!(typed[4], "--");
        assert_eq!(typed[5], path);
        assert_eq!(accept, ["key", "--clearmodifiers", "--", "Return"]);
        // A name that starts with a dash cannot become an option.
        let [_, typed, _] = open_dialog_keys("--window 0");
        assert_eq!(&typed[4..], ["--", "--window 0"]);
    }

    #[test]
    fn reads_the_parent_from_a_stat_line() {
        assert_eq!(
            parse_ppid("4242 (chrome) S 4000 4242 4242 0 -1 4194560 1 0"),
            Some(4000)
        );
        // A command with spaces and parentheses.
        assert_eq!(
            parse_ppid("77 (Web Content (x) y) R 12 77 77 0 -1"),
            Some(12)
        );
        assert_eq!(parse_ppid("garbage"), None);
    }

    #[test]
    fn the_chrome_of_a_native_host_is_its_parent_but_never_the_agent() {
        let me = std::process::id();
        let parent = parent_pid(me).expect("this process has a parent");
        // Seen from a child of this process, "Chrome" would be this process...
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .spawn()
            .unwrap();
        let found = chrome_pid_of(child.id(), parent);
        // ...unless the walk is told to stop at it (the agent itself).
        let stopped = chrome_pid_of(child.id(), me);
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(found, Some(me));
        assert_eq!(stopped, None);
    }

    #[test]
    fn the_picker_refuses_the_browsers_profile_cache_settings_and_data_directories() {
        let cmd = b"/opt/google/chrome/chrome\0--user-data-dir=/var/lib/hexactra/profiles/default\0--no-first-run\0";
        let env = b"HOME=/var/lib/hexactra\0XDG_CACHE_HOME=/var/cache/node\0LANG=C.UTF-8\0";
        let refuses = |p: &str| picker_refuses_in(cmd, env, Path::new(p));
        // Inside the profile and inside the cache: where nodes staged before #1174.
        assert!(refuses(
            "/var/lib/hexactra/profiles/default/hexactra-files/staging/s/u/a.pdf"
        ));
        assert!(refuses("/var/cache/node/hexactra/staging/s/u/a.pdf"));
        // `$HOME/.cache` is refused even with the cache elsewhere; so are
        // the settings and data directories under `$HOME`.
        assert!(refuses("/var/lib/hexactra/.cache/hexactra/staging/a.pdf"));
        assert!(refuses("/var/lib/hexactra/.config/hexactra/a.pdf"));
        assert!(refuses(
            "/var/lib/hexactra/.local/share/hexactra/hexactra-staging/default/s/u/a.pdf"
        ));
        // Where a node stages now: beside the profiles, or in the state directory.
        assert!(!refuses(
            "/var/lib/hexactra/hexactra-staging/default/s/u/a.pdf"
        ));
        assert!(!refuses(
            "/var/lib/hexactra/.local/state/hexactra/staging/s/u/a.pdf"
        ));
        // A sibling whose name only starts the same.
        assert!(!refuses("/var/lib/hexactra/profiles/default-2/a.pdf"));
        assert!(!refuses("/var/lib/hexactra/.configs/a.pdf"));
        // No XDG_CACHE_HOME: the default cache under HOME.
        let env = b"HOME=/home/ana\0";
        assert!(picker_refuses_in(
            b"chrome\0",
            env,
            Path::new("/home/ana/.cache/hexactra/staging/s/u/a.pdf")
        ));
        assert!(!picker_refuses_in(
            b"chrome\0",
            env,
            Path::new("/home/ana/Documents/a.pdf")
        ));
        // Nothing readable: not known to refuse.
        assert!(!picker_refuses_in(b"", b"", Path::new("/x/a.pdf")));
        assert!(!picker_refuses(u32::MAX, Path::new("/x/a.pdf")));
    }

    #[test]
    fn a_link_into_a_refused_directory_is_refused_too() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join(".local/share/x")).unwrap();
        std::os::unix::fs::symlink(home.join(".local/share/x"), home.join("staging")).unwrap();
        let blocked = picker_refused_dirs(Some(&home), None, None);
        // The directory does not exist yet below the link: still resolved.
        assert!(inside_any(&blocked, &home.join("staging/s/u/a.pdf")));
        assert!(!inside_any(&blocked, &home.join("other/s/u/a.pdf")));
        assert_eq!(
            picker_refused_dirs(None, Some(Path::new("/c")), Some(Path::new("/p"))),
            vec![PathBuf::from("/p"), PathBuf::from("/c")]
        );
    }

    #[tokio::test]
    async fn a_display_that_cannot_be_read_has_no_dialog_to_dismiss() {
        // Whatever DISPLAY is here, a pid that owns no window has no dialog.
        assert_eq!(dismiss_dialogs(u32::MAX).await, 0);
    }
}
