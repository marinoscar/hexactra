//! Automatic agent updates (#1296, `docs/nodes.md`, "Automatic updates").
//!
//! A node agent checks the release it was installed from (`agent-latest` by
//! default) every hour, and sooner when the fabric says it needs a newer
//! agent. When a newer bundle is out and no session is open on the node, it
//! installs it and restarts, which restarts its browsers (the extension is
//! then checked at their start, #1255).
//!
//! Trust model:
//! - Only the configured release URL (https) is ever fetched; nothing the
//!   fabric, a page or the console says changes it.
//! - The archive's sha256 must equal the published `.sha256`, and every file
//!   must equal its sha256 in the bundle's `BUNDLE.json`, before anything is
//!   moved into place. A failure leaves the running install untouched.
//! - Only a newer build is installed (a different commit built later than the
//!   running one), never an older one.
//! - Attended nodes install into the person's own agent directory, as
//!   `hexactra agent update` does. On an unattended node the agent (user
//!   `hexactra`) cannot write `/opt/hexactra`: it only creates an empty request
//!   file, and a root unit (`hexactra-node-update.service`, started by a path
//!   unit) fetches and checks the release itself with the URL in its own unit
//!   file. The request carries nothing: it can only ask "check now".
//! - Never during a session: the agent asks only when no operation is in
//!   flight, no session it saw is open, nothing happened for two minutes, and,
//!   after it told the fabric it is updating (no new session is placed on the
//!   node from then on), the fabric counts no open session on the node.

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use chrono::{DateTime, Utc};
use hexactra_client::{NodeHint, NodePollReport};
use hexactra_core::remote::{AutoUpdateResult, AutoUpdateState, NODE_LEVEL};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use uuid::Uuid;

/// The release the CLI installs from (`hexactra agent install`).
pub const DEFAULT_RELEASE_URL: &str =
    "https://github.com/marinoscar/hexactra/releases/download/agent-latest";
/// The bundle's name in a release (`scripts/package-agent-bundle.mjs`).
pub const BUNDLE_NAME: &str = "hexactra-agent-linux-x86_64";
/// How often the release is checked.
pub const CHECK_EVERY: Duration = Duration::from_secs(60 * 60);
/// The first check after the agent starts.
pub const FIRST_CHECK_AFTER: Duration = Duration::from_secs(5 * 60);
/// A check the fabric asked for (it needs a newer agent) is not repeated sooner.
pub const HINTED_CHECK_EVERY: Duration = Duration::from_secs(10 * 60);
/// While a newer release waits for the node to be free, it is looked at again this often.
pub const WAITING_RETRY: Duration = Duration::from_secs(2 * 60);
/// The node must have been quiet this long before an update starts.
pub const QUIET: Duration = Duration::from_secs(2 * 60);
/// A session the agent saw but never heard close is forgotten after this long without an operation.
pub const SESSION_FORGET: Duration = Duration::from_secs(6 * 60 * 60);
/// How long the agent waits for the fabric to confirm it stopped placing sessions here.
pub const GATE_TIMEOUT: Duration = Duration::from_secs(45);
/// How long the agent waits for the unattended node's update unit.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// The largest bundle archive accepted.
pub const MAX_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;

/// In the agent's config directory: present = automatic updates paused on this node.
pub const PAUSE_FILE: &str = "auto-update-paused";
/// In the agent's config directory (unattended): an empty file asking the root unit to check now.
pub const REQUEST_FILE: &str = "update-request";
/// In the agent's config directory (attended): the last check's outcome.
pub const STATE_FILE: &str = "auto-update.json";
/// In `/opt/hexactra/agent` (unattended): the root unit's last outcome, readable by the agent.
pub const RESULT_FILE: &str = "update-result.json";
/// The root path unit's file; an unattended node without it cannot update itself.
pub const UNATTENDED_PATH_UNIT: &str = "/etc/systemd/system/hexactra-node-update.path";

/// A bundle's `BUNDLE.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleInfo {
    pub version: String,
    pub commit: String,
    #[serde(rename = "builtAt", default, skip_serializing_if = "Option::is_none")]
    pub built_at: Option<String>,
    #[serde(default)]
    pub files: BTreeMap<String, String>,
}

impl BundleInfo {
    pub fn read(bundle_dir: &Path) -> Result<Self> {
        let file = bundle_dir.join("BUNDLE.json");
        let bytes = std::fs::read(&file).with_context(|| format!("reading {}", file.display()))?;
        serde_json::from_slice(&bytes).with_context(|| format!("parsing {}", file.display()))
    }

    /// `<version>-<commit7>`: the directory a bundle is installed as (as the CLI does).
    pub fn id(&self) -> String {
        format!("{}-{}", self.version, short(&self.commit))
    }

    fn built(&self) -> Option<DateTime<Utc>> {
        self.built_at
            .as_deref()
            .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.with_timezone(&Utc))
    }
}

fn short(commit: &str) -> &str {
    &commit[..commit.len().min(7)]
}

/// A release bundle is newer than the running one: another commit, built later.
/// A bundle without a build time is never installed over one with a build time.
pub fn is_newer(candidate: &BundleInfo, own: &BundleInfo) -> bool {
    if candidate.commit == own.commit {
        return false;
    }
    match (candidate.built(), own.built()) {
        (Some(c), Some(o)) => c > o,
        (Some(_), None) => true,
        _ => false,
    }
}

/// Where the running agent is installed: `<root>/<id>/bin/hexactra-agent`,
/// with `current` pointing at `<root>/<id>`. Attended: `root` is
/// `~/.local/share/hexactra/agent/versions` and `current` is beside it;
/// unattended: `root` is `/opt/hexactra/agent`, with `current` inside it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Install {
    pub bundle_dir: PathBuf,
    pub root: PathBuf,
    pub current: PathBuf,
    pub info: BundleInfo,
}

impl Install {
    /// The install this binary runs from, or `None` (a development build, or
    /// `current` points elsewhere): then the agent does not update itself.
    pub fn locate(exe: &Path) -> Option<Self> {
        let exe = std::fs::canonicalize(exe).ok()?;
        let bundle_dir = exe.parent()?.parent()?.to_path_buf();
        let info = BundleInfo::read(&bundle_dir).ok()?;
        let root = bundle_dir.parent()?.to_path_buf();
        let agent_dir = if root.file_name().is_some_and(|n| n == "versions") {
            root.parent()?.to_path_buf()
        } else {
            root.clone()
        };
        let current = agent_dir.join("current");
        if std::fs::canonicalize(&current).ok()? != bundle_dir {
            return None;
        }
        Some(Self {
            bundle_dir,
            root,
            current,
            info,
        })
    }

    /// The active bundle of an install directory that keeps `current` inside
    /// it (the unattended `/opt/hexactra/agent`).
    pub fn active_in(agent_dir: &Path) -> Result<Self> {
        let current = agent_dir.join("current");
        let bundle_dir = std::fs::canonicalize(&current)
            .with_context(|| format!("{} does not point at a bundle", current.display()))?;
        let info = BundleInfo::read(&bundle_dir)?;
        Ok(Self {
            bundle_dir,
            root: agent_dir.to_path_buf(),
            current,
            info,
        })
    }
}

/// This process may create files in `dir`.
fn writable(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path; access(2) only reads it.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// The sha256 a `.sha256` file publishes (`<hex>  <name>`), checked to be one.
pub fn parse_checksum(text: &str) -> Result<String> {
    let hex = text
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if hex.len() != 64 || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        bail!("the published checksum is not a sha256");
    }
    Ok(hex)
}

/// Where a release comes from.
#[async_trait::async_trait]
pub trait Release: Send + Sync {
    /// The `.sha256` file's text.
    async fn checksum(&self) -> Result<String>;
    /// The archive's bytes.
    async fn archive(&self) -> Result<Vec<u8>>;
}

/// A release on the web: `<base>/hexactra-agent-linux-x86_64.tar.gz` and its `.sha256`.
pub struct HttpRelease {
    base: String,
    http: reqwest::Client,
}

impl HttpRelease {
    /// Only an `https` URL is accepted.
    pub fn new(base: &str) -> Result<Self> {
        let base = base.trim().trim_end_matches('/');
        let url = reqwest::Url::parse(base).context("release URL")?;
        if url.scheme() != "https" || url.host_str().is_none() {
            bail!("the release URL must be https");
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .user_agent(concat!("hexactra-agent/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            base: base.to_string(),
            http,
        })
    }

    async fn get(&self, name: &str, limit: usize) -> Result<Vec<u8>> {
        let url = format!("{}/{name}", self.base);
        let resp = self
            .http
            .get(&url)
            .send()
            .await
            .with_context(|| format!("downloading {url}"))?;
        if !resp.status().is_success() {
            bail!("downloading {url}: HTTP {}", resp.status().as_u16());
        }
        if resp.content_length().is_some_and(|l| l as usize > limit) {
            bail!("{url} is larger than {limit} bytes");
        }
        let bytes = resp
            .bytes()
            .await
            .with_context(|| format!("downloading {url}"))?;
        if bytes.len() > limit {
            bail!("{url} is larger than {limit} bytes");
        }
        Ok(bytes.to_vec())
    }
}

#[async_trait::async_trait]
impl Release for HttpRelease {
    async fn checksum(&self) -> Result<String> {
        let b = self
            .get(&format!("{BUNDLE_NAME}.tar.gz.sha256"), 4096)
            .await?;
        Ok(String::from_utf8_lossy(&b).into_owned())
    }
    async fn archive(&self) -> Result<Vec<u8>> {
        self.get(&format!("{BUNDLE_NAME}.tar.gz"), MAX_ARCHIVE_BYTES)
            .await
    }
}

/// A release in a local directory (tests, and an owner's own mirror).
pub struct DirRelease(pub PathBuf);

#[async_trait::async_trait]
impl Release for DirRelease {
    async fn checksum(&self) -> Result<String> {
        Ok(std::fs::read_to_string(
            self.0.join(format!("{BUNDLE_NAME}.tar.gz.sha256")),
        )?)
    }
    async fn archive(&self) -> Result<Vec<u8>> {
        Ok(std::fs::read(self.0.join(format!("{BUNDLE_NAME}.tar.gz")))?)
    }
}

/// A checked bundle unpacked in a staging directory under the install root.
pub struct Unpacked {
    stage: PathBuf,
    pub dir: PathBuf,
    pub info: BundleInfo,
}

impl Drop for Unpacked {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.stage);
    }
}

/// Checks the archive against `sha256`, unpacks it beside the installed
/// bundles (one filesystem, so the install is a rename) and checks every file
/// against `BUNDLE.json`. Nothing outside the staging directory changes.
pub fn verify_and_unpack(archive: &[u8], sha256: &str, root: &Path) -> Result<Unpacked> {
    let actual = sha256_hex(archive);
    if actual != sha256 {
        bail!("checksum mismatch (expected {sha256}, got {actual}); nothing was installed");
    }
    std::fs::create_dir_all(root).with_context(|| format!("creating {}", root.display()))?;
    let stage = root.join(format!(".stage-{}", Uuid::new_v4().simple()));
    std::fs::create_dir(&stage).with_context(|| format!("creating {}", stage.display()))?;
    let mut unpacked = Unpacked {
        dir: stage.join(BUNDLE_NAME),
        stage: stage.clone(),
        info: BundleInfo {
            version: String::new(),
            commit: String::new(),
            built_at: None,
            files: BTreeMap::new(),
        },
    };
    let file = stage.join("bundle.tar.gz");
    std::fs::write(&file, archive)?;
    // An argument vector, never a shell.
    let out = std::process::Command::new("tar")
        .arg("-xzf")
        .arg(&file)
        .arg("--no-same-owner")
        .arg("-C")
        .arg(&stage)
        .output()
        .context("running tar")?;
    if !out.status.success() {
        bail!(
            "the archive does not unpack: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let _ = std::fs::remove_file(&file);
    let info = BundleInfo::read(&unpacked.dir)?;
    for (rel, sum) in &info.files {
        let p = Path::new(rel);
        if p.components().any(|c| !matches!(c, Component::Normal(_))) {
            bail!("the bundle lists a path outside itself: {rel}; nothing was installed");
        }
        let data = std::fs::read(unpacked.dir.join(p))
            .map_err(|_| anyhow!("the bundle has no {rel}; nothing was installed"))?;
        if &sha256_hex(&data) != sum {
            bail!("bundle file does not match BUNDLE.json: {rel}; nothing was installed");
        }
    }
    for needed in [
        "bin/hexactra-agent",
        "bin/hexactra-native-host",
        "extension/manifest.json",
    ] {
        if !info.files.contains_key(needed) {
            bail!("the bundle has no {needed}; nothing was installed");
        }
    }
    if info.commit.is_empty() || !info.commit.bytes().all(|c| c.is_ascii_hexdigit()) {
        bail!("the bundle names no commit; nothing was installed");
    }
    if info.version.is_empty()
        || !info
            .version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
    {
        bail!("the bundle names no valid version; nothing was installed");
    }
    unpacked.info = info;
    Ok(unpacked)
}

/// Moves a checked bundle into `root/<id>` and points `current` at it (a fresh
/// symlink renamed over the old one: atomic). Older bundles are removed, except
/// the one that ran until now. Returns the new bundle's directory.
pub fn install(unpacked: &Unpacked, root: &Path, current: &Path) -> Result<PathBuf> {
    let previous = std::fs::canonicalize(current).ok();
    let target = root.join(unpacked.info.id());
    if previous.as_deref() == Some(target.as_path()) {
        bail!("that bundle is the running one");
    }
    let _ = std::fs::remove_dir_all(&target);
    std::fs::rename(&unpacked.dir, &target)
        .with_context(|| format!("moving the bundle to {}", target.display()))?;
    let next = current.with_extension("next");
    let _ = std::fs::remove_file(&next);
    std::os::unix::fs::symlink(&target, &next)?;
    std::fs::rename(&next, current).with_context(|| format!("switching {}", current.display()))?;
    // Keep the new bundle and the previous one; older ones only take disk.
    if let Ok(entries) = std::fs::read_dir(root) {
        for e in entries.flatten() {
            let p = e.path();
            let keep = p == target
                || previous.as_deref() == Some(p.as_path())
                || p.file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with('.'))
                || !p.join("BUNDLE.json").is_file()
                || p.is_symlink();
            if !keep {
                let _ = std::fs::remove_dir_all(&p);
            }
        }
    }
    Ok(target)
}

/// The outcome of a check, written for the Doctor and reported to Fleet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateRecord {
    pub at: DateTime<Utc>,
    pub result: AutoUpdateResult,
    /// The archive the check looked at: the next hourly check downloads only when it changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Why it failed, in a few words (never a token or a page's text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl UpdateRecord {
    pub fn read(file: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(file).ok()?).ok()
    }

    /// Written to a temporary file and renamed over `file`, readable by all (no secret in it).
    pub fn write(&self, file: &Path) -> Result<()> {
        let dir = file.parent().ok_or_else(|| anyhow!("no directory"))?;
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join(format!(".{}.{}", RESULT_FILE, Uuid::new_v4().simple()));
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o644)
                .open(&tmp)?;
            f.write_all(&serde_json::to_vec_pretty(self)?)?;
        }
        std::fs::rename(&tmp, file)?;
        Ok(())
    }
}

fn detail(e: &anyhow::Error) -> String {
    let mut s = format!("{e:#}");
    s.truncate(300);
    s
}

/// An operation not reported within this long is no longer counted as running.
pub const IN_FLIGHT_FORGET: Duration = Duration::from_secs(60 * 60);

/// Whether the node is free for an update, from what the agent itself saw.
#[derive(Debug, Default)]
pub struct Activity {
    in_flight: HashMap<Uuid, Instant>,
    sessions: HashMap<Uuid, Instant>,
    last: Option<Instant>,
}

impl Activity {
    /// An operation (with its session) or a host command (none) starts.
    pub fn begin(&mut self, id: Uuid, session: Option<Uuid>, now: Instant) {
        self.in_flight.insert(id, now);
        self.last = Some(now);
        if let Some(s) = session {
            self.sessions.insert(s, now);
        }
    }

    /// Its result was reported.
    pub fn end(&mut self, id: Uuid, now: Instant) {
        if self.in_flight.remove(&id).is_some() {
            self.last = Some(now);
        }
    }

    /// The fabric said the session ended.
    pub fn closed(&mut self, session: Uuid, now: Instant) {
        self.sessions.remove(&session);
        self.last = Some(now);
    }

    /// Nothing in flight, no session seen open (one silent for six hours is
    /// forgotten: the fabric ends those), and quiet for [`QUIET`].
    pub fn idle(&mut self, now: Instant) -> bool {
        self.sessions
            .retain(|_, at| now.saturating_duration_since(*at) < SESSION_FORGET);
        self.in_flight
            .retain(|_, at| now.saturating_duration_since(*at) < IN_FLIGHT_FORGET);
        self.in_flight.is_empty()
            && self.sessions.is_empty()
            && self
                .last
                .is_none_or(|t| now.saturating_duration_since(t) >= QUIET)
    }
}

/// The daemon's one [`Shared`]: the poll loop, the result reports and the updater use it.
pub fn daemon_shared() -> Arc<Shared> {
    static SHARED: std::sync::OnceLock<Arc<Shared>> = std::sync::OnceLock::new();
    SHARED.get_or_init(|| Arc::new(Shared::default())).clone()
}

/// What the poll loop and the updater share.
#[derive(Default)]
pub struct Shared {
    pub activity: Mutex<Activity>,
    updating: AtomicBool,
    /// Polls that completed, and the last one's hint and whether it was sent with `updating`.
    polls: AtomicU64,
    last_poll: Mutex<Option<(u64, Option<NodeHint>, bool)>>,
    status: Mutex<(AutoUpdateState, Option<UpdateRecord>)>,
    wake: Notify,
}

impl Shared {
    pub fn updating(&self) -> bool {
        self.updating.load(Ordering::SeqCst)
    }

    fn set_updating(&self, on: bool) {
        self.updating.store(on, Ordering::SeqCst);
    }

    /// The report for the next poll.
    pub fn report(&self, build: Option<String>) -> NodePollReport {
        let (state, last) = self.status.lock().unwrap().clone();
        NodePollReport {
            level: NODE_LEVEL,
            build,
            auto_update: state,
            last_result: last.as_ref().map(|r| r.result),
            last_at: last.as_ref().map(|r| r.at.timestamp()),
            updating: self.updating(),
        }
    }

    /// A poll completed. `sent_updating`: it was sent with `updating`. A
    /// fabric that needs or has a newer agent wakes the updater.
    pub fn polled(&self, hint: Option<NodeHint>, sent_updating: bool) {
        let n = self.polls.fetch_add(1, Ordering::SeqCst) + 1;
        *self.last_poll.lock().unwrap() = Some((n, hint, sent_updating));
        if hint.is_some_and(|h| h.required > NODE_LEVEL || h.latest > NODE_LEVEL) {
            self.wake.notify_one();
        }
    }

    pub fn status(&self) -> (AutoUpdateState, Option<UpdateRecord>) {
        self.status.lock().unwrap().clone()
    }

    fn set_status(&self, state: AutoUpdateState, last: Option<UpdateRecord>) {
        *self.status.lock().unwrap() = (state, last);
    }

    fn fabric_wants_newer(&self) -> bool {
        self.last_poll
            .lock()
            .unwrap()
            .and_then(|(_, h, _)| h)
            .is_some_and(|h| h.required > NODE_LEVEL || h.latest > NODE_LEVEL)
    }
}

/// How this node installs an update.
#[derive(Debug, Clone)]
pub enum Installer {
    /// Attended: into the agent's own directory, then the agent restarts.
    SelfInstall {
        install: Install,
        state_file: PathBuf,
    },
    /// Unattended: asks the root update unit (an empty request file) and reads its result.
    Request {
        own: BundleInfo,
        request_file: PathBuf,
        result_file: PathBuf,
    },
}

#[derive(Debug, Clone)]
pub struct UpdaterConfig {
    /// `None`: this agent cannot update itself (reported as `unavailable`).
    pub installer: Option<Installer>,
    pub pause_file: PathBuf,
    pub gate_timeout: Duration,
    pub request_timeout: Duration,
    /// How often the gate and the request are looked at while waiting.
    pub poll_every: Duration,
}

impl UpdaterConfig {
    /// The installer for this agent: into its own install directory when it
    /// can write there (an attended agent, a user service), else through the
    /// root update unit (the unattended node, `/opt/hexactra`), else none.
    pub fn detect(config_dir: &Path, exe: &Path) -> Self {
        let installer = Install::locate(exe).and_then(|install| {
            let agent_dir = install
                .current
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default();
            if writable(&install.root) && writable(&agent_dir) {
                Some(Installer::SelfInstall {
                    install,
                    state_file: config_dir.join(STATE_FILE),
                })
            } else {
                Path::new(UNATTENDED_PATH_UNIT)
                    .exists()
                    .then(|| Installer::Request {
                        own: install.info.clone(),
                        request_file: config_dir.join(REQUEST_FILE),
                        result_file: install.root.join(RESULT_FILE),
                    })
            }
        });
        Self {
            installer,
            pause_file: config_dir.join(PAUSE_FILE),
            gate_timeout: GATE_TIMEOUT,
            request_timeout: REQUEST_TIMEOUT,
            poll_every: Duration::from_millis(500),
        }
    }

    pub fn own(&self) -> Option<&BundleInfo> {
        match self.installer.as_ref()? {
            Installer::SelfInstall { install, .. } => Some(&install.info),
            Installer::Request { own, .. } => Some(own),
        }
    }

    fn record_file(&self) -> Option<&Path> {
        match self.installer.as_ref()? {
            Installer::SelfInstall { state_file, .. } => Some(state_file),
            Installer::Request { result_file, .. } => Some(result_file),
        }
    }

    /// The state the node reports now.
    pub fn state(&self) -> AutoUpdateState {
        if self.installer.is_none() {
            AutoUpdateState::Unavailable
        } else if self.pause_file.exists() {
            AutoUpdateState::Paused
        } else {
            AutoUpdateState::On
        }
    }
}

/// What one check did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Unavailable,
    Paused,
    Current,
    /// Newer release out; the node is busy.
    Waiting,
    /// Installed: the agent must restart now (attended), or the root unit restarts it (unattended).
    Installed {
        to: String,
    },
    Failed(String),
}

pub struct Updater {
    pub cfg: UpdaterConfig,
    pub shared: Arc<Shared>,
}

impl Updater {
    pub fn new(cfg: UpdaterConfig, shared: Arc<Shared>) -> Self {
        let last = cfg.record_file().and_then(UpdateRecord::read);
        shared.set_status(cfg.state(), last);
        Self { cfg, shared }
    }

    fn known_sha(&self) -> Option<String> {
        self.shared.status().1.and_then(|r| r.sha256)
    }

    fn record(&self, r: UpdateRecord) {
        if let Some(Installer::SelfInstall { state_file, .. }) = &self.cfg.installer {
            if let Err(e) = r.write(state_file) {
                tracing::warn!(error = %e, "could not write the auto-update state");
            }
        }
        self.shared.set_status(self.cfg.state(), Some(r));
    }

    fn done(&self, result: AutoUpdateResult, sha: Option<String>, detail: Option<String>) {
        let mut r = UpdateRecord {
            at: Utc::now(),
            result,
            sha256: sha,
            from: self.cfg.own().map(BundleInfo::id),
            to: None,
            detail,
        };
        // A waiting or failed check keeps the archive it last knew, so the next one looks again.
        if matches!(result, AutoUpdateResult::Waiting | AutoUpdateResult::Failed) {
            r.sha256 = self.known_sha();
        }
        self.record(r);
    }

    /// Told the fabric "updating", and it confirmed: the poll sent with it
    /// came back. Returns that poll's hint (`None`: the fabric is older and
    /// does not say), or `Err` when no such poll came back in time.
    async fn gate(&self) -> Result<Option<NodeHint>, ()> {
        let start = self.shared.polls.load(Ordering::SeqCst);
        self.shared.set_updating(true);
        let deadline = Instant::now() + self.cfg.gate_timeout;
        while Instant::now() < deadline {
            if let Some((n, hint, sent)) = *self.shared.last_poll.lock().unwrap() {
                if n > start && sent {
                    return Ok(hint);
                }
            }
            tokio::time::sleep(self.cfg.poll_every).await;
        }
        Err(())
    }

    /// One check: never installs while a session is open on the node.
    pub async fn check(&self, release: &dyn Release) -> Outcome {
        self.shared
            .set_status(self.cfg.state(), self.shared.status().1);
        let Some(installer) = self.cfg.installer.clone() else {
            return Outcome::Unavailable;
        };
        if self.cfg.pause_file.exists() {
            return Outcome::Paused;
        }
        let sha = match release.checksum().await.and_then(|t| parse_checksum(&t)) {
            Ok(s) => s,
            Err(e) => {
                let d = detail(&e);
                self.done(AutoUpdateResult::Failed, None, Some(d.clone()));
                return Outcome::Failed(d);
            }
        };
        if self.known_sha().as_deref() == Some(sha.as_str()) {
            self.done(AutoUpdateResult::Current, Some(sha), None);
            return Outcome::Current;
        }
        if !self.shared.activity.lock().unwrap().idle(Instant::now()) {
            self.done(AutoUpdateResult::Waiting, None, None);
            return Outcome::Waiting;
        }
        // From here the fabric places no new session on the node.
        let hint = match self.gate().await {
            Ok(h) => h,
            Err(()) => {
                self.shared.set_updating(false);
                self.done(AutoUpdateResult::Waiting, None, None);
                return Outcome::Waiting;
            }
        };
        let busy = hint.is_some_and(|h| h.sessions > 0)
            || !self.shared.activity.lock().unwrap().idle(Instant::now());
        if busy {
            self.shared.set_updating(false);
            self.done(AutoUpdateResult::Waiting, None, None);
            return Outcome::Waiting;
        }
        let out = match installer {
            Installer::SelfInstall { install, .. } => {
                self.self_install(release, &install, sha).await
            }
            Installer::Request {
                request_file,
                result_file,
                ..
            } => self.request(&request_file, &result_file).await,
        };
        if !matches!(out, Outcome::Installed { .. }) {
            self.shared.set_updating(false);
        }
        out
    }

    async fn self_install(&self, release: &dyn Release, install: &Install, sha: String) -> Outcome {
        let r = async {
            let archive = release.archive().await?;
            let unpacked = verify_and_unpack(&archive, &sha, &install.root)?;
            if !is_newer(&unpacked.info, &install.info) {
                return Ok(None);
            }
            install_bundle(&unpacked, install)?;
            Ok::<_, anyhow::Error>(Some(unpacked.info.id()))
        }
        .await;
        match r {
            Ok(None) => {
                self.done(AutoUpdateResult::Current, Some(sha), None);
                Outcome::Current
            }
            Ok(Some(to)) => {
                self.record(UpdateRecord {
                    at: Utc::now(),
                    result: AutoUpdateResult::Installed,
                    sha256: Some(sha),
                    from: Some(install.info.id()),
                    to: Some(to.clone()),
                    detail: None,
                });
                Outcome::Installed { to }
            }
            Err(e) => {
                let d = detail(&e);
                self.done(AutoUpdateResult::Failed, None, Some(d.clone()));
                Outcome::Failed(d)
            }
        }
    }

    async fn request(&self, request_file: &Path, result_file: &Path) -> Outcome {
        let asked = Utc::now();
        if let Err(e) = std::fs::write(request_file, b"") {
            let d = format!("could not ask the update unit: {e}");
            self.done(AutoUpdateResult::Failed, None, Some(d.clone()));
            return Outcome::Failed(d);
        }
        let deadline = Instant::now() + self.cfg.request_timeout;
        while Instant::now() < deadline {
            tokio::time::sleep(self.cfg.poll_every).await;
            let Some(r) = UpdateRecord::read(result_file) else {
                continue;
            };
            if r.at < asked - chrono::Duration::seconds(1) {
                continue;
            }
            self.shared.set_status(self.cfg.state(), Some(r.clone()));
            return match r.result {
                AutoUpdateResult::Installed => Outcome::Installed {
                    to: r.to.unwrap_or_default(),
                },
                AutoUpdateResult::Current => Outcome::Current,
                AutoUpdateResult::Waiting => Outcome::Waiting,
                AutoUpdateResult::Failed => Outcome::Failed(r.detail.unwrap_or_default()),
            };
        }
        let _ = std::fs::remove_file(request_file);
        let d =
            "the node's update unit did not answer (run `hexactra agent update` once)".to_string();
        self.done(AutoUpdateResult::Failed, None, Some(d.clone()));
        Outcome::Failed(d)
    }

    /// Checks in a loop: first after [`FIRST_CHECK_AFTER`], then every
    /// [`CHECK_EVERY`], sooner when the fabric needs a newer agent, and every
    /// [`WAITING_RETRY`] while a newer release waits for the node to be free.
    /// `installed` runs after an attended install (it restarts the agent).
    pub async fn run<F, Fut>(self: Arc<Self>, release: Arc<dyn Release>, installed: F)
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        if self.cfg.installer.is_none() {
            tracing::info!("automatic updates unavailable: this agent was not installed from a release bundle (or the unattended update unit is missing)");
            return;
        }
        let mut next = Instant::now() + FIRST_CHECK_AFTER;
        let mut last: Option<Instant> = None;
        loop {
            let woken = tokio::select! {
                _ = tokio::time::sleep_until(next.into()) => false,
                _ = self.shared.wake.notified() => true,
            };
            let now = Instant::now();
            if woken {
                // The fabric needs or has a newer agent: check now, unless one ran lately.
                if last.is_some_and(|l| now.saturating_duration_since(l) < HINTED_CHECK_EVERY) {
                    continue;
                }
            }
            last = Some(now);
            let out = self.check(release.as_ref()).await;
            tracing::info!(outcome = ?out, "automatic update check");
            next = Instant::now()
                + match &out {
                    Outcome::Waiting => WAITING_RETRY,
                    _ if self.shared.fabric_wants_newer() => HINTED_CHECK_EVERY,
                    _ => CHECK_EVERY,
                };
            if let Outcome::Installed { to } = &out {
                tracing::info!(to = %to, "agent update installed; restarting into it");
                if matches!(self.cfg.installer, Some(Installer::SelfInstall { .. })) {
                    installed().await;
                } else {
                    // The root unit restarts the agent; if it has not within two minutes, take work again.
                    tokio::time::sleep(Duration::from_secs(120)).await;
                    self.shared.set_updating(false);
                }
            }
        }
    }
}

fn install_bundle(unpacked: &Unpacked, at: &Install) -> Result<PathBuf> {
    install(unpacked, &at.root, &at.current)
}

/// Options of the root update unit (`hexactra-agent self-update`).
#[derive(Debug, Clone)]
pub struct ApplyOptions {
    /// `/opt/hexactra/agent`: the bundles, `current` and the result file.
    pub agent_dir: PathBuf,
    pub request_file: PathBuf,
    pub pause_file: PathBuf,
    /// Restarted after an install (`hexactra-node-agent.service`); `None` in tests.
    pub restart_unit: Option<String>,
}

/// The unattended node's root update (`hexactra-node-update.service`): the
/// request is removed first (it carries nothing), then the release is fetched
/// and checked here, installed when newer, and the agent unit restarted.
/// Returns the record written to `<agent_dir>/update-result.json`.
pub async fn apply(release: &dyn Release, o: &ApplyOptions) -> UpdateRecord {
    // Unlinking never follows a symlink; the request's content is never read.
    let _ = std::fs::remove_file(&o.request_file);
    let result_file = o.agent_dir.join(RESULT_FILE);
    let active = Install::active_in(&o.agent_dir);
    let from = active.as_ref().ok().map(|i| i.info.id());
    let mut rec = UpdateRecord {
        at: Utc::now(),
        result: AutoUpdateResult::Failed,
        sha256: None,
        from: from.clone(),
        to: None,
        detail: None,
    };
    if o.pause_file.exists() {
        rec.result = AutoUpdateResult::Current;
        rec.sha256 = UpdateRecord::read(&result_file).and_then(|r| r.sha256);
        rec.detail = Some("automatic updates are paused on this node".into());
    } else {
        let r = async {
            let active = active?;
            let sha = parse_checksum(&release.checksum().await?)?;
            let archive = release.archive().await?;
            let unpacked = verify_and_unpack(&archive, &sha, &o.agent_dir)?;
            if !is_newer(&unpacked.info, &active.info) {
                return Ok::<_, anyhow::Error>((sha, None));
            }
            install(&unpacked, &o.agent_dir, &active.current)?;
            Ok((sha, Some(unpacked.info.id())))
        }
        .await;
        match r {
            Ok((sha, to)) => {
                rec.sha256 = Some(sha);
                rec.result = if to.is_some() {
                    AutoUpdateResult::Installed
                } else {
                    AutoUpdateResult::Current
                };
                rec.to = to;
            }
            Err(e) => rec.detail = Some(detail(&e)),
        }
    }
    rec.at = Utc::now();
    if let Err(e) = rec.write(&result_file) {
        tracing::error!(error = %e, "could not write the update result");
    }
    if rec.result == AutoUpdateResult::Installed {
        if let Some(unit) = &o.restart_unit {
            // An argument vector, never a shell; the agent's stop closes its browsers.
            let st = std::process::Command::new("systemctl")
                .args(["restart", unit.as_str()])
                .status();
            if !st.is_ok_and(|s| s.success()) {
                tracing::error!(unit = %unit, "could not restart the agent after the update");
            }
        }
    }
    rec
}

/// `hexactra-agent doctor` lines for automatic updates.
pub fn doctor_lines(cfg: &UpdaterConfig) -> Vec<String> {
    let state = cfg.state();
    let own = cfg
        .own()
        .map(|b| format!("{} (level {NODE_LEVEL})", b.id()))
        .unwrap_or_else(|| format!("not from a release bundle (level {NODE_LEVEL})"));
    let mut lines = vec![format!("info agent: {own}")];
    let how = match state {
        AutoUpdateState::On => {
            "on: checks the release every hour and installs between runs".to_string()
        }
        AutoUpdateState::Paused => format!(
            "paused ({} exists; `hexactra agent auto-update on` resumes)",
            cfg.pause_file.display()
        ),
        AutoUpdateState::Unavailable => {
            "unavailable: run `hexactra agent update` once to set it up".to_string()
        }
    };
    let level = if state == AutoUpdateState::On {
        "info"
    } else {
        "warn"
    };
    lines.push(format!("{level} auto-update: {how}"));
    if let Some(r) = cfg.record_file().and_then(UpdateRecord::read) {
        let mut l = format!(
            "{} auto-update last: {} at {}",
            if r.result == AutoUpdateResult::Failed {
                "warn"
            } else {
                "info"
            },
            r.result.as_str(),
            r.at.to_rfc3339()
        );
        if let (Some(f), Some(t)) = (&r.from, &r.to) {
            l.push_str(&format!(" ({f} -> {t})"));
        }
        if let Some(d) = &r.detail {
            l.push_str(&format!(": {d}"));
        }
        lines.push(l);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_needs_no_op_no_open_session_and_quiet() {
        let t0 = Instant::now();
        let mut a = Activity::default();
        assert!(a.idle(t0), "a fresh agent is idle");
        let (op, s) = (Uuid::new_v4(), Uuid::new_v4());
        a.begin(op, Some(s), t0);
        assert!(!a.idle(t0 + QUIET * 2), "an operation in flight");
        a.end(op, t0 + Duration::from_secs(1));
        assert!(!a.idle(t0 + QUIET * 2), "its session is open");
        a.closed(s, t0 + Duration::from_secs(2));
        assert!(!a.idle(t0 + Duration::from_secs(3)), "not quiet yet");
        assert!(a.idle(t0 + Duration::from_secs(2) + QUIET));
        // A session the fabric never closed is forgotten after six hours.
        a.begin(op, Some(s), t0);
        a.end(op, t0);
        assert!(!a.idle(t0 + SESSION_FORGET - Duration::from_secs(1)));
        assert!(a.idle(t0 + SESSION_FORGET));
    }

    #[test]
    fn newer_means_another_commit_built_later() {
        let b = |commit: &str, at: Option<&str>| BundleInfo {
            version: "0.2.0".into(),
            commit: commit.into(),
            built_at: at.map(Into::into),
            files: BTreeMap::new(),
        };
        let own = b("aaaaaaa", Some("2026-12-01T00:00:00Z"));
        assert!(is_newer(&b("bbbbbbb", Some("2026-12-02T00:00:00Z")), &own));
        assert!(!is_newer(&b("bbbbbbb", Some("2026-11-30T00:00:00Z")), &own));
        assert!(!is_newer(&b("aaaaaaa", Some("2026-12-02T00:00:00Z")), &own));
        assert!(!is_newer(&b("bbbbbbb", None), &own));
        assert!(parse_checksum("zz").is_err());
        assert_eq!(
            parse_checksum(&format!("{}  f\n", "A".repeat(64))).unwrap(),
            "a".repeat(64)
        );
        assert!(HttpRelease::new("http://example.test/x").is_err());
        assert!(HttpRelease::new("https://example.test/x").is_ok());
    }
}
