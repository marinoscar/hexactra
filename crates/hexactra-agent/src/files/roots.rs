//! Where agent files live on a node (E57.9, #1143; layout fixed by
//! `docs/decisions/agent-files.md`, section 10).
//!
//! | Mode | Chrome's download directory | A routed download | Upload staging |
//! |---|---|---|---|
//! | Unattended | `<profile dir>/hexactra-files/downloads` | `.../downloads/Hexactra/<session>/<download id>/<name>` | `<profile dir>/hexactra-files/staging/<session>/<upload id>/<name>` |
//! | Attended | the person's own (read, never written) | `<their Downloads>/Hexactra/<session>/<download id>/<name>` | `${XDG_CACHE_HOME:-~/.cache}/hexactra/staging/<session>/<upload id>/<name>` |
//!
//! Every path is built here from ids (a session id, Chrome's download id, an
//! upload id): no model text and no page text becomes a directory name.

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::confine::{segment, ConfineError, ConfinedFile, Root};

/// Directory under a profile that holds its agent files (unattended).
pub const FILES_DIR: &str = "hexactra-files";
/// Chrome's download directory under [`FILES_DIR`] (unattended).
pub const DOWNLOADS_DIR: &str = "downloads";
/// Upload staging under [`FILES_DIR`] (unattended) or the cache (attended).
pub const STAGING_DIR: &str = "staging";
/// The folder the extension routes attributed downloads into, in both
/// modes. Exactly this spelling: it is what a person sees in their own
/// Downloads folder.
pub const ROUTED_DIR: &str = "Hexactra";

/// Which layout a set of roots follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilesMode {
    /// The agent launches Chrome on a profile it owns.
    Unattended,
    /// The agent attaches to the person's own Chrome.
    Attended,
}

/// A directory the janitor cleans. The directory itself always stays.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JanitorRoot {
    pub dir: PathBuf,
    /// A direct child that is not touched here (it is a root of its own).
    pub keep_child: Option<&'static str>,
}

/// The directories of one browser (one profile, or the person's Chrome).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRoots {
    mode: FilesMode,
    chrome_download_dir: PathBuf,
    staging_root: PathBuf,
}

impl FileRoots {
    /// An unattended profile's directories, under its own profile directory.
    pub fn unattended(profile_dir: &Path) -> Self {
        let base = profile_dir.join(FILES_DIR);
        Self {
            mode: FilesMode::Unattended,
            chrome_download_dir: base.join(DOWNLOADS_DIR),
            staging_root: base.join(STAGING_DIR),
        }
    }

    /// The attended directories: the person's download directory (only its
    /// `Hexactra` subfolder is ever touched) and a staging directory in
    /// their cache.
    pub fn attended(env: &AttendedEnv) -> Self {
        Self {
            mode: FilesMode::Attended,
            chrome_download_dir: env.download_dir(),
            staging_root: env.cache_home().join("hexactra").join(STAGING_DIR),
        }
    }

    pub fn mode(&self) -> FilesMode {
        self.mode
    }

    /// The directory Chrome downloads into. Unattended: the agent's own
    /// (written to the profile's `Preferences` before launch). Attended:
    /// the person's, which the agent never writes to outside `Hexactra/`.
    pub fn chrome_download_dir(&self) -> &Path {
        &self.chrome_download_dir
    }

    /// The download root every routed download is confined to:
    /// `<Chrome's download directory>/Hexactra`.
    pub fn download_root(&self) -> PathBuf {
        self.chrome_download_dir.join(ROUTED_DIR)
    }

    /// `<download root>/<session>`: everything one session downloaded.
    pub fn session_downloads(&self, session: Uuid) -> PathBuf {
        self.download_root().join(session.to_string())
    }

    /// `<download root>/<session>/<download id>`: the one directory Chrome
    /// writes a routed download into (`download_id` is `DownloadItem.id`).
    pub fn download_dir(&self, session: Uuid, download_id: u64) -> PathBuf {
        self.session_downloads(session)
            .join(download_id.to_string())
    }

    /// `<download root>/<session>/native-<id>`: a file saved through a
    /// native Save dialog (#1148).
    pub fn native_save_dir(&self, session: Uuid, id: Uuid) -> PathBuf {
        self.session_downloads(session).join(format!("native-{id}"))
    }

    /// The root of upload staging for this browser.
    pub fn staging_root(&self) -> &Path {
        &self.staging_root
    }

    /// `<staging>/<session>`: everything staged for one session.
    pub fn session_staging(&self, session: Uuid) -> PathBuf {
        self.staging_root.join(session.to_string())
    }

    /// `<staging>/<session>/<upload id>`: the files of one `upload_file`.
    pub fn upload_dir(&self, session: Uuid, upload_id: Uuid) -> PathBuf {
        self.session_staging(session).join(upload_id.to_string())
    }

    /// The directories the janitor may clean, and nothing above them.
    /// Unattended: the download root, Chrome's download directory around it
    /// (a download the extension did not route lands there) and staging.
    /// Attended: only `Hexactra/` inside the person's Downloads, and
    /// staging. Each directory itself is kept.
    pub fn janitor_roots(&self) -> Vec<JanitorRoot> {
        let whole = |dir: PathBuf| JanitorRoot {
            dir,
            keep_child: None,
        };
        match self.mode {
            FilesMode::Unattended => vec![
                whole(self.download_root()),
                JanitorRoot {
                    dir: self.chrome_download_dir.clone(),
                    keep_child: Some(ROUTED_DIR),
                },
                whole(self.staging_root.clone()),
            ],
            FilesMode::Attended => {
                vec![
                    whole(self.download_root()),
                    whole(self.staging_root.clone()),
                ]
            }
        }
    }

    /// Create the directories the agent owns, 0700. Attended mode creates
    /// only staging: Chrome makes `Hexactra/` in the person's Downloads when
    /// the first routed download arrives, and nothing else of theirs is
    /// touched.
    pub fn ensure(&self) -> std::io::Result<()> {
        match self.mode {
            FilesMode::Unattended => {
                if let Some(base) = self.staging_root.parent() {
                    make_private(base)?;
                }
                make_private(&self.chrome_download_dir)?;
                make_private(&self.download_root())?;
                make_private(&self.staging_root)
            }
            FilesMode::Attended => {
                if let Some(base) = self.staging_root.parent() {
                    make_private(base)?;
                }
                make_private(&self.staging_root)
            }
        }
    }

    /// Open a downloaded file for reading. `reported` is the path the
    /// extension reported (untrusted): it must be a regular file inside the
    /// download root, reached through no link.
    pub fn open_download(&self, reported: &Path) -> Result<ConfinedFile, ConfineError> {
        Root::open(&self.download_root())?.open_regular(reported)
    }

    /// [`Self::open_download`], and the file must be inside `session`'s own
    /// directory: one session never reads another's download.
    pub fn open_session_download(
        &self,
        session: Uuid,
        reported: &Path,
    ) -> Result<ConfinedFile, ConfineError> {
        let root = Root::open(&self.download_root())?;
        let parts = root.relative(reported)?;
        if parts.first().and_then(|p| p.to_str()) != Some(session.to_string().as_str()) {
            return Err(ConfineError::Escapes);
        }
        root.open_regular(reported)
    }

    /// Delete a downloaded file (after its bytes were transferred).
    pub fn remove_download(&self, reported: &Path) -> Result<bool, ConfineError> {
        Root::open(&self.download_root())?.remove_file(reported)
    }

    /// Create `<staging>/<session>/<upload id>/<name>` (0600, directories
    /// 0700) for writing. `name` must be one safe path component.
    pub fn create_staged(
        &self,
        session: Uuid,
        upload_id: Uuid,
        name: &str,
    ) -> Result<ConfinedFile, ConfineError> {
        segment(name)?;
        self.ensure()
            .map_err(|e| ConfineError::Io(e.kind().to_string()))?;
        Root::open(&self.staging_root)?
            .create_new(&[&session.to_string(), &upload_id.to_string()], name)
    }

    /// Delete one upload's staging directory. `Ok(false)`: nothing there.
    pub fn remove_upload(&self, session: Uuid, upload_id: Uuid) -> Result<bool, ConfineError> {
        match Root::open(&self.staging_root) {
            Ok(r) => r.remove_dir_all(&[&session.to_string(), &upload_id.to_string()]),
            Err(ConfineError::NoRoot) => Ok(false),
            Err(e) => Err(e),
        }
    }
}

fn make_private(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    match std::fs::symlink_metadata(dir) {
        Ok(m) if m.is_dir() => {
            if m.permissions().mode() & 0o777 != 0o700 {
                std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
            }
            Ok(())
        }
        Ok(_) => Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "an agent files directory is a link or a file",
        )),
        Err(_) => std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir),
    }
}

/// What the attended layout is resolved from. Read once at agent start.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AttendedEnv {
    /// `$HOME`.
    pub home: PathBuf,
    /// `$XDG_CONFIG_HOME`, when set.
    pub xdg_config_home: Option<PathBuf>,
    /// `$XDG_CACHE_HOME`, when set.
    pub xdg_cache_home: Option<PathBuf>,
    /// `$CHROME_USER_DATA_DIR`, when set (Chrome's own variable).
    pub chrome_user_data_dir: Option<PathBuf>,
    /// The owner's explicit download directory (`--downloads-dir`), for a
    /// Chrome whose settings the agent cannot find.
    pub downloads_override: Option<PathBuf>,
}

impl AttendedEnv {
    /// From this process's environment.
    pub fn from_process(downloads_override: Option<PathBuf>) -> Self {
        let var = |k: &str| {
            std::env::var_os(k)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        Self {
            home: var("HOME").unwrap_or_else(|| PathBuf::from(".")),
            xdg_config_home: var("XDG_CONFIG_HOME"),
            xdg_cache_home: var("XDG_CACHE_HOME"),
            chrome_user_data_dir: var("CHROME_USER_DATA_DIR"),
            downloads_override,
        }
    }

    fn config_home(&self) -> PathBuf {
        self.xdg_config_home
            .clone()
            .unwrap_or_else(|| self.home.join(".config"))
    }

    fn cache_home(&self) -> PathBuf {
        self.xdg_cache_home
            .clone()
            .unwrap_or_else(|| self.home.join(".cache"))
    }

    /// The person's Chrome `Preferences` file, if one is found: the profile
    /// Chrome used last (`Local State`, `profile.last_used`), in Google
    /// Chrome's user data directory, else Chromium's.
    pub fn person_preferences(&self) -> Option<PathBuf> {
        let mut dirs = Vec::new();
        if let Some(d) = &self.chrome_user_data_dir {
            dirs.push(d.clone());
        }
        let config = self.config_home();
        dirs.push(config.join("google-chrome"));
        dirs.push(config.join("chromium"));
        for dir in dirs {
            let last_used = read_json(&dir.join("Local State"))
                .and_then(|v| {
                    v.pointer("/profile/last_used")
                        .and_then(|p| p.as_str())
                        .map(str::to_string)
                })
                .filter(|p| segment(p).is_ok())
                .unwrap_or_else(|| "Default".to_string());
            for profile in [last_used.as_str(), "Default"] {
                let prefs = dir.join(profile).join("Preferences");
                if prefs.is_file() {
                    return Some(prefs);
                }
            }
        }
        None
    }

    /// The person's download directory: the override, else
    /// `download.default_directory` from their `Preferences` (read only),
    /// else the XDG download directory, else `~/Downloads`.
    pub fn download_dir(&self) -> PathBuf {
        if let Some(d) = self.downloads_override.as_ref().filter(|d| d.is_absolute()) {
            return d.clone();
        }
        let from_chrome = self
            .person_preferences()
            .and_then(|p| read_json(&p))
            .and_then(|v| {
                v.pointer("/download/default_directory")
                    .and_then(|d| d.as_str())
                    .map(PathBuf::from)
            })
            .filter(|d| d.is_absolute());
        if let Some(d) = from_chrome {
            return d;
        }
        self.xdg_download_dir()
            .unwrap_or_else(|| self.home.join("Downloads"))
    }

    /// `XDG_DOWNLOAD_DIR` from `user-dirs.dirs` (the file `xdg-user-dirs`
    /// writes), read directly: nothing is run.
    fn xdg_download_dir(&self) -> Option<PathBuf> {
        let text = std::fs::read_to_string(self.config_home().join("user-dirs.dirs")).ok()?;
        for line in text.lines() {
            let Some(v) = line.trim().strip_prefix("XDG_DOWNLOAD_DIR=") else {
                continue;
            };
            let v = v.trim().trim_matches('"');
            let path = match v.strip_prefix("$HOME") {
                Some(rest) => self.home.join(rest.trim_start_matches('/')),
                None => PathBuf::from(v),
            };
            // `$HOME/` alone means "no download directory": not used.
            if path.is_absolute() && path != self.home {
                return Some(path);
            }
        }
        None
    }
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;

    const S1: Uuid = Uuid::from_u128(0x1111_1111_1111_4111_8111_1111_1111_1111);
    const S2: Uuid = Uuid::from_u128(0x2222_2222_2222_4222_8222_2222_2222_2222);
    const U1: Uuid = Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333);

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn two_unattended_profiles_get_two_different_download_roots() {
        let dir = tempfile::tempdir().unwrap();
        let a = FileRoots::unattended(&dir.path().join("profiles/travel"));
        let b = FileRoots::unattended(&dir.path().join("profiles/work"));
        assert_ne!(a.chrome_download_dir(), b.chrome_download_dir());
        assert_ne!(a.download_root(), b.download_root());
        assert_ne!(a.staging_root(), b.staging_root());
        assert_eq!(
            a.chrome_download_dir(),
            dir.path().join("profiles/travel/hexactra-files/downloads")
        );
        assert_eq!(
            a.download_root(),
            dir.path()
                .join("profiles/travel/hexactra-files/downloads/Hexactra")
        );
        assert_eq!(
            a.download_dir(S1, 42),
            dir.path().join(format!(
                "profiles/travel/hexactra-files/downloads/Hexactra/{S1}/42"
            ))
        );
        assert_eq!(
            a.upload_dir(S1, U1),
            dir.path()
                .join(format!("profiles/travel/hexactra-files/staging/{S1}/{U1}"))
        );
        assert_eq!(
            a.native_save_dir(S1, U1),
            a.session_downloads(S1).join(format!("native-{U1}"))
        );
        // Neither profile's root is inside the other's.
        assert!(!a.download_root().starts_with(b.chrome_download_dir()));
        assert!(!b.download_root().starts_with(a.chrome_download_dir()));
    }

    #[test]
    fn unattended_directories_are_created_private() {
        let dir = tempfile::tempdir().unwrap();
        let r = FileRoots::unattended(&dir.path().join("p"));
        r.ensure().unwrap();
        for d in [
            dir.path().join("p/hexactra-files"),
            r.chrome_download_dir().to_path_buf(),
            r.download_root(),
            r.staging_root().to_path_buf(),
        ] {
            assert_eq!(mode(&d), 0o700, "{}", d.display());
        }
        // A directory someone loosened is tightened again.
        std::fs::set_permissions(r.staging_root(), std::fs::Permissions::from_mode(0o755)).unwrap();
        r.ensure().unwrap();
        assert_eq!(mode(r.staging_root()), 0o700);
    }

    fn env(home: &Path) -> AttendedEnv {
        AttendedEnv {
            home: home.to_path_buf(),
            ..Default::default()
        }
    }

    #[test]
    fn attended_roots_are_the_hexactra_subfolder_and_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let r = FileRoots::attended(&env(&home));
        assert_eq!(r.mode(), FilesMode::Attended);
        assert_eq!(r.chrome_download_dir(), home.join("Downloads"));
        assert_eq!(r.download_root(), home.join("Downloads/Hexactra"));
        assert_eq!(r.staging_root(), home.join(".cache/hexactra/staging"));
        assert_eq!(
            r.janitor_roots()
                .into_iter()
                .map(|j| (j.dir, j.keep_child))
                .collect::<Vec<_>>(),
            vec![
                (home.join("Downloads/Hexactra"), None),
                (home.join(".cache/hexactra/staging"), None)
            ]
        );
        // Never the person's Downloads folder itself, nor anything above.
        assert!(r.janitor_roots().iter().all(
            |j| j.dir != home.join("Downloads") && !home.join("Downloads").starts_with(&j.dir)
        ));
        let mut e = env(&home);
        e.xdg_cache_home = Some(dir.path().join("cache"));
        assert_eq!(
            FileRoots::attended(&e).staging_root(),
            dir.path().join("cache/hexactra/staging")
        );
        // Creating the attended directories makes staging only: nothing in
        // the person's Downloads.
        std::fs::create_dir_all(home.join("Downloads")).unwrap();
        r.ensure().unwrap();
        assert_eq!(mode(r.staging_root()), 0o700);
        assert!(!home.join("Downloads/Hexactra").exists());
    }

    #[test]
    fn attended_download_dir_is_read_from_the_persons_chrome_then_xdg() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let chrome = home.join(".config/google-chrome");
        std::fs::create_dir_all(chrome.join("Profile 2")).unwrap();
        std::fs::create_dir_all(chrome.join("Default")).unwrap();
        // XDG only.
        std::fs::write(
            home.join(".config/user-dirs.dirs"),
            "# comment\nXDG_DESKTOP_DIR=\"$HOME/Bureau\"\nXDG_DOWNLOAD_DIR=\"$HOME/Téléchargements\"\n",
        )
        .unwrap();
        assert_eq!(env(&home).download_dir(), home.join("Téléchargements"));
        // The Default profile's setting wins over XDG.
        std::fs::write(
            chrome.join("Default/Preferences"),
            r#"{"download":{"default_directory":"/data/ana/dl"}}"#,
        )
        .unwrap();
        assert_eq!(env(&home).download_dir(), PathBuf::from("/data/ana/dl"));
        // The profile Chrome used last wins over Default.
        std::fs::write(
            chrome.join("Local State"),
            r#"{"profile":{"last_used":"Profile 2"}}"#,
        )
        .unwrap();
        std::fs::write(
            chrome.join("Profile 2/Preferences"),
            r#"{"download":{"default_directory":"/data/ana/work"}}"#,
        )
        .unwrap();
        assert_eq!(env(&home).download_dir(), PathBuf::from("/data/ana/work"));
        // A profile name that is a path is not used.
        std::fs::write(
            chrome.join("Local State"),
            r#"{"profile":{"last_used":"../../etc"}}"#,
        )
        .unwrap();
        assert_eq!(env(&home).download_dir(), PathBuf::from("/data/ana/dl"));
        // A relative or missing setting falls back.
        std::fs::write(
            chrome.join("Default/Preferences"),
            r#"{"download":{"default_directory":"dl"}}"#,
        )
        .unwrap();
        assert_eq!(env(&home).download_dir(), home.join("Téléchargements"));
        // The owner's override wins over everything.
        let mut e = env(&home);
        e.downloads_override = Some(PathBuf::from("/mnt/dl"));
        assert_eq!(e.download_dir(), PathBuf::from("/mnt/dl"));
        // Nothing at all: ~/Downloads.
        assert_eq!(
            env(&dir.path().join("nobody")).download_dir(),
            dir.path().join("nobody/Downloads")
        );
    }

    #[test]
    fn resolving_the_attended_roots_writes_nothing_to_the_persons_chrome() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home/ana");
        let prefs = home.join(".config/google-chrome/Default/Preferences");
        std::fs::create_dir_all(prefs.parent().unwrap()).unwrap();
        let body =
            br#"{"download":{"default_directory":"/data/dl","prompt_for_download":true},"x":1}"#;
        std::fs::write(&prefs, body).unwrap();
        let before = std::fs::metadata(&prefs).unwrap().modified().unwrap();
        let r = FileRoots::attended(&env(&home));
        r.ensure().unwrap();
        assert_eq!(r.chrome_download_dir(), Path::new("/data/dl"));
        assert_eq!(std::fs::read(&prefs).unwrap(), body);
        assert_eq!(
            std::fs::metadata(&prefs).unwrap().modified().unwrap(),
            before
        );
    }

    #[test]
    fn a_reported_download_is_confined_to_the_root_and_to_its_session() {
        let dir = tempfile::tempdir().unwrap();
        let r = FileRoots::unattended(&dir.path().join("p"));
        r.ensure().unwrap();
        let d = r.download_dir(S1, 7);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("a.csv"), b"1").unwrap();
        // Chrome's own unrouted file, beside `Hexactra/`.
        std::fs::write(r.chrome_download_dir().join("loose.bin"), b"x").unwrap();

        assert_eq!(r.open_download(&d.join("a.csv")).unwrap().len, 1);
        assert!(r.open_session_download(S1, &d.join("a.csv")).is_ok());
        assert_eq!(
            r.open_session_download(S2, &d.join("a.csv")).unwrap_err(),
            ConfineError::Escapes
        );
        assert_eq!(
            r.open_download(&r.chrome_download_dir().join("loose.bin"))
                .unwrap_err(),
            ConfineError::Escapes
        );
        assert_eq!(
            r.open_download(Path::new("/etc/passwd")).unwrap_err(),
            ConfineError::Escapes
        );
        assert_eq!(r.remove_download(&d.join("a.csv")), Ok(true));
        assert!(!d.join("a.csv").exists());
    }

    #[test]
    fn a_staged_file_is_private_and_its_upload_directory_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let r = FileRoots::unattended(&dir.path().join("p"));
        let mut f = r.create_staged(S1, U1, "año 報告 📄.csv").unwrap();
        f.file.write_all(b"x").unwrap();
        assert_eq!(
            f.path.parent().unwrap(),
            r.upload_dir(S1, U1).canonicalize().unwrap()
        );
        assert_eq!(mode(&f.path), 0o600);
        assert_eq!(mode(&r.session_staging(S1)), 0o700);
        assert_eq!(
            r.create_staged(S1, U1, "../../x").unwrap_err(),
            ConfineError::BadName
        );
        assert_eq!(r.remove_upload(S1, U1), Ok(true));
        assert!(!r.upload_dir(S1, U1).exists());
        assert_eq!(r.remove_upload(S1, U1), Ok(false));
    }
}
