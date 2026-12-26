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
//! - for [`SIGN_IN_FOR`] after it, on that tab and origin of that browser
//!   process (a restart or a closed tab ends it, #1462) (the sign-in
//!   sequence: Continue, Keep me signed in, a dialog's OK, Sign in): `click`,
//!   `click_at`, `type`, and Enter, Tab or Escape (`press` / `key`).
//!
//! The extension never types or clicks on this path: it says where the
//! element is on the screen and checks (`os_begin`, `os_target`, `os_check`,
//! `os_boxes`, `os_end`, all through `chrome.scripting` and `chrome.tabs`).
//! A code split into boxes (#1640) is typed as a group: the site moves the
//! focus from box to box, so each character waits for its own box. Before every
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
/// The pause before a secret's second attempt with the node's keyboard (#1377).
pub const RETRY_PAUSE_MS: u64 = 400;
/// How long the agent waits for a clicked field to hold the focus (#1379).
pub const FIELD_FOCUS_WAIT: Duration = Duration::from_millis(1500);
/// How long the agent waits for the session's window to hold the focus.
pub const FOCUS_WAIT: Duration = Duration::from_millis(1500);
/// The longest text typed this way (a username, a password, a code).
pub const MAX_CHARS: usize = 128;
/// How often, and how far apart in ms, the agent asks the page whether it saw the pointer's last move: a busy page (a bot sensor
/// reading every move) sees it late (E59.15, #1327).
pub const SEEN_POLLS: (usize, u64) = (30, 50);
/// The OS clicks aimed before the agent gives up and lets the browser's mouse click (`pointer_missed`): the first, and one more after
/// learning the viewport's exact place on the screen and reading the element's place again.
pub const AIMS: usize = 2;

/// The longest text that can be a code split into boxes (#1640; `pageCodeBoxes` in the extension).
const MAX_CODE_CHARS: usize = 12;
/// How many times, and how often in ms, a code box is asked for its focus before the extension focuses it by script: the first box
/// after the click, and the next one while the site moves the focus itself (#1640).
const BOX_FOCUS_POLLS: (usize, u64) = (20, 60);
const BOX_ADVANCE_POLLS: usize = 8;
/// After the last character of a code, before the boxes are checked, in ms.
const BOX_SETTLE_MS: u64 = 200;

/// How the extension answers a step for a tab that is not there (`resolveTab`).
pub const NO_TAB: &str = "no tab with id";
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
    /// Give the keyboard to `pid`'s main window once (#1370): `true` when it
    /// holds the focus after.
    async fn raise(&self, pid: u32) -> bool;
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
    async fn raise(&self, pid: u32) -> bool {
        hexactra_desktop_input::file_dialog::focus_window_of(pid).await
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
    /// The Chrome process the tab is in (#1462): a tab id means nothing in
    /// another browser, so a restarted browser ends the sequence.
    pid: u32,
    until: Instant,
}

/// The sign-in sequences under way, one per profile's browser.
#[derive(Default)]
pub struct OsSignIn {
    modes: std::sync::Mutex<HashMap<String, Mode>>,
    /// Where each window's viewport starts on the X screen (its pixels), learned from a mouse event the page saw, per profile and
    /// window geometry (`os_target`'s `key`): a moved or resized window, a bar above the page or a zoom change is another key.
    offsets: std::sync::Mutex<HashMap<String, (f64, f64)>>,
}

/// A trusted pointer event the page saw: where in the page (client CSS px) and where on the screen (`screenX`/`screenY`, DIPs).
#[derive(Debug, Clone, Copy, PartialEq)]
struct Seen {
    cx: f64,
    cy: f64,
    sx: f64,
    sy: f64,
}

impl Seen {
    fn of(v: &Value) -> Option<Self> {
        Some(Self {
            cx: v["cx"].as_f64()?,
            cy: v["cy"].as_f64()?,
            sx: v["sx"].as_f64()?,
            sy: v["sy"].as_f64()?,
        })
    }

    /// Whether this is the event of the pointer put at `at`: its screen position is whole DIPs, so within one DIP and a pixel.
    fn is_at(&self, at: Point, scale: f64) -> bool {
        let tol = scale.max(1.0) + 1.0;
        (self.sx * scale - at.0 as f64).abs() <= tol && (self.sy * scale - at.1 as f64).abs() <= tol
    }

    /// Where the viewport's top-left corner is on the X screen. Exact when the event is the one of the pointer at `at` (the agent put it
    /// there); otherwise from the event's own screen position, which is whole DIPs.
    fn origin(&self, at: Option<Point>, scale: f64, dpr: f64) -> (f64, f64) {
        let (x, y) = match at {
            Some(p) => (p.0 as f64, p.1 as f64),
            None => (self.sx * scale, self.sy * scale),
        };
        (x - self.cx * dpr, y - self.cy * dpr)
    }
}

/// Where the element is, as `os_target` read it just now.
struct Aim {
    point: (f64, f64),
    /// The extension's first guess of `point` on the screen (window geometry).
    guess: Point,
    dpr: f64,
    scale: f64,
    key: Option<String>,
    disabled: bool,
    /// The viewport's size (CSS px).
    view: Option<(f64, f64)>,
}

impl Aim {
    /// The middle of the viewport on the screen, as the window's geometry places it.
    fn centre(&self) -> Option<Point> {
        let (w, h) = self.view?;
        let origin = (
            self.guess.0 as f64 - self.point.0 * self.dpr,
            self.guess.1 as f64 - self.point.1 * self.dpr,
        );
        Some((
            (origin.0 + w / 2.0 * self.dpr).round() as i64,
            (origin.1 + h / 2.0 * self.dpr).round() as i64,
        ))
    }

    /// The point on the screen from a learned viewport origin.
    fn at(&self, origin: (f64, f64)) -> Point {
        (
            (origin.0 + self.point.0 * self.dpr).round() as i64,
            (origin.1 + self.point.1 * self.dpr).round() as i64,
        )
    }
}

/// What the page made of the pointer after a move.
struct Look {
    /// The page held the armed target when last asked (a page that navigated or reloaded since `os_target` lost it).
    armed: bool,
    hovered: bool,
    /// The last event the page saw since the target was armed.
    last: Option<Seen>,
    /// Whether `last` is the event of the pointer where the agent put it (not an earlier one of its path).
    fresh: bool,
    /// The page saw the pointer but did not say where on the screen (an extension before E59.15): its hover answer is all there is.
    legacy: bool,
}

/// Whether a miss means the target point is covered by something above the page (a browser popup, such as the autofill list): the
/// page saw the pointer elsewhere, but not at the point the agent put it on the target. A wrong aim differs: the page sees the pointer
/// where it was put, only not on the target (#1468).
///
/// `in_view`: the target point lies inside the viewport, as the origin the page just taught places it. A point outside the page (a
/// window geometry that misled) is not covered: the page could not see the pointer there anyway.
fn covered(look: &Look, put_on_target: bool, in_view: bool) -> bool {
    in_view && look.armed && !look.legacy && look.last.is_some() && !(put_on_target && look.fresh)
}

/// Whether `at` (X screen px) is inside the viewport whose top-left corner is at `origin`, `view` CSS px wide and high at `dpr`.
fn in_view(at: Point, origin: Option<(f64, f64)>, view: Option<(f64, f64)>, dpr: f64) -> bool {
    let (Some(o), Some((w, h))) = (origin, view) else {
        return false;
    };
    let d = if dpr > 0.0 && dpr.is_finite() {
        dpr
    } else {
        1.0
    };
    let (x, y) = ((at.0 as f64 - o.0) / d, (at.1 as f64 - o.1) / d);
    (0.0..w).contains(&x) && (0.0..h).contains(&y)
}

/// How long the page is given after Escape closed a popup above it.
const COVER_SETTLE_MS: u64 = 150;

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
    /// The learned viewport origins (`OsSignIn::offsets`) and the profile their keys belong to.
    offsets: &'a std::sync::Mutex<HashMap<String, (f64, f64)>>,
    profile: &'a str,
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
    /// Not focused within [`FOCUS_WAIT`]: the window is given the keyboard
    /// once (#1370; a freshly restarted browser need not have it) and the
    /// wait runs again before the extension's keys are used instead.
    async fn wait_front(&mut self) -> Result<(), Stop> {
        let mut raised = false;
        let mut end = Instant::now() + FOCUS_WAIT;
        loop {
            let c = self
                .step(json!({"type": "os_check"}))
                .await
                .map_err(Stop::Fallback)?;
            if c["front"] == json!(true) && self.d.focused(self.pid).await {
                return Ok(());
            }
            if Instant::now() >= end {
                if raised || c["front"] != json!(true) {
                    return Err(Stop::Fallback("window_not_focused".into()));
                }
                raised = true;
                let _ = self.d.raise(self.pid).await;
                end = Instant::now() + FOCUS_WAIT;
                continue;
            }
            self.d.pause(100).await;
        }
    }

    /// Where the target is now (`os_target`: the element's rect read again, and the page's check armed afresh).
    async fn target(&mut self, target: &Target<'_>, expect: Option<&str>) -> Result<Aim, Stop> {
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
        let dpr = t["dpr"].as_f64().filter(|d| *d > 0.0).unwrap_or(1.0);
        Ok(Aim {
            point: (
                point["x"].as_f64().unwrap_or(0.0),
                point["y"].as_f64().unwrap_or(0.0),
            ),
            guess: (
                t["screen"]["x"].as_f64().unwrap_or(0.0).round() as i64,
                t["screen"]["y"].as_f64().unwrap_or(0.0).round() as i64,
            ),
            dpr,
            // An extension before E59.15 sends no scale: the screen's scale is then taken as 1.
            scale: t["scale"].as_f64().filter(|d| *d > 0.0).unwrap_or(1.0),
            key: t["key"].as_str().map(|k| format!("{}|{k}", self.profile)),
            disabled: t["disabled"] == json!(true),
            view: t["view"]["w"]
                .as_f64()
                .zip(t["view"]["h"].as_f64())
                .filter(|(w, h)| *w > 0.0 && *h > 0.0),
        })
    }

    fn learned(&self, key: &Option<String>) -> Option<(f64, f64)> {
        let key = key.as_ref()?;
        self.offsets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
            .copied()
    }

    fn learn(&self, key: &Option<String>, origin: Option<(f64, f64)>) {
        let Some(key) = key else { return };
        let mut m = self.offsets.lock().unwrap_or_else(|e| e.into_inner());
        match origin {
            Some(o) => {
                if m.len() >= 64 && !m.contains_key(key) {
                    m.clear();
                }
                m.insert(key.clone(), o);
            }
            None => {
                m.remove(key);
            }
        }
    }

    /// Move the real pointer to `at` along a human path from where it is. A pointer already there is moved off and back: the page
    /// sees a move only when the pointer moves.
    async fn move_to(&mut self, at: Point) -> Result<(), Stop> {
        let from = self.d.pointer().await;
        let mut path = Vec::new();
        if from == Some(at) {
            path.push((at.0 + 3, at.1 + 2));
        }
        let rnd = || self.d.random();
        path.extend(os_input::pointer_path(from, at, rnd));
        let pauses = os_input::path_pauses(path.len(), || self.d.random());
        self.d
            .run(os_input::move_args(&path, &pauses))
            .await
            .map_err(|e| Stop::Fallback(format!("pointer:{e}")))
    }

    /// Ask the page what it saw until it saw the pointer at `at` (a busy page sees the last move late), or the polls run out.
    async fn look(&mut self, selector: &Value, at: Point, scale: f64) -> Result<Look, Stop> {
        let mut look = Look {
            armed: false,
            hovered: false,
            last: None,
            fresh: false,
            legacy: false,
        };
        for i in 0..SEEN_POLLS.0 {
            if i > 0 {
                self.d.pause(SEEN_POLLS.1).await;
            }
            let c = self
                .step(json!({"type": "os_check", "selector": selector}))
                .await
                .map_err(refusal_or_fallback)?;
            look.armed = c["armed"] != json!(false);
            look.hovered = c["hovered"] == json!(true);
            look.last = Seen::of(&c["last"]);
            look.fresh = look.last.is_some_and(|l| l.is_at(at, scale));
            look.legacy = c["last"].is_object() && look.last.is_none();
            if look.fresh || look.legacy {
                break;
            }
        }
        Ok(look)
    }

    /// Move the real pointer onto the target along a human path, and confirm in the page that it is there; then the press. The
    /// viewport point.
    ///
    /// The element's place is read just before each move, and the pointer goes where a viewport origin learned for this window puts
    /// it (else where the window's geometry says). The page tells where it saw the pointer, in the page and on the screen, so a miss
    /// teaches the exact origin: the element is read again and aimed at once more. Nothing is pressed unless the page saw the
    /// pointer, where the agent put it, on the target (E59.15, #1327).
    async fn click(&mut self, target: &Target<'_>, expect: Option<&str>) -> Result<Value, Stop> {
        let selector = match target {
            Target::Selector(s) => json!(s),
            Target::Point(..) => Value::Null,
        };
        // One Escape per click, for a target point covered by something above the page (#1468).
        let mut escaped = false;
        let mut aim_no = 0;
        while aim_no < AIMS {
            let aim = self.target(target, expect).await?;
            let learned_origin = self.learned(&aim.key).is_some();
            let at = self
                .learned(&aim.key)
                .map(|o| aim.at(o))
                .unwrap_or(aim.guess);
            if at.0 < 0 || at.1 < 0 {
                self.learn(&aim.key, None);
                aim_no += 1;
                continue;
            }
            self.move_to(at).await?;
            let mut put = at;
            let mut look = self.look(&selector, put, aim.scale).await?;
            if look.last.is_none() && !look.legacy {
                // The page saw none of the path (it ran outside the page): put the pointer in the middle of the page as the window's
                // geometry places it, and learn from that.
                if let Some(centre) = aim.centre().filter(|c| *c != at && c.0 >= 0 && c.1 >= 0) {
                    self.move_to(centre).await?;
                    put = centre;
                    look = self.look(&selector, put, aim.scale).await?;
                }
            }
            let origin = look
                .last
                .map(|l| l.origin(l.is_at(put, aim.scale).then_some(put), aim.scale, aim.dpr));
            if look.hovered && (look.fresh || look.legacy) {
                self.learn(&aim.key, origin);
                let hold = PRESS_HOLD_MS.0
                    + (self.d.random() * (PRESS_HOLD_MS.1 - PRESS_HOLD_MS.0) as f64) as u64;
                self.d
                    .run(os_input::press_args(hold))
                    .await
                    .map_err(|e| Stop::Fallback(format!("press:{e}")))?;
                let mut out = json!({
                    "x": aim.point.0.round() as i64,
                    "y": aim.point.1.round() as i64,
                });
                if aim.disabled {
                    out["disabled"] = json!(true);
                }
                if aim_no > 0 {
                    // The first aim missed (the element moved, or the window's geometry misled): said for the trace.
                    out["os_aim"] = json!("retried");
                }
                return Ok(out);
            }
            // A miss: what the page saw tells where the viewport is; the next aim reads the element again. Said in the node's log
            // with what the page reported (flags and screen positions only), so a miss can be told apart: a page that saw no pointer
            // at all (the window not taking input) from an aim the page saw elsewhere (#1468).
            tracing::info!(
                aim = aim_no,
                armed = look.armed,
                seen = look.last.is_some(),
                hovered = look.hovered,
                fresh = look.fresh,
                learned = learned_origin,
                at = ?at,
                put = ?put,
                guess = ?aim.guess,
                seen_at = ?look.last.map(|l| (l.sx, l.sy, l.cx, l.cy)),
                key = aim.key.as_deref().unwrap_or(""),
                "os sign-in: the page did not see the pointer on the target"
            );
            self.learn(&aim.key, origin);
            if !escaped && covered(&look, put == at, in_view(at, origin, aim.view, aim.dpr)) {
                // The page sees the pointer, but never where it was put on the target: something drawn above the page covers that
                // point, as Chrome's autofill list under a field just typed in does over the next field (#1468). Escape closes it, as a
                // person would; the aim is then taken again and does not count.
                escaped = true;
                self.guard(None, expect, false).await?;
                self.d
                    .run(os_input::key_args(&["Escape"]))
                    .await
                    .map_err(|e| Stop::Fallback(format!("key:{e}")))?;
                tracing::info!("os sign-in: the target was covered above the page; pressed Escape and aiming again");
                self.d.pause(COVER_SETTLE_MS).await;
                continue;
            }
            aim_no += 1;
        }
        Err(Stop::Fallback("pointer_missed".into()))
    }

    /// The guard before a key: the node's keyboard is in the session's
    /// Chrome, the tab is on `expect` and in front, and (with a field) the
    /// field has the focus.
    /// The field holds the keyboard focus within [`FIELD_FOCUS_WAIT`]
    /// (#1379): asked again every 100 ms while only the field's focus is
    /// missing; any other stop ends the wait at once.
    async fn wait_field(&mut self, selector: &str, expect: Option<&str>) -> Result<(), Stop> {
        let end = Instant::now() + FIELD_FOCUS_WAIT;
        loop {
            match self.guard(Some(selector), expect, false).await {
                Err(Stop::Fallback(why)) if why == "field_not_focused" && Instant::now() < end => {
                    self.d.pause(100).await;
                }
                other => return other,
            }
        }
    }

    /// The field's focus by script, once, after two real clicks did not
    /// give it (#1487). The origin guard's refusal ends the action; an
    /// extension that does not know the step, or a field it could not
    /// focus, falls back as before (`field_not_focused`), nothing typed.
    async fn focus_by_script(&mut self, selector: &str, expect: Option<&str>) -> Result<(), Stop> {
        let mut ask = json!({"type": "os_focus", "selector": selector});
        if let Some(o) = expect {
            ask["expect_origin"] = json!(o);
        }
        match self.step(ask).await {
            Ok(v) if v["focused"] == json!(true) => Ok(()),
            Ok(_) => Err(Stop::Fallback("field_not_focused".into())),
            Err(e) if e.starts_with("origin_mismatch") => Err(Stop::Refuse(e)),
            Err(_) => Err(Stop::Fallback("field_not_focused".into())),
        }
    }

    /// How many boxes the field is split into for a text of `chars`
    /// characters (#1640), emptied and ready; 0: not split, or an extension
    /// that does not know the step, and the field is typed as any other.
    async fn code_boxes(
        &mut self,
        selector: &str,
        chars: usize,
        expect: Option<&str>,
    ) -> Result<u64, Stop> {
        let mut ask =
            json!({"type": "os_boxes", "op": "prepare", "selector": selector, "chars": chars});
        if let Some(o) = expect {
            ask["expect_origin"] = json!(o);
        }
        match self.step(ask).await {
            Ok(v) => Ok(v["group"].as_u64().unwrap_or(0)),
            Err(e) if e.starts_with("origin_mismatch") => Err(Stop::Refuse(e)),
            Err(_) => Ok(0),
        }
    }

    /// The box of character number `at` has the focus. The site's own
    /// advance is waited for (`polls` looks); a widget that does not
    /// advance has the box focused by script, once. Focus on anything outside the
    /// group is never taken back.
    async fn wait_box(
        &mut self,
        selector: &str,
        chars: usize,
        at: usize,
        polls: usize,
        expect: Option<&str>,
    ) -> Result<(), Stop> {
        // The last look but one focuses it by script, the last one confirms.
        for look in 0..polls + 2 {
            let by_script = look == polls;
            // The origin, the tab in front and the window's focus, as before every key.
            self.guard(None, expect, false).await?;
            let mut ask = json!({
                "type": "os_boxes", "op": "at", "selector": selector, "chars": chars, "at": at, "focus": by_script,
            });
            if let Some(o) = expect {
                ask["expect_origin"] = json!(o);
            }
            let v = self.step(ask).await.map_err(refusal_or_fallback)?;
            match v["where"].as_str() {
                Some("here") => return Ok(()),
                Some("near") => self.d.pause(BOX_FOCUS_POLLS.1).await,
                _ => break,
            }
        }
        Err(Stop::Fallback("field_not_focused".into()))
    }

    /// Type a code into the group of boxes `code_boxes` prepared (#1640):
    /// a real click, then one character at a time, each only while the box
    /// it belongs to has the focus. Then the whole group is checked in the
    /// page. The result holds counts only.
    async fn type_code_boxes(
        &mut self,
        selector: &str,
        text: &str,
        boxes: u64,
        submit: bool,
        expect: Option<&str>,
    ) -> Result<Value, Stop> {
        let n = text.chars().count();
        self.click(&Target::Selector(selector), expect).await?;
        for (typed, ch) in text.chars().enumerate() {
            let pause = KEY_PAUSE_MS.0
                + (self.d.random() * (KEY_PAUSE_MS.1 - KEY_PAUSE_MS.0) as f64) as u64;
            self.d.pause(pause).await;
            let polls = if typed == 0 {
                BOX_FOCUS_POLLS.0
            } else {
                BOX_ADVANCE_POLLS
            };
            match self.wait_box(selector, n, typed, polls, expect).await {
                Ok(()) => {}
                Err(Stop::Fallback(_)) if typed > 0 => {
                    return Err(Stop::Refuse(FIELD_LOST_FOCUS.into()))
                }
                Err(e) => return Err(e),
            }
            let mut buf = [0u8; 4];
            if let Err(e) = self.d.type_text(ch.encode_utf8(&mut buf)).await {
                return if typed > 0 {
                    Err(Stop::Refuse(FIELD_LOST_FOCUS.into()))
                } else {
                    Err(Stop::Fallback(format!("keys:{e}")))
                };
            }
        }
        // A site that submits on the last character has a moment to begin.
        self.d.pause(BOX_SETTLE_MS).await;
        let mut check = json!({
            "type": "os_boxes", "op": "verify", "selector": selector, "text": text, "focus_last": submit,
        });
        if let Some(o) = expect {
            check["expect_origin"] = json!(o);
        }
        let v = self.step(check).await.map_err(Stop::Refuse)?;
        if v["gone"] == json!(true) {
            // The page moved on by itself: nothing left to check or submit.
            return Ok(json!({"gone": true}));
        }
        let filled = v["filled"].as_u64().unwrap_or(0);
        if v["matched"] != json!(true) {
            return Err(Stop::Refuse(format!(
                "the code field has {boxes} boxes and took {filled} of {n} characters"
            )));
        }
        let mut out = json!({"boxes": boxes, "filled": filled});
        if submit {
            match self
                .wait_box(selector, n, n - 1, 0, expect)
                .await
            {
                Ok(()) => {}
                Err(Stop::Refuse(e)) => return Err(Stop::Refuse(e)),
                Err(Stop::Fallback(_)) => {
                    return Err(Stop::Refuse(
                        "typed with the node's keyboard, but the field lost the focus before Enter: nothing was submitted".into(),
                    ))
                }
            }
            self.d.run(os_input::key_args(&["Return"])).await.map_err(|_| {
                Stop::Refuse("typed with the node's keyboard; the Enter that submits could not be pressed".into())
            })?;
            out["submitted"] = json!("os");
        }
        Ok(out)
    }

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

    fn set_mode(&self, profile: &str, tab: i64, origin: String, pid: u32) {
        self.modes.lock().unwrap_or_else(|e| e.into_inner()).insert(
            profile.to_string(),
            Mode {
                tab,
                origin,
                pid,
                until: Instant::now() + SIGN_IN_FOR,
            },
        );
    }

    /// The profile's browser closed or restarted (#1462): its sign-in
    /// sequence, and the tab it was on, are gone with it.
    pub fn browser_closed(&self, profile: &str) {
        self.end_mode(profile);
        // A viewport origin was learned in the browser that closed: the next one numbers its windows from 1 again, so a learned key
        // could name a new window that only looks the same (#1468).
        self.forget_origins(profile);
    }

    fn forget_origins(&self, profile: &str) {
        let prefix = format!("{profile}|");
        self.offsets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k, _| !k.starts_with(&prefix));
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
    ///
    /// A secret whose first attempt stopped before its first character
    /// (`Fallback`: nothing was typed) is tried once more from the start
    /// (#1377): a password typed with the browser's debugger is the one
    /// way bot-protected sign-ins refuse, so the debugger is the last resort.
    pub async fn run(
        &self,
        profile: &str,
        b: &dyn OsBrowser,
        d: &dyn OsDesk,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> Outcome {
        let first = self.run_once(profile, b, d, action, deadline).await;
        let Outcome::Fallback(why) = first else {
            return first;
        };
        let sensitive = matches!(
            action,
            RemoteAction::Type {
                sensitive: true,
                ..
            }
        );
        if !sensitive || why == "browser_process_unknown" || why == "long_text" || why == "no_time"
        {
            return Outcome::Fallback(why);
        }
        tracing::info!(why = %why, "the node's keyboard did not start; trying it once more");
        d.pause(RETRY_PAUSE_MS).await;
        match self.run_once(profile, b, d, action, deadline).await {
            Outcome::Fallback(again) => Outcome::Fallback(again),
            other => other,
        }
    }

    async fn run_once(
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
        if !d.available().await {
            // No display here (an attended node's own Chrome runs elsewhere,
            // a test): the extension's trusted input, as always.
            return Outcome::NotMine;
        }
        let Some(pid) = b.chrome_pid() else {
            return Outcome::Fallback("browser_process_unknown".into());
        };
        // A sequence of an earlier browser of this profile (#1462: the next
        // run's fresh start restarted it) names a tab this one does not
        // have: it is over, and nothing is aimed at that tab.
        let mut mode = self.mode(profile);
        if mode.as_ref().is_some_and(|m| m.pid != pid) {
            self.end_mode(profile);
            mode = None;
            if !sensitive {
                return Outcome::NotMine;
            }
        }
        // The origin: the one the value was released for, or the sign-in's.
        let expect: Option<String> = match action {
            RemoteAction::Type {
                expect_origin: Some(o),
                ..
            } => Some(o.clone()),
            _ if !sensitive => mode.as_ref().map(|m| m.origin.clone()),
            _ => None,
        };
        let own_tab = match action {
            RemoteAction::Type { tab_id, .. }
            | RemoteAction::Click { tab_id, .. }
            | RemoteAction::ClickAt { tab_id, .. }
            | RemoteAction::Press { tab_id, .. }
            | RemoteAction::Key { tab_id, .. } => *tab_id,
            _ => None,
        };
        let tab_hint = match action {
            RemoteAction::Type { .. }
            | RemoteAction::Click { .. }
            | RemoteAction::ClickAt { .. }
            | RemoteAction::Press { .. }
            | RemoteAction::Key { .. } => own_tab.or(mode.as_ref().map(|m| m.tab)),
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
            if own_tab.is_none() && mode.is_some() && e.starts_with(NO_TAB) {
                // The sign-in's tab closed (#1462): the sequence is over. A
                // secret goes on in the tab in front, as without one.
                self.end_mode(profile);
                if !sensitive {
                    return Outcome::NotMine;
                }
                return Box::pin(self.run_once(profile, b, d, action, deadline)).await;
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
            offsets: &self.offsets,
            profile,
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
                    self.set_mode(profile, tab, origin, pid);
                } else if let Some(m) = mode {
                    self.set_mode(profile, m.tab, m.origin, pid);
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
        // A code split into boxes (#1640): the site moves the focus from box to box, so the group is typed, not one field.
        if (2..=MAX_CODE_CHARS).contains(&n) {
            let boxes = run.code_boxes(selector, n, expect).await?;
            if boxes > 0 {
                return run
                    .type_code_boxes(selector, text, boxes, submit, expect)
                    .await;
            }
        }
        // 3. A real click on the field, where a person clicks it. A busy page
        //    (a bot sensor on every event) gives the field its focus late:
        //    wait for it, and click once more before giving up (#1379).
        run.click(&Target::Selector(selector), expect).await?;
        let mut focus_by_script = false;
        if run.wait_field(selector, expect).await.is_err() {
            run.click(&Target::Selector(selector), expect).await?;
            match run.wait_field(selector, expect).await {
                Ok(()) => {}
                // A field that gives its focus away on every pointer press (a dialog's focus trap) keeps a script focus: the
                // extension focuses it once and the node still types every key with its own keyboard, each after the guard (#1487).
                Err(Stop::Fallback(why)) if why == "field_not_focused" => {
                    run.focus_by_script(selector, expect).await?;
                    run.wait_field(selector, expect).await?;
                    focus_by_script = true;
                }
                Err(e) => return Err(e),
            }
        }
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
        if focus_by_script {
            out["focus"] = json!("script");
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

    /// The page and the screen both fakes share: where the X pointer is, every place it was put since the target was armed, where the
    /// viewport really starts on the screen, and where the element is.
    struct World {
        pointer: Point,
        /// The pointer's places since `os_target` armed the check (what the page can have seen).
        visits: Vec<Point>,
        /// The viewport's real top-left corner on the X screen.
        origin: (f64, f64),
        dpr: f64,
        scale: f64,
        /// The element's rect (x, y, w, h, CSS px) now, and the one it moves to right after it was first read (a layout shift).
        rect: (f64, f64, f64, f64),
        shift_to: Option<(f64, f64, f64, f64)>,
        /// The extension's guess of the viewport origin is off by this (bars and borders it cannot see).
        guess_off: (f64, f64),
        targets: usize,
        /// The page sees each move only after this many checks (a busy page).
        late_checks: usize,
        /// The page never says the pointer is on the element.
        never_hovered: bool,
        checks_since_move: usize,
        /// The browser's process and its one tab: a restart changes both (#1462).
        pid: u32,
        tab: i64,
        /// A browser popup above the page over this client rect (x, y, w, h, CSS px), such as the autofill list: the page sees no
        /// pointer there, until Escape closes it (#1468). `covers_again`: Escape does not close it.
        cover: Option<(f64, f64, f64, f64)>,
        covers_again: bool,
    }

    impl World {
        fn new() -> Self {
            Self {
                pointer: (10, 10),
                visits: Vec::new(),
                origin: (0.0, 200.0),
                dpr: 1.0,
                scale: 1.0,
                rect: (80.0, 30.0, 40.0, 40.0),
                shift_to: None,
                guess_off: (0.0, 0.0),
                targets: 0,
                late_checks: 0,
                never_hovered: false,
                checks_since_move: 0,
                pid: 4242,
                tab: 7,
                cover: None,
                covers_again: false,
            }
        }
        fn client(&self, p: Point) -> (f64, f64) {
            (
                (p.0 as f64 - self.origin.0) / self.dpr,
                (p.1 as f64 - self.origin.1) / self.dpr,
            )
        }
        /// The last move the page saw: one inside the viewport (and, on a busy page, not the latest one yet).
        fn seen(&mut self) -> Option<Point> {
            self.checks_since_move += 1;
            let inside: Vec<Point> = self
                .visits
                .iter()
                .copied()
                .filter(|p| {
                    let c = self.client(*p);
                    let under_cover = self.cover.is_some_and(|(x, y, w, h)| {
                        c.0 >= x && c.0 < x + w && c.1 >= y && c.1 < y + h
                    });
                    c.0 >= 0.0 && c.1 >= 0.0 && c.0 < 1000.0 && c.1 < 700.0 && !under_cover
                })
                .collect();
            if self.checks_since_move <= self.late_checks && inside.len() >= 2 {
                return Some(inside[inside.len() - 2]);
            }
            inside.last().copied()
        }
    }

    type Shared = std::sync::Arc<Mutex<World>>;

    /// A browser that answers each step from the shared world and records them.
    struct FakeBrowser {
        world: Shared,
        steps: Mutex<Vec<Value>>,
        /// `os_check` answers for the field: focused until this many checks.
        focus_checks: Mutex<usize>,
        lose_focus_after: usize,
        /// The field is not focused for this many checks first (#1379).
        focus_after: usize,
        /// Answer as an extension before E59.15: no screen position, no scale, no key.
        legacy: bool,
        landed: &'static str,
        origin: &'static str,
        /// `os_begin` fails this many times first (#1377).
        begin_fails: Mutex<usize>,
        /// How `os_focus` answers (#1487): `None` as an older extension (an unknown step), `Some(true)` the script focus holds from
        /// then on, `Some(false)` it does not.
        script_focus: Option<bool>,
        /// The script focus was given (the field reports the focus from then on).
        scripted: Mutex<bool>,
        /// Focus checks the script focus holds for (then the field loses it).
        script_holds: usize,
        scripted_checks: Mutex<usize>,
        /// A code field split into boxes (#1640): `None` answers `os_boxes` as an older extension.
        boxes: Mutex<Option<Boxes>>,
    }

    /// The fake code widget: which box has the focus, and what each key did to it.
    #[derive(Clone)]
    struct Boxes {
        held: Vec<String>,
        /// The focused box; `None` when something outside the group has the focus.
        focus: Option<usize>,
        /// The site moves the focus on when a box is full.
        advances: bool,
        /// Keys after which something outside the group takes the focus.
        away_after: usize,
        /// The page submits by itself on the last character.
        submits: bool,
        gone: bool,
        /// Keys pressed, and boxes focused by script.
        keys: usize,
        scripted: usize,
    }

    impl Boxes {
        fn new(n: usize) -> Self {
            Boxes {
                held: vec![String::new(); n],
                focus: Some(0),
                advances: true,
                away_after: usize::MAX,
                submits: false,
                gone: false,
                keys: 0,
                scripted: 0,
            }
        }
        fn key(&mut self, ch: &str) {
            self.keys += 1;
            if let Some(i) = self.focus {
                if self.held[i].is_empty() {
                    self.held[i] = ch.into();
                }
                if self.advances && i + 1 < self.held.len() {
                    self.focus = Some(i + 1);
                }
                if self.submits && i + 1 == self.held.len() {
                    self.gone = true;
                }
            }
            if self.keys >= self.away_after {
                self.focus = None;
            }
        }
        fn answer(&mut self, step: &Value) -> Value {
            match step["op"].as_str().unwrap() {
                "prepare" => json!({"group": self.held.len()}),
                "at" => {
                    let at = step["at"].as_u64().unwrap() as usize;
                    if step["focus"] == json!(true) && self.focus.is_some_and(|f| f != at) {
                        self.scripted += 1;
                        self.focus = Some(at);
                    }
                    json!({"where": match self.focus {
                        Some(f) if f == at => "here",
                        Some(_) => "near",
                        None => "away",
                    }})
                }
                _ if self.gone => json!({"gone": true}),
                _ => {
                    let held = self.held.concat();
                    json!({"boxes": self.held.len(), "filled": held.len(), "matched": step["text"] == json!(held)})
                }
            }
        }
    }

    fn fakes() -> (FakeBrowser, FakeDesk) {
        let world: Shared = std::sync::Arc::new(Mutex::new(World::new()));
        (
            FakeBrowser {
                world: world.clone(),
                steps: Mutex::new(Vec::new()),
                focus_checks: Mutex::new(0),
                lose_focus_after: usize::MAX,
                focus_after: 0,
                legacy: false,
                landed: "holds",
                origin: "https://signin.example.test",
                begin_fails: Mutex::new(0),
                script_focus: None,
                scripted: Mutex::new(false),
                script_holds: usize::MAX,
                scripted_checks: Mutex::new(0),
                boxes: Mutex::new(None),
            },
            FakeDesk {
                world,
                widget: None,
                calls: Mutex::new(Vec::new()),
                typed: Mutex::new(String::new()),
                unavailable: false,
                focus: Mutex::new(Focus::Held),
                raises: Mutex::new(0),
            },
        )
    }

    /// Where the fake desktop's keyboard focus is (#1370).
    #[derive(Clone, Copy, PartialEq)]
    enum Focus {
        Held,
        /// Elsewhere until the window is raised.
        UntilRaised,
        /// Elsewhere, and a raise does not help.
        Never,
    }

    impl FakeBrowser {
        fn kinds(&self) -> Vec<String> {
            self.steps
                .lock()
                .unwrap()
                .iter()
                .map(|s| s["type"].as_str().unwrap().to_string())
                .collect()
        }
        fn count(&self, kind: &str) -> usize {
            self.kinds().iter().filter(|k| *k == kind).count()
        }
    }

    fn okv(v: Value) -> OperationResult {
        ok(v)
    }

    #[async_trait]
    impl OsBrowser for FakeBrowser {
        fn chrome_pid(&self) -> Option<u32> {
            Some(self.world.lock().unwrap().pid)
        }
        async fn step(&self, step: Value, _deadline: DateTime<Utc>) -> OperationResult {
            self.steps.lock().unwrap().push(step.clone());
            if let Some(o) = step["expect_origin"].as_str() {
                if o != self.origin {
                    return err("origin_mismatch: the tab is no longer on the page the value was released for; nothing was typed".into());
                }
            }
            let mut w = self.world.lock().unwrap();
            match step["type"].as_str().unwrap() {
                "os_begin" => {
                    let mut n = self.begin_fails.lock().unwrap();
                    if *n > 0 {
                        *n -= 1;
                        return err("busy".into());
                    }
                    // As `resolveTab`: a tab id this browser does not have.
                    if let Some(t) = step["tab_id"].as_i64() {
                        if t != w.tab {
                            return err(format!("no tab with id {t}"));
                        }
                    }
                    okv(json!({"tab_id": w.tab, "window_id": 1, "origin": self.origin}))
                }
                "os_target" => {
                    w.targets += 1;
                    let r = w.rect;
                    let point = (r.0 + r.2 / 2.0, r.1 + r.3 / 2.0);
                    // The layout shift comes right after this read, while the pointer travels.
                    if let Some(to) = w.shift_to.take() {
                        w.rect = to;
                    }
                    w.visits.clear();
                    let guess = (w.origin.0 + w.guess_off.0, w.origin.1 + w.guess_off.1);
                    let mut v = json!({
                        "point": {"x": point.0, "y": point.1},
                        "screen": {"x": (guess.0 + point.0 * w.dpr).round() as i64, "y": (guess.1 + point.1 * w.dpr).round() as i64},
                        "dpr": w.dpr,
                    });
                    if !self.legacy {
                        v["scale"] = json!(w.scale);
                        v["key"] = json!(format!("1:{}:{}", w.origin.0 - w.guess_off.0, w.dpr));
                        v["view"] = json!({"w": 1000, "h": 700});
                    }
                    okv(v)
                }
                "os_check" => {
                    let seen = w.seen();
                    let r = w.rect;
                    let (hovered, last) = match seen {
                        Some(p) => {
                            let c = w.client(p);
                            let on =
                                c.0 >= r.0 && c.0 <= r.0 + r.2 && c.1 >= r.1 && c.1 <= r.1 + r.3;
                            let mut last = json!({"cx": c.0.round(), "cy": c.1.round()});
                            if !self.legacy {
                                last["sx"] = json!((p.0 as f64 / w.scale).round());
                                last["sy"] = json!((p.1 as f64 / w.scale).round());
                            }
                            (on && !w.never_hovered, last)
                        }
                        None => (false, Value::Null),
                    };
                    let mut v = json!({"front": true, "hovered": hovered, "last": last});
                    if step["focus"] == json!(true) {
                        let mut n = self.focus_checks.lock().unwrap();
                        *n += 1;
                        let by_script = *self.scripted.lock().unwrap() && {
                            let mut k = self.scripted_checks.lock().unwrap();
                            *k += 1;
                            *k <= self.script_holds
                        };
                        let given = *n > self.focus_after || by_script;
                        v["focused"] = json!(given && *n <= self.lose_focus_after);
                    }
                    if step.get("landed").is_some() {
                        v["landed"] = json!(self.landed);
                        v["login"] = json!(true);
                    }
                    okv(v)
                }
                "os_focus" => match self.script_focus {
                    None => err("unsupported action os_focus".into()),
                    Some(f) => {
                        *self.scripted.lock().unwrap() = f;
                        okv(json!({"found": true, "focused": f}))
                    }
                },
                "os_boxes" => match self.boxes.lock().unwrap().as_mut() {
                    None => err("unsupported action os_boxes".into()),
                    Some(g) => okv(g.answer(&step)),
                },
                "os_end" => okv(json!({"released": true, "attached_during": false})),
                other => err(format!("unexpected {other}")),
            }
        }
    }

    struct FakeDesk {
        world: Shared,
        /// The code widget the keys reach (#1640).
        widget: Option<std::sync::Arc<FakeBrowser>>,
        calls: Mutex<Vec<String>>,
        typed: Mutex<String>,
        unavailable: bool,
        focus: Mutex<Focus>,
        raises: Mutex<usize>,
    }

    impl FakeDesk {
        /// Where the presses happened.
        fn presses(&self) -> usize {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.starts_with("mousedown"))
                .count()
        }
    }

    #[async_trait]
    impl OsDesk for FakeDesk {
        async fn available(&self) -> bool {
            !self.unavailable
        }
        async fn focused(&self, pid: u32) -> bool {
            pid == self.world.lock().unwrap().pid && *self.focus.lock().unwrap() == Focus::Held
        }
        async fn raise(&self, pid: u32) -> bool {
            *self.raises.lock().unwrap() += 1;
            let mut f = self.focus.lock().unwrap();
            if pid == self.world.lock().unwrap().pid && *f == Focus::UntilRaised {
                *f = Focus::Held;
            }
            *f == Focus::Held
        }
        async fn pointer(&self) -> Option<Point> {
            Some(self.world.lock().unwrap().pointer)
        }
        async fn run(&self, args: Vec<String>) -> Result<(), String> {
            let mut w = self.world.lock().unwrap();
            let mut i = 0;
            while i < args.len() {
                if args[i] == "mousemove" {
                    let p = (args[i + 1].parse().unwrap(), args[i + 2].parse().unwrap());
                    if p != w.pointer {
                        w.visits.push(p);
                        w.checks_since_move = 0;
                    }
                    w.pointer = p;
                    i += 3;
                } else if args[i] == "Escape" {
                    if !w.covers_again {
                        w.cover = None;
                    }
                    i += 1;
                } else {
                    i += 1;
                }
            }
            self.calls.lock().unwrap().push(args.join(" "));
            Ok(())
        }
        async fn type_text(&self, text: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push("TYPE".into());
            self.typed.lock().unwrap().push_str(text);
            if let Some(b) = &self.widget {
                if let Some(g) = b.boxes.lock().unwrap().as_mut() {
                    g.key(text);
                }
            }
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
        let (b, d) = fakes();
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
    async fn an_unfocused_window_is_given_the_keyboard_once_and_the_secret_is_typed_with_the_node_keyboard(
    ) {
        // #1370: a freshly restarted browser's window need not hold the focus; the node asks for it instead of falling back.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        *d.focus.lock().unwrap() = Focus::UntilRaised;
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["method"], "os");
        assert_eq!(*d.raises.lock().unwrap(), 1);
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!");
    }

    #[tokio::test]
    async fn a_window_that_cannot_get_the_keyboard_falls_back_before_any_key() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        *d.focus.lock().unwrap() = Focus::Never;
        let out = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await;
        let Outcome::Fallback(why) = out else {
            panic!("not a fallback: {out:?}");
        };
        assert_eq!(why, "window_not_focused");
        // Once per attempt: the secret is tried twice (#1377).
        assert_eq!(*d.raises.lock().unwrap(), 2);
        assert!(d.typed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_secret_whose_first_attempt_did_not_start_is_typed_with_the_node_keyboard_on_the_second(
    ) {
        // #1377: the password fell back to the debugger after one failed start; the node tries its own keyboard once more first.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        *b.begin_fails.lock().unwrap() = 1;
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["method"], "os");
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!");
    }

    #[tokio::test]
    async fn a_secret_that_cannot_start_twice_falls_back_with_the_reason_and_nothing_typed() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        *b.begin_fails.lock().unwrap() = 2;
        let out = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await;
        let Outcome::Fallback(why) = out else {
            panic!("not a fallback: {out:?}");
        };
        assert!(why.starts_with("begin:"), "{why}");
        assert!(d.typed.lock().unwrap().is_empty());
        assert_eq!(b.count("os_begin"), 2);
    }

    #[tokio::test]
    async fn a_field_that_takes_its_focus_late_is_waited_for_and_typed_with_the_node_keyboard() {
        // #1379: AT&T's password field reported no focus right after the node's click; the password went to the debugger.
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.focus_after = 4;
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["method"], "os");
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!");
        assert_eq!(d.presses(), 1, "one click was enough");
    }

    #[tokio::test]
    async fn a_field_that_never_takes_the_focus_is_clicked_twice_then_falls_back_untyped() {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.focus_after = usize::MAX - 1;
        let out = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await;
        let Outcome::Fallback(why) = out else {
            panic!("not a fallback: {out:?}");
        };
        assert_eq!(why, "field_not_focused");
        assert!(d.typed.lock().unwrap().is_empty());
        // Two clicks per attempt, and the secret is tried twice (#1377).
        assert_eq!(d.presses(), 4);
    }

    #[tokio::test]
    async fn a_field_that_gives_its_focus_away_on_every_press_is_focused_by_script_and_typed_with_the_node_keyboard(
    ) {
        // #1487: owner run f8c06da9, a sign-in dialog's focus trap: two real clicks never left the field focused.
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.focus_after = usize::MAX - 1;
        b.script_focus = Some(true);
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{:?}", r.error);
        let v = r.result.unwrap();
        assert_eq!(v["method"], "os");
        assert_eq!(v["focus"], "script");
        assert_eq!(v["submitted"], "os");
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!");
        assert_eq!(d.presses(), 2, "two real clicks before the script focus");
        assert_eq!(b.count("os_focus"), 1);
        let focus = b
            .steps
            .lock()
            .unwrap()
            .iter()
            .find(|s| s["type"] == "os_focus")
            .cloned()
            .unwrap();
        assert_eq!(focus["selector"], "#password");
        assert_eq!(focus["expect_origin"], "https://signin.example.test");
        // The script focus comes before the first key, and every key still has its guard.
        let calls = d.calls.lock().unwrap().clone();
        assert_eq!(calls.iter().filter(|c| *c == "TYPE").count(), 5);
    }

    #[tokio::test]
    async fn a_field_the_node_focused_with_its_own_clicks_reports_no_script_focus() {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.script_focus = Some(true);
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.result.unwrap().get("focus").is_none());
        assert_eq!(b.count("os_focus"), 0);
    }

    #[tokio::test]
    async fn an_extension_without_the_script_focus_or_a_field_it_cannot_focus_falls_back_untyped() {
        for answer in [None, Some(false)] {
            let os = OsSignIn::new();
            let (mut b, d) = fakes();
            b.focus_after = usize::MAX - 1;
            b.script_focus = answer;
            let out = os
                .run("default", &b, &d, &secret_type(true), deadline())
                .await;
            let Outcome::Fallback(why) = out else {
                panic!("not a fallback with {answer:?}: {out:?}");
            };
            assert_eq!(why, "field_not_focused");
            assert!(d.typed.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn a_field_focused_by_script_that_loses_the_focus_after_the_first_key_is_refused_without_fallback(
    ) {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.focus_after = usize::MAX - 1;
        b.script_focus = Some(true);
        // The check right after the script focus and the first key's guard see it; the second key's guard does not.
        b.script_holds = 2;
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some(FIELD_LOST_FOCUS));
        assert_eq!(d.typed.lock().unwrap().chars().count(), 1);
    }

    #[tokio::test]
    async fn a_focused_window_is_not_raised() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(true), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok);
        assert_eq!(*d.raises.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn clicks_after_the_secret_use_the_node_mouse_until_the_sign_in_is_over() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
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

    /// A saved login's value as the console sends it: no tab id, the tab in front.
    fn console_secret_type() -> RemoteAction {
        match secret_type(false) {
            RemoteAction::Type {
                selector,
                text,
                clear,
                submit,
                sensitive,
                expect_origin,
                ..
            } => RemoteAction::Type {
                selector,
                text,
                clear,
                submit,
                sensitive,
                expect_origin,
                tab_id: None,
            },
            _ => unreachable!(),
        }
    }

    #[tokio::test]
    async fn the_next_run_after_a_browser_restart_types_its_secret_with_the_node_keyboard() {
        // #1462: two back-to-back runs on one node. The first typed its password with the node's keyboard, which started a
        // sign-in sequence on its tab; the second run's fresh start restarted the browser, and the sequence's tab id was then
        // aimed at the new browser: `os_begin` answered "no tab with id 7", every click and the password fell back ("begin").
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let Outcome::Done(r) = os
            .run("default", &b, &d, &console_secret_type(), deadline())
            .await
        else {
            panic!("first run: not done");
        };
        assert_eq!(r.result.unwrap()["method"], "os");
        // The second run: a fresh start restarts the browser (another process, other tab ids).
        {
            let mut w = b.world.lock().unwrap();
            w.pid = 5151;
            w.tab = 1;
        }
        let begins_before = b.count("os_begin");
        let steps_before = b.steps.lock().unwrap().len();
        // Its username, typed as ever by the extension: the earlier browser's sequence does not take it.
        let user = RemoteAction::Type {
            selector: "#f-user".into(),
            text: "person.nj".into(),
            clear: true,
            submit: false,
            sensitive: false,
            expect_origin: None,
            tab_id: None,
        };
        assert!(matches!(
            os.run("default", &b, &d, &user, deadline()).await,
            Outcome::NotMine
        ));
        assert_eq!(
            b.count("os_begin"),
            begins_before,
            "nothing was asked of the old tab"
        );
        assert!(!os.claims("default", &user));
        // Its password: the node's keyboard, in the new browser's tab.
        let Outcome::Done(r) = os
            .run("default", &b, &d, &console_secret_type(), deadline())
            .await
        else {
            panic!("second run: not done");
        };
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["method"], "os");
        assert_eq!(*d.typed.lock().unwrap(), "p4ss!p4ss!");
        let steps = b.steps.lock().unwrap().clone();
        assert!(
            steps[steps_before..]
                .iter()
                .all(|s| s["tab_id"] != json!(7)),
            "a step aimed at the earlier browser's tab: {steps:?}"
        );
        // And the click after it: the node's mouse, in the new sequence.
        let click = RemoteAction::Click {
            selector: "#sign-in".into(),
            tab_id: None,
        };
        let Outcome::Done(r) = os.run("default", &b, &d, &click, deadline()).await else {
            panic!("click: not done");
        };
        assert_eq!(r.result.unwrap()["method"], "os");
    }

    #[tokio::test]
    async fn a_closed_sign_in_tab_ends_the_sequence_and_the_next_secret_uses_the_tab_in_front() {
        // #1462: the same browser, but the sequence's tab is gone.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        assert!(matches!(
            os.run("default", &b, &d, &console_secret_type(), deadline())
                .await,
            Outcome::Done(_)
        ));
        b.world.lock().unwrap().tab = 9;
        // A secret: typed with the node's keyboard in the tab in front, in one attempt.
        let begins = b.count("os_begin");
        let Outcome::Done(r) = os
            .run("default", &b, &d, &console_secret_type(), deadline())
            .await
        else {
            panic!("not done");
        };
        assert_eq!(r.result.unwrap()["method"], "os");
        assert_eq!(
            b.count("os_begin"),
            begins + 2,
            "the stale tab once, then the tab in front"
        );
        // A click: the new sequence's tab.
        let click = RemoteAction::Click {
            selector: "#sign-in".into(),
            tab_id: None,
        };
        let Outcome::Done(r) = os.run("default", &b, &d, &click, deadline()).await else {
            panic!("not done");
        };
        assert_eq!(r.result.unwrap()["method"], "os");
        // The tab closes again: a click is the extension's, with no reason to give.
        b.world.lock().unwrap().tab = 11;
        assert!(matches!(
            os.run("default", &b, &d, &click, deadline()).await,
            Outcome::NotMine
        ));
        assert!(!os.claims("default", &click));
    }

    #[tokio::test]
    async fn a_closed_browser_ends_the_sign_in_sequence() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        assert!(matches!(
            os.run("default", &b, &d, &console_secret_type(), deadline())
                .await,
            Outcome::Done(_)
        ));
        let click = RemoteAction::Click {
            selector: "#sign-in".into(),
            tab_id: None,
        };
        assert!(os.claims("default", &click));
        os.browser_closed("default");
        assert!(!os.claims("default", &click));
    }

    #[tokio::test]
    async fn a_closed_browser_forgets_the_viewport_origins_it_taught() {
        // The next Chrome numbers its windows from 1 again: an origin learned in the old one must not aim in the new one (#1468).
        let os = OsSignIn::new();
        let (b, d) = fakes();
        assert!(matches!(
            os.run("default", &b, &d, &secret_type(false), deadline())
                .await,
            Outcome::Done(_)
        ));
        os.offsets
            .lock()
            .unwrap()
            .insert("work|1:0:0:1280:800:1280:700:1".into(), (0.0, 100.0));
        assert!(
            os.offsets
                .lock()
                .unwrap()
                .keys()
                .any(|k| k.starts_with("default|")),
            "the run learned an origin for the default profile"
        );
        os.browser_closed("default");
        let left: Vec<String> = os.offsets.lock().unwrap().keys().cloned().collect();
        assert_eq!(
            left,
            vec!["work|1:0:0:1280:800:1280:700:1".to_string()],
            "only the closed profile's origins go"
        );
    }

    #[tokio::test]
    async fn a_page_that_left_the_origin_ends_the_sequence() {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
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
        let (b, d) = fakes();
        b.world.lock().unwrap().never_hovered = true;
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

    const CODE: &str = "585774";

    fn code_type(submit: bool) -> RemoteAction {
        RemoteAction::Type {
            selector: "#digit1".into(),
            text: CODE.into(),
            clear: true,
            submit,
            sensitive: true,
            expect_origin: Some("https://signin.example.test".into()),
            tab_id: Some(7),
        }
    }

    /// Type the code into a widget; the browser, the desktop and the result.
    async fn type_code(
        g: Boxes,
        submit: bool,
    ) -> (std::sync::Arc<FakeBrowser>, FakeDesk, OperationResult) {
        let (b, mut d) = fakes();
        *b.boxes.lock().unwrap() = Some(g);
        let b = std::sync::Arc::new(b);
        d.widget = Some(b.clone());
        let Outcome::Done(r) = OsSignIn::new()
            .run("default", &*b, &d, &code_type(submit), deadline())
            .await
        else {
            panic!("fell back");
        };
        assert_eq!(b.kinds().last().unwrap(), "os_end");
        // Neither the answer nor an argument vector holds the code.
        assert!(!format!("{r:?}").contains(CODE));
        assert!(d.calls.lock().unwrap().iter().all(|c| !c.contains(CODE)));
        (b, d, r)
    }

    fn widget(b: &FakeBrowser) -> Boxes {
        b.boxes.lock().unwrap().clone().unwrap()
    }

    #[tokio::test]
    async fn a_code_split_into_boxes_is_typed_whole_when_the_site_moves_the_focus() {
        // #1640: the focus left the first box after one digit, as it should, and the rest was refused.
        let (b, d, r) = type_code(Boxes::new(6), true).await;
        assert!(r.ok, "{:?}", r.error);
        let v = r.result.unwrap();
        assert_eq!(v["method"], "os");
        assert_eq!((&v["boxes"], &v["filled"]), (&json!(6), &json!(6)));
        assert_eq!(v["submitted"], "os");
        assert_eq!(widget(&b).held.concat(), CODE);
        assert_eq!(widget(&b).scripted, 0);
        let calls = d.calls.lock().unwrap().clone();
        assert_eq!(calls.last().unwrap(), "key --clearmodifiers -- Return");
        assert_eq!(d.presses(), 1);
    }

    #[tokio::test]
    async fn a_code_goes_box_by_box_when_the_site_does_not_move_the_focus() {
        let mut g = Boxes::new(6);
        g.advances = false;
        let (b, _d, r) = type_code(g, false).await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(widget(&b).held.concat(), CODE);
        assert_eq!(widget(&b).scripted, 5);
    }

    #[tokio::test]
    async fn a_code_aimed_at_a_middle_box_starts_in_the_first_one() {
        let mut g = Boxes::new(6);
        g.focus = Some(2);
        let (b, _d, r) = type_code(g, false).await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(widget(&b).held.concat(), CODE);
    }

    #[tokio::test]
    async fn a_page_that_submits_itself_on_the_last_digit_gets_no_enter() {
        let mut g = Boxes::new(6);
        g.submits = true;
        let (b, d, r) = type_code(g, true).await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["gone"], true);
        assert_eq!(widget(&b).held.concat(), CODE);
        assert!(!d
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.ends_with("Return")));
    }

    #[tokio::test]
    async fn focus_that_leaves_the_code_boxes_part_way_refuses_the_rest() {
        let mut g = Boxes::new(6);
        g.away_after = 2;
        let (b, d, r) = type_code(g, true).await;
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some(FIELD_LOST_FOCUS));
        assert_eq!(d.typed.lock().unwrap().chars().count(), 2);
        assert_eq!(widget(&b).scripted, 0);
    }

    #[tokio::test]
    async fn code_boxes_that_do_not_keep_the_code_are_reported_in_counts() {
        let mut g = Boxes::new(6);
        // The last box refuses its digit.
        g.held[5] = "x".into();
        let (_b, d, r) = type_code(g, true).await;
        assert!(!r.ok);
        assert!(r
            .error
            .unwrap()
            .starts_with("the code field has 6 boxes and took "));
        assert!(!d
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.ends_with("Return")));
    }

    #[tokio::test]
    async fn focus_lost_part_way_stops_the_typing_and_never_falls_back() {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        // Focused for the click check, the first guard and two characters.
        b.lose_focus_after = 3;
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
        let (mut b, d) = fakes();
        b.landed = "unchanged";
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
        let (mut b, d) = fakes();
        b.origin = "https://evil.example.test";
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
        let (b, mut d) = fakes();
        d.unavailable = true;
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

    /// The secret typed (the sign-in begins), then `then` changes the page, then a click on the code's submit button in the same
    /// sign-in.
    async fn click_after_code(
        os: &OsSignIn,
        b: &FakeBrowser,
        d: &FakeDesk,
        then: impl FnOnce(&mut World),
    ) -> OperationResult {
        let typed = os
            .run("default", b, d, &secret_type(false), deadline())
            .await;
        assert!(matches!(typed, Outcome::Done(ref r) if r.ok), "{typed:?}");
        // As on a window the agent has learned nothing of yet.
        os.offsets.lock().unwrap().clear();
        then(&mut b.world.lock().unwrap());
        let presses = d.presses();
        b.steps.lock().unwrap().clear();
        let click = RemoteAction::Click {
            selector: "#enterCodeSendButton".into(),
            tab_id: None,
        };
        match os.run("default", b, d, &click, deadline()).await {
            Outcome::Done(r) => {
                assert_eq!(d.presses(), presses + 1, "one press for the click");
                r
            }
            Outcome::Fallback(why) => {
                assert_eq!(d.presses(), presses, "nothing pressed before a fallback");
                annotate_fallback(ok(json!({"method": "pointer"})), &why)
            }
            Outcome::NotMine => panic!("not the sign-in's"),
        }
    }

    #[tokio::test]
    async fn a_click_on_target_needs_one_aim() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |_| {}).await.result.unwrap();
        assert_eq!(r["method"], "os");
        assert!(r.get("os_aim").is_none());
        assert_eq!(b.count("os_target"), 1);
    }

    #[tokio::test]
    async fn an_element_that_moved_while_the_pointer_travelled_is_read_again_and_hit() {
        // A notice above the button right after the code was typed (#1327, the owner's run `fb836c85`).
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| {
            w.shift_to = Some((80.0, 120.0, 40.0, 40.0))
        })
        .await
        .result
        .unwrap();
        assert_eq!(r["method"], "os", "{r}");
        assert_eq!(r["os_aim"], "retried");
        // Read again before the second aim: the button's new place.
        assert_eq!(b.count("os_target"), 2);
        assert_eq!(r["y"], 140);
        assert_eq!(d.world.lock().unwrap().pointer, (100, 340));
    }

    #[tokio::test]
    async fn a_wrong_guess_is_corrected_from_the_event_and_kept_for_the_window() {
        // A bar the window's geometry does not show: the viewport is 40 px lower than the guess.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| w.guess_off = (0.0, -40.0))
            .await
            .result
            .unwrap();
        assert_eq!(r["os_aim"], "retried", "{r}");
        assert_eq!(d.world.lock().unwrap().pointer, (100, 250));
        // The same window: the learned offset is used, no miss.
        b.steps.lock().unwrap().clear();
        let again = RemoteAction::Click {
            selector: "#enterCodeSendButton".into(),
            tab_id: None,
        };
        let Outcome::Done(r) = os.run("default", &b, &d, &again, deadline()).await else {
            panic!("not done");
        };
        assert!(r.result.unwrap().get("os_aim").is_none());
        assert_eq!(b.count("os_target"), 1);
    }

    #[tokio::test]
    async fn a_moved_window_is_another_key_and_its_offset_is_not_reused() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        click_after_code(&os, &b, &d, |w| w.guess_off = (0.0, -40.0)).await;
        // The window moves (its geometry key changes) and its guess is right now: no stale offset sends the pointer astray.
        {
            let mut w = b.world.lock().unwrap();
            w.origin = (150.0, 320.0);
            w.guess_off = (0.0, 0.0);
        }
        b.steps.lock().unwrap().clear();
        let again = RemoteAction::Click {
            selector: "#enterCodeSendButton".into(),
            tab_id: None,
        };
        let Outcome::Done(r) = os.run("default", &b, &d, &again, deadline()).await else {
            panic!("not done");
        };
        assert!(r.result.unwrap().get("os_aim").is_none());
        assert_eq!(d.world.lock().unwrap().pointer, (250, 370));
    }

    #[tokio::test]
    async fn a_screen_scale_maps_events_into_x_pixels() {
        // 150 % screen scale: screenX is in DIPs, the X pointer in pixels; the guess is 60 px short.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        {
            let mut w = b.world.lock().unwrap();
            w.dpr = 1.5;
            w.scale = 1.5;
            w.origin = (0.0, 300.0);
        }
        let r = click_after_code(&os, &b, &d, |w| w.guess_off = (0.0, -60.0))
            .await
            .result
            .unwrap();
        assert_eq!(r["method"], "os", "{r}");
        assert_eq!(d.world.lock().unwrap().pointer, (150, 375));
    }

    #[tokio::test]
    async fn a_busy_page_is_waited_for_not_misread() {
        // The page sees the last move only on the fourth look: no correction from an earlier event of the path.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| w.late_checks = 3)
            .await
            .result
            .unwrap();
        assert_eq!(r["method"], "os");
        assert!(r.get("os_aim").is_none(), "{r}");
        assert_eq!(b.count("os_target"), 1);
        assert!(b.count("os_check") >= 4);
    }

    #[tokio::test]
    async fn a_page_that_never_sees_the_last_move_is_not_clicked() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| w.late_checks = usize::MAX)
            .await
            .result
            .unwrap();
        assert_eq!(r["os_fallback"], "pointer_missed");
        // To the agent it looks covered (the path seen, the target point never): one Escape and one more aim, then no press (#1468).
        assert_eq!(escapes(&d), 1);
        assert_eq!(b.count("os_target"), AIMS + 1);
    }

    #[tokio::test]
    async fn a_path_the_page_never_saw_is_learned_from_the_middle_of_the_page() {
        // The guess puts the pointer on the toolbar: the page sees nothing until the pointer is in its middle.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| w.guess_off = (0.0, -150.0))
            .await
            .result
            .unwrap();
        assert_eq!(r["method"], "os", "{r}");
        assert_eq!(r["os_aim"], "retried");
        assert_eq!(d.world.lock().unwrap().pointer, (100, 250));
    }

    fn escapes(d: &FakeDesk) -> usize {
        d.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.split(' ').any(|a| a == "Escape"))
            .count()
    }

    #[tokio::test]
    async fn a_field_covered_above_the_page_is_uncovered_with_escape_and_typed() {
        // #1468: the autofill list under the field typed just before covers the password field. The page sees the pointer on its way
        // but never on the field; one Escape closes the list and the aim is taken again.
        let os = OsSignIn::new();
        let (b, d) = fakes();
        b.world.lock().unwrap().cover = Some((60.0, 20.0, 200.0, 80.0));
        let Outcome::Done(r) = os
            .run("default", &b, &d, &secret_type(false), deadline())
            .await
        else {
            panic!("not done");
        };
        assert!(r.ok, "{r:?}");
        assert_eq!(escapes(&d), 1, "one Escape");
        assert_eq!(d.typed.lock().unwrap().as_str(), "p4ss!");
        assert!(b.world.lock().unwrap().cover.is_none());
    }

    #[tokio::test]
    async fn a_cover_escape_does_not_close_falls_back_after_one_escape() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        {
            let mut w = b.world.lock().unwrap();
            w.cover = Some((60.0, 20.0, 200.0, 80.0));
            w.covers_again = true;
        }
        let Outcome::Fallback(why) = os
            .run("default", &b, &d, &secret_type(false), deadline())
            .await
        else {
            panic!("no fallback");
        };
        assert_eq!(why, "pointer_missed");
        // One Escape per click: the sequence tries once more after a miss (`begin` again), so two in all, never a loop.
        assert_eq!(escapes(&d), 2, "one Escape per attempt");
        assert!(d.typed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_wrong_aim_presses_no_escape() {
        // The page sees the pointer where it was put, only not on the target (a bar the geometry missed; the toolbar): no cover.
        for off in [-40.0, -150.0] {
            let os = OsSignIn::new();
            let (b, d) = fakes();
            let r = click_after_code(&os, &b, &d, |w| w.guess_off = (0.0, off))
                .await
                .result
                .unwrap();
            assert_eq!(r["method"], "os", "{r}");
            assert_eq!(escapes(&d), 0, "no Escape for a guess off by {off}");
        }
        let os = OsSignIn::new();
        let (b, d) = fakes();
        click_after_code(&os, &b, &d, |w| w.never_hovered = true).await;
        assert_eq!(
            escapes(&d),
            0,
            "no Escape when the page sees the pointer where it was put"
        );
    }

    #[test]
    fn a_point_is_in_view_only_inside_the_viewport() {
        let view = Some((1000.0, 700.0));
        assert!(in_view((500, 400), Some((0.0, 200.0)), view, 1.0));
        assert!(
            !in_view((500, 150), Some((0.0, 200.0)), view, 1.0),
            "above the page: the toolbar"
        );
        assert!(!in_view((1000, 400), Some((0.0, 200.0)), view, 1.0));
        assert!(
            in_view((1500, 1000), Some((0.0, 0.0)), view, 2.0),
            "device px at dpr 2"
        );
        assert!(!in_view((500, 400), None, view, 1.0));
        assert!(!in_view((500, 400), Some((0.0, 0.0)), None, 1.0));
    }

    #[tokio::test]
    async fn a_miss_after_both_aims_falls_back_without_a_press() {
        let os = OsSignIn::new();
        let (b, d) = fakes();
        let r = click_after_code(&os, &b, &d, |w| w.never_hovered = true)
            .await
            .result
            .unwrap();
        assert_eq!(r["os_fallback"], "pointer_missed");
        assert_eq!(b.count("os_target"), AIMS);
    }

    #[tokio::test]
    async fn an_older_extension_still_clicks_on_its_hover_answer() {
        let os = OsSignIn::new();
        let (mut b, d) = fakes();
        b.legacy = true;
        let r = click_after_code(&os, &b, &d, |_| {}).await.result.unwrap();
        assert_eq!(r["method"], "os", "{r}");
    }

    #[test]
    fn an_event_gives_the_viewport_origin_on_the_screen() {
        let seen = Seen {
            cx: 100.0,
            cy: 50.0,
            sx: 237.0,
            sy: 314.0,
        };
        // From the event's own screen position (DIPs times the screen's scale)...
        assert_eq!(seen.origin(None, 1.0, 1.0), (137.0, 264.0));
        assert_eq!(seen.origin(None, 1.5, 1.65), (355.5 - 165.0, 471.0 - 82.5));
        // ...or exactly from where the agent put the pointer, when it is that event.
        assert!(seen.is_at((237, 314), 1.0));
        assert!(!seen.is_at((260, 314), 1.0));
        assert_eq!(seen.origin(Some((238, 314)), 1.0, 1.0), (138.0, 264.0));
    }
}
