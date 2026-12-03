//! A person's keyboard and mouse on the node's display (E59.13, #1321).
//!
//! A sign-in some sites stall when it is typed through the browser's
//! debugger (AT&T: run `ec1b923e`, #1315) is typed and clicked here with the
//! node's own input, as a person at the machine would: `xdotool` sends XTEST
//! events to the X server, the same path a real keyboard and mouse take.
//!
//! Rules:
//! - commands run with an argument vector, never through a shell;
//! - **text never goes in an argument vector** (`/proc/<pid>/cmdline` is
//!   readable by every user of the machine): it is written to `xdotool
//!   type --file -` on its standard input, and no error, log or trace
//!   carries it;
//! - keys go to the window that holds the keyboard focus: callers check it is
//!   the session's Chrome first ([`focus_is_process`]), before every chunk.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::xdotool::run;

/// A point on the X display, in pixels.
pub type Point = (i64, i64);

/// The `xdotool` arguments that type the text on standard input into the
/// focused window. The text is never among them.
pub fn type_stdin_args() -> Vec<String> {
    ["type", "--delay", "0", "--file", "-"]
        .iter()
        .map(|s| s.to_string())
        .collect()
}

/// Type `text` into the focused window with `program` (normally `xdotool`)
/// reading it from standard input: the text is never in the argument vector,
/// and an error never holds it.
pub async fn type_stdin_with(program: &str, text: &str, timeout: Duration) -> Result<(), String> {
    let mut child = Command::new(program)
        .args(type_stdin_args())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("{program} is not installed on this node")
            } else {
                format!("starting {program}: {e}")
            }
        })?;
    {
        let mut stdin = child.stdin.take().ok_or("no standard input")?;
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|_| format!("{program} did not take the keys"))?;
        // Dropped here: end of input, so the tool types and exits.
    }
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("{program} did not finish within {timeout:?}"))?
        .map_err(|e| format!("{program}: {e}"))?;
    if !out.status.success() {
        // xdotool's own words name no typed text; kept short all the same.
        let err: String = String::from_utf8_lossy(&out.stderr)
            .chars()
            .take(160)
            .collect();
        return Err(format!("{program} failed ({}): {}", out.status, err.trim()));
    }
    Ok(())
}

/// [`type_stdin_with`] with `xdotool`.
pub async fn type_stdin(text: &str, timeout: Duration) -> Result<(), String> {
    type_stdin_with("xdotool", text, timeout).await
}

/// The `xdotool` arguments that press key names (X keysyms: `Return`,
/// `ctrl+a`, `BackSpace`), each one argument after `--`.
pub fn key_args(keys: &[&str]) -> Vec<String> {
    let mut a = vec!["key".to_string(), "--clearmodifiers".into(), "--".into()];
    a.extend(keys.iter().map(|k| k.to_string()));
    a
}

/// The `xdotool` arguments that move the pointer along `path`, pausing
/// `pause_ms[i]` after point `i`.
pub fn move_args(path: &[Point], pause_ms: &[u64]) -> Vec<String> {
    let mut a = Vec::new();
    for (i, (x, y)) in path.iter().enumerate() {
        a.extend(["mousemove".to_string(), x.to_string(), y.to_string()]);
        if let Some(ms) = pause_ms.get(i).filter(|ms| **ms > 0) {
            a.extend(["sleep".to_string(), secs(*ms)]);
        }
    }
    a
}

/// The `xdotool` arguments of a left click where the pointer is: the button
/// held `hold_ms`, as a finger holds it.
pub fn press_args(hold_ms: u64) -> Vec<String> {
    vec![
        "mousedown".into(),
        "1".into(),
        "sleep".into(),
        secs(hold_ms),
        "mouseup".into(),
        "1".into(),
    ]
}

fn secs(ms: u64) -> String {
    format!("{}.{:03}", ms / 1000, ms % 1000)
}

/// How a pointer path is bounded: 6 to 10 moves, 12–28 ms apart, then a
/// 40–90 ms hover (as the extension's pointer, E59.10).
pub const PATH_STEPS: (f64, f64) = (6.0, 10.0);
pub const PATH_STEP_MS: (f64, f64) = (12.0, 28.0);
pub const PATH_HOVER_MS: (f64, f64) = (40.0, 90.0);

fn between(r: (f64, f64), u: f64) -> f64 {
    r.0 + u.clamp(0.0, 1.0) * (r.1 - r.0)
}

/// The points of a human pointer path from `from` to `to` (the last point is
/// `to`), eased in and out and bowed a little to one side, never below 0.
/// Without `from`, it starts 60–140 px away. `random` yields values in [0, 1).
pub fn pointer_path(from: Option<Point>, to: Point, mut random: impl FnMut() -> f64) -> Vec<Point> {
    let start = match from {
        Some(p) => (p.0 as f64, p.1 as f64),
        None => {
            let angle = random() * 2.0 * std::f64::consts::PI;
            let dist = 60.0 + random() * 80.0;
            (
                (to.0 as f64 + angle.cos() * dist).max(0.0),
                (to.1 as f64 + angle.sin() * dist).max(0.0),
            )
        }
    };
    let steps = between(PATH_STEPS, random()).round().max(1.0) as usize;
    let (dx, dy) = (to.0 as f64 - start.0, to.1 as f64 - start.1);
    let len = dx.hypot(dy);
    if len < 1.0 {
        return vec![to];
    }
    let bow = (random() - 0.5) * 2.0 * (len * 0.12).min(30.0);
    let (nx, ny) = (-dy / len, dx / len);
    (1..=steps)
        .map(|i| {
            if i == steps {
                return to;
            }
            let t = i as f64 / steps as f64;
            let e = t * t * (3.0 - 2.0 * t);
            let arc = (std::f64::consts::PI * t).sin() * bow;
            (
                (start.0 + dx * e + nx * arc).max(0.0).round() as i64,
                (start.1 + dy * e + ny * arc).max(0.0).round() as i64,
            )
        })
        .collect()
}

/// The pauses after each point of a path of `n` points: a step's pause, and
/// the hover after the last.
pub fn path_pauses(n: usize, mut random: impl FnMut() -> f64) -> Vec<u64> {
    (0..n)
        .map(|i| {
            let r = if i + 1 == n {
                PATH_HOVER_MS
            } else {
                PATH_STEP_MS
            };
            between(r, random()).round() as u64
        })
        .collect()
}

/// Parse `xdotool getmouselocation --shell` (`X=12\nY=34\n...`).
pub fn parse_location(s: &str) -> Option<Point> {
    let mut x = None;
    let mut y = None;
    for line in s.lines() {
        if let Some(v) = line.strip_prefix("X=") {
            x = v.trim().parse().ok();
        } else if let Some(v) = line.strip_prefix("Y=") {
            y = v.trim().parse().ok();
        }
    }
    Some((x?, y?))
}

const TOOL_TIMEOUT: Duration = Duration::from_secs(10);

/// Where the pointer is now.
pub async fn pointer_location() -> Option<Point> {
    let out = run(
        "xdotool",
        &["getmouselocation".into(), "--shell".into()],
        TOOL_TIMEOUT,
    )
    .await
    .ok()?;
    parse_location(&String::from_utf8_lossy(&out))
}

/// Run `xdotool` with an argument vector that holds no secret (moves, a
/// click, key names).
pub async fn xdotool(args: &[String]) -> Result<(), String> {
    run("xdotool", args, TOOL_TIMEOUT).await.map(|_| ())
}

/// Whether the X keyboard focus is in a window of process `pid` (the
/// session's Chrome) that is not a dialog: keys typed now reach that
/// browser's page. `false` when it cannot be told.
pub async fn focus_is_process(pid: u32) -> bool {
    matches!(crate::file_dialog::focus_owner().await, Ok(Some((p, false))) if p == pid)
}

/// Whether this machine has an X display and `xdotool` answers on it.
pub async fn available() -> bool {
    if std::env::var_os("DISPLAY").is_none() {
        return false;
    }
    run(
        "xdotool",
        &["getdisplaygeometry".into()],
        Duration::from_secs(3),
    )
    .await
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_typed_text_is_never_an_argument() {
        let a = type_stdin_args();
        assert_eq!(a, ["type", "--delay", "0", "--file", "-"]);
    }

    #[tokio::test]
    async fn text_goes_through_standard_input_only() {
        // A stand-in for xdotool that writes its argument vector and its
        // standard input to two files: the secret must be in the second only.
        let dir = tempfile::tempdir().unwrap();
        let argv = dir.path().join("argv");
        let stdin = dir.path().join("stdin");
        let tool = dir.path().join("fake-xdotool");
        std::fs::write(
            &tool,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$0\" \"$@\" > '{}'\ncat > '{}'\n",
                argv.display(),
                stdin.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let secret = "hunter2-$(id)-;rm -rf ~";
        type_stdin_with(tool.to_str().unwrap(), secret, Duration::from_secs(5))
            .await
            .unwrap();
        let args = std::fs::read_to_string(&argv).unwrap();
        assert!(!args.contains("hunter2"), "argv holds the secret: {args}");
        let lines: Vec<&str> = args.lines().skip(1).collect();
        assert_eq!(lines, ["type", "--delay", "0", "--file", "-"]);
        assert_eq!(std::fs::read_to_string(&stdin).unwrap(), secret);
    }

    #[tokio::test]
    async fn a_failure_never_echoes_the_text() {
        let dir = tempfile::tempdir().unwrap();
        let tool = dir.path().join("failing");
        std::fs::write(
            &tool,
            "#!/bin/sh\ncat >/dev/null\necho 'cannot open display' >&2\nexit 1\n",
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        let e = type_stdin_with(
            tool.to_str().unwrap(),
            "s3cret-value",
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert!(!e.contains("s3cret"), "{e}");
        let missing = type_stdin_with(
            "/nonexistent/xdotool",
            "s3cret-value",
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert!(!missing.contains("s3cret"), "{missing}");
    }

    #[test]
    fn keys_moves_and_presses_are_argument_vectors() {
        assert_eq!(
            key_args(&["ctrl+a", "BackSpace"]),
            ["key", "--clearmodifiers", "--", "ctrl+a", "BackSpace"]
        );
        assert_eq!(
            move_args(&[(1, 2), (3, 4)], &[15, 60]),
            [
                "mousemove",
                "1",
                "2",
                "sleep",
                "0.015",
                "mousemove",
                "3",
                "4",
                "sleep",
                "0.060"
            ]
        );
        assert_eq!(
            press_args(85),
            ["mousedown", "1", "sleep", "0.085", "mouseup", "1"]
        );
    }

    #[test]
    fn a_path_ends_on_the_target_and_stays_near_the_line() {
        let mut seq = [0.3, 0.9, 0.1, 0.7, 0.5].into_iter().cycle();
        let p = pointer_path(Some((100, 100)), (400, 300), move || seq.next().unwrap());
        assert!((6..=10).contains(&p.len()), "{}", p.len());
        assert_eq!(*p.last().unwrap(), (400, 300));
        for (x, y) in &p {
            assert!((60..=440).contains(x) && (60..=340).contains(y), "{x},{y}");
        }
        // Without a start it begins near the target.
        let q = pointer_path(None, (50, 50), || 0.5);
        assert_eq!(*q.last().unwrap(), (50, 50));
        assert!(q.iter().all(|(x, y)| *x >= 0 && *y >= 0));
        // Already there: one point.
        assert_eq!(pointer_path(Some((7, 7)), (7, 7), || 0.5), vec![(7, 7)]);
        let pauses = path_pauses(4, || 0.0);
        assert_eq!(pauses, [12, 12, 12, 40]);
    }

    #[test]
    fn locations_parse() {
        assert_eq!(
            parse_location("X=640\nY=512\nSCREEN=0\nWINDOW=543\n"),
            Some((640, 512))
        );
        assert_eq!(parse_location("nothing"), None);
    }
}
