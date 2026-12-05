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
//! Enter is pressed again (at most [`ENTER_TRIES`] times) while the dialog
//! is still open and still holds the focus: GTK can drop an Enter that
//! reaches a busy dialog (#1202).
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
/// How long a dialog gets to close after the last Enter.
pub const DIALOG_CLOSE: Duration = Duration::from_secs(6);
/// How long one Enter gets to close a dialog before it is pressed again.
pub const ENTER_AGAIN_AFTER: Duration = Duration::from_millis(2000);
/// Most times Enter is pressed in one dialog.
pub const ENTER_TRIES: u32 = 3;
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

/// What the X server says about one window, read for the window check.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WindowFacts {
    /// The window's id.
    pub id: u32,
    /// Its `_NET_WM_PID`.
    pub pid: Option<u32>,
    /// Whether `_NET_WM_WINDOW_TYPE` lists `_NET_WM_WINDOW_TYPE_DIALOG`.
    pub dialog_type: bool,
    /// Its `WM_TRANSIENT_FOR` (0 or absent: none).
    pub transient_for: Option<u32>,
    /// The `_NET_WM_PID` of the window it is transient for.
    pub owner_pid: Option<u32>,
    /// Whether it is mapped and viewable.
    pub viewable: bool,
}

/// The window check (`docs/decisions/agent-files.md`, section 8, condition
/// 1): a window is a file dialog of Chrome process `chrome_pid` only when
/// it is a dialog (`_NET_WM_WINDOW_TYPE_DIALOG`), its `_NET_WM_PID` is that
/// process, it is transient for another window (`WM_TRANSIENT_FOR`) of the
/// same process, and it is viewable. Never a title.
pub fn is_file_dialog_of(w: &WindowFacts, chrome_pid: u32) -> bool {
    w.pid == Some(chrome_pid)
        && w.dialog_type
        && w.transient_for.is_some_and(|o| o != 0 && o != w.id)
        && w.owner_pid == Some(chrome_pid)
        && w.viewable
}

#[cfg(target_os = "linux")]
mod x {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{
        Atom, AtomEnum, ConnectionExt, CreateWindowAux, MapState, Window, WindowClass,
    };
    use x11rb::protocol::Event;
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
        utf8_string: Atom,
        selection_prop: Atom,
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
                utf8_string: atom("UTF8_STRING")?,
                selection_prop: atom("HEXACTRA_SELECTION")?,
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

        /// The largest viewable, non-dialog window of process `pid` (#1370):
        /// the browser window a person would click to type into it.
        pub fn main_window_of(&self, pid: u32) -> Option<Window> {
            let mut best: Option<(u32, Window)> = None;
            let mut level = vec![self.root];
            let mut seen = 0usize;
            for _ in 0..MAX_DEPTH {
                let mut next = Vec::new();
                for parent in level {
                    for w in self.children(parent) {
                        seen += 1;
                        if seen > MAX_WINDOWS {
                            return best.map(|b| b.1);
                        }
                        if self.pid(w) == Some(pid)
                            && self.viewable(w)
                            && !self
                                .prop32(w, self.net_wm_window_type)
                                .contains(&self.dialog)
                        {
                            let area = self
                                .conn
                                .get_geometry(w)
                                .ok()
                                .and_then(|c| c.reply().ok())
                                .map(|g| u32::from(g.width) * u32::from(g.height))
                                .unwrap_or(0);
                            if area > 1 && best.is_none_or(|b| area > b.0) {
                                best = Some((area, w));
                            }
                        }
                        next.push(w);
                    }
                }
                level = next;
            }
            best.map(|b| b.1)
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
            // Read lazily, in the order of the check: most windows are not
            // the process's, and are left after one property.
            let mut facts = super::WindowFacts {
                id: w,
                pid: self.pid(w),
                ..Default::default()
            };
            if facts.pid != Some(pid) {
                return false;
            }
            facts.dialog_type = self
                .prop32(w, self.net_wm_window_type)
                .contains(&self.dialog);
            if !facts.dialog_type {
                return false;
            }
            facts.transient_for = self
                .prop32(w, AtomEnum::WM_TRANSIENT_FOR.into())
                .first()
                .copied();
            facts.owner_pid = facts
                .transient_for
                .filter(|o| *o != 0 && *o != w)
                .and_then(|o| self.pid(o));
            facts.viewable = facts.owner_pid == Some(pid) && self.viewable(w);
            super::is_file_dialog_of(&facts, pid)
        }

        /// Whether the keyboard focus is on `dialog` or a window inside it.
        pub fn focus_in(&self, dialog: Window) -> bool {
            self.conn
                .get_input_focus()
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|r| self.inside(r.focus, dialog))
        }

        /// The client window that holds the keyboard focus (E59.13, #1321):
        /// the focus window itself or its nearest ancestor with a
        /// `_NET_WM_PID`, or, when the focus is on a window manager's frame,
        /// the client inside it. Its process and whether it is a dialog.
        /// `None` when nothing has the focus or no process can be told.
        pub fn focus_owner(&self) -> Option<(u32, bool)> {
            let focus = self.conn.get_input_focus().ok()?.reply().ok()?.focus;
            if focus <= 1 || focus == self.root {
                return None;
            }
            let dialog = |w: Window| {
                self.prop32(w, self.net_wm_window_type)
                    .contains(&self.dialog)
            };
            let mut w = focus;
            for _ in 0..16 {
                if let Some(pid) = self.pid(w) {
                    return Some((pid, dialog(w)));
                }
                match self.parent(w) {
                    Some(p) if p != self.root => w = p,
                    _ => break,
                }
            }
            // A reparenting window manager may give the focus to its frame.
            let mut level = vec![focus];
            for _ in 0..2 {
                let mut next = Vec::new();
                for parent in level {
                    for c in self.children(parent) {
                        if let Some(pid) = self.pid(c) {
                            if self.viewable(c) {
                                return Some((pid, dialog(c)));
                            }
                        }
                        next.push(c);
                    }
                }
                level = next;
            }
            None
        }

        /// Whether `w` is `dialog` or a window inside it.
        fn inside(&self, mut w: Window, dialog: Window) -> bool {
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

        /// Whether `a` and `b` were created by the same X client: the
        /// server gives every connection its own range of ids.
        fn same_client(&self, a: Window, b: Window) -> bool {
            let mask = self.conn.setup().resource_id_mask;
            a & !mask == b & !mask
        }

        /// The text selected in `dialog` (the X PRIMARY selection): what
        /// Ctrl+A in a Save dialog's name field selects. Read only when the
        /// selection's owner is a window of the toolkit that drew this
        /// dialog (the same X client; seen on real Chrome: the owner is
        /// that toolkit's own hidden window, a child of the root) and of
        /// the same process. A selection anything else owns (text a person
        /// selected in a page or in another program) is never read. At
        /// most `max` bytes.
        pub fn selected_in(&self, dialog: Window, max: usize) -> Option<String> {
            let primary: Atom = AtomEnum::PRIMARY.into();
            let owner = self
                .conn
                .get_selection_owner(primary)
                .ok()?
                .reply()
                .ok()?
                .owner;
            if owner == 0 {
                return None;
            }
            let ours = self.inside(owner, dialog)
                || (self.same_client(owner, dialog)
                    && self.pid(dialog).is_some()
                    && self.pid(owner) == self.pid(dialog));
            if !ours {
                return None;
            }
            let win = self.conn.generate_id().ok()?;
            self.conn
                .create_window(
                    x11rb::COPY_DEPTH_FROM_PARENT,
                    win,
                    self.root,
                    -10,
                    -10,
                    1,
                    1,
                    0,
                    WindowClass::INPUT_ONLY,
                    x11rb::COPY_FROM_PARENT,
                    &CreateWindowAux::new(),
                )
                .ok()?;
            let text = self.convert(win, primary, max);
            let _ = self.conn.destroy_window(win);
            let _ = self.conn.flush();
            text
        }

        /// Leave the X PRIMARY selection with no owner, so that the next
        /// owner is whoever selects text after this: a selection the
        /// dialog's toolkit made earlier (an earlier dialog's name) is never
        /// read for a new one.
        pub fn clear_primary(&self) {
            let primary: Atom = AtomEnum::PRIMARY.into();
            let _ = self
                .conn
                .set_selection_owner(x11rb::NONE, primary, x11rb::CURRENT_TIME);
            // A round trip: the server has applied it before this returns.
            let _ = self.conn.get_input_focus().map(|c| c.reply());
        }

        fn convert(&self, win: Window, selection: Atom, max: usize) -> Option<String> {
            self.conn
                .convert_selection(
                    win,
                    selection,
                    self.utf8_string,
                    self.selection_prop,
                    x11rb::CURRENT_TIME,
                )
                .ok()?;
            self.conn.flush().ok()?;
            let end = std::time::Instant::now() + std::time::Duration::from_millis(1500);
            loop {
                match self.conn.poll_for_event().ok()? {
                    Some(Event::SelectionNotify(n)) if n.requestor == win => {
                        if n.property == 0 {
                            return None; // the owner has no text
                        }
                        break;
                    }
                    Some(_) => {}
                    None => {
                        if std::time::Instant::now() >= end {
                            return None;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            }
            let reply = self
                .conn
                .get_property(
                    true,
                    win,
                    self.selection_prop,
                    AtomEnum::ANY,
                    0,
                    (max as u32).div_ceil(4),
                )
                .ok()?
                .reply()
                .ok()?;
            // An INCR transfer (a very long selection) is not a file name.
            if reply.type_ != self.utf8_string || reply.format != 8 {
                return None;
            }
            Some(String::from_utf8_lossy(&reply.value).into_owned())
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

/// The process whose window holds the X keyboard focus, and whether that
/// window is a dialog (E59.13, #1321). `Ok(None)`: nothing has the focus,
/// or its process cannot be told.
#[cfg(target_os = "linux")]
pub async fn focus_owner() -> Result<Option<(u32, bool)>, DialogError> {
    with_display(|d| d.focus_owner()).await
}

#[cfg(not(target_os = "linux"))]
pub async fn focus_owner() -> Result<Option<(u32, bool)>, DialogError> {
    Err(DialogError::Unavailable(
        "the desktop is only driven on Linux (X11)".into(),
    ))
}

/// Give the keyboard to process `pid`'s main window (#1370): the session's
/// Chrome after a restart may not hold the focus, and the node's own
/// keyboard types only into a focused window. `windowactivate` with a
/// window manager, `windowfocus` without one; an argument vector, no shell.
/// `true` once that window (or one inside it) holds the focus.
#[cfg(target_os = "linux")]
pub async fn focus_window_of(pid: u32) -> bool {
    match with_display(move |d| d.main_window_of(pid)).await {
        Ok(Some(w)) => focus(w).await,
        _ => false,
    }
}

#[cfg(not(target_os = "linux"))]
pub async fn focus_window_of(_pid: u32) -> bool {
    false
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

/// One dialog, as [`press_enter_until_closed`] sees it.
#[async_trait::async_trait]
trait EnterTarget: Send + Sync {
    /// Whether the keyboard focus is still inside the dialog.
    async fn focused(&self) -> bool;
    /// Press Enter (to whatever holds the focus).
    async fn press_enter(&self) -> Result<(), DialogError>;
    /// Whether the dialog is gone within `wait`.
    async fn closed_within(&self, wait: Duration) -> bool;
}

struct XDialog {
    chrome_pid: u32,
    dialog: u32,
}

#[async_trait::async_trait]
impl EnterTarget for XDialog {
    async fn focused(&self) -> bool {
        focus_in(self.dialog).await
    }
    async fn press_enter(&self) -> Result<(), DialogError> {
        run("xdotool", &accept_dialog_keys(), TOOL_TIMEOUT)
            .await
            .map(|_| ())
            .map_err(DialogError::Unavailable)
    }
    async fn closed_within(&self, wait: Duration) -> bool {
        wait_closed(self.chrome_pid, self.dialog, wait).await
    }
}

/// Press Enter in a dialog until it closes: `Ok(true)` once it is gone,
/// `Ok(false)` when it is still open after [`ENTER_TRIES`] presses (the
/// last one waited for up to `close_within`).
///
/// GTK's file chooser can drop an Enter that reaches it while it is still
/// busy with the keys before it (its location field completes a typed path
/// as folders load). Seen under CPU contention (#1202): the dialog stayed
/// open with the whole path in its field, and a second Enter closed it in
/// about a second. So an Enter that has not closed the dialog after
/// [`ENTER_AGAIN_AFTER`] is pressed again, and only while the dialog is
/// still open and still holds the focus: never into another window. A
/// second Enter for a dialog that was already answering is harmless: the
/// dialog answers once and is destroyed.
async fn press_enter_until_closed(
    target: &dyn EnterTarget,
    close_within: Duration,
) -> Result<bool, DialogError> {
    for attempt in 1..=ENTER_TRIES {
        if attempt > 1 && !target.focused().await {
            // The focus moved (an error dialog of its own, or another
            // window): no more keys. Closed after all, or not ours to press.
            return Ok(target.closed_within(Duration::ZERO).await);
        }
        target.press_enter().await?;
        let wait = if attempt == ENTER_TRIES {
            close_within
        } else {
            ENTER_AGAIN_AFTER
        };
        if target.closed_within(wait).await {
            if attempt > 1 {
                tracing::info!(
                    attempt,
                    "a file dialog closed after Enter was pressed again"
                );
            }
            return Ok(true);
        }
    }
    Ok(false)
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
    // The third key is Enter, pressed by `press_enter_until_closed`.
    let [open_location, type_path, _] = open_dialog_keys(text);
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
    if press_enter_until_closed(&XDialog { chrome_pid, dialog }, DIALOG_CLOSE).await? {
        return Ok(());
    }
    dismiss_dialogs(chrome_pid).await;
    Err(DialogError::NotAccepted)
}

/// The longest name read from a Save dialog's name field, in bytes.
pub const MAX_DIALOG_NAME_BYTES: usize = 1024;

/// The one open file dialog of Chrome process `chrome_pid`.
/// [`DialogError::NotFound`] when there is none, and also when there are
/// several: which of them is the caller's cannot be told.
pub async fn only_dialog(chrome_pid: u32) -> Result<u32, DialogError> {
    match dialogs_of(chrome_pid).await?.as_slice() {
        [one] => Ok(*one),
        _ => Err(DialogError::NotFound),
    }
}

/// The `xdotool` arguments that accept a dialog as it stands: Enter and
/// nothing else. For the Save dialog of a download ("Ask where to save each
/// file"), which already points at the path the download was routed to.
pub fn accept_dialog_keys() -> Vec<String> {
    ["key", "--clearmodifiers", "--", "Return"]
        .map(String::from)
        .to_vec()
}

/// The `xdotool` arguments that answer a Save dialog (`showSaveFilePicker`)
/// with `path`: Ctrl+A selects the whole name field, the path follows as
/// one argument after `--` (never interpreted) and replaces it, Enter
/// accepts.
pub fn save_dialog_keys(path: &str) -> [Vec<String>; 3] {
    let s = |v: &str| v.to_string();
    [
        vec![s("key"), s("--clearmodifiers"), s("--"), s("ctrl+a")],
        vec![
            s("type"),
            s("--clearmodifiers"),
            s("--delay"),
            s(TYPE_DELAY_MS),
            s("--"),
            path.to_string(),
        ],
        accept_dialog_keys(),
    ]
}

#[cfg(target_os = "linux")]
async fn selected_in(dialog: u32) -> Option<String> {
    with_display(move |d| d.selected_in(dialog, MAX_DIALOG_NAME_BYTES))
        .await
        .ok()
        .flatten()
}

#[cfg(not(target_os = "linux"))]
async fn selected_in(_dialog: u32) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
async fn clear_primary() {
    let _ = with_display(|d| d.clear_primary()).await;
}

#[cfg(not(target_os = "linux"))]
async fn clear_primary() {}

/// Accept `dialog` (a file dialog of Chrome process `chrome_pid`, from
/// [`only_dialog`]) as it stands: give it the focus and press Enter.
/// Nothing is typed. A dialog that does not close is left open and
/// reported as [`DialogError::NotAccepted`]: it is a download's own
/// dialog, and closing it would cancel the download.
pub async fn accept_dialog(chrome_pid: u32, dialog: u32) -> Result<(), DialogError> {
    if !focus(dialog).await {
        return Err(DialogError::NotFound);
    }
    if press_enter_until_closed(&XDialog { chrome_pid, dialog }, DIALOG_CLOSE).await? {
        return Ok(());
    }
    Err(DialogError::NotAccepted)
}

/// Give `dialog` the focus, select its whole name field (Ctrl+A) and read
/// the name it proposes. `Ok(None)`: the field is empty, or the dialog has
/// no name field this agent can read (the name is then the caller's own).
/// The name is text a page controls: the caller sanitises it.
///
/// The name is read from the X PRIMARY selection, and only when a window of
/// this dialog owns it; the clipboard is never touched. The selection is
/// left with no owner just before Ctrl+A, so what is read is what this
/// Ctrl+A selected (a busy dialog answers it late, #1202), never an earlier
/// selection of the same toolkit.
pub async fn select_save_name(dialog: u32) -> Result<Option<String>, DialogError> {
    if !focus(dialog).await {
        return Err(DialogError::NotFound);
    }
    let [select_name, _, _] = save_dialog_keys("");
    // Whatever is selected now is not this dialog's name.
    clear_primary().await;
    run("xdotool", &select_name, TOOL_TIMEOUT)
        .await
        .map_err(DialogError::Unavailable)?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // A busy dialog takes the selection only once it has handled Ctrl+A
    // (#1202): look again for a moment before saying it proposes no name.
    let end = tokio::time::Instant::now() + SELECTION_WAIT;
    loop {
        if !focus_in(dialog).await {
            return Err(DialogError::NotFound);
        }
        let name = selected_in(dialog).await.filter(|n| !n.trim().is_empty());
        if name.is_some() || tokio::time::Instant::now() >= end {
            return Ok(name);
        }
        tokio::time::sleep(POLL).await;
    }
}

/// How long a Save dialog gets to select its name field after Ctrl+A.
const SELECTION_WAIT: Duration = Duration::from_millis(1500);

/// Answer the Save dialog `dialog` of Chrome process `chrome_pid` with
/// `path`, after [`select_save_name`] selected its name field: type the
/// path over the selection and press Enter. A dialog that does not close is
/// closed with Escape and reported as [`DialogError::NotAccepted`].
///
/// `path` is the caller's own (inside its staging directory); it is passed
/// to `xdotool` as one argument and never appears in an error.
pub async fn answer_save_dialog(
    chrome_pid: u32,
    dialog: u32,
    path: &Path,
) -> Result<(), DialogError> {
    let Some(text) = path.to_str() else {
        return Err(DialogError::Unavailable(
            "the save path is not valid UTF-8".into(),
        ));
    };
    // Keys go to whatever holds the focus: only to this dialog.
    if !focus_in(dialog).await {
        dismiss_dialogs(chrome_pid).await;
        return Err(DialogError::NotFound);
    }
    let [_, type_path, _] = save_dialog_keys(text);
    let typed = run("xdotool", &type_path, Duration::from_secs(60)).await;
    if typed.is_err() || !focus_in(dialog).await {
        dismiss_dialogs(chrome_pid).await;
        return Err(DialogError::Unavailable(
            "xdotool could not type into the file dialog".into(),
        ));
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    if press_enter_until_closed(&XDialog { chrome_pid, dialog }, DIALOG_CLOSE).await? {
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

    #[test]
    fn a_save_path_is_one_argument_after_a_double_dash() {
        let path = "/staging/s/native-1/$(rm -rf ~); `id` 'a' \"b\".txt";
        let [select, typed, accept] = save_dialog_keys(path);
        assert_eq!(select, ["key", "--clearmodifiers", "--", "ctrl+a"]);
        assert_eq!(typed.len(), 6);
        assert_eq!(
            &typed[..5],
            ["type", "--clearmodifiers", "--delay", "8", "--"]
        );
        assert_eq!(typed[5], path);
        assert_eq!(accept, ["key", "--clearmodifiers", "--", "Return"]);
        // A download's own dialog is accepted with Enter and nothing else.
        assert_eq!(accept_dialog_keys(), accept);
        // No element is a shell or carries a shell's flag.
        for argv in [&select, &typed, &accept] {
            assert!(argv.iter().all(|a| a != "sh" && a != "-c" && a != "bash"));
        }
        let [_, typed, _] = save_dialog_keys("--window 0");
        assert_eq!(&typed[4..], ["--", "--window 0"]);
    }

    #[test]
    fn the_window_check_needs_type_pid_and_transient_for_and_never_a_title() {
        let chrome = 4242;
        let ours = WindowFacts {
            id: 0x40_0006,
            pid: Some(chrome),
            dialog_type: true,
            transient_for: Some(0x40_0001),
            owner_pid: Some(chrome),
            viewable: true,
        };
        assert!(is_file_dialog_of(&ours, chrome));
        // Every condition is needed on its own (#1202 left the check as strict as before).
        let not = |f: &dyn Fn(&mut WindowFacts)| {
            let mut w = ours.clone();
            f(&mut w);
            !is_file_dialog_of(&w, chrome)
        };
        assert!(not(&|w| w.pid = None));
        // A helper process or another program.
        assert!(not(&|w| w.pid = Some(chrome + 1)));
        // A normal window, or a popup of Chrome.
        assert!(not(&|w| w.dialog_type = false));
        assert!(not(&|w| w.transient_for = None));
        assert!(not(&|w| w.transient_for = Some(0)));
        // Transient for itself.
        assert!(not(&|w| w.transient_for = Some(w.id)));
        assert!(not(&|w| w.owner_pid = None));
        // Transient for another program's window.
        assert!(not(&|w| w.owner_pid = Some(chrome + 1)));
        // Not mapped yet, or already gone.
        assert!(not(&|w| w.viewable = false));
        // Another process's dialog is never this Chrome's.
        assert!(!is_file_dialog_of(&ours, chrome + 1));
        // There is no title in what the check reads.
        assert_eq!(
            format!("{ours:?}"),
            "WindowFacts { id: 4194310, pid: Some(4242), dialog_type: true, transient_for: Some(4194305), owner_pid: Some(4242), viewable: true }"
        );
    }

    /// A dialog that drops the first `drops` Enters, and may lose the focus.
    struct FakeDialog {
        drops: u32,
        focus_lost_after: Option<u32>,
        presses: std::sync::atomic::AtomicU32,
        waits: std::sync::Mutex<Vec<Duration>>,
    }

    impl FakeDialog {
        fn new(drops: u32) -> Self {
            Self {
                drops,
                focus_lost_after: None,
                presses: Default::default(),
                waits: Default::default(),
            }
        }
        fn presses(&self) -> u32 {
            self.presses.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    #[async_trait::async_trait]
    impl EnterTarget for FakeDialog {
        async fn focused(&self) -> bool {
            self.focus_lost_after.is_none_or(|n| self.presses() < n)
        }
        async fn press_enter(&self) -> Result<(), DialogError> {
            self.presses
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        async fn closed_within(&self, wait: Duration) -> bool {
            self.waits.lock().unwrap().push(wait);
            self.presses() > self.drops
        }
    }

    #[tokio::test]
    async fn enter_is_pressed_again_while_the_dialog_is_open_and_focused() {
        // The usual case: one Enter.
        let d = FakeDialog::new(0);
        assert!(press_enter_until_closed(&d, DIALOG_CLOSE).await.unwrap());
        assert_eq!(d.presses(), 1);
        // The dropped Enter of #1202: the second one closes it.
        let d = FakeDialog::new(1);
        assert!(press_enter_until_closed(&d, DIALOG_CLOSE).await.unwrap());
        assert_eq!(d.presses(), 2);
        assert_eq!(
            *d.waits.lock().unwrap(),
            [ENTER_AGAIN_AFTER, ENTER_AGAIN_AFTER]
        );
        // A dialog that takes no Enter: at most ENTER_TRIES, the last with the full wait.
        let d = FakeDialog::new(u32::MAX);
        assert!(!press_enter_until_closed(&d, DIALOG_CLOSE).await.unwrap());
        assert_eq!(d.presses(), ENTER_TRIES);
        assert_eq!(d.waits.lock().unwrap().last(), Some(&DIALOG_CLOSE));
        // The focus left the dialog (an error dialog, another window): no more keys.
        let mut d = FakeDialog::new(u32::MAX);
        d.focus_lost_after = Some(1);
        assert!(!press_enter_until_closed(&d, DIALOG_CLOSE).await.unwrap());
        assert_eq!(d.presses(), 1);
    }

    #[tokio::test]
    async fn a_process_with_no_window_has_no_dialog_to_answer() {
        // Whatever DISPLAY is here: no dialog, or no display to read.
        assert!(only_dialog(u32::MAX).await.is_err());
    }

    #[tokio::test]
    async fn a_display_that_cannot_be_read_has_no_dialog_to_dismiss() {
        // Whatever DISPLAY is here, a pid that owns no window has no dialog.
        assert_eq!(dismiss_dialogs(u32::MAX).await, 0);
    }
}
