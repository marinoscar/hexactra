//! Launch mode (#196): the agent starts, supervises and idle-stops the
//! browser itself, so no desktop session or manually opened Chrome is needed.
//!
//! - The profile directory is persistent and owned by this agent (one
//!   writer). Stale Chromium singleton locks left by a crash or a container
//!   restart (different hostname) are removed before launch.
//! - The native messaging manifest is written into the profile directory
//!   (`<profile>/NativeMessagingHosts`), which Chromium reads on Linux.
//! - The bridge socket path is passed in the browser's environment so the
//!   native host Chrome spawns connects to this agent.
//! - The browser runs visibly on whatever display the agent has (`DISPLAY`),
//!   for example Xvfb in a container.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use hexactra_core::bridge::{native_host_manifest, BRIDGE_SOCKET_ENV, NATIVE_HOST_NAME};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tokio::time::Instant;

use crate::browser_bridge::BrowserBridge;

/// Hexactra never runs a headless browser (AGENTS.md, "Never a headless
/// browser"): sites detect it and it does not show the page as a person sees
/// it. Refuses any `--headless` argument (`--headless`, `--headless=new`, ...)
/// and a headless-shell binary, wherever they come from (`--browser-arg`,
/// `HEXACTRA_BROWSER`, a profile's settings).
pub fn refuse_headless(browser: &Path, args: &[String]) -> Result<()> {
    if let Some(arg) = args
        .iter()
        .find(|a| a.trim().to_ascii_lowercase().starts_with("--headless"))
    {
        bail!("refusing to start the browser with `{arg}`: Hexactra never runs a headless browser (AGENTS.md, \"MANDATORY: Never a headless browser\")");
    }
    let name = browser
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if name.contains("headless") {
        bail!("refusing to start {}: a headless-shell browser is never used (AGENTS.md, \"MANDATORY: Never a headless browser\")", browser.display());
    }
    Ok(())
}

/// The `LC_ALL` to launch Chrome with, when the agent's environment gives
/// it no character set: `C.UTF-8` when the effective locale (`LC_ALL`, else
/// `LC_CTYPE`, else `LANG`) is unset, `C` or `POSIX`. A locale the owner set
/// is left alone.
pub fn utf8_locale_for(
    lc_all: Option<&str>,
    lc_ctype: Option<&str>,
    lang: Option<&str>,
) -> Option<&'static str> {
    let effective = [lc_all, lc_ctype, lang]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|v| !v.is_empty());
    match effective {
        None | Some("C") | Some("POSIX") => Some("C.UTF-8"),
        Some(_) => None,
    }
}

/// Launch settings.
#[derive(Debug, Clone)]
pub struct LaunchConfig {
    /// Browser binary (Chromium, Chrome for Testing, or Chrome).
    pub browser: PathBuf,
    /// Persistent profile (`--user-data-dir`).
    pub profile_dir: PathBuf,
    /// Unpacked extension to load (`--load-extension`). Branded Google
    /// Chrome ignores this flag; install the extension in the profile instead.
    pub extension_dir: Option<PathBuf>,
    /// Extra browser arguments.
    pub extra_args: Vec<String>,
    /// Close the browser after this long without operations.
    pub idle_shutdown: Option<Duration>,
    /// `hexactra-native-host` binary.
    pub native_host: PathBuf,
    /// Bridge socket the native host must connect to.
    pub bridge_socket: PathBuf,
    /// How long to wait for the extension after starting the browser.
    pub startup_timeout: Duration,
}

struct State {
    child: Option<Child>,
    last_activity: Instant,
    launches: u32,
    /// Launched and waiting for the extension: never idled out meanwhile.
    starting: bool,
}

/// Starts and supervises the browser.
pub struct BrowserLauncher {
    cfg: LaunchConfig,
    bridge: BrowserBridge,
    state: Mutex<State>,
}

/// Remove Chromium's singleton files. Only called when this agent has no
/// running browser, so any lock left is stale.
fn clear_stale_locks(profile: &Path) {
    for name in ["SingletonLock", "SingletonCookie", "SingletonSocket"] {
        let p = profile.join(name);
        // These are symlinks; symlink_metadata sees dangling ones too.
        if std::fs::symlink_metadata(&p).is_ok() {
            if let Err(e) = std::fs::remove_file(&p) {
                tracing::warn!(error = %e, file = %p.display(), "could not remove stale profile lock");
            }
        }
    }
}

impl BrowserLauncher {
    pub fn new(cfg: LaunchConfig, bridge: BrowserBridge) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            bridge,
            state: Mutex::new(State {
                child: None,
                last_activity: Instant::now(),
                starting: false,
                launches: 0,
            }),
        })
    }

    /// Number of times the browser was launched (for status and tests).
    pub async fn launches(&self) -> u32 {
        self.state.lock().await.launches
    }

    /// True while the browser process is alive.
    pub async fn is_running(&self) -> bool {
        let mut st = self.state.lock().await;
        Self::alive(&mut st)
    }

    fn alive(st: &mut State) -> bool {
        match st.child.as_mut().map(|c| c.try_wait()) {
            Some(Ok(None)) => true,
            Some(Ok(Some(status))) => {
                tracing::warn!(%status, "browser exited");
                st.child = None;
                false
            }
            Some(Err(_)) | None => {
                st.child = None;
                false
            }
        }
    }

    fn prepare_profile(&self) -> Result<()> {
        let profile = &self.cfg.profile_dir;
        std::fs::create_dir_all(profile)
            .with_context(|| format!("creating profile {}", profile.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(profile, std::fs::Permissions::from_mode(0o700))?;
        }
        // Agent files (E57.9, #1143): the profile's own download
        // directories, and the download preferences. Read before the stale
        // locks go: the lock is how a Chrome still running on this profile
        // is seen, and then nothing is written. A failure here costs file
        // downloads, not the launch.
        match crate::files::prefs::prepare_unattended_profile(
            profile,
            hexactra_core::bridge::EXTENSION_ID,
        ) {
            Ok(outcome) => {
                tracing::debug!(?outcome, profile = %profile.display(), "download preferences")
            }
            Err(e) => {
                tracing::warn!(error = %format!("{e:#}"), profile = %profile.display(), "could not prepare the profile for agent files")
            }
        }
        clear_stale_locks(profile);
        let dir = profile.join("NativeMessagingHosts");
        std::fs::create_dir_all(&dir)?;
        let manifest = native_host_manifest(&self.cfg.native_host);
        std::fs::write(
            dir.join(format!("{NATIVE_HOST_NAME}.json")),
            serde_json::to_vec_pretty(&manifest)?,
        )?;
        Ok(())
    }

    fn args(&self) -> Result<Vec<String>> {
        let mut a = vec![
            format!("--user-data-dir={}", self.cfg.profile_dir.display()),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--disable-dev-shm-usage".into(),
            "--start-maximized".into(),
            // The extension drives tabs through chrome.debugger (#366): no
            // "is debugging this browser" bar, so the page looks as a person sees it.
            "--silent-debugger-extension-api".into(),
        ];
        if let Some(ext) = &self.cfg.extension_dir {
            a.push(format!("--disable-extensions-except={}", ext.display()));
            a.push(format!("--load-extension={}", ext.display()));
        }
        a.extend(self.cfg.extra_args.iter().cloned());
        refuse_headless(&self.cfg.browser, &a)?;
        // No start URL: after a graceful close Chromium usually restores the
        // tabs it had, so an agent finds the browser as it left it.
        Ok(a)
    }

    /// Make sure the browser runs and its extension is connected.
    pub async fn ensure_running(&self) -> Result<()> {
        let mut st = self.state.lock().await;
        st.last_activity = Instant::now();
        if Self::alive(&mut st) {
            if self.bridge.is_connected() {
                return Ok(());
            }
            // Still starting up, or the extension is reconnecting.
            drop(st);
            if self.bridge.wait_connected(self.cfg.startup_timeout).await {
                return Ok(());
            }
            bail!(
                "browser is running but the Hexactra extension did not connect within {:?}",
                self.cfg.startup_timeout
            );
        }

        // Refused before anything is written: no headless browser, ever.
        let args = self.args()?;
        self.prepare_profile()?;
        tracing::info!(browser = %self.cfg.browser.display(), profile = %self.cfg.profile_dir.display(), "launching browser");
        // Browser output goes to a log next to the profile, replaced on each
        // launch, so startup failures can be explained.
        let log_path = self.log_path();
        let log = std::fs::File::create(&log_path)
            .with_context(|| format!("creating {}", log_path.display()))?;
        let mut command = Command::new(&self.cfg.browser);
        command
            .args(args)
            .env(BRIDGE_SOCKET_ENV, &self.cfg.bridge_socket);
        // In the C locale Chrome saves a download with a non-ASCII name as
        // `download` and drops such a file from an upload (#1134).
        if let Some(locale) = utf8_locale_for(
            std::env::var("LC_ALL").ok().as_deref(),
            std::env::var("LC_CTYPE").ok().as_deref(),
            std::env::var("LANG").ok().as_deref(),
        ) {
            command.env("LC_ALL", locale);
        }
        let child = command
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .kill_on_drop(true)
            .spawn()
            .with_context(|| format!("starting {}", self.cfg.browser.display()))?;
        st.child = Some(child);
        st.launches += 1;
        st.starting = true;
        drop(st);
        let result = self.wait_started().await;
        let mut st = self.state.lock().await;
        st.starting = false;
        // Idle time counts from when the browser is ready.
        st.last_activity = Instant::now();
        result
    }

    async fn wait_started(&self) -> Result<()> {
        // Wait for the extension, but fail fast if the browser exits.
        let deadline = Instant::now() + self.cfg.startup_timeout;
        loop {
            if self.bridge.is_connected() {
                tracing::info!("browser ready");
                return Ok(());
            }
            {
                let mut st = self.state.lock().await;
                if !Self::alive(&mut st) {
                    let tail = self.log_tail(15);
                    tracing::error!(log = %tail, "browser exited during startup");
                    bail!(
                        "browser exited during startup (check DISPLAY, sandbox and profile permissions); last output:\n{tail}"
                    );
                }
                if Instant::now() >= deadline {
                    Self::stop(&mut st, &self.bridge).await;
                    bail!(
                        "browser started but the Hexactra extension did not connect within {:?}; last output:\n{}",
                        self.cfg.startup_timeout,
                        self.log_tail(15)
                    );
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Browser output log for the current launch.
    pub fn log_path(&self) -> PathBuf {
        self.cfg.profile_dir.join("hexactra-browser.log")
    }

    fn log_tail(&self, lines: usize) -> String {
        let text = std::fs::read_to_string(self.log_path()).unwrap_or_default();
        let v: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        v[v.len().saturating_sub(lines)..].join("\n")
    }

    /// Record activity (keeps an idle browser alive).
    pub async fn touch(&self) {
        self.state.lock().await.last_activity = Instant::now();
    }

    async fn stop(st: &mut State, bridge: &BrowserBridge) {
        let Some(child) = st.child.take() else {
            return;
        };
        Self::stop_child(child, bridge).await;
        // The browser is gone: its native host's connection is too, even if
        // the socket's end has not been read yet. Without this, a start right
        // after could take the old connection for the new extension's
        // (#1255: the pool restarts a browser to install an update).
        bridge.drop_connection();
    }

    async fn stop_child(mut child: Child, bridge: &BrowserBridge) {
        // Preferred: ask the extension to close every window, so Chromium
        // shuts down normally and flushes cookies and site storage (which it
        // writes lazily).
        if bridge.is_connected() && bridge.request_shutdown().await {
            if tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .is_ok()
            {
                return;
            }
            tracing::warn!("browser did not close its windows in time; terminating it");
        }
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            // Ask politely so the profile is flushed.
            unsafe {
                libc::kill(pid as i32, libc::SIGTERM);
            }
            if tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .is_ok()
            {
                return;
            }
        }
        let _ = child.kill().await;
    }

    /// Stop the browser now.
    pub async fn shutdown(&self) {
        let mut st = self.state.lock().await;
        Self::stop(&mut st, &self.bridge).await;
    }

    /// Close the browser after `idle_shutdown` without activity.
    pub fn spawn_idle_watcher(self: &Arc<Self>) {
        let Some(idle) = self.cfg.idle_shutdown else {
            return;
        };
        let this = self.clone();
        tokio::spawn(async move {
            let tick = (idle / 4).clamp(Duration::from_millis(100), Duration::from_secs(5));
            loop {
                tokio::time::sleep(tick).await;
                let mut st = this.state.lock().await;
                if !st.starting && Self::alive(&mut st) && st.last_activity.elapsed() >= idle {
                    tracing::info!(?idle, "closing idle browser");
                    Self::stop(&mut st, &this.bridge).await;
                }
            }
        });
    }
}

/// Test helpers shared with the pool tests.
#[cfg(test)]
pub(crate) mod tests_support {
    use std::path::{Path, PathBuf};

    /// A stand-in browser: connects to the bridge socket like the native
    /// host would, says hello and answers every request. With
    /// `--fake-exit-after=N` it exits after N requests (a crash). A file
    /// `fake-answers.json` in the profile (`{ "<action type>": <result> }`)
    /// gives the result of an action type; each such answer is noted in
    /// `fake-asked`.
    const FAKE_BROWSER: &str = r#"#!/usr/bin/env python3
import json, os, socket, struct, sys
args = sys.argv[1:]
assert any(a.startswith('--user-data-dir=') for a in args), args
profile = [a.split('=', 1)[1] for a in args if a.startswith('--user-data-dir=')][0]
assert os.path.exists(os.path.join(profile, 'NativeMessagingHosts', 'com.hexactra.nativehost.json'))
open(os.path.join(profile, 'launched'), 'a').write('x')
s = socket.socket(socket.AF_UNIX)
s.connect(os.environ['HEXACTRA_BRIDGE_SOCKET'])
def send(o):
    b = json.dumps(o).encode(); s.sendall(struct.pack('>I', len(b)) + b)
def recv():
    h = b''
    while len(h) < 4:
        c = s.recv(4 - len(h))
        if not c: sys.exit(0)
        h += c
    n = struct.unpack('>I', h)[0]; d = b''
    while len(d) < n: d += s.recv(n - len(d))
    return json.loads(d)
# Like Chrome: the newest extension version on disk is installed at start
# (an update that waited for the restart included), else 'fake' (#1255).
ext = os.path.join(profile, 'Default', 'Extensions', 'ahpjoclfeibdmlnbaednepiihpamklcl')
def num(v): return [int(p) for p in v.split('.')]
on_disk = sorted((d.rsplit('_', 1)[0] for d in (os.listdir(ext) if os.path.isdir(ext) else [])), key=num)
send({'type': 'hello', 'version': on_disk[-1] if on_disk else 'fake'})
left = ([int(a.split('=', 1)[1]) for a in args if a.startswith('--fake-exit-after=')] or [None])[0]
while True:
    m = recv()
    if m.get('type') == 'shutdown':
        sys.exit(0)
    if m.get('type') == 'check_update':
        # Chrome fetches the update named in `fake-update` and keeps it on
        # disk until the browser starts again (an extension that cannot
        # reload itself).
        open(os.path.join(profile, 'fake-asked'), 'a').write('check_update\n')
        try:
            v = open(os.path.join(profile, 'fake-update')).read().strip()
            os.makedirs(os.path.join(ext, v + '_0'), exist_ok=True)
        except FileNotFoundError:
            pass
    if m.get('type') == 'request':
        launches = len(open(os.path.join(profile, 'launched')).read())
        kind = (m.get('action') or {}).get('type')
        try:
            canned = json.load(open(os.path.join(profile, 'fake-answers.json')))
        except Exception:
            canned = {}
        if kind in canned:
            open(os.path.join(profile, 'fake-asked'), 'a').write(kind + '\n')
            send({'type': 'response', 'id': m['id'], 'ok': True, 'result': canned[kind]})
        else:
            send({'type': 'response', 'id': m['id'], 'ok': True, 'result': {'launches': launches, 'profile': profile, 'lc_all': os.environ.get('LC_ALL')}})
        if left is not None:
            left -= 1
            if left == 0: sys.exit(0)
"#;

    /// Write the stand-in browser into `dir` and return its path.
    pub(crate) fn fake_browser(dir: &Path) -> PathBuf {
        let browser = dir.join("fake-browser");
        std::fs::write(&browser, FAKE_BROWSER).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&browser, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        browser
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_bridge::BrowserBridge;
    use hexactra_core::remote::RemoteAction;

    async fn setup(
        idle: Option<Duration>,
        exit_after: Option<u32>,
    ) -> (tempfile::TempDir, Arc<BrowserLauncher>, BrowserBridge) {
        let dir = tempfile::tempdir().unwrap();
        let browser = super::tests_support::fake_browser(dir.path());
        let socket = dir.path().join("run/bridge.sock");
        let bridge = BrowserBridge::bind(&socket).await.unwrap();
        let profile = dir.path().join("profile");
        std::fs::create_dir_all(&profile).unwrap();
        // A stale lock from "another computer".
        #[cfg(unix)]
        std::os::unix::fs::symlink("other-host-123", profile.join("SingletonLock")).unwrap();
        let l = BrowserLauncher::new(
            LaunchConfig {
                browser,
                profile_dir: profile,
                extension_dir: None,
                extra_args: exit_after
                    .map(|n| vec![format!("--fake-exit-after={n}")])
                    .unwrap_or_default(),
                idle_shutdown: idle,
                native_host: PathBuf::from("/usr/local/bin/hexactra-native-host"),
                bridge_socket: socket,
                startup_timeout: Duration::from_secs(10),
            },
            bridge.clone(),
        );
        (dir, l, bridge)
    }

    async fn run_action(l: &BrowserLauncher, b: &BrowserBridge) -> serde_json::Value {
        l.ensure_running().await.unwrap();
        let r = b
            .execute(
                uuid::Uuid::new_v4(),
                &RemoteAction::Tabs,
                chrono::Utc::now() + chrono::Duration::seconds(5),
            )
            .await;
        assert!(r.ok, "{:?}", r.error);
        r.result.unwrap()
    }

    fn python_available() -> bool {
        std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_ok()
    }

    #[test]
    fn chrome_gets_a_utf8_locale_when_the_environment_has_none() {
        assert_eq!(utf8_locale_for(None, None, None), Some("C.UTF-8"));
        assert_eq!(utf8_locale_for(Some(""), None, Some("  ")), Some("C.UTF-8"));
        assert_eq!(utf8_locale_for(None, None, Some("C")), Some("C.UTF-8"));
        assert_eq!(utf8_locale_for(Some("POSIX"), None, None), Some("C.UTF-8"));
        // A locale the owner set is kept, and LC_ALL decides before LANG.
        assert_eq!(utf8_locale_for(None, None, Some("en_US.UTF-8")), None);
        assert_eq!(utf8_locale_for(None, Some("es_ES.UTF-8"), Some("C")), None);
        assert_eq!(
            utf8_locale_for(Some("C"), None, Some("en_US.UTF-8")),
            Some("C.UTF-8")
        );
    }

    #[tokio::test]
    async fn a_launch_writes_the_download_preferences_and_a_utf8_locale() {
        if !python_available() {
            eprintln!("skipping: python3 not available");
            return;
        }
        let (dir, l, b) = setup(None, None).await;
        let profile = dir.path().join("profile");
        // What Chrome left from an earlier run.
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        std::fs::write(
            profile.join("Default/Preferences"),
            br#"{"account_info":[{"email":"owner@example.com"}],"download":{"directory_upgrade":true}}"#,
        )
        .unwrap();
        let result = run_action(&l, &b).await;
        let prefs: serde_json::Value =
            serde_json::from_slice(&std::fs::read(profile.join("Default/Preferences")).unwrap())
                .unwrap();
        assert_eq!(
            prefs["download"]["default_directory"],
            serde_json::json!(profile.join("hexactra-files/downloads").to_string_lossy())
        );
        assert_eq!(prefs["download"]["prompt_for_download"], false);
        assert_eq!(prefs["download"]["directory_upgrade"], true);
        assert_eq!(prefs["account_info"][0]["email"], "owner@example.com");
        assert_eq!(
            prefs["profile"]["default_content_setting_values"]["automatic_downloads"],
            1
        );
        assert_eq!(
            prefs["extensions"]["settings"][hexactra_core::bridge::EXTENSION_ID]
                ["newAllowFileAccess"],
            true
        );
        assert!(profile.join("hexactra-files/downloads/Hexactra").is_dir());
        // Upload staging is never inside the profile (#1174).
        assert!(!profile.join("hexactra-files/staging").exists());
        // The browser's locale: UTF-8 when this environment gives none.
        let wanted = utf8_locale_for(
            std::env::var("LC_ALL").ok().as_deref(),
            std::env::var("LC_CTYPE").ok().as_deref(),
            std::env::var("LANG").ok().as_deref(),
        );
        match wanted {
            Some(locale) => assert_eq!(result["lc_all"], locale),
            None => assert_eq!(
                result["lc_all"].as_str().map(str::to_string),
                std::env::var("LC_ALL").ok()
            ),
        }
        l.shutdown().await;
    }

    #[tokio::test]
    async fn launches_on_demand_and_idles_out_then_relaunches_with_same_profile() {
        if !python_available() {
            eprintln!("skipping: python3 not available");
            return;
        }
        let (dir, l, b) = setup(Some(Duration::from_millis(400)), None).await;
        l.spawn_idle_watcher();
        assert!(!l.is_running().await);
        assert_eq!(run_action(&l, &b).await["launches"], 1);
        assert!(!dir.path().join("profile/SingletonLock").exists());
        // Activity keeps it alive; a second call does not relaunch.
        run_action(&l, &b).await;
        assert_eq!(l.launches().await, 1);
        // Idle shutdown.
        for _ in 0..50 {
            if !l.is_running().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!l.is_running().await, "idle browser was not closed");
        // Next action relaunches with the same profile directory.
        assert_eq!(run_action(&l, &b).await["launches"], 2);
        l.shutdown().await;
    }

    #[tokio::test]
    async fn crashed_browser_is_relaunched_on_next_action() {
        if !python_available() {
            eprintln!("skipping: python3 not available");
            return;
        }
        let (_dir, l, b) = setup(None, Some(1)).await;
        assert_eq!(run_action(&l, &b).await["launches"], 1);
        // The fake browser exits after one request.
        for _ in 0..50 {
            if !l.is_running().await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(!l.is_running().await);
        assert_eq!(run_action(&l, &b).await["launches"], 2);
        l.shutdown().await;
    }

    #[tokio::test]
    async fn startup_crash_fails_fast_with_browser_output() {
        let dir = tempfile::tempdir().unwrap();
        let browser = dir.path().join("crashing-browser");
        std::fs::write(
            &browser,
            "#!/bin/sh\necho 'FATAL: No usable sandbox!' >&2\nexit 1\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&browser, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let socket = dir.path().join("b.sock");
        let bridge = BrowserBridge::bind(&socket).await.unwrap();
        let l = BrowserLauncher::new(
            LaunchConfig {
                browser,
                profile_dir: dir.path().join("p"),
                extension_dir: None,
                extra_args: vec![],
                idle_shutdown: None,
                native_host: PathBuf::from("/x"),
                bridge_socket: socket,
                startup_timeout: Duration::from_secs(30),
            },
            bridge,
        );
        let started = std::time::Instant::now();
        let e = l.ensure_running().await.unwrap_err().to_string();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "did not fail fast"
        );
        assert!(e.contains("No usable sandbox"), "{e}");
    }

    #[test]
    fn refuses_every_headless_argument_and_a_headless_shell() {
        let chrome = Path::new("/opt/google/chrome/chrome");
        for arg in [
            "--headless",
            "--headless=new",
            "--headless=old",
            " --HEADLESS",
        ] {
            let e = refuse_headless(chrome, &[arg.to_string()])
                .unwrap_err()
                .to_string();
            assert!(e.contains("never runs a headless browser"), "{arg}: {e}");
        }
        let shell = Path::new(
            "/home/x/.cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell",
        );
        assert!(refuse_headless(shell, &[]).is_err());
        assert!(refuse_headless(
            chrome,
            &[
                "--password-store=basic".into(),
                "--window-name=Hexactra: a".into()
            ]
        )
        .is_ok());
    }

    #[tokio::test]
    async fn a_headless_argument_is_refused_before_launch() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("b.sock");
        let bridge = BrowserBridge::bind(&socket).await.unwrap();
        let l = BrowserLauncher::new(
            LaunchConfig {
                browser: dir.path().join("chrome"),
                profile_dir: dir.path().join("p"),
                extension_dir: None,
                extra_args: vec!["--headless=new".into()],
                idle_shutdown: None,
                native_host: PathBuf::from("/x"),
                bridge_socket: socket,
                startup_timeout: Duration::from_secs(1),
            },
            bridge,
        );
        let e = l.ensure_running().await.unwrap_err().to_string();
        assert!(e.contains("never runs a headless browser"), "{e}");
        assert_eq!(l.launches().await, 0);
    }

    #[tokio::test]
    async fn missing_browser_is_a_clear_error() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("b.sock");
        let bridge = BrowserBridge::bind(&socket).await.unwrap();
        let l = BrowserLauncher::new(
            LaunchConfig {
                browser: dir.path().join("no-such-browser"),
                profile_dir: dir.path().join("p"),
                extension_dir: None,
                extra_args: vec![],
                idle_shutdown: None,
                native_host: PathBuf::from("/x"),
                bridge_socket: socket,
                startup_timeout: Duration::from_secs(1),
            },
            bridge,
        );
        let e = l.ensure_running().await.unwrap_err().to_string();
        assert!(e.contains("starting"), "{e}");
    }
}
