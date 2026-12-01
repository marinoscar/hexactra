//! The extension is current before a run's first action (E58.21, #1255).
//!
//! Google Chrome installs the Hexactra extension by policy and fetches its
//! updates itself. A browser that starts does not run a newer extension at
//! once: Chrome checks for updates some minutes after it starts, and an
//! update that arrives while the extension is busy (its native messaging
//! port is always open) waits on disk until the browser starts again. So a
//! node whose agent was updated kept the old extension for a whole run.
//!
//! When the pool has just started a profile's browser, it compares the
//! extension that connected with the released one (the `version` of the
//! `updates.xml` the policy's `update_url` names). When it is older, the
//! pool asks the extension to check for an update now (an extension that
//! knows `check_update` reloads itself into the new version), and watches
//! the profile's extension directory: once Chrome has the new version on
//! disk, the pool restarts that browser, which installs it. It waits at most
//! [`UPDATE_WAIT`]. It never touches a browser another action is using: it
//! runs right after the pool started the browser, holding the profile.

use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::sync::Mutex;
use tokio::time::Instant;

/// The default Chrome policy file `hexactra agent chrome setup` writes.
pub const DEFAULT_POLICY_FILE: &str = "/etc/opt/chrome/policies/managed/hexactra.json";

/// How long a start waits for the new extension.
pub const UPDATE_WAIT: Duration = Duration::from_secs(60);

/// How long a released version read from the update server is reused.
const RELEASED_TTL: Duration = Duration::from_secs(300);
/// How long a failed read is remembered before trying again.
const RELEASED_RETRY: Duration = Duration::from_secs(60);
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// Where the released extension version comes from.
#[derive(Debug, Clone, Default)]
pub enum ReleasedSource {
    /// No check (an unpacked extension, Chrome for Testing, tests).
    #[default]
    None,
    /// The Chrome policy file: its `update_url` for the extension.
    Policy(PathBuf),
    /// A fixed version (tests).
    Fixed(String),
}

/// The update settings of a pool.
#[derive(Debug, Clone)]
pub struct ExtensionUpdateConfig {
    pub source: ReleasedSource,
    /// How long a start waits for the new extension.
    pub wait: Duration,
}

impl Default for ExtensionUpdateConfig {
    fn default() -> Self {
        Self {
            source: ReleasedSource::None,
            wait: UPDATE_WAIT,
        }
    }
}

/// The released version, read once in a while.
#[derive(Default)]
pub struct ReleasedCache {
    last: Mutex<Option<(Instant, Option<String>)>>,
}

impl ReleasedCache {
    /// The released version, or `None` when it cannot be told now.
    pub async fn get(&self, source: &ReleasedSource) -> Option<String> {
        let policy = match source {
            ReleasedSource::None => return None,
            ReleasedSource::Fixed(v) => return Some(v.clone()),
            ReleasedSource::Policy(p) => p,
        };
        let mut last = self.last.lock().await;
        if let Some((at, v)) = last.as_ref() {
            let ttl = if v.is_some() {
                RELEASED_TTL
            } else {
                RELEASED_RETRY
            };
            if at.elapsed() < ttl {
                return v.clone();
            }
        }
        let v = match policy_update_url(policy) {
            Some(url) => fetch_released(&url).await,
            None => None,
        };
        *last = Some((Instant::now(), v.clone()));
        v
    }
}

/// The policy's `update_url` for the Hexactra extension (http or https).
pub fn policy_update_url(policy_file: &Path) -> Option<String> {
    let text = std::fs::read_to_string(policy_file).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let url = v["ExtensionSettings"][hexactra_core::bridge::EXTENSION_ID]["update_url"].as_str()?;
    (url.starts_with("https://") || url.starts_with("http://")).then(|| url.to_string())
}

async fn fetch_released(url: &str) -> Option<String> {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .build()
        .ok()?;
    let res = client.get(url).send().await.ok()?;
    if !res.status().is_success() {
        tracing::debug!(status = %res.status(), "extension update manifest not readable");
        return None;
    }
    let text = res.text().await.ok()?;
    updates_xml_version(&text)
}

/// The `version` of an `updates.xml`'s `<updatecheck>`.
pub fn updates_xml_version(xml: &str) -> Option<String> {
    let at = xml.find("<updatecheck")?;
    let tag = &xml[at..];
    let tag = &tag[..tag.find('>')?];
    let i = tag.find(" version=")? + " version=".len();
    let rest = &tag[i..];
    let quote = rest.chars().next().filter(|c| *c == '\'' || *c == '"')?;
    let end = rest[1..].find(quote)?;
    let v = &rest[1..1 + end];
    (!v.is_empty() && v.len() <= 40 && v.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .then(|| v.to_string())
}

/// `have` is at least `want`, by dotted numbers (a missing part counts as 0;
/// a part that is not a number counts as 0).
pub fn at_least(have: &str, want: &str) -> bool {
    let num = |s: &str| -> Vec<u64> {
        s.split(['.', '+'])
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let (a, b) = (num(have), num(want));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (
            a.get(i).copied().unwrap_or(0),
            b.get(i).copied().unwrap_or(0),
        );
        if x != y {
            return x > y;
        }
    }
    true
}

/// The newest extension version Chrome has on disk in a profile
/// (`Default/Extensions/<id>/<version>_<n>`): the installed one, or an
/// update that waits for the browser to start again.
pub fn newest_on_disk(profile_dir: &Path) -> Option<String> {
    let dir = profile_dir
        .join("Default")
        .join("Extensions")
        .join(hexactra_core::bridge::EXTENSION_ID);
    let mut best: Option<String> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some((v, _)) = name.rsplit_once('_') else {
            continue;
        };
        if v.is_empty() || !v.chars().all(|c| c.is_ascii_digit() || c == '.') {
            continue;
        }
        if best.as_deref().is_none_or(|b| !at_least(b, v)) {
            best = Some(v.to_string());
        }
    }
    best
}

/// `hexactra-agent doctor`'s extension line per profile (#1255):
/// `info extension <profile>: <newest version on disk>` (or `none`). The CLI
/// compares it with the released version.
pub fn doctor_lines(profiles_dir: &Path) -> Vec<String> {
    crate::signin::list_profiles(profiles_dir)
        .into_iter()
        .map(|name| {
            let v = newest_on_disk(&profiles_dir.join(&name));
            format!("info extension {name}: {}", v.as_deref().unwrap_or("none"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_version_of_an_update_manifest() {
        let xml = "<?xml version='1.0' encoding='UTF-8'?><gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'><app appid='x'><updatecheck codebase='https://e/x.crx' version='0.2.0.210'/></app></gupdate>";
        assert_eq!(updates_xml_version(xml).as_deref(), Some("0.2.0.210"));
        assert_eq!(
            updates_xml_version(r#"<updatecheck version="1.2" codebase="x"/>"#).as_deref(),
            Some("1.2")
        );
        assert_eq!(updates_xml_version("<gupdate/>"), None);
        assert_eq!(
            updates_xml_version("<updatecheck version='1;rm'/>"),
            None,
            "only a dotted number"
        );
    }

    #[test]
    fn compares_dotted_versions() {
        assert!(at_least("0.2.0.210", "0.2.0.201"));
        assert!(at_least("0.2.0.201", "0.2.0.201"));
        assert!(!at_least("0.2.0.201", "0.2.0.210"));
        assert!(at_least("0.2.0.10", "0.2.0"));
        assert!(!at_least("0.2.0", "0.2.0.1"));
        assert!(!at_least("fake", "0.2.0.1"));
    }

    #[test]
    fn reads_the_policys_update_url() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("hexactra.json");
        assert_eq!(policy_update_url(&f), None);
        std::fs::write(
            &f,
            serde_json::json!({ "ExtensionSettings": { hexactra_core::bridge::EXTENSION_ID: {
                "installation_mode": "force_installed",
                "update_url": "https://github.com/x/releases/download/agent-latest/updates.xml" } } })
            .to_string(),
        )
        .unwrap();
        assert_eq!(
            policy_update_url(&f).as_deref(),
            Some("https://github.com/x/releases/download/agent-latest/updates.xml")
        );
        std::fs::write(&f, r#"{"ExtensionSettings":{}}"#).unwrap();
        assert_eq!(policy_update_url(&f), None);
    }

    #[test]
    fn finds_the_newest_version_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(newest_on_disk(dir.path()), None);
        let ext = dir
            .path()
            .join("Default/Extensions")
            .join(hexactra_core::bridge::EXTENSION_ID);
        for v in ["0.2.0.201_0", "0.2.0.99_0", "Temp", "0.2.0.210_0"] {
            std::fs::create_dir_all(ext.join(v)).unwrap();
        }
        assert_eq!(newest_on_disk(dir.path()).as_deref(), Some("0.2.0.210"));
    }

    #[test]
    fn doctor_prints_each_profiles_extension() {
        let dir = tempfile::tempdir().unwrap();
        let ext = dir
            .path()
            .join("work/Default/Extensions")
            .join(hexactra_core::bridge::EXTENSION_ID)
            .join("0.2.0.201_0");
        std::fs::create_dir_all(ext).unwrap();
        std::fs::create_dir_all(dir.path().join("default")).unwrap();
        assert_eq!(
            doctor_lines(dir.path()),
            vec![
                "info extension default: none".to_string(),
                "info extension work: 0.2.0.201".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn the_released_version_comes_from_the_source() {
        let c = ReleasedCache::default();
        assert_eq!(c.get(&ReleasedSource::None).await, None);
        assert_eq!(
            c.get(&ReleasedSource::Fixed("1.2".into())).await.as_deref(),
            Some("1.2")
        );
        // A policy without a URL: unknown, never an error.
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            c.get(&ReleasedSource::Policy(dir.path().join("none.json")))
                .await,
            None
        );
    }
}
