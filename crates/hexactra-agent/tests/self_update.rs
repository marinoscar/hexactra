//! Automatic agent updates (#1296): only a checksummed, newer bundle from the
//! configured release is installed, and never while a session is open.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use hexactra_agent::self_update::{
    apply, ApplyOptions, BundleInfo, DirRelease, Install, Installer, Outcome, Release, Shared,
    UpdateRecord, Updater, UpdaterConfig, BUNDLE_NAME, RESULT_FILE,
};
use hexactra_client::NodeHint;
use hexactra_core::remote::{AutoUpdateResult, AutoUpdateState};
use sha2::{Digest, Sha256};
use uuid::Uuid;

fn sha(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// Writes an unpacked bundle into `dir` (its BUNDLE.json lists every file).
fn bundle(dir: &Path, commit: &str, built_at: &str) {
    let files = [
        ("bin/hexactra-agent", format!("agent {commit}")),
        ("bin/hexactra-native-host", "native host".to_string()),
        (
            "extension/manifest.json",
            r#"{"version":"0.2.0"}"#.to_string(),
        ),
    ];
    let mut listed = serde_json::Map::new();
    for (rel, body) in &files {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        listed.insert(rel.to_string(), sha(body.as_bytes()).into());
    }
    let info = serde_json::json!({ "name": BUNDLE_NAME, "version": "0.2.0", "commit": commit, "builtAt": built_at, "files": listed });
    std::fs::write(
        dir.join("BUNDLE.json"),
        serde_json::to_vec_pretty(&info).unwrap(),
    )
    .unwrap();
}

/// A release directory with one bundle, as CI publishes it. `tamper` changes a
/// file after BUNDLE.json was written.
fn release(dir: &Path, commit: &str, built_at: &str, tamper: bool) -> PathBuf {
    let stage = dir.join("stage");
    bundle(&stage.join(BUNDLE_NAME), commit, built_at);
    if tamper {
        std::fs::write(stage.join(BUNDLE_NAME).join("bin/hexactra-agent"), "evil").unwrap();
    }
    let out = dir.join("release");
    std::fs::create_dir_all(&out).unwrap();
    let archive = out.join(format!("{BUNDLE_NAME}.tar.gz"));
    let st = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&archive)
        .arg("-C")
        .arg(&stage)
        .arg(BUNDLE_NAME)
        .status()
        .unwrap();
    assert!(st.success());
    let digest = sha(&std::fs::read(&archive).unwrap());
    std::fs::write(
        out.join(format!("{BUNDLE_NAME}.tar.gz.sha256")),
        format!("{digest}  {BUNDLE_NAME}.tar.gz\n"),
    )
    .unwrap();
    out
}

/// An attended install: `agent/versions/<id>` and `agent/current`.
fn attended_install(dir: &Path, commit: &str, built_at: &str) -> Install {
    let versions = dir.join("agent/versions");
    let own = versions.join(format!("0.2.0-{}", &commit[..7]));
    bundle(&own, commit, built_at);
    std::os::unix::fs::symlink(&own, dir.join("agent/current")).unwrap();
    Install::locate(&dir.join("agent/current/bin/hexactra-agent")).expect("located")
}

/// Counts archive downloads.
struct Counting {
    inner: DirRelease,
    archives: AtomicUsize,
}

#[async_trait::async_trait]
impl Release for Counting {
    async fn checksum(&self) -> anyhow::Result<String> {
        self.inner.checksum().await
    }
    async fn archive(&self) -> anyhow::Result<Vec<u8>> {
        self.archives.fetch_add(1, Ordering::SeqCst);
        self.inner.archive().await
    }
}

fn counting(dir: PathBuf) -> Counting {
    Counting {
        inner: DirRelease(dir),
        archives: AtomicUsize::new(0),
    }
}

fn updater(dir: &Path, install: Install) -> (Updater, Arc<Shared>) {
    let shared = Arc::new(Shared::default());
    let cfg = UpdaterConfig {
        installer: Some(Installer::SelfInstall {
            install,
            state_file: dir.join("config/auto-update.json"),
        }),
        pause_file: dir.join("config/auto-update-paused"),
        gate_timeout: Duration::from_secs(3),
        request_timeout: Duration::from_secs(3),
        poll_every: Duration::from_millis(20),
    };
    (Updater::new(cfg, shared.clone()), shared)
}

/// The poll loop: polls keep coming back, each with the fabric's hint.
fn fabric(shared: Arc<Shared>, sessions: u32) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            let sent = shared.updating();
            tokio::time::sleep(Duration::from_millis(30)).await;
            shared.polled(
                Some(NodeHint {
                    required: 1,
                    latest: 1,
                    sessions,
                }),
                sent,
            );
        }
    })
}

const OLD: &str = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW: &str = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

#[tokio::test]
async fn installs_a_newer_checksummed_bundle_between_runs() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let rel = counting(release(dir.path(), NEW, "2026-12-02T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    let poller = fabric(shared.clone(), 0);
    assert_eq!(
        u.check(&rel).await,
        Outcome::Installed {
            to: "0.2.0-2222222".into()
        }
    );
    poller.abort();
    let current = std::fs::canonicalize(dir.path().join("agent/current")).unwrap();
    assert_eq!(current, dir.path().join("agent/versions/0.2.0-2222222"));
    assert_eq!(BundleInfo::read(&current).unwrap().commit, NEW);
    // The previous bundle is kept, the state says what happened, and the node
    // stays out of placement until the restart.
    assert!(dir
        .path()
        .join("agent/versions/0.2.0-1111111/BUNDLE.json")
        .exists());
    let rec = UpdateRecord::read(&dir.path().join("config/auto-update.json")).unwrap();
    assert_eq!(rec.result, AutoUpdateResult::Installed);
    assert_eq!(rec.from.as_deref(), Some("0.2.0-1111111"));
    assert_eq!(rec.to.as_deref(), Some("0.2.0-2222222"));
    assert!(shared.updating());
    let report = shared.report(None);
    assert_eq!(report.auto_update, AutoUpdateState::On);
    assert_eq!(report.last_result, Some(AutoUpdateResult::Installed));
}

#[tokio::test]
async fn a_checksum_mismatch_installs_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let out = release(dir.path(), NEW, "2026-12-02T00:00:00Z", false);
    std::fs::write(
        out.join(format!("{BUNDLE_NAME}.tar.gz.sha256")),
        format!("{}  x\n", "0".repeat(64)),
    )
    .unwrap();
    let (u, shared) = updater(dir.path(), install);
    let poller = fabric(shared.clone(), 0);
    let got = u.check(&DirRelease(out)).await;
    poller.abort();
    assert!(
        matches!(&got, Outcome::Failed(d) if d.contains("checksum mismatch")),
        "{got:?}"
    );
    assert_eq!(
        std::fs::canonicalize(dir.path().join("agent/current")).unwrap(),
        dir.path().join("agent/versions/0.2.0-1111111")
    );
    assert!(!dir.path().join("agent/versions/0.2.0-2222222").exists());
    assert!(!shared.updating());
    // No staging directory is left behind.
    let left: Vec<_> = std::fs::read_dir(dir.path().join("agent/versions"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(left.len(), 1, "{left:?}");
}

#[tokio::test]
async fn a_file_that_does_not_match_bundle_json_installs_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let out = release(dir.path(), NEW, "2026-12-02T00:00:00Z", true);
    let (u, shared) = updater(dir.path(), install);
    let poller = fabric(shared.clone(), 0);
    let got = u.check(&DirRelease(out)).await;
    poller.abort();
    assert!(
        matches!(&got, Outcome::Failed(d) if d.contains("does not match BUNDLE.json")),
        "{got:?}"
    );
    assert!(!dir.path().join("agent/versions/0.2.0-2222222").exists());
}

#[tokio::test]
async fn never_while_the_agent_runs_a_session() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let rel = counting(release(dir.path(), NEW, "2026-12-02T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    let poller = fabric(shared.clone(), 0);
    // An operation of a session is in flight.
    let (op, session) = (Uuid::new_v4(), Uuid::new_v4());
    shared.activity.lock().unwrap().begin(
        op,
        Some(session),
        Instant::now() - Duration::from_secs(600),
    );
    assert_eq!(u.check(&rel).await, Outcome::Waiting);
    // Its result is reported, but the session is still open.
    shared
        .activity
        .lock()
        .unwrap()
        .end(op, Instant::now() - Duration::from_secs(600));
    assert_eq!(u.check(&rel).await, Outcome::Waiting);
    assert_eq!(rel.archives.load(Ordering::SeqCst), 0, "nothing downloaded");
    assert!(!shared.updating());
    assert_eq!(
        shared.report(None).last_result,
        Some(AutoUpdateResult::Waiting)
    );
    // The session ends; the node is quiet: now it installs.
    shared
        .activity
        .lock()
        .unwrap()
        .closed(session, Instant::now() - Duration::from_secs(600));
    assert!(matches!(u.check(&rel).await, Outcome::Installed { .. }));
    poller.abort();
}

#[tokio::test]
async fn never_while_the_fabric_counts_a_session_on_the_node() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let rel = counting(release(dir.path(), NEW, "2026-12-02T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    // The agent saw nothing, but a session was opened on the node just before
    // the fabric stopped placing new ones.
    let poller = fabric(shared.clone(), 1);
    assert_eq!(u.check(&rel).await, Outcome::Waiting);
    poller.abort();
    assert_eq!(rel.archives.load(Ordering::SeqCst), 0);
    assert!(!shared.updating(), "the node takes sessions again");
    assert_eq!(
        std::fs::canonicalize(dir.path().join("agent/current")).unwrap(),
        dir.path().join("agent/versions/0.2.0-1111111")
    );
}

#[tokio::test]
async fn without_the_fabric_confirming_nothing_is_installed() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let rel = counting(release(dir.path(), NEW, "2026-12-02T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    // No poll comes back (the fabric is unreachable).
    assert_eq!(u.check(&rel).await, Outcome::Waiting);
    assert_eq!(rel.archives.load(Ordering::SeqCst), 0);
    assert!(!shared.updating());
}

#[tokio::test]
async fn an_older_release_is_not_installed_and_the_same_one_is_not_downloaded_again() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), NEW, "2026-12-02T00:00:00Z");
    let rel = counting(release(dir.path(), OLD, "2026-12-01T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    let poller = fabric(shared.clone(), 0);
    assert_eq!(u.check(&rel).await, Outcome::Current);
    assert_eq!(u.check(&rel).await, Outcome::Current);
    poller.abort();
    assert_eq!(
        rel.archives.load(Ordering::SeqCst),
        1,
        "the second check reads only the checksum"
    );
    assert_eq!(
        std::fs::canonicalize(dir.path().join("agent/current")).unwrap(),
        dir.path().join("agent/versions/0.2.0-2222222")
    );
    assert!(!shared.updating());
}

#[tokio::test]
async fn paused_on_the_node_checks_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let install = attended_install(dir.path(), OLD, "2026-12-01T00:00:00Z");
    let rel = counting(release(dir.path(), NEW, "2026-12-02T00:00:00Z", false));
    let (u, shared) = updater(dir.path(), install);
    std::fs::create_dir_all(dir.path().join("config")).unwrap();
    std::fs::write(dir.path().join("config/auto-update-paused"), "").unwrap();
    assert_eq!(u.check(&rel).await, Outcome::Paused);
    assert_eq!(rel.archives.load(Ordering::SeqCst), 0);
    assert_eq!(shared.report(None).auto_update, AutoUpdateState::Paused);
}

#[tokio::test]
async fn the_unattended_root_unit_installs_and_records_the_result() {
    let dir = tempfile::tempdir().unwrap();
    // `/opt/hexactra/agent/<id>` with `current` inside it.
    let agent_dir = dir.path().join("opt/agent");
    let own = agent_dir.join("0.2.0-1111111");
    bundle(&own, OLD, "2026-12-01T00:00:00Z");
    std::os::unix::fs::symlink(&own, agent_dir.join("current")).unwrap();
    let request = dir.path().join("update-request");
    std::fs::write(&request, "anything the agent wrote is never read").unwrap();
    let o = ApplyOptions {
        agent_dir: agent_dir.clone(),
        request_file: request.clone(),
        pause_file: dir.path().join("auto-update-paused"),
        restart_unit: None,
    };
    let rel = release(dir.path(), NEW, "2026-12-02T00:00:00Z", false);
    let rec = apply(&DirRelease(rel.clone()), &o).await;
    assert_eq!(rec.result, AutoUpdateResult::Installed);
    assert!(!request.exists(), "the request is consumed");
    assert_eq!(
        std::fs::canonicalize(agent_dir.join("current")).unwrap(),
        agent_dir.join("0.2.0-2222222")
    );
    let written = UpdateRecord::read(&agent_dir.join(RESULT_FILE)).unwrap();
    assert_eq!(written, rec);
    // Again: the same release is current.
    let rec = apply(&DirRelease(rel), &o).await;
    assert_eq!(rec.result, AutoUpdateResult::Current);

    // The agent's side: it asks with an empty request file and reads the result.
    let shared = Arc::new(Shared::default());
    let cfg = UpdaterConfig {
        installer: Some(Installer::Request {
            own: BundleInfo::read(&agent_dir.join("0.2.0-2222222")).unwrap(),
            request_file: request.clone(),
            result_file: agent_dir.join(RESULT_FILE),
        }),
        pause_file: dir.path().join("auto-update-paused"),
        gate_timeout: Duration::from_secs(3),
        request_timeout: Duration::from_secs(3),
        poll_every: Duration::from_millis(20),
    };
    let u = Updater::new(cfg, shared.clone());
    let poller = fabric(shared.clone(), 0);
    // A different release: the agent asks; a stand-in for the root unit answers.
    let rel2 = release(
        &dir.path().join("c"),
        "3333333ccccccccccccccccccccccccccccccccc",
        "2026-12-03T00:00:00Z",
        false,
    );
    let o2 = o.clone();
    let rel2b = rel2.clone();
    let unit = tokio::spawn(async move {
        loop {
            if o2.request_file.exists() {
                return apply(&DirRelease(rel2b), &o2).await;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    let got = u.check(&DirRelease(rel2)).await;
    poller.abort();
    assert_eq!(
        got,
        Outcome::Installed {
            to: "0.2.0-3333333".into()
        }
    );
    assert_eq!(unit.await.unwrap().result, AutoUpdateResult::Installed);
}

#[tokio::test]
async fn the_unattended_root_unit_respects_the_pause() {
    let dir = tempfile::tempdir().unwrap();
    let agent_dir = dir.path().join("opt/agent");
    let own = agent_dir.join("0.2.0-1111111");
    bundle(&own, OLD, "2026-12-01T00:00:00Z");
    std::os::unix::fs::symlink(&own, agent_dir.join("current")).unwrap();
    std::fs::write(dir.path().join("auto-update-paused"), "").unwrap();
    let o = ApplyOptions {
        agent_dir: agent_dir.clone(),
        request_file: dir.path().join("update-request"),
        pause_file: dir.path().join("auto-update-paused"),
        restart_unit: None,
    };
    let rel = release(dir.path(), NEW, "2026-12-02T00:00:00Z", false);
    let rec = apply(&DirRelease(rel), &o).await;
    assert_eq!(rec.result, AutoUpdateResult::Current);
    assert_eq!(
        std::fs::canonicalize(agent_dir.join("current")).unwrap(),
        own
    );
}

#[test]
fn a_development_build_does_not_update_itself() {
    let dir = tempfile::tempdir().unwrap();
    // A binary with no BUNDLE.json beside it.
    std::fs::create_dir_all(dir.path().join("target/debug")).unwrap();
    std::fs::write(dir.path().join("target/debug/hexactra-agent"), "").unwrap();
    assert!(Install::locate(&dir.path().join("target/debug/hexactra-agent")).is_none());
    let cfg = UpdaterConfig::detect(
        &dir.path().join("config"),
        &dir.path().join("target/debug/hexactra-agent"),
    );
    assert_eq!(cfg.state(), AutoUpdateState::Unavailable);
}
