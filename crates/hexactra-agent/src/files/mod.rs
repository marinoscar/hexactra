//! Agent files on a node (epic E57, #1133; this module: E57.9, #1143).
//!
//! On a node, the files the agent downloads or stages for an upload live in
//! directories the host agent owns and cleans, and nothing the agent does
//! touches a person's own files.
//!
//! - [`roots`]: the directory layout of both modes, built from ids.
//! - [`confine`]: every path is checked to be inside its root; no link is
//!   followed; only regular files are read.
//! - [`prefs`]: the download preferences written before an unattended
//!   launch (attended mode writes none).
//! - [`janitor`]: age-based cleaning, and cleaning when a session ends.
//! - [`disk`]: the free-space floor (`NODE_DISK_FULL`).
//!
//! There is no shell here and no "run a command" path: all of it is
//! `std::fs` and a few `libc` calls. The agent never opens or executes a
//! file it holds.
//!
//! [`NodeFiles`] is what the rest of the agent uses: one per daemon, in
//! either mode.

pub mod confine;
pub mod disk;
pub mod janitor;
pub mod prefs;
pub mod roots;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use hexactra_core::remote::valid_profile_name;
use uuid::Uuid;

pub use confine::{ConfineError, ConfinedFile, PATH_REFUSED};
pub use disk::{DiskFull, DEFAULT_MIN_FREE_BYTES, NODE_DISK_FULL};
pub use janitor::Sweep;
pub use roots::{AttendedEnv, FileRoots, FilesMode};

/// Default for `files_keep_hours`.
pub const DEFAULT_KEEP_HOURS: u64 = 24;

/// The file, in an unattended profile's `hexactra-files` directory, that
/// counts the downloads its browser gave to no session (#1157): the
/// extension's `downloads_unattributed_total` starts again with the
/// browser, this one does not. A count and a time, never a name.
pub const UNATTRIBUTED_FILE: &str = "unattributed.json";

/// How long after the latest unattributed download `hexactra-agent files`
/// still warns about them.
pub const UNATTRIBUTED_WARN_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// What [`UNATTRIBUTED_FILE`] holds.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct UnattributedRecord {
    /// Downloads this profile's browser gave to no session, since the file
    /// was made.
    pub total: u64,
    /// When the latest one was counted.
    pub last_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// How often the janitor runs after its first pass at agent start.
pub const JANITOR_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Node settings for agent files (`hexactra-agent daemon` flags).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilesConfig {
    /// `--files-keep-hours` / `HEXACTRA_FILES_KEEP_HOURS`: the janitor
    /// deletes anything older. Default 24; at least 1.
    pub files_keep_hours: u64,
    /// `--files-min-free-bytes` / `HEXACTRA_FILES_MIN_FREE_BYTES`: a
    /// download or a staging fetch is refused under this much free space.
    /// Default 2 GiB.
    pub files_min_free_bytes: u64,
}

impl Default for FilesConfig {
    fn default() -> Self {
        Self {
            files_keep_hours: DEFAULT_KEEP_HOURS,
            files_min_free_bytes: DEFAULT_MIN_FREE_BYTES,
        }
    }
}

impl FilesConfig {
    /// How long a file is kept.
    pub fn keep(&self) -> Duration {
        Duration::from_secs(self.files_keep_hours.max(1).saturating_mul(3600))
    }
}

/// A typed failure of node file work. `code()` is the closed code an
/// action reports; the text never holds a file's name or path.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FilesError {
    #[error(transparent)]
    DiskFull(#[from] DiskFull),
    #[error("PATH_REFUSED: {0}")]
    PathRefused(#[from] ConfineError),
    #[error("PATH_REFUSED: this node has no such browser profile")]
    NoProfile,
}

impl FilesError {
    /// `NODE_DISK_FULL` or `PATH_REFUSED`.
    pub fn code(&self) -> &'static str {
        match self {
            FilesError::DiskFull(_) => NODE_DISK_FULL,
            FilesError::PathRefused(_) | FilesError::NoProfile => PATH_REFUSED,
        }
    }
}

#[derive(Debug, Clone)]
enum Layout {
    /// The agent launches Chrome: one set of roots per profile directory.
    PerProfile { profiles_dir: PathBuf },
    /// The agent attaches to the person's Chrome: one set of roots.
    Attended(FileRoots),
}

/// The node's agent files: where they are, cleaning them, and the disk
/// budget. Cheap to share behind an `Arc`.
#[derive(Debug, Clone)]
pub struct NodeFiles {
    cfg: FilesConfig,
    layout: Layout,
}

impl NodeFiles {
    /// Launch mode: every profile under `profiles_dir` has its own roots.
    pub fn per_profile(profiles_dir: &Path, cfg: FilesConfig) -> Self {
        Self {
            cfg,
            layout: Layout::PerProfile {
                profiles_dir: profiles_dir.to_path_buf(),
            },
        }
    }

    /// Attach mode: the person's Chrome.
    pub fn attended(env: &AttendedEnv, cfg: FilesConfig) -> Self {
        Self {
            cfg,
            layout: Layout::Attended(FileRoots::attended(env)),
        }
    }

    pub fn config(&self) -> &FilesConfig {
        &self.cfg
    }

    pub fn mode(&self) -> FilesMode {
        match self.layout {
            Layout::PerProfile { .. } => FilesMode::Unattended,
            Layout::Attended(_) => FilesMode::Attended,
        }
    }

    /// The roots of one profile's browser. In attach mode there is one
    /// browser, whatever the name. `None`: not a valid profile name.
    pub fn roots(&self, profile: &str) -> Option<FileRoots> {
        match &self.layout {
            Layout::PerProfile { profiles_dir } => valid_profile_name(profile)
                .then(|| FileRoots::unattended(&profiles_dir.join(profile))),
            Layout::Attended(r) => Some(r.clone()),
        }
    }

    /// The roots of every browser this node has: each profile on disk, or
    /// the person's Chrome.
    pub fn all_roots(&self) -> Vec<(String, FileRoots)> {
        match &self.layout {
            Layout::PerProfile { profiles_dir } => crate::signin::list_profiles(profiles_dir)
                .into_iter()
                .filter(|name| profiles_dir.join(name).is_dir())
                .map(|name| {
                    let roots = FileRoots::unattended(&profiles_dir.join(&name));
                    (name, roots)
                })
                .collect(),
            Layout::Attended(r) => {
                vec![(
                    hexactra_core::remote::DEFAULT_PROFILE.to_string(),
                    r.clone(),
                )]
            }
        }
    }

    /// Create the directories the agent owns (0700). Errors are logged:
    /// a directory that cannot be made fails the file action that needs
    /// it, not the agent.
    pub fn ensure(&self) {
        for (profile, roots) in self.all_roots() {
            if let Err(e) = roots.ensure() {
                tracing::warn!(%profile, error = %e, "could not create the agent files directories");
            }
        }
    }

    /// One janitor pass as of `now`: everything older than
    /// `files_keep_hours` in every root this node has.
    pub fn sweep(&self, now: SystemTime) -> Sweep {
        let mut total = Sweep::default();
        for (_, roots) in self.all_roots() {
            for root in roots.janitor_roots() {
                total.add(janitor::sweep_dir_keeping(
                    &root.dir,
                    self.cfg.keep(),
                    now,
                    root.keep_child,
                ));
            }
            // Where uploads were staged before #1174: once it is empty it
            // goes, and nothing makes it again.
            roots.retire_old_staging();
        }
        total.add(self.sweep_orphan_staging(now));
        total
    }

    /// Unattended staging is beside the profiles, so it does not go with a
    /// profile that is deleted: clean what such a profile left (by the same
    /// age rule) and remove its directory once it is empty.
    fn sweep_orphan_staging(&self, now: SystemTime) -> Sweep {
        let mut total = Sweep::default();
        let Layout::PerProfile { profiles_dir } = &self.layout else {
            return total;
        };
        let live: Vec<PathBuf> = self
            .all_roots()
            .into_iter()
            .map(|(_, r)| r.staging_root().to_path_buf())
            .collect();
        // The two places an unattended profile can stage (`roots.rs`).
        let probe = FileRoots::unattended(&profiles_dir.join("default"));
        let Some(parent) = probe.staging_root().parent() else {
            return total;
        };
        let Ok(entries) = std::fs::read_dir(parent) else {
            return total;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            let real_dir = std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir());
            if !real_dir || live.contains(&dir) {
                continue;
            }
            total.add(janitor::sweep_dir(&dir, self.cfg.keep(), now));
            if std::fs::remove_dir(&dir).is_ok() {
                total.dirs_removed += 1;
            }
        }
        total
    }

    /// A session ended: delete its staging directory and its leftover
    /// downloads, on every browser of this node (a session id is unique, so
    /// only its own directories match).
    pub fn end_session(&self, session: Uuid) -> Sweep {
        let mut total = Sweep::default();
        let name = session.to_string();
        for (_, roots) in self.all_roots() {
            // Also where an agent older than #1174 staged this session's files.
            for root in [
                roots.download_root(),
                roots.staging_root().to_path_buf(),
                roots.old_staging_root().to_path_buf(),
            ] {
                // The root must be a real directory before anything under
                // it is even counted.
                let opened = match confine::Root::open(&root) {
                    Ok(r) => r,
                    Err(_) => continue,
                };
                let (files, bytes) = janitor::usage(&root.join(&name));
                match opened.remove_dir_all(&[&name]) {
                    Ok(true) => {
                        total.dirs_removed += 1;
                        total.files_removed += files;
                        total.bytes_freed += bytes;
                    }
                    Ok(false) => {}
                    Err(e) => {
                        tracing::warn!(%session, error = %e, "could not remove a session's files");
                        total.errors += 1;
                    }
                }
            }
        }
        total
    }

    /// Refuse (`NODE_DISK_FULL`) when the file system that holds
    /// `profile`'s files has less than the floor free after `needed` more
    /// bytes. Call before starting a download and before a staging fetch.
    pub fn check_disk(&self, profile: &str, needed: u64) -> Result<(), FilesError> {
        let roots = self.roots(profile).ok_or(FilesError::NoProfile)?;
        // Downloads and staging may be on different file systems (attended).
        disk::check_free(
            roots.chrome_download_dir(),
            self.cfg.files_min_free_bytes,
            needed,
        )?;
        disk::check_free(roots.staging_root(), self.cfg.files_min_free_bytes, needed)?;
        Ok(())
    }

    /// Run the janitor now and every [`JANITOR_INTERVAL`], for as long as
    /// the agent runs.
    pub fn spawn_janitor(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let this = self.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(JANITOR_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await; // the first tick is immediate: agent start
                let files = this.clone();
                let done = tokio::task::spawn_blocking(move || {
                    files.ensure();
                    files.sweep(SystemTime::now())
                })
                .await;
                match done {
                    Ok(s) if s.is_empty() => {
                        tracing::debug!("agent files janitor: nothing to remove")
                    }
                    Ok(s) => tracing::info!(
                        files = s.files_removed,
                        dirs = s.dirs_removed,
                        bytes = s.bytes_freed,
                        errors = s.errors,
                        "agent files janitor removed old files"
                    ),
                    Err(e) => tracing::warn!(error = %e, "agent files janitor failed"),
                }
            }
        })
    }

    /// Where an unattended profile keeps [`UnattributedRecord`]. `None` in
    /// attended mode: the person's Chrome gives a download no session
    /// owns to the person, so nothing is counted there.
    fn unattributed_path(&self, profile: &str) -> Option<PathBuf> {
        if self.mode() != FilesMode::Unattended {
            return None;
        }
        let roots = self.roots(profile)?;
        Some(
            roots
                .chrome_download_dir()
                .parent()?
                .join(UNATTRIBUTED_FILE),
        )
    }

    /// The profile's count of downloads given to no session (#1157).
    pub fn unattributed(&self, profile: &str) -> Option<UnattributedRecord> {
        let bytes = std::fs::read(self.unattributed_path(profile)?).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    /// Add `grew` downloads the profile's browser gave to no session.
    /// Best effort: a file that cannot be written is logged, never an error
    /// of the action that noticed it.
    pub fn count_unattributed(&self, profile: &str, grew: u64, now: chrono::DateTime<chrono::Utc>) {
        if grew == 0 {
            return;
        }
        let Some(path) = self.unattributed_path(profile) else {
            return;
        };
        let mut record = self.unattributed(profile).unwrap_or_default();
        record.total = record.total.saturating_add(grew);
        record.last_at = Some(now);
        let write = || -> std::io::Result<()> {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let dir = path
                .parent()
                .ok_or_else(|| std::io::Error::other("no directory"))?;
            std::fs::create_dir_all(dir)?;
            let tmp = dir.join(format!(".{UNATTRIBUTED_FILE}.{}", Uuid::new_v4()));
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?;
            f.write_all(&serde_json::to_vec(&record).unwrap_or_default())?;
            drop(f);
            std::fs::rename(&tmp, &path).inspect_err(|_| {
                let _ = std::fs::remove_file(&tmp);
            })
        };
        if let Err(e) = write() {
            tracing::warn!(%profile, error = %e, "could not record an unattributed download");
        }
    }

    /// `hexactra-agent files`: one line per browser with what its
    /// directories hold, for `hexactra agent doctor`. Counts and sizes
    /// only: never a file's name. An unattended profile whose browser
    /// gave downloads to no session lately has a second, `warn` line.
    pub fn status_lines(&self) -> Vec<String> {
        self.status_lines_at(chrono::Utc::now())
    }

    fn status_lines_at(&self, now: chrono::DateTime<chrono::Utc>) -> Vec<String> {
        let mut lines = Vec::new();
        for (profile, roots) in self.all_roots() {
            let (df, db) = janitor::usage(&match self.mode() {
                FilesMode::Unattended => roots.chrome_download_dir().to_path_buf(),
                FilesMode::Attended => roots.download_root(),
            });
            let (sf, sb) = janitor::usage(roots.staging_root());
            // Downloads and staging may be on two file systems: the smaller.
            let free = [roots.chrome_download_dir(), roots.staging_root()]
                .into_iter()
                .filter_map(|d| disk::free_bytes(d).ok())
                .min();
            let low = free.is_some_and(|f| f < self.cfg.files_min_free_bytes);
            let free_text = match free {
                Some(f) if low => format!(
                    "{} free, under the {} floor: downloads and uploads are refused",
                    human(f),
                    human(self.cfg.files_min_free_bytes)
                ),
                Some(f) => format!("{} free", human(f)),
                None => "free space unknown".to_string(),
            };
            let at = match self.mode() {
                FilesMode::Unattended => roots.chrome_download_dir().to_path_buf(),
                FilesMode::Attended => roots.download_root(),
            };
            lines.push(format!(
                "{} files {profile}: downloads {df} files {}, staging {sf} files {}, {free_text} (downloads {}, staging {})",
                if low { "warn" } else { "ok  " },
                human(db),
                human(sb),
                at.display(),
                roots.staging_root().display()
            ));
            if let Some(r) = self.unattributed(&profile) {
                let recent = r.last_at.is_some_and(|at| {
                    (now - at).to_std().unwrap_or_default() < UNATTRIBUTED_WARN_FOR
                });
                if r.total > 0 && recent {
                    lines.push(format!(
                        "warn files {profile}: {} {} could not be matched to one session and {} not kept (the latest {}); give each automation that downloads at the same time its own profile",
                        r.total,
                        if r.total == 1 { "download" } else { "downloads" },
                        if r.total == 1 { "was" } else { "were" },
                        r.last_at.map(|t| t.format("%Y-%m-%d %H:%M UTC").to_string()).unwrap_or_default(),
                    ));
                }
            }
        }
        lines
    }
}

/// A byte count for a person (binary units).
pub fn human(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut v = bytes as f64;
    let mut u = 0;
    while v >= 1024.0 && u + 1 < UNITS.len() {
        v /= 1024.0;
        u += 1;
    }
    if u == 0 {
        format!("{bytes} B")
    } else {
        format!("{v:.1} {}", UNITS[u])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::MetadataExt;

    const S1: Uuid = Uuid::from_u128(0x1111_1111_1111_4111_8111_1111_1111_1111);
    const S2: Uuid = Uuid::from_u128(0x2222_2222_2222_4222_8222_2222_2222_2222);
    const U1: Uuid = Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333);
    const HOUR: Duration = Duration::from_secs(3600);

    fn sha(path: &Path) -> (Vec<u8>, i64, i64, u64) {
        let m = std::fs::metadata(path).unwrap();
        (
            std::fs::read(path).unwrap(),
            m.mtime(),
            m.mtime_nsec(),
            m.ino(),
        )
    }

    fn attended(home: &Path) -> NodeFiles {
        NodeFiles::attended(
            &AttendedEnv {
                home: home.to_path_buf(),
                ..Default::default()
            },
            FilesConfig::default(),
        )
    }

    #[test]
    fn defaults() {
        let c = FilesConfig::default();
        assert_eq!(c.files_keep_hours, 24);
        assert_eq!(c.files_min_free_bytes, 2 * 1024 * 1024 * 1024);
        assert_eq!(c.keep(), 24 * HOUR);
        let zero = FilesConfig {
            files_keep_hours: 0,
            ..c
        };
        assert_eq!(zero.keep(), HOUR, "never less than an hour");
    }

    #[test]
    fn every_profile_on_disk_has_its_own_roots() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        for p in ["default", "travel", "work"] {
            std::fs::create_dir_all(profiles.join(p)).unwrap();
        }
        let files = NodeFiles::per_profile(&profiles, FilesConfig::default());
        assert_eq!(files.mode(), FilesMode::Unattended);
        let all = files.all_roots();
        assert_eq!(
            all.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
            vec!["default", "travel", "work"]
        );
        let mut roots: Vec<PathBuf> = all.iter().map(|(_, r)| r.download_root()).collect();
        roots.dedup();
        assert_eq!(roots.len(), 3);
        assert_eq!(
            files.roots("travel").unwrap().chrome_download_dir(),
            profiles.join("travel/hexactra-files/downloads")
        );
        assert!(files.roots("../etc").is_none());
        files.ensure();
        // Staging is beside the profiles directory (#1174), per profile.
        assert_eq!(
            files.roots("work").unwrap().staging_root(),
            dir.path().join("hexactra-staging/work")
        );
        assert!(dir.path().join("hexactra-staging/work").is_dir());
        assert!(!profiles.join("work/hexactra-files/staging").exists());
    }

    /// #1174: what an older agent staged inside the profile (or in the
    /// cache) is still cleaned by age and at session end; the directory
    /// goes once it is empty, and nothing is staged there again.
    #[test]
    fn the_old_staging_directories_are_cleaned_then_removed() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(&profiles, FilesConfig::default());
        let r = FileRoots::unattended(&profiles.join("default"));
        r.ensure().unwrap();
        let old = profiles.join("default/hexactra-files/staging");
        assert_eq!(r.old_staging_root(), old);
        for s in [S1, S2] {
            let d = old.join(s.to_string()).join(U1.to_string());
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("left.pdf"), b"12345").unwrap();
        }
        // A session that ends takes its old staging directory with it.
        let s = files.end_session(S1);
        assert_eq!((s.files_removed, s.bytes_freed, s.errors), (1, 5, 0));
        assert!(!old.join(S1.to_string()).exists());
        assert!(old.join(S2.to_string()).exists());
        // Inside the keep time the rest stays, and so does the directory.
        assert!(files.sweep(SystemTime::now() + HOUR).is_empty());
        assert!(old.is_dir());
        // After it, the file goes and the empty directory with it.
        let s = files.sweep(SystemTime::now() + 25 * HOUR);
        assert_eq!((s.files_removed, s.errors), (1, 0));
        assert!(!old.exists());
        // Nothing writes there again: a new upload is staged beside the profiles.
        files.ensure();
        let f = r.create_staged(S2, U1, "new.pdf").unwrap();
        assert!(!old.exists());
        assert!(f
            .path
            .starts_with(dir.path().join("hexactra-staging").canonicalize().unwrap()));
        assert!(!f.path.starts_with(profiles.canonicalize().unwrap()));

        // Attended: the cache directory the agent made is cleaned and goes.
        let home = dir.path().join("home/ana");
        let files = attended(&home);
        let roots = files.roots("default").unwrap();
        let old = home.join(".cache/hexactra/staging");
        std::fs::create_dir_all(old.join(S1.to_string())).unwrap();
        std::fs::write(old.join(S1.to_string()).join("left"), b"1").unwrap();
        std::fs::write(home.join(".cache/theirs"), b"theirs").unwrap();
        files.ensure();
        assert_eq!(files.sweep(SystemTime::now() + 25 * HOUR).files_removed, 1);
        assert!(!home.join(".cache/hexactra").exists());
        assert!(home.join(".cache/theirs").exists());
        let f = roots.create_staged(S1, U1, "new.pdf").unwrap();
        assert!(f.path.starts_with(
            home.join(".local/state/hexactra/staging")
                .canonicalize()
                .unwrap()
        ));
        assert!(!home.join(".cache/hexactra").exists());
    }

    /// Staging is beside the profiles, so a deleted profile's staging
    /// directory is cleaned by the janitor too.
    #[test]
    fn a_deleted_profiles_staging_is_cleaned_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(&profiles, FilesConfig::default());
        for p in ["default", "gone"] {
            let r = FileRoots::unattended(&profiles.join(p));
            r.ensure().unwrap();
            let mut f = r.create_staged(S1, U1, "u.bin").unwrap();
            std::io::Write::write_all(&mut f.file, b"abc").unwrap();
        }
        std::fs::remove_dir_all(profiles.join("gone")).unwrap();
        let gone = dir.path().join("hexactra-staging/gone");
        // Not before its files are old.
        assert!(files.sweep(SystemTime::now() + HOUR).is_empty());
        assert!(gone.join(S1.to_string()).is_dir());
        let s = files.sweep(SystemTime::now() + 25 * HOUR);
        assert_eq!((s.files_removed, s.bytes_freed, s.errors), (2, 6, 0));
        assert!(!gone.exists());
        // A live profile's staging root stays.
        assert!(dir.path().join("hexactra-staging/default").is_dir());
        // A link beside them is never followed or removed.
        let target = dir.path().join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("mine"), b"m").unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join("hexactra-staging/link")).unwrap();
        files.sweep(SystemTime::now() + 1000 * HOUR);
        assert!(target.join("mine").exists());
        assert!(dir.path().join("hexactra-staging/link").exists());
    }

    #[test]
    fn the_janitor_cleans_every_profile() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(&profiles, FilesConfig::default());
        for p in ["default", "work"] {
            let r = FileRoots::unattended(&profiles.join(p));
            std::fs::create_dir_all(r.download_dir(S1, 1)).unwrap();
            std::fs::write(r.download_dir(S1, 1).join("f.bin"), b"abc").unwrap();
            // A download the extension did not route, beside `Hexactra/`.
            std::fs::write(r.chrome_download_dir().join("loose.bin"), b"de").unwrap();
            std::fs::create_dir_all(r.upload_dir(S1, U1)).unwrap();
            std::fs::write(r.upload_dir(S1, U1).join("u.bin"), b"f").unwrap();
        }
        assert!(files.sweep(SystemTime::now() + HOUR).is_empty());
        let s = files.sweep(SystemTime::now() + 25 * HOUR);
        assert_eq!(s.files_removed, 6);
        assert_eq!(s.bytes_freed, 12);
        assert_eq!(s.errors, 0);
        // A profile's own data is never in a janitor root.
        std::fs::create_dir_all(profiles.join("work/Default")).unwrap();
        std::fs::write(profiles.join("work/Default/Cookies"), b"c").unwrap();
        files.sweep(SystemTime::now() + 1000 * HOUR);
        assert!(profiles.join("work/Default/Cookies").exists());
    }

    #[test]
    fn a_shorter_keep_is_respected() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(
            &profiles,
            FilesConfig {
                files_keep_hours: 2,
                ..Default::default()
            },
        );
        let r = FileRoots::unattended(&profiles.join("default"));
        r.ensure().unwrap();
        std::fs::write(r.chrome_download_dir().join("f"), b"x").unwrap();
        assert!(files.sweep(SystemTime::now() + HOUR).is_empty());
        assert_eq!(files.sweep(SystemTime::now() + 3 * HOUR).files_removed, 1);
    }

    #[test]
    fn attended_the_janitor_touches_only_the_hexactra_folder() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let downloads = home.join("Downloads");
        let files = attended(&home);
        let roots = files.roots("default").unwrap();
        std::fs::create_dir_all(roots.download_dir(S1, 3)).unwrap();
        std::fs::write(roots.download_dir(S1, 3).join("agent.csv"), b"agent").unwrap();
        // The person's own files, beside `Hexactra/`: one at the top, one
        // in a folder of theirs, and a folder whose name starts the same.
        std::fs::write(downloads.join("taxes-2025.pdf"), b"mine").unwrap();
        std::fs::create_dir_all(downloads.join("Photos")).unwrap();
        std::fs::write(downloads.join("Photos/a.jpg"), b"jpg").unwrap();
        std::fs::create_dir_all(downloads.join("Hexactra-notes")).unwrap();
        std::fs::write(downloads.join("Hexactra-notes/n.txt"), b"n").unwrap();
        let before: Vec<_> = ["taxes-2025.pdf", "Photos/a.jpg", "Hexactra-notes/n.txt"]
            .iter()
            .map(|f| sha(&downloads.join(f)))
            .collect();
        let dir_before = std::fs::metadata(&downloads).unwrap().ino();

        // Long after everything is "old".
        let s = files.sweep(SystemTime::now() + 24 * 365 * HOUR);
        assert_eq!(s.files_removed, 1, "only the agent's file");
        assert_eq!(s.errors, 0);
        assert!(!roots.download_dir(S1, 3).exists());
        let after: Vec<_> = ["taxes-2025.pdf", "Photos/a.jpg", "Hexactra-notes/n.txt"]
            .iter()
            .map(|f| sha(&downloads.join(f)))
            .collect();
        assert_eq!(before, after);
        assert_eq!(std::fs::metadata(&downloads).unwrap().ino(), dir_before);
        // The folder itself stays for the person to see.
        assert!(downloads.join("Hexactra").is_dir());
        // Ending a session reaches no further either.
        files.end_session(S1);
        assert_eq!(before[0], sha(&downloads.join("taxes-2025.pdf")));
    }

    #[test]
    fn attended_a_hexactra_folder_that_is_a_link_is_never_entered() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let docs = home.join("Documents");
        std::fs::create_dir_all(docs.join(S1.to_string())).unwrap();
        std::fs::write(docs.join("will.pdf"), b"mine").unwrap();
        std::fs::write(docs.join(S1.to_string()).join("x"), b"mine").unwrap();
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        std::os::unix::fs::symlink(&docs, home.join("Downloads/Hexactra")).unwrap();
        let files = attended(&home);
        let s = files.sweep(SystemTime::now() + 24 * 365 * HOUR);
        assert_eq!(s.files_removed, 0);
        files.end_session(S1);
        assert!(docs.join("will.pdf").exists());
        assert!(docs.join(S1.to_string()).join("x").exists());
        let roots = files.roots("default").unwrap();
        assert_eq!(
            roots.open_download(Path::new("will.pdf")).unwrap_err(),
            ConfineError::NoRoot
        );
    }

    #[test]
    fn attended_mode_writes_no_preference_file() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let chrome = home.join(".config/google-chrome");
        std::fs::create_dir_all(chrome.join("Default")).unwrap();
        let prefs = chrome.join("Default/Preferences");
        std::fs::write(
            &prefs,
            br#"{"download":{"prompt_for_download":true},"profile":{"name":"Ana"}}"#,
        )
        .unwrap();
        std::fs::write(
            chrome.join("Local State"),
            br#"{"profile":{"last_used":"Default"}}"#,
        )
        .unwrap();
        let before = (sha(&prefs), sha(&chrome.join("Local State")));
        let listing = |d: &Path| {
            let mut v: Vec<_> = std::fs::read_dir(d)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            v.sort();
            v
        };
        let names = (listing(&chrome), listing(&chrome.join("Default")));

        // Everything the attended agent does with files: resolve the roots,
        // create its directories, stage, clean, end a session, check disk.
        let files = attended(&home);
        files.ensure();
        let roots = files.roots("default").unwrap();
        std::fs::create_dir_all(roots.download_dir(S1, 1)).unwrap();
        std::fs::write(roots.download_dir(S1, 1).join("a"), b"a").unwrap();
        roots.create_staged(S1, U1, "b").unwrap();
        files.sweep(SystemTime::now() + 25 * HOUR);
        files.end_session(S1);
        let _ = files.check_disk("default", 0);
        let _ = files.status_lines();

        // Byte for byte, same inode, same times: never written, never replaced.
        assert_eq!(before, (sha(&prefs), sha(&chrome.join("Local State"))));
        assert_eq!(names, (listing(&chrome), listing(&chrome.join("Default"))));
    }

    #[test]
    fn ending_a_session_removes_its_staging_and_its_downloads_only() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(&profiles, FilesConfig::default());
        let r = FileRoots::unattended(&profiles.join("default"));
        for s in [S1, S2] {
            let mut f = r.create_staged(s, U1, "upload.pdf").unwrap();
            std::io::Write::write_all(&mut f.file, b"1234").unwrap();
            std::fs::create_dir_all(r.download_dir(s, 5)).unwrap();
            std::fs::write(r.download_dir(s, 5).join("left.csv"), b"12").unwrap();
        }
        let s = files.end_session(S1);
        assert_eq!(s.dirs_removed, 2);
        assert_eq!(s.files_removed, 2);
        assert_eq!(s.bytes_freed, 6);
        assert_eq!(s.errors, 0);
        assert!(!r.session_staging(S1).exists());
        assert!(!r.session_downloads(S1).exists());
        // The other session on the same profile keeps everything.
        assert!(r.upload_dir(S2, U1).join("upload.pdf").exists());
        assert!(r.download_dir(S2, 5).join("left.csv").exists());
        // Ending it again, or a session with no files, is nothing to do.
        assert!(files.end_session(S1).is_empty());
        assert!(files.end_session(Uuid::from_u128(9)).is_empty());
    }

    #[test]
    fn node_disk_full_is_returned_under_the_floor() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        std::fs::create_dir_all(profiles.join("default")).unwrap();
        let roomy = NodeFiles::per_profile(
            &profiles,
            FilesConfig {
                files_min_free_bytes: 0,
                ..Default::default()
            },
        );
        assert_eq!(roomy.check_disk("default", 0), Ok(()));
        // A floor above what the disk has free.
        let free = disk::free_bytes(&profiles).unwrap();
        let full = NodeFiles::per_profile(
            &profiles,
            FilesConfig {
                files_min_free_bytes: free.saturating_add(1 << 30),
                ..Default::default()
            },
        );
        let e = full.check_disk("default", 0).unwrap_err();
        assert_eq!(e.code(), "NODE_DISK_FULL");
        assert!(e.to_string().starts_with("NODE_DISK_FULL"));
        // A file larger than the room above the floor.
        let e = roomy.check_disk("default", u64::MAX).unwrap_err();
        assert_eq!(e.code(), NODE_DISK_FULL);
        assert_eq!(
            roomy.check_disk("../x", 0).unwrap_err().code(),
            PATH_REFUSED
        );
        // The doctor line says so.
        let line = &full.status_lines()[0];
        assert!(line.starts_with("warn files default: "), "{line}");
        assert!(line.contains("downloads and uploads are refused"));
    }

    // #1157: downloads the browser gave to no session are counted per
    // profile, survive a browser restart, and are a Doctor warning while
    // recent; attended mode counts nothing (they are the person's).
    #[test]
    fn unattributed_downloads_are_counted_per_profile_and_warned_about_while_recent() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(
            &profiles,
            FilesConfig {
                files_min_free_bytes: 0,
                ..Default::default()
            },
        );
        for p in ["default", "work"] {
            std::fs::create_dir_all(FileRoots::unattended(&profiles.join(p)).chrome_download_dir())
                .unwrap();
        }
        let t0 = chrono::DateTime::parse_from_rfc3339("2026-11-30T10:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(files.unattributed("default"), None);
        assert_eq!(files.status_lines_at(t0).len(), 2);
        files.count_unattributed("default", 2, t0);
        files.count_unattributed("default", 0, t0 + chrono::Duration::hours(1));
        files.count_unattributed("default", 1, t0 + chrono::Duration::hours(2));
        let r = files.unattributed("default").unwrap();
        assert_eq!(
            (r.total, r.last_at),
            (3, Some(t0 + chrono::Duration::hours(2)))
        );
        let path = profiles
            .join("default/hexactra-files")
            .join(UNATTRIBUTED_FILE);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(files.unattributed("work"), None);
        let lines = files.status_lines_at(t0 + chrono::Duration::days(1));
        let warn: Vec<_> = lines.iter().filter(|l| l.starts_with("warn")).collect();
        assert_eq!(warn.len(), 1, "{lines:?}");
        assert_eq!(
            warn[0],
            "warn files default: 3 downloads could not be matched to one session and were not kept (the latest 2026-11-30 12:00 UTC); give each automation that downloads at the same time its own profile"
        );
        // A week later it is history: no warning.
        assert!(!files
            .status_lines_at(t0 + chrono::Duration::days(8))
            .iter()
            .any(|l| l.starts_with("warn")));
        // The janitor never removes it (it is not under a cleaned root).
        files.sweep(SystemTime::now() + 30 * 24 * HOUR);
        assert!(path.exists());
        // Attended mode: nothing is counted or written.
        let home = dir.path().join("home");
        let attended = attended(&home);
        attended.count_unattributed("default", 5, t0);
        assert_eq!(attended.unattributed("default"), None);
    }

    #[test]
    fn status_lines_hold_counts_and_sizes_never_names() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        let files = NodeFiles::per_profile(
            &profiles,
            FilesConfig {
                files_min_free_bytes: 0,
                ..Default::default()
            },
        );
        let r = FileRoots::unattended(&profiles.join("default"));
        std::fs::create_dir_all(r.download_dir(S1, 1)).unwrap();
        std::fs::write(
            r.download_dir(S1, 1).join("payslip-secret.pdf"),
            vec![0u8; 2048],
        )
        .unwrap();
        r.create_staged(S1, U1, "x").unwrap();
        let lines = files.status_lines();
        assert_eq!(lines.len(), 1);
        assert!(
            lines[0].starts_with(
                "ok   files default: downloads 1 files 2.0 KiB, staging 1 files 0 B, "
            ),
            "{}",
            lines[0]
        );
        assert!(
            lines[0].ends_with(&format!(
                "(downloads {}, staging {})",
                profiles.join("default/hexactra-files/downloads").display(),
                dir.path().join("hexactra-staging/default").display()
            )),
            "{}",
            lines[0]
        );
        assert!(!lines[0].contains("payslip"));
        assert_eq!(human(0), "0 B");
        assert_eq!(human(1536), "1.5 KiB");
        assert_eq!(human(3 * 1024 * 1024 * 1024), "3.0 GiB");
    }

    #[tokio::test(start_paused = true)]
    async fn the_janitor_runs_at_start_and_every_hour() {
        let dir = tempfile::tempdir().unwrap();
        let profiles = dir.path().join("profiles");
        std::fs::create_dir_all(profiles.join("default")).unwrap();
        let files = Arc::new(NodeFiles::per_profile(&profiles, FilesConfig::default()));
        let handle = files.spawn_janitor();
        let staging = dir.path().join("hexactra-staging/default");
        for _ in 0..200 {
            if staging.is_dir() {
                break;
            }
            // The pass runs on a blocking thread, in real time.
            std::thread::sleep(Duration::from_millis(2));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(staging.is_dir(), "the first pass ran at start");
        // Remove a directory; the next pass, an hour later, restores it.
        std::fs::remove_dir(&staging).unwrap();
        tokio::time::sleep(JANITOR_INTERVAL - Duration::from_secs(60)).await;
        assert!(!staging.is_dir(), "no pass before the hour");
        tokio::time::sleep(Duration::from_secs(120)).await;
        for _ in 0..200 {
            if staging.is_dir() {
                break;
            }
            // The pass runs on a blocking thread, in real time.
            std::thread::sleep(Duration::from_millis(2));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(staging.is_dir(), "a pass ran after an hour");
        handle.abort();
    }
}
