//! Architecture rules of agent files on the node (E57.24, #1158; epic E57
//! #1133, design rule "No model text becomes a node path").
//!
//! 1. Every path builder of `files/roots.rs` (a `pub fn` that returns a
//!    `PathBuf`) takes typed ids only (`Uuid`, `u64`): nothing a model, a page
//!    or the console wrote can be joined into a node path. The rule is a
//!    function over the source, so this file also proves that it FIRES.
//! 2. The two places that take untrusted text (a name for staging, a path the
//!    extension reported) refuse anything outside the confined root: `..`, a
//!    separator, a NUL, an absolute path elsewhere, a link out of the root.

use std::path::Path;

use hexactra_agent::files::{AttendedEnv, FileRoots};
use uuid::Uuid;

const ROOTS: &str = include_str!("../src/files/roots.rs");

/// The argument types a path builder may take.
const TYPED_IDS: &[&str] = &["Uuid", "u64"];

/// Every `pub fn` signature of `source` (from `pub fn` to its body's `{`),
/// with the whitespace collapsed.
fn signatures(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = source;
    while let Some(i) = rest.find("pub fn ") {
        let tail = &rest[i..];
        let end = tail.find('{').unwrap_or(tail.len());
        out.push(tail[..end].split_whitespace().collect::<Vec<_>>().join(" "));
        rest = &tail[end.min(tail.len())..];
        if rest.is_empty() {
            break;
        }
        rest = &rest[1..];
    }
    out
}

/// The violations of rule 1 in `source`: each path builder with an argument
/// that is not a typed id.
fn path_builder_violations(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    for sig in signatures(source) {
        let returns_path = sig
            .rsplit_once("->")
            .is_some_and(|(_, ret)| ret.trim() == "PathBuf");
        if !returns_path {
            continue;
        }
        let (Some(open), Some(close)) = (sig.find('('), sig.rfind(')')) else {
            continue;
        };
        for arg in sig[open + 1..close].split(',') {
            let arg = arg.trim();
            if arg.is_empty() || arg == "&self" || arg == "self" {
                continue;
            }
            let ty = arg.split_once(':').map(|(_, t)| t.trim()).unwrap_or(arg);
            if !TYPED_IDS.contains(&ty) {
                out.push(format!("{sig}: `{arg}` is not a typed id"));
            }
        }
    }
    out
}

#[test]
fn every_path_builder_takes_typed_ids_only() {
    let sigs = signatures(ROOTS);
    // The builders the console's actions end in: if one is renamed, this
    // test is looked at again.
    for name in [
        "session_downloads",
        "download_dir",
        "native_save_dir",
        "session_staging",
        "upload_dir",
        "download_root",
    ] {
        assert!(
            sigs.iter()
                .any(|s| s.starts_with(&format!("pub fn {name}("))),
            "roots.rs has no `{name}`"
        );
    }
    assert_eq!(path_builder_violations(ROOTS), Vec::<String>::new());
}

#[test]
fn the_path_builder_rule_fires() {
    let bad = "impl X {\n    pub fn named_dir(&self, session: Uuid, name: &str) -> PathBuf {\n        x\n    }\n}";
    assert_eq!(path_builder_violations(bad).len(), 1);
    let bad_string = "pub fn from_model(&self, path: String) -> PathBuf { x }";
    assert_eq!(path_builder_violations(bad_string).len(), 1);
    let multi_line =
        "pub fn d(\n    &self,\n    session: Uuid,\n    raw: &Path,\n) -> PathBuf {\n x }";
    assert_eq!(path_builder_violations(multi_line).len(), 1);
    let good = "pub fn d(&self, session: Uuid, download_id: u64) -> PathBuf { x }\npub fn r(&self) -> PathBuf { y }\npub fn o(&self, reported: &Path) -> Result<ConfinedFile, ConfineError> { z }";
    assert_eq!(path_builder_violations(good), Vec::<String>::new());
}

fn roots(dir: &Path) -> FileRoots {
    let env = AttendedEnv {
        home: dir.join("home"),
        xdg_state_home: Some(dir.join("state")),
        ..Default::default()
    };
    let profiles = dir.join("var").join("profiles");
    let profile = profiles.join("default");
    std::fs::create_dir_all(&profile).unwrap();
    let r = FileRoots::unattended_in(&profile, &env);
    r.ensure().unwrap();
    r
}

#[test]
fn a_staged_name_is_one_component_inside_the_session_directory() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let (session, upload) = (Uuid::new_v4(), Uuid::new_v4());
    for hostile in [
        "../escape.txt",
        "a/b.txt",
        "..",
        ".",
        "",
        "nul\0.txt",
        "/etc/passwd",
    ] {
        assert!(
            r.create_staged(session, upload, hostile).is_err(),
            "{hostile:?} was staged"
        );
    }
    let ok = r.create_staged(session, upload, "invoice.pdf").unwrap();
    assert!(ok
        .path
        .starts_with(r.upload_dir(session, upload).canonicalize().unwrap()));
    assert_eq!(ok.path.file_name().unwrap(), "invoice.pdf");
}

#[test]
fn a_reported_download_path_outside_the_session_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let r = roots(dir.path());
    let (mine, theirs) = (Uuid::new_v4(), Uuid::new_v4());
    let outside = dir.path().join("secret.txt");
    std::fs::write(&outside, b"not the agent's").unwrap();
    // Another session's file, a file outside the root, a path that climbs out, and a link out of the root.
    let their_dir = r.download_dir(theirs, 1);
    std::fs::create_dir_all(&their_dir).unwrap();
    std::fs::write(their_dir.join("theirs.pdf"), b"theirs").unwrap();
    let my_dir = r.download_dir(mine, 2);
    std::fs::create_dir_all(&my_dir).unwrap();
    std::os::unix::fs::symlink(&outside, my_dir.join("link.pdf")).unwrap();
    std::fs::write(my_dir.join("mine.pdf"), b"mine").unwrap();
    let climb = my_dir
        .join("..")
        .join("..")
        .join("..")
        .join("..")
        .join("secret.txt");
    for reported in [
        their_dir.join("theirs.pdf"),
        outside.clone(),
        climb,
        my_dir.join("link.pdf"),
    ] {
        assert!(
            r.open_session_download(mine, &reported).is_err(),
            "{} was opened",
            reported.display()
        );
    }
    let ok = r
        .open_session_download(mine, &my_dir.join("mine.pdf"))
        .unwrap();
    assert_eq!(ok.len, 4);
}
