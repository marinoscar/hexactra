//! The download preferences of an unattended profile (E57.9, #1143;
//! `docs/decisions/agent-files.md`, section 6).
//!
//! Before the agent launches Chrome on a profile it owns, it merges four
//! keys into `<profile dir>/Default/Preferences`:
//!
//! | Key | Value |
//! |---|---|
//! | `download.default_directory` | `<profile dir>/hexactra-files/downloads` |
//! | `download.prompt_for_download` | `false` |
//! | `profile.default_content_setting_values.automatic_downloads` | `1` |
//! | `extensions.settings.<extension id>.newAllowFileAccess` | `true` |
//!
//! - The merge keeps every other key.
//! - It is atomic: a temporary file in the same directory, then a rename.
//! - It happens only while that profile's Chrome is not running: Chrome
//!   rewrites the file while it runs and when it exits, so a later write
//!   would be lost (and could race with Chrome's own).
//!
//! **Attended mode never calls this.** Nothing in the person's own Chrome is
//! written; `roots::AttendedEnv` only reads their `Preferences`.

use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde_json::{json, Map, Value};

use super::roots::FileRoots;

/// What [`merge_launch_preferences`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrefsOutcome {
    /// The file was written (created, or changed).
    Written,
    /// Every key already had its value: the file was not touched.
    Unchanged,
    /// The profile's Chrome is running: nothing was written.
    SkippedRunning,
}

/// `<profile dir>/Default/Preferences`.
pub fn preferences_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join("Default").join("Preferences")
}

/// The keys written before an unattended launch, as paths and values.
pub fn launch_preferences(roots: &FileRoots, extension_id: &str) -> Vec<(Vec<String>, Value)> {
    let k = |parts: &[&str]| parts.iter().map(|p| p.to_string()).collect::<Vec<_>>();
    vec![
        (
            k(&["download", "default_directory"]),
            json!(roots.chrome_download_dir().to_string_lossy()),
        ),
        (k(&["download", "prompt_for_download"]), json!(false)),
        (
            k(&[
                "profile",
                "default_content_setting_values",
                "automatic_downloads",
            ]),
            json!(1),
        ),
        (
            k(&["extensions", "settings", extension_id, "newAllowFileAccess"]),
            json!(true),
        ),
    ]
}

/// Set `path` in `root` to `value`, creating objects on the way. Returns
/// true when something changed.
fn set_path(root: &mut Value, path: &[String], value: &Value) -> bool {
    let mut changed = false;
    let mut cur = root;
    for (i, key) in path.iter().enumerate() {
        if !cur.is_object() {
            *cur = Value::Object(Map::new());
            changed = true;
        }
        let obj = cur.as_object_mut().expect("just made an object");
        if i + 1 == path.len() {
            if obj.get(key) != Some(value) {
                obj.insert(key.clone(), value.clone());
                changed = true;
            }
            return changed;
        }
        cur = obj.entry(key.clone()).or_insert_with(|| {
            changed = true;
            Value::Object(Map::new())
        });
    }
    changed
}

/// Merge the launch preferences into the profile's `Preferences`.
///
/// `chrome_running`: whether that profile's Chrome is running now (the
/// launcher knows; see also [`profile_chrome_running`]). When true nothing
/// is written. A `Preferences` file that is not JSON is left as it is and
/// reported as an error: the agent never replaces what it cannot read.
pub fn merge_launch_preferences(
    profile_dir: &Path,
    extension_id: &str,
    chrome_running: bool,
) -> Result<PrefsOutcome> {
    if chrome_running {
        return Ok(PrefsOutcome::SkippedRunning);
    }
    let roots = FileRoots::unattended(profile_dir);
    let path = preferences_path(profile_dir);
    let existing = match std::fs::read(&path) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
    };
    let mut prefs: Value = match &existing {
        Some(bytes) if !bytes.iter().all(u8::is_ascii_whitespace) => {
            match serde_json::from_slice::<Value>(bytes) {
                Ok(v) if v.is_object() => v,
                _ => bail!("{} is not a JSON object; left as it is", path.display()),
            }
        }
        _ => Value::Object(Map::new()),
    };
    let mut changed = existing.is_none();
    for (key, value) in launch_preferences(&roots, extension_id) {
        changed |= set_path(&mut prefs, &key, &value);
    }
    if !changed {
        return Ok(PrefsOutcome::Unchanged);
    }
    write_atomic(&path, &serde_json::to_vec(&prefs)?)?;
    Ok(PrefsOutcome::Written)
}

/// Write `data` to `path` through a temporary file in the same directory
/// and a rename, so a reader (or a crash) sees the old file or the new one,
/// never a part of one. The file keeps its mode (0600 when new).
fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    let dir = path.parent().context("preferences path has no parent")?;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .with_context(|| format!("creating {}", dir.display()))?;
    let mode = std::fs::metadata(path)
        .map(|m| m.permissions().mode() & 0o777)
        .unwrap_or(0o600);
    let tmp = dir.join(format!(".Preferences.hexactra-{}.tmp", std::process::id()));
    // Left by a crash of this same process id: never reused as it is.
    let _ = std::fs::remove_file(&tmp);
    let result = (|| -> Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)
            .with_context(|| format!("creating {}", tmp.display()))?;
        f.write_all(data)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return result;
    }
    // Make the rename durable; not being able to is not an error.
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

fn hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes at most `buf.len()` bytes into `buf`.
    let r = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if r != 0 {
        return None;
    }
    let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
    String::from_utf8(buf[..end].to_vec()).ok()
}

/// Whether a Chrome is running on this profile, read from the profile's
/// `SingletonLock` (a link named `<hostname>-<pid>`): the lock names this
/// machine and a live process that was started on this very profile
/// directory. A lock from another machine (a container that restarted) or
/// from a process id that now belongs to something else is stale.
pub fn profile_chrome_running(profile_dir: &Path) -> bool {
    let Ok(target) = std::fs::read_link(profile_dir.join("SingletonLock")) else {
        return false;
    };
    let target = target.to_string_lossy().to_string();
    let Some((host, pid)) = target.rsplit_once('-') else {
        return false;
    };
    let Ok(pid) = pid.parse::<i32>() else {
        return false;
    };
    if pid <= 0 || hostname().as_deref() != Some(host) {
        return false;
    }
    match std::fs::read(format!("/proc/{pid}/cmdline")) {
        Ok(cmdline) => {
            let canonical = profile_dir.canonicalize().ok();
            cmdline.split(|b| *b == 0).any(|arg| {
                let arg = String::from_utf8_lossy(arg);
                let Some(dir) = arg.strip_prefix("--user-data-dir=") else {
                    return false;
                };
                let dir = Path::new(dir);
                dir == profile_dir || (canonical.is_some() && dir.canonicalize().ok() == canonical)
            })
        }
        // No /proc entry: the process is gone (or this is not Linux, where
        // a live process id is the best evidence there is).
        Err(_) => {
            if Path::new("/proc/self").exists() {
                false
            } else {
                // SAFETY: signal 0 only checks that the process exists.
                unsafe { libc::kill(pid, 0) == 0 }
            }
        }
    }
}

/// Everything an unattended launch needs on disk for files: the profile's
/// private download directories, and the preferences (skipped while its
/// Chrome runs). Called by the launcher before it starts Chrome. Upload
/// staging is not in the profile (#1174): the node's files make it, at
/// agent start and before a file is staged.
pub fn prepare_unattended_profile(profile_dir: &Path, extension_id: &str) -> Result<PrefsOutcome> {
    FileRoots::unattended(profile_dir)
        .ensure_downloads()
        .with_context(|| {
            format!(
                "creating the files directories of {}",
                profile_dir.display()
            )
        })?;
    merge_launch_preferences(
        profile_dir,
        extension_id,
        profile_chrome_running(profile_dir),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const EXT: &str = "ahpjoclfeibdmlnbaednepiihpamklcl";

    fn read(profile: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(preferences_path(profile)).unwrap()).unwrap()
    }

    #[test]
    fn a_new_profile_gets_the_four_keys() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profiles/work");
        assert_eq!(
            merge_launch_preferences(&profile, EXT, false).unwrap(),
            PrefsOutcome::Written
        );
        let p = read(&profile);
        assert_eq!(
            p["download"]["default_directory"],
            json!(profile.join("hexactra-files/downloads").to_string_lossy())
        );
        assert_eq!(p["download"]["prompt_for_download"], json!(false));
        assert_eq!(
            p["profile"]["default_content_setting_values"]["automatic_downloads"],
            json!(1)
        );
        assert_eq!(
            p["extensions"]["settings"][EXT]["newAllowFileAccess"],
            json!(true)
        );
        let mode = std::fs::metadata(preferences_path(&profile))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn two_profiles_get_two_different_download_directories() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("profiles/travel");
        let b = dir.path().join("profiles/work");
        merge_launch_preferences(&a, EXT, false).unwrap();
        merge_launch_preferences(&b, EXT, false).unwrap();
        let (pa, pb) = (read(&a), read(&b));
        assert_ne!(
            pa["download"]["default_directory"],
            pb["download"]["default_directory"]
        );
        assert!(pa["download"]["default_directory"]
            .as_str()
            .unwrap()
            .ends_with("profiles/travel/hexactra-files/downloads"));
    }

    /// A `Preferences` shaped like the one Chrome writes.
    fn existing() -> Value {
        json!({
            "account_info": [{ "email": "owner@example.com", "gaia": "1" }],
            "gaia_cookie": { "last_list_accounts_data": "[]" },
            "browser": { "window_placement": { "left": 10, "maximized": true } },
            "download": { "directory_upgrade": true, "prompt_for_download": true, "default_directory": "/var/lib/hexactra/Downloads" },
            "profile": {
                "name": "Person 1",
                "default_content_setting_values": { "notifications": 2 },
                "content_settings": { "exceptions": { "cookies": { "https://a.test,*": { "setting": 1 } } } }
            },
            "extensions": { "settings": {
                EXT: { "location": 3, "state": 1, "path": "x" },
                "otherextensionid": { "state": 1 }
            } },
            "big": 13_402_917_245_000_000u64,
            "ratio": 1.25,
            "text": "año 報告 📄"
        })
    }

    #[test]
    fn the_merge_keeps_every_unrelated_key() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        let before = existing();
        std::fs::write(
            preferences_path(&profile),
            serde_json::to_vec(&before).unwrap(),
        )
        .unwrap();
        std::fs::set_permissions(
            preferences_path(&profile),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        assert_eq!(
            merge_launch_preferences(&profile, EXT, false).unwrap(),
            PrefsOutcome::Written
        );
        let after = read(&profile);
        // Exactly the four keys differ.
        let mut expected = before.clone();
        expected["download"]["default_directory"] =
            json!(profile.join("hexactra-files/downloads").to_string_lossy());
        expected["download"]["prompt_for_download"] = json!(false);
        expected["profile"]["default_content_setting_values"]["automatic_downloads"] = json!(1);
        expected["extensions"]["settings"][EXT]["newAllowFileAccess"] = json!(true);
        assert_eq!(after, expected);
        // Spot checks of what the sign-in check and Chrome rely on.
        assert_eq!(after["account_info"], before["account_info"]);
        assert_eq!(after["gaia_cookie"], before["gaia_cookie"]);
        assert_eq!(after["download"]["directory_upgrade"], json!(true));
        assert_eq!(after["extensions"]["settings"][EXT]["location"], json!(3));
        assert_eq!(after["big"], json!(13_402_917_245_000_000u64));
        // A second merge changes nothing and does not touch the file.
        let stamp = std::fs::metadata(preferences_path(&profile))
            .unwrap()
            .modified()
            .unwrap();
        assert_eq!(
            merge_launch_preferences(&profile, EXT, false).unwrap(),
            PrefsOutcome::Unchanged
        );
        assert_eq!(
            std::fs::metadata(preferences_path(&profile))
                .unwrap()
                .modified()
                .unwrap(),
            stamp
        );
    }

    #[test]
    fn the_write_is_atomic_a_new_file_replaces_the_old_one() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        let path = preferences_path(&profile);
        std::fs::write(&path, serde_json::to_vec(&existing()).unwrap()).unwrap();
        // A reader that opened the file before the merge...
        let old = std::fs::File::open(&path).unwrap();
        let old_inode = old.metadata().unwrap().ino();
        merge_launch_preferences(&profile, EXT, false).unwrap();
        // ...still reads the complete old file: it was never written in place.
        let seen: Value = serde_json::from_reader(&old).unwrap();
        assert_eq!(seen, existing());
        // The path now names a different file (a rename, not an overwrite),
        assert_ne!(std::fs::metadata(&path).unwrap().ino(), old_inode);
        // and no temporary file is left beside it.
        let names: Vec<String> = std::fs::read_dir(profile.join("Default"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["Preferences"]);
    }

    #[test]
    fn nothing_is_written_while_the_profiles_chrome_runs() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        let body = serde_json::to_vec(&existing()).unwrap();
        std::fs::write(preferences_path(&profile), &body).unwrap();
        assert_eq!(
            merge_launch_preferences(&profile, EXT, true).unwrap(),
            PrefsOutcome::SkippedRunning
        );
        assert_eq!(std::fs::read(preferences_path(&profile)).unwrap(), body);
        // And no file is created for a profile that has none yet.
        let fresh = dir.path().join("fresh");
        merge_launch_preferences(&fresh, EXT, true).unwrap();
        assert!(!preferences_path(&fresh).exists());
    }

    #[test]
    fn a_running_chrome_is_read_from_the_profiles_lock() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        let body = serde_json::to_vec(&existing()).unwrap();
        std::fs::write(preferences_path(&profile), &body).unwrap();
        assert!(!profile_chrome_running(&profile), "no lock");

        // A process started on this profile directory, as Chrome is: a
        // shell waiting on its input, with the argument in its command line.
        let Ok(mut child) = std::process::Command::new("sh")
            .args(["-c", "read x", "sh"])
            .arg(format!("--user-data-dir={}", profile.display()))
            .stdin(std::process::Stdio::piped())
            .spawn()
        else {
            return;
        };
        // `spawn` returns while the kernel is still finishing the exec: the
        // child's command line can read as empty for a moment (seen in CI,
        // #1136). Chrome writes its lock long after it started, so the test
        // waits for the command line as well.
        let cmdline = format!("/proc/{}/cmdline", child.id());
        for _ in 0..200 {
            let ready = std::fs::read(&cmdline)
                .is_ok_and(|c| String::from_utf8_lossy(&c).contains("--user-data-dir="));
            if ready {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let host = hostname().unwrap();
        let lock = profile.join("SingletonLock");
        std::os::unix::fs::symlink(format!("{host}-{}", child.id()), &lock).unwrap();
        assert!(profile_chrome_running(&profile));
        assert_eq!(
            prepare_unattended_profile(&profile, EXT).unwrap(),
            PrefsOutcome::SkippedRunning
        );
        assert_eq!(std::fs::read(preferences_path(&profile)).unwrap(), body);

        // The same process id on another machine's lock is stale.
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(format!("other-host-{}", child.id()), &lock).unwrap();
        assert!(!profile_chrome_running(&profile));
        // A live process that is not on this profile (a reused id) is stale.
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(format!("{host}-{}", std::process::id()), &lock).unwrap();
        assert!(!profile_chrome_running(&profile));

        let _ = child.kill();
        let _ = child.wait();
        // Once it has exited, its lock is stale and the merge goes ahead.
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(format!("{host}-{}", child.id()), &lock).unwrap();
        assert!(!profile_chrome_running(&profile));
        assert_eq!(
            prepare_unattended_profile(&profile, EXT).unwrap(),
            PrefsOutcome::Written
        );
    }

    #[test]
    fn a_file_that_is_not_json_is_left_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        std::fs::create_dir_all(profile.join("Default")).unwrap();
        for body in [&b"{ not json"[..], b"[1,2]"] {
            std::fs::write(preferences_path(&profile), body).unwrap();
            assert!(merge_launch_preferences(&profile, EXT, false).is_err());
            assert_eq!(std::fs::read(preferences_path(&profile)).unwrap(), body);
        }
        // An empty file is a new profile's.
        std::fs::write(preferences_path(&profile), b"").unwrap();
        assert_eq!(
            merge_launch_preferences(&profile, EXT, false).unwrap(),
            PrefsOutcome::Written
        );
        assert_eq!(
            read(&profile)["download"]["prompt_for_download"],
            json!(false)
        );
    }

    #[test]
    fn a_scalar_in_the_way_of_a_key_becomes_an_object() {
        let mut v = json!({ "download": 5, "keep": true });
        assert!(set_path(
            &mut v,
            &["download".to_string(), "prompt_for_download".to_string()],
            &json!(false)
        ));
        assert_eq!(
            v,
            json!({ "download": { "prompt_for_download": false }, "keep": true })
        );
    }

    #[test]
    fn preparing_a_profile_creates_its_private_directories() {
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("p");
        assert_eq!(
            prepare_unattended_profile(&profile, EXT).unwrap(),
            PrefsOutcome::Written
        );
        for d in ["hexactra-files", "hexactra-files/downloads/Hexactra"] {
            let m = std::fs::metadata(profile.join(d)).unwrap();
            assert!(m.is_dir());
            assert_eq!(m.permissions().mode() & 0o777, 0o700);
        }
        // Upload staging is not in the profile: Chrome's own file picker
        // refuses a file from there (#1174).
        assert!(!profile.join("hexactra-files/staging").exists());
    }
}
