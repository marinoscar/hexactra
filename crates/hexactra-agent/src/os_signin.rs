//! Sign-in with the node's own keyboard and mouse (E59.13, #1321).
//!
//! AT&T stalls a password sign-in typed through the browser's debugger,
//! with real per-key CDP events and a human pointer path (run `ec1b923e`,
//! #1315 "Verification 3"). The only password sign-in that ever passed was
//! a person's takeover through the node's display. So on an unattended node
//! (launch mode: its own virtual desktop) the agent types a fabric-typed
//! secret, and clicks the sign-in page's controls after it, itself, with
//! OS-level input (`xdotool`, `hexactra_desktop_input::os_input`), while the
//! extension holds its debugger off the tab:
//!
//! - a `type` with `sensitive: true` (a saved login's username or password,
//!   any value the fabric types) always;
//! - for [`SIGN_IN_FOR`] after it, on that tab and origin (the sign-in
//!   sequence: Continue, Keep me signed in, a dialog's OK, Sign in): `click`,
//!   `click_at`, `type`, and Enter, Tab or Escape (`press` / `key`).
//!
//! The extension never types or clicks on this path: it says where the
//! element is on the screen and checks (`os_begin`, `os_target`, `os_check`,
//! `os_end`, all through `chrome.scripting` and `chrome.tabs`). Before every
//! character: the origin the value was released for, the tab in front, the
//! field focused, and the X keyboard focus in a window of the session's
//! Chrome process. Once a character went out, nothing falls back to another
//! way of typing it. Before that, anything that cannot be confirmed (no
//! display, the pointer missed, no focus) falls back to the extension's own
//! trusted path, and its result says so (`os_fallback`).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use hexactra_core::remote::{MouseButton, OperationResult, RemoteAction};
use hexactra_desktop_input::os_input::{self, Point};
use serde_json::{json, Value};

/// How long after a secret typed with the node's keyboard the clicks and
/// keys on that tab and origin stay OS input: the model thinks between them.
pub const SIGN_IN_FOR: Duration = Duration::from_secs(300);
/// The pause before each typed character, in ms: a person's pace.
pub const KEY_PAUSE_MS: (u64, u64) = (45, 120);
/// How long the button is held for a click, in ms.
pub const PRESS_HOLD_MS: (u64, u64) = (60, 120);
/// How long the agent waits for the session's window to hold the focus.
pub const FOCUS_WAIT: Duration = Duration::from_millis(1500);
/// The longest text typed this way (a username, a password, a code).
pub const MAX_CHARS: usize = 128;

/// The refusal when the field lost the focus part-way (as the extension's).
pub const FIELD_LOST_FOCUS: &str = "the field lost the keyboard focus while it was typed: the rest was not typed and nothing was submitted";
/// The refusal when the keys reached something other than the field.
pub const KEYS_DID_NOT_LAND: &str = "the keys typed with the node's keyboard did not reach the field (checked in the page): nothing was submitted";

/// The session's browser, as the OS path asks it.
#[async_trait]
pub trait OsBrowser: Send + Sync {
    /// The Chrome browser process (its windows carry its `_NET_WM_PID`).
    fn chrome_pid(&self) -> Option<u32>;
    /// One `os_*` step of the extension.
    async fn step(&self, step: Value, deadline: DateTime<Utc>) -> OperationResult;
}

/// The node's display, as the OS path uses it.
#[async_trait]
pub trait OsDesk: Send + Sync {
    /// Whether a display and `xdotool` can be used at all.
    async fn available(&self) -> bool;
    /// Whether the keyboard focus is in a (non-dialog) window of `pid`.
    async fn focused(&self, pid: u32) -> bool;
    /// Where the pointer is.
    async fn pointer(&self) -> Option<Point>;
    /// Run `xdotool` with an argument vector that holds no text.
    async fn run(&self, args: Vec<String>) -> Result<(), String>;
    /// Type text through `xdotool`'s standard input.
    async fn type_text(&self, text: &str) -> Result<(), String>;
    /// Wait (paused time in tests).
    async fn pause(&self, ms: u64) {
        tokio::time::sleep(Duration::from_millis(ms)).await;
    }
    /// A number in [0, 1).
    fn random(&self) -> f64;
}

/// The real display.
pub struct XDesk {
    available: tokio::sync::OnceCell<bool>,
}

impl XDesk {
    pub fn new() -> Self {
        Self {
            available: tokio::sync::OnceCell::new(),
        }
    }
}

impl Default for XDesk {
    fn default() -> Self {
        Self::new()
    }
}

/// A small, unseeded generator: pauses and paths only, never security.
fn jitter() -> f64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    (h.finish() >> 11) as f64 / (1u64 << 53) as f64
}

#[async_trait]
impl OsDesk for XDesk {
    async fn available(&self) -> bool {
        *self.available.get_or_init(os_input::available).await
    }
    async fn focused(&self, pid: u32) -> bool {
        os_input::focus_is_process(pid).await
    }
    async fn pointer(&self) -> Option<Point> {
        os_input::pointer_location().await
    }
    async fn run(&self, args: Vec<String>) -> Result<(), String> {
        os_input::xdotool(&args).await
    }
    async fn type_text(&self, text: &str) -> Result<(), String> {
        os_input::type_stdin(text, Duration::from_secs(10)).await
    }
    fn random(&self) -> f64 {
        jitter()
    }
}

/// What the OS path made of an action.
#[derive(Debug)]
pub enum Outcome {
    /// Done (or refused) with the node's input; nothing else may run it.
    Done(OperationResult),
    /// Not done, and nothing of it was typed: the extension runs it, and its
    /// result says why the node's input was not used.
    Fallback(String),
    /// Not an action for this path: the extension runs it as ever.
    NotMine,
}

#[derive(Debug, Clone)]
struct Mode {
    tab: i64,
    origin: String,
    until: Instant,
}

/// The sign-in sequences under way, one per profile's browser.
#[derive(Default)]
pub struct OsSignIn {
    modes: std::sync::Mutex<HashMap<String, Mode>>,
}

/// X key names for the keys the sign-in sequence presses.
fn x_key(key: &str) -> Option<&'static str> {
    match key {
        "Enter" | "Return" => Some("Return"),
        "Tab" => Some("Tab"),
        "Escape" | "Esc" => Some("Escape"),
        _ => None,
    }
}

enum Target<'a> {
    Selector(&'a str),
    Point(i64, i64),
}

struct Run<'a> {
    b: &'a dyn OsBrowser,
    d: &'a dyn OsDesk,
    deadline: DateTime<Utc>,
    tab: i64,
    pid: u32,
    /// Navigations blocked and downloads started, reported by the steps.
    extra: OperationResult,
}

/// Why a step failed: a refusal that ends the action, or a reason to let the
/// extension run it (only before anything was typed).
enum Stop {
    Refuse(String),
    Fallback(String),
}

fn result_of(r: &OperationResult) -> Value {
    r.result.clone().unwrap_or(Value::Null)
}

impl Run<'_> {
    async fn step(&mut self, mut v: Value) -> Result<Value, String> {
        v["tab_id"] = json!(self.tab);
        let r = self.b.step(v, self.deadline).await;
        self.extra
            .navigation_blocked
            .extend(r.navigation_blocked.iter().cloned());
        self.extra
            .downloads_started
            .extend(r.downloads_started.iter().cloned());
        if r.ok {
            Ok(result_of(&r))
        } else {
            Err(r
                .error
                .unwrap_or_else(|| "the browser could not do it".into()))
        }
    }

    /// The session's window holds the keyboard, and the tab is in front.
    async fn wait_front(&mut self) -> Result<(), Stop> {
        let end = Instant::now() + FOCUS_WAIT;
        loop {
            let c = self
                .step(json!({"type": "os_check"}))
                .await
                .map_err(Stop::Fallback)?;
            if c["front"] == json!(true) && self.d.focused(self.pid).await {
                return Ok(());
            }
            if Instant::now() >= end {
                return Err(Stop::Fallback("window_not_focused".into()));
            }
            self.d.pause(100).await;
        }
    }

    /// Move the real pointer onto the target along a human path, and confirm
    /// in the page that it is there; then the press. The viewport point.
    async fn click(&mut self, target: &Target<'_>, expect: Option<&str>) -> Result<Value, Stop> {
        let mut ask = json!({"type": "os_target"});
        match target {
            Target::Selector(s) => ask["selector"] = json!(s),
            Target::Point(x, y) => {
                ask["x"] = json!(x);
                ask["y"] = json!(y);
            }
        }
        if let Some(o) = expect {
            ask["expect_origin"] = json!(o);
        }
        let t = self.step(ask).await.map_err(refusal_or_fallback)?;
        let Some(point) = t.get("point").filter(|p| p.is_object()).cloned() else {
            let why = t["why"].as_str().unwrap_or("unreachable");
            return Err(Stop::Fallback(format!("not_reachable:{why}")));
        };
        if t["frame"] == json!(true) {
            return Err(Stop::Fallback("in_frame".into()));
        }
        let px = point["x"].as_f64().unwrap_or(0.0);
        let py = point["y"].as_f64().unwrap_or(0.0);
        let dpr = t["dpr"].as_f64().filter(|d| *d > 0.0).unwrap_or(1.0);
        let mut at: Point = (
            t["screen"]["x"].as_i64().unwrap_or(0),
            t["screen"]["y"].as_i64().unwrap_or(0),
        );
        let selector = match target {
            Target::Selector(s) => json!(s),
            Target::Point(..) => Value::Null,
        };
        let from = self.d.pointer().await;
        let rnd = || self.d.random();
        let path = os_input::pointer_path(from, at, rnd);
        let pauses = os_input::path_pauses(path.len(), || self.d.random());
        self.d
            .run(os_input::move_args(&path, &pauses))
            .await
            .map_err(|e| Stop::Fallback(format!("pointer:{e}")))?;
        let mut hovered = false;
        for attempt in 0..2 {
            let c = self
                .step(json!({"type": "os_check", "selector": selector}))
                .await
                .map_err(refusal_or_fallback)?;
            if c["hovered"] == json!(true) {
                hovered = true;
                break;
            }
            // Where the page saw the pointer tells the exact mapping (bars,
            // borders, zoom): move by the difference, once.
            let (Some(cx), Some(cy)) = (c["last"]["cx"].as_f64(), c["last"]["cy"].as_f64()) else {
                break;
            };
            if attempt == 1 {
                break;
            }
            let next = (
                (at.0 as f64 + (px - cx) * dpr).round() as i64,
                (at.1 as f64 + (py - cy) * dpr).round() as i64,
            );
            if next.0 < 0 || next.1 < 0 {
                break;
            }
            at = next;
            self.d
                .run(os_input::move_args(&[at], &[40]))
                .await
                .map_err(|e| Stop::Fallback(format!("pointer:{e}")))?;
        }
        if !hovered {
            return Err(Stop::Fallback("pointer_missed".into()));
        }
        let hold =
            PRESS_HOLD_MS.0 + (self.d.random() * (PRESS_HOLD_MS.1 - PRESS_HOLD_MS.0) as f64) as u64;
        self.d
            .run(os_input::press_args(hold))
            .await
            .map_err(|e| Stop::Fallback(format!("press:{e}")))?;
        let mut out = json!({"x": px.round() as i64, "y": py.round() as i64});
        if t["disabled"] == json!(true) {
            out["disabled"] = json!(true);
        }
        Ok(out)
    }

    /// The guard before a key: the node's keyboard is in the session's
    /// Chrome, the tab is on `expect` and in front, and (with a field) the
    /// field has the focus.
    async fn guard(
        &mut self,
        selector: Option<&str>,
        expect: Option<&str>,
        after_typing: bool,
    ) -> Result<(), Stop> {
        if !self.d.focused(self.pid).await {
            return Err(Stop::Fallback("window_lost_focus".into()));
        }
        let mut ask = json!({"type": "os_check", "after_typing": after_typing});
        if let Some(o) = expect {
            ask["expect_origin"] = json!(o);
        }
        if let Some(s) = selector {
            ask["selector"] = json!(s);
            ask["focus"] = json!(true);
        }
        let c = self.step(ask).await.map_err(refusal_or_fallback)?;
        if c["front"] != json!(true) {
            return Err(Stop::Fallback("tab_not_in_front".into()));
        }
        if selector.is_some() && c["focused"] != json!(true) {
            return Err(Stop::Fallback("field_not_focused".into()));
        }
        Ok(())
    }
}

/// The extension's origin guard and its refusals end the action; anything
/// else (a page script that failed) lets the extension try its own way.
fn refusal_or_fallback(e: String) -> Stop {
    if e.starts_with("origin_mismatch") || e.contains("nothing was typed") {
        Stop::Refuse(e)
    } else {
        Stop::Fallback(format!("step:{}", e.chars().take(120).collect::<String>()))
    }
}

fn done(mut r: OperationResult, extra: OperationResult) -> Outcome {
    r.navigation_blocked = extra.navigation_blocked;
    r.downloads_started = extra.downloads_started;
    Outcome::Done(r)
}

fn ok(v: Value) -> OperationResult {
    OperationResult {
        ok: true,
        result: Some(v),
        error: None,
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
    }
}

fn err(e: String) -> OperationResult {
    OperationResult {
        ok: false,
        result: None,
        error: Some(e),
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
    }
}

/// Add the reason the node's input was not used to the extension's result.
pub fn annotate_fallback(mut r: OperationResult, why: &str) -> OperationResult {
    if let Some(Value::Object(m)) = r.result.as_mut() {
        m.insert("os_fallback".into(), json!(why));
    } else if r.ok && r.result.is_none() {
        r.result = Some(json!({"os_fallback": why}));
    }
    r
}

impl OsSignIn {
    pub fn new() -> Self {
        Self::default()
    }

    fn mode(&self, profile: &str) -> Option<Mode> {
        let mut modes = self.modes.lock().unwrap_or_else(|e| e.into_inner());
        match modes.get(profile) {
            Some(m) if m.until > Instant::now() => Some(m.clone()),
            Some(_) => {
                modes.remove(profile);
                None
            }
            None => None,
        }
    }

    fn set_mode(&self, profile: &str, tab: i64, origin: String) {
        self.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(
            profile.to_string(),
            Mode {
                tab,
                origin,
                until: Instant::now() + SIGN_IN_FOR,
            },
        );
    }

    fn end_mode(&self, profile: &str) {
        self.modes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(profile);
    }

    /// Whether this path may take `action` (cheap: no I/O).
    pub fn claims(&self, profile: &str, action: &RemoteAction) -> bool {
        match action {
            RemoteAction::Type {
                sensitive: true, ..
            } => true,
            RemoteAction::Type { tab_id, .. }
            | RemoteAction::Click { tab_id, .. }
            | RemoteAction::ClickAt { tab_id, .. }
            | RemoteAction::Press { tab_id, .. }
            | RemoteAction::Key { tab_id, .. } => {
                let Some(m) = self.mode(profile) else {
                    return false;
                };
                if tab_id.is_some_and(|t| t != m.tab) {
                    return false;
                }
                match action {
                    RemoteAction::ClickAt {
                        button,
                        click_count,
                        modifiers,
                        report,
                        ..
                    } => {
                        *button == MouseButton::Left
                            && click_count.unwrap_or(1) == 1
                            && modifiers.is_empty()
                            && !report
                    }
                    RemoteAction::Press { key, selector, .. } => {
                        selector.is_none() && x_key(key).is_some()
                    }
                    RemoteAction::Key { key, modifiers, .. } => {
                        modifiers.is_empty() && x_key(key).is_some()
                    }
                    _ => true,
                }
            }
            _ => false,
        }
    }

    /// Run `action` with the node's keyboard and mouse, if it is one of this
    /// path's and the node can. The caller holds the node's desktop lock.
    pub async fn run(
        &self,
        profile: &str,
        b: &dyn OsBrowser,
        d: &dyn OsDesk,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> Outcome {
        if !self.claims(profile, action) {
            return Outcome::NotMine;
        }
        let sensitive = matches!(
            action,
            RemoteAction::Type {
                sensitive: true,
                ..
            }
        );
        let mode = self.mode(profile);
        // The origin: the one the value was released for, or the sign-in's.
        let expect: Option<String> = match action {
            RemoteAction::Type {
                expect_origin: Some(o),
                ..
            } => Some(o.clone()),
            _ if !sensitive => mode.as_ref().map(|m| m.origin.clone()),
            _ => None,
        };
        if !d.available().await {
            // No display here (an attended node's own Chrome runs elsewhere,
            // a test): the extension's trusted input, as always.
            return Outcome::NotMine;
        }
        let Some(pid) = b.chrome_pid() else {
            return Outcome::Fallback("browser_process_unknown".into());
        };
        let tab_hint = match action {
            RemoteAction::Type { tab_id, .. }
            | RemoteAction::Click { tab_id, .. }
            | RemoteAction::ClickAt { tab_id, .. }
            | RemoteAction::Press { tab_id, .. }
            | RemoteAction::Key { tab_id, .. } => tab_id.or(mode.as_ref().map(|m| m.tab)),
            _ => None,
        };
        // 1. The debugger off the tab, the tab in front, its window focused.
        let mut begin = json!({"type": "os_begin"});
        if let Some(t) = tab_hint {
            begin["tab_id"] = json!(t);
        }
        if let Some(o) = &expect {
            begin["expect_origin"] = json!(o);
        }
        if let RemoteAction::Type {
            text,
            sensitive: true,
            ..
        } = action
        {
            begin["sensitive"] = json!(true);
            begin["remember"] = json!(text);
        }
        let first = b.step(begin, deadline).await;
        if !first.ok {
            let e = first.error.unwrap_or_default();
            if e.starts_with("origin_mismatch") {
                if sensitive {
                    // Nothing typed: the extension's own refusal, as it would give it.
                    return Outcome::Done(err(e));
                }
                // The sign-in page is gone: the sequence is over.
                self.end_mode(profile);
                return Outcome::NotMine;
            }
            return Outcome::Fallback(format!("begin:{}", e.chars().take(120).collect::<String>()));
        }
        let info = result_of(&first);
        let Some(tab) = info["tab_id"].as_i64() else {
            return Outcome::Fallback("begin:no_tab".into());
        };
        let origin = info["origin"].as_str().unwrap_or_default().to_string();
        let mut run = Run {
            b,
            d,
            deadline,
            tab,
            pid,
            extra: OperationResult {
                ok: true,
                result: None,
                error: None,
                navigation_blocked: first.navigation_blocked.clone(),
                downloads_started: first.downloads_started.clone(),
            },
        };
        if !sensitive
            && mode
                .as_ref()
                .is_some_and(|m| m.tab != tab || m.origin != origin)
        {
            let _ = run.step(json!({"type": "os_end"})).await;
            return Outcome::NotMine;
        }
        let outcome = self.act(&mut run, action, expect.as_deref()).await;
        // 5. The debugger may attach again; pictures keep off it while the
        //    sign-in goes on.
        let still = outcome.is_ok() || mode.is_some();
        let quiet = if still {
            SIGN_IN_FOR.as_millis() as u64
        } else {
            0
        };
        let end = run
            .step(json!({"type": "os_end", "quiet_ms": quiet}))
            .await
            .ok();
        let attached = end
            .as_ref()
            .and_then(|e| e["attached_during"].as_bool())
            .unwrap_or(false);
        let extra = std::mem::replace(
            &mut run.extra,
            OperationResult {
                ok: true,
                result: None,
                error: None,
                navigation_blocked: Vec::new(),
                downloads_started: Vec::new(),
            },
        );
        match outcome {
            Ok(mut v) => {
                v["method"] = json!("os");
                v["debugger"] = json!(if attached { "attached" } else { "detached" });
                if sensitive {
                    self.set_mode(profile, tab, origin);
                } else if let Some(m) = mode {
                    self.set_mode(profile, m.tab, m.origin);
                }
                done(ok(v), extra)
            }
            Err(Stop::Refuse(e)) => done(err(e), extra),
            Err(Stop::Fallback(why)) => Outcome::Fallback(why),
        }
    }

    async fn act(
        &self,
        run: &mut Run<'_>,
        action: &RemoteAction,
        expect: Option<&str>,
    ) -> Result<Value, Stop> {
        // 2. The session's window holds the keyboard.
        run.wait_front().await?;
        match action {
            RemoteAction::Click { selector, .. } => {
                run.click(&Target::Selector(selector), expect).await
            }
            RemoteAction::ClickAt { x, y, .. } => run.click(&Target::Point(*x, *y), expect).await,
            RemoteAction::Press { key, .. } | RemoteAction::Key { key, .. } => {
                let k = x_key(key).ok_or_else(|| Stop::Fallback("key".into()))?;
                run.guard(None, expect, false).await?;
                run.d
                    .run(os_input::key_args(&[k]))
                    .await
                    .map_err(|e| Stop::Fallback(format!("key:{e}")))?;
                Ok(json!({}))
            }
            RemoteAction::Type {
                selector,
                text,
                clear,
                submit,
                ..
            } => {
                self.type_text(run, selector, text, *clear, *submit, expect)
                    .await
            }
            _ => Err(Stop::Fallback("unsupported".into())),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn type_text(
        &self,
        run: &mut Run<'_>,
        selector: &str,
        text: &str,
        clear: bool,
        submit: bool,
        expect: Option<&str>,
    ) -> Result<Value, Stop> {
        let n = text.chars().count();
        if n > MAX_CHARS {
            return Err(Stop::Fallback("long_text".into()));
        }
        // Enough time left for a person's pace (and the checks between keys)?
        let needed = Duration::from_millis(3_000 + 350 * n as u64);
        let left = (run.deadline - Utc::now())
            .to_std()
            .unwrap_or(Duration::ZERO);
        if left < needed {
            return Err(Stop::Fallback("no_time".into()));
        }
        // 3. A real click on the field, where a person clicks it.
        run.click(&Target::Selector(selector), expect).await?;
        run.guard(Some(selector), expect, false).await?;
        if clear {
            run.d
                .run(os_input::key_args(&["ctrl+a", "BackSpace"]))
                .await
                .map_err(|e| Stop::Fallback(format!("clear:{e}")))?;
        }
        // 4. One character at a time, each after the guard. From the first
        //    one on, nothing falls back: the rest is refused instead.
        for (typed, ch) in text.chars().enumerate() {
            let pause =
                KEY_PAUSE_MS.0 + (run.d.random() * (KEY_PAUSE_MS.1 - KEY_PAUSE_MS.0) as f64) as u64;
            run.d.pause(pause).await;
            match run.guard(Some(selector), expect, false).await {
                Ok(()) => {}
                Err(Stop::Fallback(_)) if typed > 0 => {
                    return Err(Stop::Refuse(FIELD_LOST_FOCUS.into()))
                }
                Err(e) => return Err(e),
            }
            let mut buf = [0u8; 4];
            if let Err(e) = run.d.type_text(ch.encode_utf8(&mut buf)).await {
                return if typed > 0 {
                    Err(Stop::Refuse(FIELD_LOST_FOCUS.into()))
                } else {
                    Err(Stop::Fallback(format!("keys:{e}")))
                };
            }
        }
        // What the field holds now, checked in the page (flags only).
        let mut check = json!({
            "type": "os_check",
            "selector": selector,
            "landed": {"text": text, "clear": clear},
        });
        if let Some(o) = expect {
            check["expect_origin"] = json!(o);
            check["after_typing"] = json!(true);
        }
        let landed = run.step(check).await.map_err(Stop::Refuse)?;
        let mut out = json!({});
        match landed["landed"].as_str() {
            Some("holds") => {
                if landed["login"] == json!(true) {
                    out["landed"] = json!(true);
                }
            }
            Some("changed") => out["adjusted"] = json!(true),
            _ => return Err(Stop::Refuse(KEYS_DID_NOT_LAND.into())),
        }
        // 5. Submit with a real Enter, still on the origin, still focused.
        if submit {
            match run.guard(Some(selector), expect, true).await {
                Ok(()) => {}
                Err(Stop::Refuse(e)) => return Err(Stop::Refuse(e)),
                Err(Stop::Fallback(_)) => {
                    return Err(Stop::Refuse(
                        "typed with the node's keyboard, but the field lost the focus before Enter: nothing was submitted".into(),
                    ))
                }
            }
            run.d.run(os_input::key_args(&["Return"])).await.map_err(|_| {
                Stop::Refuse("typed with the node's keyboard; the Enter that submits could not be pressed".into())
            })?;
            out["submitted"] = json!("os");
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// A browser that answers each step from a script and records them.
    struct FakeBrowser {
        steps: Mutex<Vec<Value>>,
        /// `os_check` answers for the field: focused until this many checks.
        focus_checks: Mutex<usize>,
        lose_focus_after: usize,
        hovered: bool,
        landed: &'static str,
        origin: &'static str,
    }

    impl FakeBrowser {
        fn new() -> Self {
            Self {
                steps: Mutex::new(Vec::new()),
                focus_checks: Mutex::new(0),
                lose_focus_after: usize::MAX,
                hovered: true,
                landed: "holds",
                origin: "https://signin.example.test",
            }
        }
        fn kinds(&self) -> Vec<String> {
            self.steps
                .lock()
                .unwrap()
                .iter()
                .map(|s| s["type"].as_str().unwrap().to_string())
                .collect()
        }
    }

    fn okv(v: Value) -> OperationResult {
        ok(v)
    }

    #[async_trait]
    impl OsBrowser for FakeBrowser {
        fn chrome_pid(&self) -> Option<u32> {
            Some(4242)
        }
        async fn step(&self, step: Value, _deadline: DateTime<Utc>) -> OperationResult {
            self.steps.lock().unwrap().push(step.clone());
            if let Some(o) = step["expect_origin"].as_str() {
                if o != self.origin {
                    return err("origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed".into());
                }
            }
            match step["type"].as_str().unwrap() {
                "os_begin" => okv(json!({"tab_id": 7, "window_id": 1, "origin": self.origin})),
                "os_target" => okv(
                    json!({"point": {"x": 100, "y": 50}, "screen": {"x": 100, "y": 250}, "dpr": 1}),
                ),
                "os_check" => {
                    let mut v = json!({"front": true, "hovered": self.hovered, "last": {"cx": 100, "cy": 50}});
                    if step["focus"] == json!(true) {
                        let mut n = self.focus_checks.lock().unwrap();
                        *n += 1;
                        v["focused"] = json!(*n <= self.lose_focus_after);
                    }
                    if step.get("landed").is_some() {
                        v["landed"] = json!(self.landed);
                        v["login"] = json!(true);
                    }
                    okv(v)
                }
                "os_end" => okv(json!({"released": true, "attached_during": false})),
                other => err(format!("unexpected {other}")),
            }
        }
    }

    #[derive(Default)]
    struct FakeDesk {
        calls: Mutex<Vec<String>>,
        typed: Mutex<String>,
        unavailable: bool,
    }

    #[async_trait]
    impl OsDesk for FakeDesk {
        async fn available(&self) -> bool {
            !self.unavailable
        }
        async fn focused(&self, pid: u32) -> bool {
            pid == 4242
        }
        async fn pointer(&self) -> Option<Point> {
            Some((10, 10))
        }
        async fn run(&self, args: Vec<String>) -> Result<(), String> {
            self.calls.lock().unwrap().push(args.join(" "));
            Ok(())
        }
        async fn type_text(&self, text: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push("TYPE".into());
            self.typed.lock().unwrap().push_str(text);
            Ok(())
        }
        async fn pause(&self, _ms: u64) {}
        fn random(&self) -> f64 {
            0.5
        }
    }

    fn secret_type(submit: bool) -> RemoteAction {
        RemoteAction::Type {
            selector: "#password".into(),
            text: "p4ss!".into(),
            clear: true,
            submit,
            sensitive: true,
            expect_origin: Some("https://signin.example.test".into()),
            tab_id: Some(7),
        }
    }

    fn deadline() -> DateTime<Utc> {
        Utc::now() + chrono::Duration::seconds(30)
    }

    #[tokio::test]
    async fn a_secret_is_typed_with_the_node_keyboard_and_the_debugger_held_off() {
        let os = OsSignIn::new();
        let b = FakeBrowser::new();
        let d = FakeDesk::default();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{:?}", r.error);
        let v = r.result.unwrap();
        assert_eq!(v["method"], "os");
        assert_eq!(v["submitted"], "os");
        assert_eq!(v["landed"], true);
        assert_eq!(v["debugger"], "detached");
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!");
        let kinds = b.kinds();
        // The hold first, the release last; a guard before every character.
        assert_eq!(kinds.first().unwrap(), "os_begin");
        assert_eq!(kinds.last().unwrap(), "os_end");
        assert_eq!(b.steps.lock().unwrap()[0]["remember"], "p4ss!");
        let calls = d.calls.lock().unwrap().clone();
        // Moves, the press, the select-all and Backspace, five characters, Enter: in that order.
        let pos = |p: &str| calls.iter().position(|c| c.starts_with(p)).unwrap();
        assert!(pos("mousemove") < pos("mousedown"));
        assert!(pos("mousedown") < pos("key --clearmodifiers -- ctrl+a BackSpace"));
        assert!(pos("key --clearmodifiers -- ctrl+a") < pos("TYPE"));
        assert_eq!(calls.iter().filter(|c| *c == "TYPE").count(), 5);
        assert_eq!(calls.last().unwrap(), "key --clearmodifiers -- Return");
        // No argument vector ever held the secret.
        assert!(calls.iter().all(|c| !c.contains("p4ss")), "{calls:?}");
        // Five guards with the field's focus, one per character, before each.
        let guards = b
            .steps
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s["focus"] == json!(true) && s.get("landed").is_none())
            .count();
        assert!(guards >= 6, "{guards}");
    }

    #[tokio::test]
    async fn clicks_after_the_secret_use_the_node_mouse_until_the_sign_in_is_over() {
        let os = OsSignIn::new();
        let b = FakeBrowser::new();
        let d = FakeDesk::default();
        let click = RemoteAction::Click {
            selector: "#signin".into(),
            tab_id: None,
        };
        // Before any secret: not this path's.
        assert!(!os.claims("default", &click));
        assert!(matches!(
            os.run("default", &b, &d, &secret_type(false), deadline())
                .await,
            Outcome::Done(_)
        ));
        assert!(os.claims("default", &click));
        let Outcome::Done(r) = os.run("default", &b, &d, &click, deadline()).await else {
            panic!("not done");
        };
        assert_eq!(r.result.unwrap()["method"], "os");
        let enter = RemoteAction::Press {
            key: "Enter".into(),
            selector: None,
            tab_id: None,
        };
        assert!(os.claims("default", &enter));
        let Outcome::Done(r) = os.run("default", &b, &d, &enter, deadline()).await else {
            panic!("not done");
        };
        assert!(r.ok);
        assert_eq!(
            d.calls.lock().unwrap().last().unwrap(),
            "key --clearmodifiers -- Return"
        );
        // Another tab, another key, a right click: not the sign-in's.
        assert!(!os.claims(
            "default",
            &RemoteAction::Click {
                selector: "#x".into(),
                tab_id: Some(99)
            }
        ));
        assert!(!os.claims(
            "default",
            &RemoteAction::Press {
                key: "a".into(),
                selector: None,
                tab_id: None
            }
        ));
        assert!(!os.claims("other-profile", &click));
    }

    #[tokio::test]
    async fn a_page_that_left_the_origin_ends_the_sequence() {
        let os = OsSignIn::new();
        let mut b = FakeBrowser::new();
        let d = FakeDesk::default();
        assert!(matches!(
            os.run("default", &b, &d, &secret_type(false), deadline())
                .await,
            Outcome::Done(_)
        ));
        b.origin = "https://www.example.test";
        let click = RemoteAction::Click {
            selector: "#account".into(),
            tab_id: None,
        };
        assert!(matches!(
            os.run("default", &b, &d, &click, deadline()).await,
            Outcome::NotMine
        ));
        assert!(!os.claims("default", &click));
    }

    #[tokio::test]
    async fn a_pointer_that_misses_falls_back_before_anything_is_typed() {
        let os = OsSignIn::new();
        let mut b = FakeBrowser::new();
        b.hovered = false;
        let d = FakeDesk::default();
        let Outcome::Fallback(why) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("no fallback");
        };
        assert_eq!(why, "pointer_missed");
        assert!(d.typed.lock().unwrap().is_empty());
        assert!(!d
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.starts_with("mousedown")));
        // The debugger is given back before the extension types it its own way.
        assert_eq!(b.kinds().last().unwrap(), "os_end");
    }

    #[tokio::test]
    async fn focus_lost_part_way_stops_the_typing_and_never_falls_back() {
        let os = OsSignIn::new();
        let mut b = FakeBrowser::new();
        // Focused for the click check, the first guard and two characters.
        b.lose_focus_after = 3;
        let d = FakeDesk::default();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("fell back after typing");
        };
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some(FIELD_LOST_FOCUS));
        assert_eq!(*d.typed.lock().unwrap(), "p4");
        assert!(!d
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.ends_with("Return")));
        assert_eq!(b.kinds().last().unwrap(), "os_end");
    }

    #[tokio::test]
    async fn keys_that_did_not_land_are_refused_not_retyped() {
        let os = OsSignIn::new();
        let mut b = FakeBrowser::new();
        b.landed = "unchanged";
        let d = FakeDesk::default();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("fell back after typing");
        };
        assert_eq!(r.error.as_deref(), Some(KEYS_DID_NOT_LAND));
        assert!(!d
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.ends_with("Return")));
    }

    #[tokio::test]
    async fn the_wrong_origin_types_nothing() {
        let os = OsSignIn::new();
        let mut b = FakeBrowser::new();
        b.origin = "https://evil.example.test";
        let d = FakeDesk::default();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not refused");
        };
        assert!(r.error.unwrap().starts_with("origin_mismatch"));
        assert!(d.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn no_desktop_leaves_it_to_the_extension() {
        let os = OsSignIn::new();
        let b = FakeBrowser::new();
        let d = FakeDesk {
            unavailable: true,
            ..Default::default()
        };
        assert!(matches!(
            os.run("default", &b, &d, &secret_type(true), deadline())
                .await,
            Outcome::NotMine
        ));
        assert!(b.kinds().is_empty());
        let plain = RemoteAction::Click {
            selector: "#a".into(),
            tab_id: None,
        };
        assert!(matches!(
            os.run("default", &b, &d, &plain, deadline()).await,
            Outcome::NotMine
        ));
    }

    #[test]
    fn a_fallback_says_why_in_the_result() {
        let r = annotate_fallback(ok(json!({"method": "keys"})), "pointer_missed");
        assert_eq!(r.result.unwrap()["os_fallback"], "pointer_missed");
        let e = annotate_fallback(err("x".into()), "no_desktop");
        assert!(e.result.is_none());
    }
}
