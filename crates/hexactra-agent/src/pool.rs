//! Browser pool (#204): one launched browser per profile on a host.
//!
//! - Each profile has its own directory (`<profiles_dir>/<name>`), bridge
//!   socket and launcher, so profiles never share cookies or locks.
//! - At most `max_browsers` run at once. When a profile must start and the
//!   pool is full, the least recently used browser that is not executing an
//!   action is closed. If every running browser is busy, the request waits
//!   until one frees up or its deadline passes.
//! - Actions on one profile run in order; different profiles run in parallel.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Utc};
use hexactra_core::remote::{
    valid_profile_name, HostCommand, OperationResult, RemoteAction, DEFAULT_PROFILE,
    SHOW_PROFILE_DEFAULT_URL,
};
use tokio::sync::Mutex;
use tokio::time::Instant;
use uuid::Uuid;

use crate::browser_bridge::BrowserBridge;
use crate::launcher::{BrowserLauncher, LaunchConfig};
use crate::signin::SigninTracker;
use hexactra_core::remote::ProfileStatusReport;

/// Pool settings.
#[derive(Debug, Clone)]
pub struct PoolConfig {
    /// Directory holding one subdirectory per profile.
    pub profiles_dir: PathBuf,
    /// Directory for per-profile bridge sockets (0700).
    pub socket_dir: PathBuf,
    /// Most browsers running at once.
    pub max_browsers: usize,
    /// Settings shared by every profile's browser; `profile_dir` and
    /// `bridge_socket` are replaced per profile.
    pub launch: LaunchConfig,
    /// Agent files (E57.9, #1143): how long they are kept, the disk floor.
    pub files: crate::files::FilesConfig,
    /// The extension is current at a browser's start (#1255).
    pub extension_update: crate::extension_update::ExtensionUpdateConfig,
}

struct Entry {
    launcher: Arc<BrowserLauncher>,
    bridge: BrowserBridge,
    /// Held while an action runs on this profile.
    busy: Arc<Mutex<()>>,
    last_used: Instant,
}

/// A running browser that could be closed: last use, profile, launcher, busy lock.
type Slot = (Instant, String, Arc<BrowserLauncher>, Arc<Mutex<()>>);

/// The pool. Cheap to share behind an `Arc`.
pub struct BrowserPool {
    cfg: PoolConfig,
    entries: Mutex<HashMap<String, Entry>>,
    /// Serialises launch and eviction decisions.
    capacity: Mutex<()>,
    /// Serialises `desktop_*` actions: the node has one pointer and keyboard.
    desktop: Mutex<()>,
    /// Each profile's Google sign-in status (E48, #928).
    signin: Arc<SigninTracker>,
    /// Each profile's download and staging directories (E57.9, #1143).
    files: Arc<crate::files::NodeFiles>,
    /// The pulls in flight and the transfers a failed one can resume
    /// (E57.11, #1145).
    pulls: Arc<crate::download_pull::PullTracker>,
    /// The released extension version (#1255).
    released: crate::extension_update::ReleasedCache,
    /// Per profile, the released version a start already restarted the
    /// browser for (one restart per version, never a loop), and the one a
    /// start already waited for (later starts do not wait again).
    update_restarts: std::sync::Mutex<HashMap<String, String>>,
    update_waits: std::sync::Mutex<HashMap<String, String>>,
    /// Sign-ins typed and clicked with the node's own keyboard and mouse
    /// (E59.13, #1321).
    os_signin: crate::os_signin::OsSignIn,
    os_desk: crate::os_signin::XDesk,
}

/// The session's browser as the OS sign-in path asks it (E59.13): its
/// process, and `os_*` steps through the profile's bridge.
struct OsBridge<'a> {
    bridge: &'a BrowserBridge,
    session: Option<Uuid>,
    allowed_domains: &'a [String],
}

#[async_trait::async_trait]
impl crate::os_signin::OsBrowser for OsBridge<'_> {
    fn chrome_pid(&self) -> Option<u32> {
        hexactra_desktop_input::file_dialog::chrome_pid_of(
            self.bridge.peer_pid()?,
            std::process::id(),
        )
    }
    async fn step(&self, step: serde_json::Value, deadline: DateTime<Utc>) -> OperationResult {
        self.bridge
            .execute_raw(
                self.session,
                Uuid::new_v4(),
                &step,
                deadline,
                self.allowed_domains,
            )
            .await
    }
}

/// A profile's browser, as a `download_pull` asks it: each frame takes the
/// profile's `busy` lock for itself, and the lock is free while the file
/// is streamed.
struct PoolBrowser<'a> {
    pool: &'a BrowserPool,
    session: Uuid,
    profile: &'a str,
    allowed_domains: &'a [String],
}

#[async_trait::async_trait]
impl crate::download_pull::PullBrowser for PoolBrowser<'_> {
    async fn ask(
        &self,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        self.pool
            .execute_for(
                Some(self.session),
                self.profile,
                op_id,
                action,
                deadline,
                self.allowed_domains,
            )
            .await
    }
}

/// Desktop input reaches every window on the node, so a session confined to
/// allowed sites (#508) cannot use it: the browser enforces the sites, the
/// desktop could not.
pub const DESKTOP_REFUSED: &str =
    "this session is confined to allowed sites; desktop actions are not available in it";

fn failure(msg: impl Into<String>) -> OperationResult {
    OperationResult {
        navigation_blocked: Vec::new(),
        downloads_started: Vec::new(),
        ok: false,
        result: None,
        error: Some(msg.into()),
    }
}

impl BrowserPool {
    pub fn new(cfg: PoolConfig) -> Result<Arc<Self>> {
        if cfg.max_browsers == 0 {
            bail!("max_browsers must be at least 1");
        }
        std::fs::create_dir_all(&cfg.profiles_dir)
            .with_context(|| format!("creating {}", cfg.profiles_dir.display()))?;
        let files = Arc::new(crate::files::NodeFiles::per_profile(
            &cfg.profiles_dir,
            cfg.files.clone(),
        ));
        Ok(Arc::new(Self {
            files,
            cfg,
            entries: Mutex::new(HashMap::new()),
            capacity: Mutex::new(()),
            desktop: Mutex::new(()),
            os_signin: crate::os_signin::OsSignIn::new(),
            os_desk: crate::os_signin::XDesk::new(),
            signin: Arc::new(SigninTracker::new()),
            pulls: crate::download_pull::PullTracker::new(),
            released: Default::default(),
            update_restarts: Default::default(),
            update_waits: Default::default(),
        }))
    }

    fn profile_dir(&self, name: &str) -> PathBuf {
        self.cfg.profiles_dir.join(name)
    }

    /// Profiles on disk (plus `default`, which always exists logically).
    pub fn profiles(&self) -> Vec<String> {
        crate::signin::list_profiles(&self.cfg.profiles_dir)
    }

    /// The node's agent files: each profile's download root and staging
    /// directory, confinement, the janitor and the disk floor (E57.9).
    pub fn files(&self) -> &Arc<crate::files::NodeFiles> {
        &self.files
    }

    /// A session ended: delete its staging directory and its leftover
    /// downloads, on every profile (E57.9, #1143).
    pub async fn end_session_files(&self, session: Uuid) -> crate::files::Sweep {
        let files = self.files.clone();
        tokio::task::spawn_blocking(move || files.end_session(session))
            .await
            .unwrap_or_default()
    }

    /// The profiles' sign-in tracker.
    pub fn signin(&self) -> &Arc<SigninTracker> {
        &self.signin
    }

    /// A profile's browser has stopped: its live sign-in result no longer
    /// wins, and the offline check reads what Chrome wrote on exit.
    fn signin_after_close(&self, name: &str) {
        self.signin.browser_stopped(name);
        self.signin.refresh_offline(name, &self.profile_dir(name));
    }

    /// Run the sign-in checks that are due (E48): the offline check for a
    /// profile never checked or whose browser stopped since the last call
    /// (a crash or an idle close included), and a live check request to
    /// every running browser not asked within
    /// [`crate::signin::LIVE_CHECK_INTERVAL`]. Returns the status to report.
    pub async fn signin_tick(&self) -> ProfileStatusReport {
        let profiles = self.profiles();
        let running = self.running().await;
        let now = Instant::now();
        let work = self.signin.observe(&profiles, &running, now);
        for name in &work.offline {
            self.signin.refresh_offline(name, &self.profile_dir(name));
        }
        for name in &work.live {
            let bridge = self
                .entries
                .lock()
                .await
                .get(name)
                .map(|e| e.bridge.clone());
            if let Some(b) = bridge {
                if b.request_signin_check().await {
                    self.signin.asked(name, now);
                }
            }
        }
        self.signin.report(&profiles, &running)
    }

    /// Profiles whose browser is running.
    pub async fn running(&self) -> Vec<String> {
        let entries = self.entries.lock().await;
        let mut v = Vec::new();
        for (name, e) in entries.iter() {
            if e.launcher.is_running().await {
                v.push(name.clone());
            }
        }
        v.sort();
        v
    }

    /// True if any profile's extension is connected.
    pub async fn any_connected(&self) -> bool {
        self.entries
            .lock()
            .await
            .values()
            .any(|e| e.bridge.is_connected())
    }

    async fn entry(
        &self,
        name: &str,
    ) -> Result<(Arc<BrowserLauncher>, BrowserBridge, Arc<Mutex<()>>)> {
        let mut entries = self.entries.lock().await;
        if let Some(e) = entries.get(name) {
            return Ok((e.launcher.clone(), e.bridge.clone(), e.busy.clone()));
        }
        let socket = self.cfg.socket_dir.join(format!("bridge-{name}.sock"));
        let bridge = BrowserBridge::bind(&socket).await?;
        // The agent runs this Chrome and nobody else uses it (#1144): a
        // download no session owns is cancelled and erased there.
        bridge.set_download_policy(hexactra_core::downloads::DownloadPolicy::new(
            hexactra_core::downloads::BrowserMode::Unattended,
        ));
        {
            let tracker = self.signin.clone();
            let profile = name.to_string();
            bridge.on_signin(Arc::new(move |check| tracker.set_live(&profile, check)));
        }
        bridge.set_profile(name);
        let mut launch = self.cfg.launch.clone();
        launch.profile_dir = self.profile_dir(name);
        launch.bridge_socket = socket;
        // Lets people tell the windows apart in the viewer.
        launch
            .extra_args
            .push(format!("--window-name=Hexactra: {name}"));
        let launcher = BrowserLauncher::new(launch, bridge.clone());
        launcher.spawn_idle_watcher();
        let busy = Arc::new(Mutex::new(()));
        entries.insert(
            name.to_string(),
            Entry {
                launcher: launcher.clone(),
                bridge: bridge.clone(),
                busy: busy.clone(),
                last_used: Instant::now(),
            },
        );
        Ok((launcher, bridge, busy))
    }

    /// Make room for `name` and start its browser, closing the least
    /// recently used idle browser when the pool is full. A browser this call
    /// started runs the released extension before it returns, when Chrome
    /// can have it in time (#1255).
    async fn ensure_started(
        &self,
        name: &str,
        launcher: &Arc<BrowserLauncher>,
        deadline: Instant,
    ) -> Result<()> {
        let was_running = launcher.is_running().await;
        self.launch_or_reuse(name, launcher, deadline).await?;
        if !was_running {
            self.extension_current(name, launcher, deadline).await;
        }
        Ok(())
    }

    /// The extension version connected for a profile's running browser.
    pub async fn extension_version(&self, name: &str) -> Option<String> {
        self.entries
            .lock()
            .await
            .get(name)
            .and_then(|e| e.bridge.extension_version())
    }

    /// Right after the pool started `name`'s browser (#1255): when the
    /// extension that connected is older than the released one, have Chrome
    /// fetch the new one now and restart this browser once it is on disk.
    /// Waits at most the configured time and never past `deadline`; never
    /// fails the start (the run goes on with the extension it has).
    async fn extension_current(
        &self,
        name: &str,
        launcher: &Arc<BrowserLauncher>,
        deadline: Instant,
    ) {
        use crate::extension_update::{at_least, newest_on_disk};
        let Some(want) = self.released.get(&self.cfg.extension_update.source).await else {
            return;
        };
        let bridge = match self.entries.lock().await.get(name) {
            Some(e) => e.bridge.clone(),
            None => return,
        };
        let Some(have) = bridge.extension_version() else {
            return;
        };
        if at_least(&have, &want) {
            return;
        }
        let dir = self.profile_dir(name);
        let waited = self
            .update_waits
            .lock()
            .map(|m| m.get(name) == Some(&want))
            .unwrap_or(true);
        // Room to restart the browser and still run the action; a start
        // that already waited the full time for this version looks once.
        let wait = if waited {
            Duration::ZERO
        } else {
            self.cfg.extension_update.wait
        };
        let full = Instant::now() + wait;
        let end = full.min(
            deadline
                .checked_sub(Duration::from_secs(5))
                .unwrap_or(deadline),
        );
        tracing::info!(profile = %name, have = %have, want = %want, "the browser started with an older extension; updating it before the first action");
        bridge.request_update_check().await;
        loop {
            if let Some(v) = bridge.extension_version() {
                if bridge.is_connected() && at_least(&v, &want) {
                    tracing::info!(profile = %name, version = %v, "the extension updated itself");
                    return;
                }
            }
            let on_disk = newest_on_disk(&dir).filter(|v| at_least(v, &want));
            let tried = self
                .update_restarts
                .lock()
                .map(|m| m.get(name) == Some(&want))
                .unwrap_or(false);
            if let (Some(v), false) = (on_disk, tried) {
                if let Ok(mut m) = self.update_restarts.lock() {
                    m.insert(name.to_string(), want.clone());
                }
                tracing::info!(profile = %name, version = %v, "Chrome has the new extension on disk; restarting the browser to install it");
                launcher.shutdown().await;
                match launcher.ensure_running().await {
                    Ok(()) => {
                        tracing::info!(profile = %name, version = ?bridge.extension_version(), "browser restarted for the extension update")
                    }
                    Err(e) => {
                        tracing::warn!(profile = %name, error = %format!("{e:#}"), "the browser did not start again after the extension update")
                    }
                }
                return;
            }
            if Instant::now() >= end {
                if end == full && !waited {
                    if let Ok(mut m) = self.update_waits.lock() {
                        m.insert(name.to_string(), want.clone());
                    }
                }
                tracing::warn!(profile = %name, have = %have, want = %want, "the new extension did not arrive in time; this run uses the one it has");
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn launch_or_reuse(
        &self,
        name: &str,
        launcher: &Arc<BrowserLauncher>,
        deadline: Instant,
    ) -> Result<()> {
        loop {
            {
                let _cap = self.capacity.lock().await;
                if launcher.is_running().await {
                    drop(_cap);
                    return launcher.ensure_running().await;
                }
                // Running browsers other than this one, oldest first.
                let mut others: Vec<Slot> = Vec::new();
                for (n, e) in self.entries.lock().await.iter() {
                    if n != name && e.launcher.is_running().await {
                        others.push((e.last_used, n.clone(), e.launcher.clone(), e.busy.clone()));
                    }
                }
                if others.len() < self.cfg.max_browsers {
                    return launcher.ensure_running().await;
                }
                others.sort_by_key(|o| o.0);
                for (_, other, l, busy) in others {
                    // Only close a browser that is not executing an action.
                    if let Ok(_guard) = busy.try_lock() {
                        tracing::info!(closing = %other, starting = %name, "browser pool full; closing the least recently used browser");
                        l.shutdown().await;
                        self.signin_after_close(&other);
                        self.os_signin.browser_closed(&other);
                        return launcher.ensure_running().await;
                    }
                }
            }
            if Instant::now() >= deadline {
                bail!(
                    "all {} browser slot(s) are busy with other profiles; try again or raise --max-browsers",
                    self.cfg.max_browsers
                );
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Run one action on a profile's browser.
    pub async fn execute(
        &self,
        profile: &str,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        self.execute_in(profile, op_id, action, deadline, &[]).await
    }

    /// [`Self::execute`] in a session confined to `allowed_domains` (#508).
    pub async fn execute_in(
        &self,
        profile: &str,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        self.execute_for(None, profile, op_id, action, deadline, allowed_domains)
            .await
    }

    /// [`Self::execute_in`] for an action of session `session_id` (#1142).
    pub async fn execute_for(
        &self,
        session_id: Option<Uuid>,
        profile: &str,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        if !valid_profile_name(profile) {
            return failure(format!("invalid profile name {profile:?}"));
        }
        // The node's OS desktop (#366): the agent drives it itself.
        if action.is_desktop() {
            if !allowed_domains.is_empty() {
                return failure(DESKTOP_REFUSED);
            }
            let _desktop = self.desktop.lock().await; // one desktop, one hand
            let left = (deadline - Utc::now())
                .to_std()
                .unwrap_or(Duration::ZERO)
                .max(Duration::from_secs(1));
            return hexactra_desktop_input::xdotool::execute(action, left).await;
        }
        // The live view's picture (#1300) runs beside the profile's actions,
        // never in their order: it must not wait for a long action, nor hold
        // up the next one. It never starts a browser either.
        if action.is_live_frame() {
            let running = self
                .entries
                .lock()
                .await
                .get(profile)
                .map(|e| (e.launcher.clone(), e.bridge.clone()));
            let Some((launcher, bridge)) = running else {
                return failure(format!(
                    "browser unavailable for profile {profile}: not running"
                ));
            };
            if !launcher.is_running().await {
                return failure(format!(
                    "browser unavailable for profile {profile}: not running"
                ));
            }
            return bridge
                .execute_for(session_id, op_id, action, deadline, allowed_domains)
                .await;
        }
        let (launcher, bridge, busy) = match self.entry(profile).await {
            Ok(e) => e,
            Err(e) => return failure(format!("profile {profile}: {e:#}")),
        };
        let _busy = busy.lock().await; // per-profile ordering
                                       // Expired while an earlier action held the browser: the control plane
                                       // has already given up on it, so running it now would act late and
                                       // unseen (a stale click after the agent moved on) (#382).
        if Utc::now() >= deadline {
            return failure(
                "expired while an earlier action on this browser was still running; it did not run",
            );
        }
        let left = (deadline - Utc::now()).to_std().unwrap_or(Duration::ZERO);
        if let Err(e) = self
            .ensure_started(profile, &launcher, Instant::now() + left)
            .await
        {
            return failure(format!("browser unavailable for profile {profile}: {e:#}"));
        }
        let r = self
            .execute_on_bridge(
                &bridge,
                session_id,
                profile,
                op_id,
                action,
                deadline,
                allowed_domains,
            )
            .await;
        launcher.touch().await;
        if let Some(e) = self.entries.lock().await.get_mut(profile) {
            e.last_used = Instant::now();
        }
        r
    }

    /// One action on a running browser: a secret, and the sign-in after it,
    /// with the node's own keyboard and mouse when the node can (E59.13,
    /// #1321), otherwise (and for everything else) by the extension.
    #[allow(clippy::too_many_arguments)]
    async fn execute_on_bridge(
        &self,
        bridge: &BrowserBridge,
        session_id: Option<Uuid>,
        profile: &str,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        use crate::os_signin::Outcome;
        if self.os_signin.claims(profile, action) {
            let os = OsBridge {
                bridge,
                session: session_id,
                allowed_domains,
            };
            let outcome = {
                let _desktop = self.desktop.lock().await; // one desktop, one hand
                self.os_signin
                    .run(profile, &os, &self.os_desk, action, deadline)
                    .await
            };
            match outcome {
                Outcome::Done(r) => return r,
                Outcome::Fallback(why) => {
                    tracing::info!(kind = action.kind(), why = %why, "node keyboard and mouse not used; the extension acts");
                    let r = bridge
                        .execute_for(session_id, op_id, action, deadline, allowed_domains)
                        .await;
                    return crate::os_signin::annotate_fallback(r, &why);
                }
                Outcome::NotMine => {}
            }
        }
        bridge
            .execute_for(session_id, op_id, action, deadline, allowed_domains)
            .await
    }

    /// Run an `upload_file` action (E57.15, #1149) on a profile's browser.
    ///
    /// The files are fetched and checked first, **without** the profile's
    /// `busy` lock: a large fetch must not hold up the browser. The lock is
    /// taken only to set the staged files on the page. A failed upload
    /// leaves nothing on the node; files the page took stay until the
    /// session ends ([`Self::end_session_files`]).
    ///
    /// Unlike a model's `desktop_*` action, the native file dialog step is
    /// allowed in a session confined to allowed sites: the agent types only
    /// a path it built, into a dialog it checked is this profile's Chrome's
    /// (`docs/decisions/agent-files.md`, section 8).
    pub async fn upload_file(
        &self,
        ctx: &crate::upload::UploadCtx,
        session_id: Uuid,
        profile: &str,
        op_id: Uuid,
        action: &RemoteAction,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        if !valid_profile_name(profile) {
            return failure(format!("invalid profile name {profile:?}"));
        }
        let Some((target, refs, tab_id)) = crate::upload::parts(action) else {
            return failure("not an upload_file action");
        };
        let staged =
            match crate::upload::stage(ctx, &self.files, profile, session_id, refs, deadline).await
            {
                Ok(s) => s,
                Err(e) => {
                    tracing::info!(code = e.code, "upload refused before the browser");
                    return e.into();
                }
            };
        let (launcher, bridge, busy) = match self.entry(profile).await {
            Ok(e) => e,
            Err(e) => return failure(format!("profile {profile}: {e:#}")),
        };
        let _busy = busy.lock().await; // per-profile ordering
        if Utc::now() >= deadline {
            return failure(
                "expired while an earlier action on this browser was still running; it did not run",
            );
        }
        let left = (deadline - Utc::now()).to_std().unwrap_or(Duration::ZERO);
        if let Err(e) = self
            .ensure_started(profile, &launcher, Instant::now() + left)
            .await
        {
            return failure(format!("browser unavailable for profile {profile}: {e:#}"));
        }
        let req = crate::upload::UploadRequest {
            session: session_id,
            op_id,
            target,
            tab_id,
            deadline,
            allowed_domains,
        };
        let r =
            crate::upload::set_on_page(&bridge, &self.desktop, ctx.dialogs.as_ref(), &req, &staged)
                .await;
        launcher.touch().await;
        if let Some(e) = self.entries.lock().await.get_mut(profile) {
            e.last_used = Instant::now();
        }
        // Kept until the session ends when the page took the files (it
        // reads them when its site sends them); deleted now when it did not.
        crate::upload::finish(staged, &r);
        r
    }

    /// The pulls in flight and their open transfers (E57.11, #1145).
    pub fn pulls(&self) -> &Arc<crate::download_pull::PullTracker> {
        &self.pulls
    }

    /// Run a `download_pull` action (E57.11, #1145): stream one of the
    /// session's finished downloads to the transfer store, then delete it
    /// from the node.
    ///
    /// The profile's `busy` lock is held only while the extension is asked
    /// about the download and, at the end, told to forget it. It is **not**
    /// held while the file is streamed: a 500 MiB pull does not hold up the
    /// session's other actions, nor another session on the profile.
    #[allow(clippy::too_many_arguments)]
    pub async fn download_pull(
        &self,
        ctx: &crate::download_pull::PullCtx,
        session_id: Uuid,
        profile: &str,
        op_id: Uuid,
        download_id: u64,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        if !valid_profile_name(profile) {
            return failure(format!("invalid profile name {profile:?}"));
        }
        let browser = PoolBrowser {
            pool: self,
            session: session_id,
            profile,
            allowed_domains,
        };
        let req = crate::download_pull::PullRequest {
            profile,
            session: session_id,
            op_id,
            download_id,
            deadline,
        };
        crate::download_pull::run(ctx, &browser, &self.files, &req).await
    }

    /// Run a `save_dialog_accept` action (E57.14, #1148): accept the native
    /// Save dialog of the profile's Chrome. A browser is never started for
    /// it: with none running there is no dialog.
    ///
    /// Unlike a model's `desktop_*` action, this is allowed in a session
    /// confined to allowed sites: the agent acts only on a dialog it
    /// checked is this profile's Chrome's, and types only a path it built
    /// (`docs/decisions/agent-files.md`, section 8).
    pub async fn save_dialog_accept(
        &self,
        ctx: &crate::download_pull::PullCtx,
        session_id: Uuid,
        profile: &str,
        deadline: DateTime<Utc>,
        allowed_domains: &[String],
    ) -> OperationResult {
        if !valid_profile_name(profile) {
            return failure(format!("invalid profile name {profile:?}"));
        }
        let (launcher, bridge, busy) = match self.entry(profile).await {
            Ok(e) => e,
            Err(e) => return failure(format!("profile {profile}: {e:#}")),
        };
        let _busy = busy.lock().await; // per-profile ordering
        if Utc::now() >= deadline {
            return failure(
                "expired while an earlier action on this browser was still running; it did not run",
            );
        }
        let browser = crate::save_dialog::BridgeSaveBrowser {
            bridge: &bridge,
            allowed_domains,
        };
        let req = crate::save_dialog::AcceptRequest {
            profile,
            session: session_id,
            deadline,
        };
        let r = crate::save_dialog::accept(
            ctx,
            &crate::save_dialog::XdotoolSaveDialogs,
            &browser,
            &self.desktop,
            &self.files,
            &req,
        )
        .await;
        launcher.touch().await;
        r
    }

    /// Run a `save_pull` action (E57.14, #1148): stream a file a page saved
    /// through its Save dialog to the transfer store, then delete it. No
    /// browser lock is held.
    pub async fn save_pull(
        &self,
        ctx: &crate::download_pull::PullCtx,
        session_id: Uuid,
        profile: &str,
        save_id: Uuid,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        if !valid_profile_name(profile) {
            return failure(format!("invalid profile name {profile:?}"));
        }
        let req = crate::save_dialog::SavePullRequest {
            profile,
            session: session_id,
            save_id,
            deadline,
        };
        crate::save_dialog::pull(ctx, &self.files, &req).await
    }

    /// A session on `profile` ended (#1142): tell its browser, if one is
    /// running, to forget the session's tabs. Never starts a browser, and
    /// does not wait for an action in flight. Returns whether it was told.
    pub async fn session_closed(&self, profile: &str, session_id: Uuid) -> bool {
        let bridge = self
            .entries
            .lock()
            .await
            .get(profile)
            .map(|e| e.bridge.clone());
        match bridge {
            Some(b) => b.session_closed(session_id).await,
            None => false,
        }
    }

    /// Start a profile's browser now (e.g. at startup).
    pub async fn start(&self, profile: &str, timeout: Duration) -> Result<()> {
        if !valid_profile_name(profile) {
            bail!("invalid profile name {profile:?}");
        }
        let (launcher, _bridge, busy) = self.entry(profile).await?;
        let _busy = busy.lock().await;
        self.ensure_started(profile, &launcher, Instant::now() + timeout)
            .await
    }

    /// Run a host command (#213). `drain` is handled by the control plane.
    pub async fn run_command(
        &self,
        command: &HostCommand,
        deadline: DateTime<Utc>,
    ) -> OperationResult {
        if let Err(e) = command.validate() {
            return failure(e.0);
        }
        let left = (deadline - Utc::now()).to_std().unwrap_or(Duration::ZERO);
        let r = match command {
            HostCommand::CreateProfile { profile } => self.create_profile(profile),
            HostCommand::DeleteProfile { profile } => self.delete_profile(profile, left).await,
            HostCommand::RestartBrowser { profile } => self.restart_browser(profile, left).await,
            HostCommand::CloseBrowser { profile } => self.close_browser(profile, left).await,
            HostCommand::ShowProfile { profile, url } => {
                self.show_profile(profile, url.as_deref(), deadline).await
            }
            HostCommand::Drain { .. } => Ok(serde_json::json!({})),
            HostCommand::OpenDesktop { .. } => Err(anyhow::anyhow!(
                "the agent opens desktops, not the browser pool"
            )),
        };
        match r {
            Ok(v) => OperationResult {
                navigation_blocked: Vec::new(),
                downloads_started: Vec::new(),
                ok: true,
                result: Some(v),
                error: None,
            },
            Err(e) => failure(format!("{}: {e:#}", command.kind())),
        }
    }

    fn exists(&self, name: &str) -> bool {
        name == DEFAULT_PROFILE || self.profile_dir(name).is_dir()
    }

    /// Create an empty profile directory.
    pub fn create_profile(&self, name: &str) -> Result<serde_json::Value> {
        let dir = self.profile_dir(name);
        let created = !dir.exists();
        std::fs::create_dir_all(&dir).with_context(|| format!("creating {}", dir.display()))?;
        self.signin.refresh_offline(name, &dir);
        Ok(serde_json::json!({ "profile": name, "created": created }))
    }

    /// Close a profile's browser, waiting (up to `wait`) for a running action.
    pub async fn close_browser(&self, name: &str, wait: Duration) -> Result<serde_json::Value> {
        if !self.exists(name) {
            bail!("profile {name:?} not found on this host");
        }
        let entry = self
            .entries
            .lock()
            .await
            .get(name)
            .map(|e| (e.launcher.clone(), e.busy.clone()));
        let Some((launcher, busy)) = entry else {
            return Ok(serde_json::json!({ "profile": name, "closed": false }));
        };
        let _busy = tokio::time::timeout(wait, busy.lock())
            .await
            .map_err(|_| anyhow::anyhow!("the browser is busy with an action; try again"))?;
        let was_running = launcher.is_running().await;
        launcher.shutdown().await;
        self.signin_after_close(name);
        // A sign-in sequence named a tab of this browser (#1462).
        self.os_signin.browser_closed(name);
        Ok(serde_json::json!({ "profile": name, "closed": was_running }))
    }

    /// Start a profile's browser and open `url` (default: the Google
    /// sign-in) in a new tab, for a person on the remote desktop.
    pub async fn show_profile(
        &self,
        name: &str,
        url: Option<&str>,
        deadline: DateTime<Utc>,
    ) -> Result<serde_json::Value> {
        if !self.exists(name) {
            bail!("profile {name:?} not found on this host");
        }
        let url = url.unwrap_or(SHOW_PROFILE_DEFAULT_URL).to_string();
        let action = RemoteAction::NewTab {
            url: Some(url.clone()),
        };
        let r = self.execute(name, Uuid::new_v4(), &action, deadline).await;
        if !r.ok {
            bail!(
                "{}",
                r.error.unwrap_or_else(|| "could not open the page".into())
            );
        }
        Ok(serde_json::json!({ "profile": name, "url": url, "running": true }))
    }

    /// Close a profile's browser and start it again.
    pub async fn restart_browser(&self, name: &str, wait: Duration) -> Result<serde_json::Value> {
        let start = Instant::now();
        self.close_browser(name, wait).await?;
        let left = wait
            .saturating_sub(start.elapsed())
            .max(Duration::from_secs(5));
        self.start(name, left).await?;
        // The extension that runs now (#1255): the run's fresh start notes it.
        Ok(match self.extension_version(name).await {
            Some(v) => serde_json::json!({ "profile": name, "running": true, "extension": v }),
            None => serde_json::json!({ "profile": name, "running": true }),
        })
    }

    /// Close a profile's browser and delete its directory.
    pub async fn delete_profile(&self, name: &str, wait: Duration) -> Result<serde_json::Value> {
        if name == DEFAULT_PROFILE {
            bail!("the default profile cannot be deleted");
        }
        if !self.exists(name) {
            bail!("profile {name:?} not found on this host");
        }
        self.close_browser(name, wait).await?;
        self.entries.lock().await.remove(name);
        self.signin.remove(name);
        let dir = self.profile_dir(name);
        std::fs::remove_dir_all(&dir).with_context(|| format!("removing {}", dir.display()))?;
        let _ = std::fs::remove_file(self.cfg.socket_dir.join(format!("bridge-{name}.sock")));
        Ok(serde_json::json!({ "profile": name, "deleted": true }))
    }

    /// Close every browser (in parallel).
    pub async fn shutdown(&self) {
        let launchers: Vec<_> = self
            .entries
            .lock()
            .await
            .values()
            .map(|e| e.launcher.clone())
            .collect();
        let tasks: Vec<_> = launchers
            .into_iter()
            .map(|l| tokio::spawn(async move { l.shutdown().await }))
            .collect();
        for t in tasks {
            let _ = t.await;
        }
    }

    /// Profile directory root (for logs and status).
    pub fn profiles_dir(&self) -> &Path {
        &self.cfg.profiles_dir
    }
}

/// Move a pre-profiles single profile directory to `<profiles_dir>/default`.
pub fn migrate_single_profile(
    old: Option<&std::path::Path>,
    profiles_dir: &std::path::Path,
) -> Result<()> {
    let Some(old) = old else { return Ok(()) };
    let target = profiles_dir.join(DEFAULT_PROFILE);
    if old == target || !old.is_dir() || target.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(profiles_dir)?;
    std::fs::rename(old, &target).with_context(|| {
        format!(
            "moving profile {} to {} (move it yourself, or pass --profiles-dir)",
            old.display(),
            target.display()
        )
    })?;
    tracing::info!(from = %old.display(), to = %target.display(), "moved the single profile to the default profile");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launcher::tests_support::fake_browser;

    fn pool(dir: &Path, max: usize) -> Arc<BrowserPool> {
        BrowserPool::new(PoolConfig {
            profiles_dir: dir.join("profiles"),
            socket_dir: dir.join("run"),
            max_browsers: max,
            files: Default::default(),
            extension_update: Default::default(),
            launch: LaunchConfig {
                browser: fake_browser(dir),
                profile_dir: PathBuf::new(),
                extension_dir: None,
                extra_args: vec![],
                idle_shutdown: None,
                native_host: PathBuf::from("/usr/local/bin/hexactra-native-host"),
                bridge_socket: PathBuf::new(),
                startup_timeout: Duration::from_secs(10),
            },
        })
        .unwrap()
    }

    async fn act(p: &BrowserPool, profile: &str) -> serde_json::Value {
        let r = p
            .execute(
                profile,
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::seconds(10),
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

    /// E57.15: an upload fetches its files without the profile's `busy`
    /// lock, so the browser keeps answering other actions meanwhile.
    #[tokio::test]
    async fn an_upload_fetching_its_files_does_not_hold_the_browser() {
        if !python_available() {
            return;
        }
        // A control plane that accepts the request for the transfer and
        // never answers: the fetch hangs.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (asked_tx, asked_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut held = Vec::new();
            let mut asked = Some(asked_tx);
            while let Ok((s, _)) = listener.accept().await {
                held.push(s);
                if let Some(tx) = asked.take() {
                    let _ = tx.send(());
                }
            }
        });
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 1);
        let ctx = crate::upload::UploadCtx::new(
            hexactra_client::HostClient::new(&url, "t").unwrap(),
            Uuid::new_v4(),
        );
        let session = Uuid::new_v4();
        let upload = {
            let p = p.clone();
            tokio::spawn(async move {
                let action = RemoteAction::UploadFile {
                    target: hexactra_core::remote::UploadTarget::Selector {
                        selector: "#f".into(),
                    },
                    files: vec![hexactra_core::remote::UploadFileRef {
                        transfer_id: Uuid::new_v4(),
                        name: "a.txt".into(),
                        size: 1,
                        sha256: "0".repeat(64),
                    }],
                    tab_id: None,
                };
                p.upload_file(
                    &ctx,
                    session,
                    "default",
                    Uuid::new_v4(),
                    &action,
                    Utc::now() + chrono::Duration::seconds(60),
                    &[],
                )
                .await
            })
        };
        asked_rx.await.unwrap();
        // The upload is fetching. Another action on the same profile runs now.
        let started = Instant::now();
        act(&p, "default").await;
        assert!(started.elapsed() < Duration::from_secs(9));
        assert!(!upload.is_finished(), "the fetch should still be waiting");
        upload.abort();
        let _ = upload.await;
        // Nothing was staged, and nothing is left.
        let staging = p
            .files()
            .roots("default")
            .unwrap()
            .staging_root()
            .to_path_buf();
        assert_eq!(staging, dir.path().join("hexactra-staging/default"));
        let left = std::fs::read_dir(staging.join(session.to_string()))
            .map(|d| d.count())
            .unwrap_or(0);
        assert_eq!(left, 0);
        p.shutdown().await;
    }

    /// A transfer store whose line stalls: parts wait until the test lets
    /// them through.
    struct SlowFabric {
        id: Uuid,
        sent: std::sync::Mutex<Vec<u32>>,
        line: tokio::sync::Semaphore,
    }

    impl SlowFabric {
        fn view(
            &self,
            session: Uuid,
            size: u64,
            state: hexactra_core::transfer::TransferState,
        ) -> hexactra_core::transfer::TransferView {
            hexactra_core::transfer::TransferView {
                transfer_id: self.id,
                session_id: session,
                direction: hexactra_core::transfer::TransferDirection::Up,
                state,
                size,
                received: 0,
                part_size: hexactra_core::transfer::TRANSFER_PART_SIZE,
                parts: 1,
                received_parts: Vec::new(),
                sha256: None,
                abort_reason: None,
                created_at: Utc::now(),
                expires_at: Utc::now(),
            }
        }
    }

    #[async_trait::async_trait]
    impl crate::download_pull::PullFabric for SlowFabric {
        async fn create(
            &self,
            session: Uuid,
            size: u64,
        ) -> Result<hexactra_core::transfer::TransferView, hexactra_client::ClientError> {
            Ok(self.view(session, size, hexactra_core::transfer::TransferState::Open))
        }
        async fn state(
            &self,
            _transfer: Uuid,
        ) -> Result<hexactra_core::transfer::TransferView, hexactra_client::ClientError> {
            Err(hexactra_client::ClientError::Decode("not asked".into()))
        }
        async fn put_part(
            &self,
            _transfer: Uuid,
            n: u32,
            _bytes: bytes::Bytes,
        ) -> Result<(), hexactra_client::ClientError> {
            self.sent.lock().unwrap().push(n);
            self.line.acquire().await.unwrap().forget();
            Ok(())
        }
        async fn complete(
            &self,
            _transfer: Uuid,
            _sha256: String,
        ) -> Result<hexactra_core::transfer::TransferView, hexactra_client::ClientError> {
            Ok(self.view(
                Uuid::nil(),
                0,
                hexactra_core::transfer::TransferState::Complete,
            ))
        }
        async fn abort(&self, _transfer: Uuid) -> Result<(), hexactra_client::ClientError> {
            Ok(())
        }
    }

    /// E57.11: a pull streams its file without the profile's `busy` lock.
    /// While its transfer is stalled, another action of the same session
    /// and an action of another session on the same profile complete; the
    /// lock is taken only to ask about the download and to release it.
    #[tokio::test]
    async fn a_slow_pull_does_not_hold_the_profiles_browser() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 1);
        let (session, other) = (Uuid::new_v4(), Uuid::new_v4());
        // Start the browser, then put a finished download where Chrome
        // routes one and have the stand-in extension report it.
        act(&p, "default").await;
        let roots = p.files().roots("default").unwrap();
        let file = roots.download_dir(session, 7).join("report.csv");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"id,amount\n1,20.00\n").unwrap();
        let profile_dir = dir.path().join("profiles/default");
        std::fs::write(
            profile_dir.join("fake-answers.json"),
            serde_json::json!({
                "downloads_poll": { "downloads": [{
                    "download_id": 7, "state": "complete", "rule": "request_tab",
                    "name": "report.csv", "bytes_received": 18, "total_bytes": 18, "path": file,
                }], "cursor": 1, "unattributed_total": 0 },
                "download_release": { "download_id": 7, "released": true, "file_removed": false },
            })
            .to_string(),
        )
        .unwrap();
        let fabric = Arc::new(SlowFabric {
            id: Uuid::new_v4(),
            sent: Default::default(),
            line: tokio::sync::Semaphore::new(0),
        });
        let ctx = crate::download_pull::PullCtx {
            fabric: fabric.clone(),
            tracker: p.pulls().clone(),
            max_file_bytes: 1 << 20,
        };
        let pulling = {
            let p = p.clone();
            tokio::spawn(async move {
                p.download_pull(
                    &ctx,
                    session,
                    "default",
                    Uuid::new_v4(),
                    7,
                    Utc::now() + chrono::Duration::seconds(60),
                    &[],
                )
                .await
            })
        };
        // The pull has asked the extension and its part is on the line.
        for _ in 0..1000 {
            if !fabric.sent.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        if pulling.is_finished() {
            panic!("the pull ended early: {:?}", pulling.await.unwrap());
        }
        assert_eq!(*fabric.sent.lock().unwrap(), [0]);
        // Meanwhile the same session and another session act on the profile.
        for s in [session, other] {
            let r = tokio::time::timeout(
                Duration::from_secs(5),
                p.execute_for(
                    Some(s),
                    "default",
                    Uuid::new_v4(),
                    &RemoteAction::Tabs,
                    Utc::now() + chrono::Duration::seconds(5),
                    &[],
                ),
            )
            .await
            .expect("an action waited for the pull");
            assert!(r.ok, "{:?}", r.error);
        }
        assert!(!pulling.is_finished());
        // Nothing is deleted or released before the transfer is complete.
        assert!(file.exists());
        let asked = || std::fs::read_to_string(profile_dir.join("fake-asked")).unwrap();
        assert_eq!(asked(), "downloads_poll\n");
        // The line recovers: the pull completes, deletes and releases.
        fabric.line.add_permits(1);
        let r = pulling.await.unwrap();
        assert!(r.ok, "{:?}", r.error);
        let got = r.result.unwrap();
        assert_eq!(got["transfer_id"], serde_json::json!(fabric.id));
        assert_eq!(got["size"], 18);
        assert!(!file.exists());
        assert!(!roots.download_dir(session, 7).exists());
        assert_eq!(asked(), "downloads_poll\ndownload_release\n");
        p.shutdown().await;
    }

    fn update_pool(dir: &Path, released: &str, wait: Duration) -> Arc<BrowserPool> {
        let mut cfg = pool(dir, 2).cfg.clone();
        cfg.extension_update = crate::extension_update::ExtensionUpdateConfig {
            source: crate::extension_update::ReleasedSource::Fixed(released.into()),
            wait,
        };
        BrowserPool::new(cfg).unwrap()
    }

    fn installed(dir: &Path, profile: &str, version: &str) {
        let ext = dir
            .join("profiles")
            .join(profile)
            .join("Default/Extensions")
            .join(hexactra_core::bridge::EXTENSION_ID)
            .join(format!("{version}_0"));
        std::fs::create_dir_all(ext).unwrap();
    }

    /// #1255: after `hexactra agent update` with no browser running, the
    /// next run's browser starts with the old extension; the pool has
    /// Chrome fetch the new one and restarts the browser before the run's
    /// first action, without `--force`.
    #[tokio::test]
    async fn a_start_after_an_update_runs_the_new_extension() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        installed(dir.path(), "default", "0.2.0.201");
        std::fs::write(dir.path().join("profiles/default/fake-update"), "0.2.0.210").unwrap();
        let p = update_pool(dir.path(), "0.2.0.210", Duration::from_secs(20));
        // The fresh start of a run: `restart_browser` with no browser running.
        let r = p
            .restart_browser("default", Duration::from_secs(60))
            .await
            .unwrap();
        assert_eq!(r["extension"], "0.2.0.210", "{r}");
        let asked =
            std::fs::read_to_string(dir.path().join("profiles/default/fake-asked")).unwrap();
        assert_eq!(asked, "check_update\n");
        // The run's first action: same browser, the new extension.
        let a = act(&p, "default").await;
        assert_eq!(
            a["launches"], 2,
            "started, then restarted once to install it"
        );
        assert_eq!(
            p.extension_version("default").await.as_deref(),
            Some("0.2.0.210")
        );
        p.shutdown().await;
    }

    /// A current extension starts once; an update that does not arrive in
    /// time leaves the run with the extension it has, and the next start
    /// does not wait again.
    #[tokio::test]
    async fn a_current_or_late_extension_does_not_hold_the_start() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        installed(dir.path(), "current", "0.2.0.210");
        installed(dir.path(), "late", "0.2.0.201");
        let p = update_pool(dir.path(), "0.2.0.210", Duration::from_secs(2));

        assert_eq!(act(&p, "current").await["launches"], 1);
        assert!(!dir.path().join("profiles/current/fake-asked").exists());

        let started = std::time::Instant::now();
        assert_eq!(act(&p, "late").await["launches"], 1);
        assert!(started.elapsed() >= Duration::from_secs(2));
        assert_eq!(
            p.extension_version("late").await.as_deref(),
            Some("0.2.0.201")
        );
        p.close_browser("late", Duration::from_secs(5))
            .await
            .unwrap();
        let again = std::time::Instant::now();
        assert_eq!(act(&p, "late").await["launches"], 2);
        assert!(
            again.elapsed() < Duration::from_secs(2),
            "waited once per version"
        );

        // Chrome got it meanwhile (on disk): the next start installs it.
        installed(dir.path(), "late", "0.2.0.210");
        p.close_browser("late", Duration::from_secs(5))
            .await
            .unwrap();
        act(&p, "late").await;
        assert_eq!(
            p.extension_version("late").await.as_deref(),
            Some("0.2.0.210")
        );
        p.shutdown().await;
    }

    #[tokio::test]
    async fn profiles_are_isolated_and_capacity_one_switches_browsers() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 1);
        assert_eq!(p.profiles(), vec!["default"]);

        let a = act(&p, "travel").await;
        assert!(a["profile"].as_str().unwrap().ends_with("profiles/travel"));
        assert_eq!(p.running().await, vec!["travel"]);

        // Switching profile closes the other browser at capacity 1.
        let b = act(&p, "work").await;
        assert!(b["profile"].as_str().unwrap().ends_with("profiles/work"));
        assert_eq!(p.running().await, vec!["work"]);
        assert_eq!(p.profiles(), vec!["default", "travel", "work"]);

        // Back to travel: relaunched with its own profile directory.
        let again = act(&p, "travel").await;
        assert_eq!(again["launches"], 2);
        p.shutdown().await;
    }

    #[tokio::test]
    async fn an_action_that_expired_behind_another_does_not_run() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 1);
        act(&p, "travel").await;
        // An earlier action holds the browser past the next one's deadline.
        let (_, _, busy) = p.entry("travel").await.unwrap();
        let held = busy.lock().await;
        let p2 = p.clone();
        let late = tokio::spawn(async move {
            p2.execute(
                "travel",
                Uuid::new_v4(),
                &RemoteAction::Tabs,
                Utc::now() + chrono::Duration::milliseconds(100),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(held);
        let r = late.await.unwrap();
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("did not run"));
        // The browser is still usable.
        act(&p, "travel").await;
        p.shutdown().await;
    }

    #[tokio::test]
    async fn each_profile_downloads_into_its_own_directory() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 2);
        act(&p, "travel").await;
        act(&p, "work").await;
        let download_dir = |name: &str| {
            let prefs: serde_json::Value = serde_json::from_slice(
                &std::fs::read(
                    dir.path()
                        .join(format!("profiles/{name}/Default/Preferences")),
                )
                .unwrap(),
            )
            .unwrap();
            prefs["download"]["default_directory"]
                .as_str()
                .unwrap()
                .to_string()
        };
        let (travel, work) = (download_dir("travel"), download_dir("work"));
        assert_ne!(travel, work);
        assert!(travel.ends_with("profiles/travel/hexactra-files/downloads"));
        assert!(work.ends_with("profiles/work/hexactra-files/downloads"));
        assert_eq!(
            Path::new(&travel),
            p.files().roots("travel").unwrap().chrome_download_dir()
        );

        // Ending a session removes what it staged and what it left, on
        // whichever profile, and nothing of another session.
        let (s1, s2, u) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let roots = p.files().roots("work").unwrap();
        roots.create_staged(s1, u, "a.pdf").unwrap();
        roots.create_staged(s2, u, "b.pdf").unwrap();
        std::fs::create_dir_all(roots.download_dir(s1, 4)).unwrap();
        std::fs::write(roots.download_dir(s1, 4).join("left.csv"), b"x").unwrap();
        let swept = p.end_session_files(s1).await;
        assert_eq!((swept.dirs_removed, swept.files_removed), (2, 2));
        assert!(!roots.session_staging(s1).exists());
        assert!(!roots.session_downloads(s1).exists());
        assert!(roots.upload_dir(s2, u).join("b.pdf").exists());

        // Deleting a profile takes its files with it.
        p.delete_profile("work", Duration::from_secs(10))
            .await
            .unwrap();
        assert!(!dir.path().join("profiles/work").exists());
        p.shutdown().await;
    }

    #[tokio::test]
    async fn capacity_two_runs_profiles_side_by_side() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 2);
        act(&p, "travel").await;
        act(&p, "work").await;
        assert_eq!(p.running().await, vec!["travel", "work"]);
        assert!(p.any_connected().await);
        p.shutdown().await;
    }

    #[test]
    fn single_profile_directory_becomes_default() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("profile");
        std::fs::create_dir_all(old.join("Default")).unwrap();
        std::fs::write(old.join("Default/Cookies"), b"x").unwrap();
        let profiles = dir.path().join("profiles");
        migrate_single_profile(Some(&old), &profiles).unwrap();
        assert!(profiles.join("default/Default/Cookies").exists());
        assert!(!old.exists());
        // Idempotent, and never overwrites an existing default profile.
        std::fs::create_dir_all(&old).unwrap();
        migrate_single_profile(Some(&old), &profiles).unwrap();
        assert!(old.exists());
        assert!(profiles.join("default/Default/Cookies").exists());
        migrate_single_profile(None, &profiles).unwrap();
    }

    #[tokio::test]
    async fn host_commands_manage_profiles_and_browsers() {
        if !python_available() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 2);
        let deadline = || Utc::now() + chrono::Duration::seconds(15);
        let run = |c: HostCommand| {
            let p = p.clone();
            async move { p.run_command(&c, deadline()).await }
        };
        let r = run(HostCommand::CreateProfile {
            profile: "travel".into(),
        })
        .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.result.unwrap()["created"], true);
        assert_eq!(p.profiles(), vec!["default", "travel"]);

        // Restart starts the browser (a second launch after an action).
        act(&p, "travel").await;
        let r = run(HostCommand::RestartBrowser {
            profile: "travel".into(),
        })
        .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(p.running().await, vec!["travel"]);
        assert_eq!(act(&p, "travel").await["launches"], 2);

        // ShowProfile starts the browser and opens the sign-in page for a person.
        let r = run(HostCommand::ShowProfile {
            profile: "travel".into(),
            url: None,
        })
        .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(
            r.result.unwrap()["url"],
            hexactra_core::remote::SHOW_PROFILE_DEFAULT_URL
        );
        assert_eq!(p.running().await, vec!["travel"]);
        let bad = run(HostCommand::ShowProfile {
            profile: "travel".into(),
            url: Some("javascript:alert(1)".into()),
        })
        .await;
        assert!(!bad.ok);

        // Chrome writes a fresh profile's Preferences (signed out) while it
        // runs; closing the browser re-runs the offline sign-in check.
        use hexactra_core::remote::SigninState;
        assert_eq!(
            p.signin().status("travel", false).signin,
            SigninState::Unknown
        );
        std::fs::create_dir_all(dir.path().join("profiles/travel/Default")).unwrap();
        std::fs::write(
            dir.path().join("profiles/travel/Default/Preferences"),
            std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("tests/fixtures/preferences/signed-out.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let r = run(HostCommand::CloseBrowser {
            profile: "travel".into(),
        })
        .await;
        assert!(r.ok && r.result.unwrap()["closed"] == true);
        assert!(p.running().await.is_empty());
        assert_eq!(
            p.signin().status("travel", false).signin,
            SigninState::SignedOut
        );
        let report = p.signin_tick().await;
        let travel = report.profiles.iter().find(|s| s.name == "travel").unwrap();
        assert_eq!(travel.signin, SigninState::SignedOut);

        let r = run(HostCommand::DeleteProfile {
            profile: "travel".into(),
        })
        .await;
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(p.profiles(), vec!["default"]);
        assert!(!dir.path().join("profiles/travel").exists());

        for (c, msg) in [
            (
                HostCommand::DeleteProfile {
                    profile: "travel".into(),
                },
                "not found",
            ),
            (
                HostCommand::DeleteProfile {
                    profile: "default".into(),
                },
                "default profile",
            ),
            (
                HostCommand::CloseBrowser {
                    profile: "nope".into(),
                },
                "not found",
            ),
            (
                HostCommand::CreateProfile {
                    profile: "../x".into(),
                },
                "invalid profile",
            ),
        ] {
            let r = run(c).await;
            assert!(!r.ok);
            assert!(r.error.as_deref().unwrap().contains(msg), "{:?}", r.error);
        }
        p.shutdown().await;
    }

    #[tokio::test]
    async fn invalid_profile_names_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let p = pool(dir.path(), 1);
        let r = p
            .execute("../x", Uuid::new_v4(), &RemoteAction::Tabs, Utc::now())
            .await;
        assert!(r.error.unwrap().contains("invalid profile"));
    }
}
