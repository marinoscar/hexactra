//! The janitor (E57.9, #1143): nothing the agent downloaded or staged stays
//! on a node.
//!
//! - At agent start and every hour, everything in a download root or a
//!   staging directory that is older than `files_keep_hours` (default 24)
//!   is deleted, and the empty directories left behind are removed.
//! - When a session ends, its staging directory and its leftover downloads
//!   are deleted at once.
//! - In attended mode the janitor is given only `<Downloads>/Hexactra/` and
//!   the staging directory: it never lists, reads or deletes anything in
//!   the folder above.
//!
//! **A file's age is its inode change time**, not its modification time.
//! Whoever writes a file can set its modification time to any date, past or
//! future (an archive tool restores stored dates; a browser may copy a
//! server's `Last-Modified`), so it would let a file be deleted early or
//! never. The change time is set by the kernel when the file is created,
//! written or renamed, and no program can choose it.
//!
//! All of it is `std::fs`: nothing is run, and no link is ever followed.

use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// An empty directory is removed once it has been untouched this long.
/// Chrome creates a download's directory an instant before the file, so a
/// fresh empty one is left alone.
pub const EMPTY_DIR_GRACE: Duration = Duration::from_secs(5 * 60);

/// Deepest directory level the janitor walks (the layout needs four).
const MAX_DEPTH: usize = 12;

/// What one pass removed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Sweep {
    pub files_removed: u64,
    pub dirs_removed: u64,
    pub bytes_freed: u64,
    /// Entries that could not be read or deleted.
    pub errors: u64,
}

impl Sweep {
    pub fn add(&mut self, other: Sweep) {
        self.files_removed += other.files_removed;
        self.dirs_removed += other.dirs_removed;
        self.bytes_freed += other.bytes_freed;
        self.errors += other.errors;
    }

    pub fn is_empty(&self) -> bool {
        *self == Sweep::default()
    }
}

/// When the kernel last changed this entry's inode.
fn changed_at(meta: &std::fs::Metadata) -> SystemTime {
    let secs = meta.ctime().max(0) as u64;
    UNIX_EPOCH + Duration::new(secs, meta.ctime_nsec().clamp(0, 999_999_999) as u32)
}

fn older_than(meta: &std::fs::Metadata, now: SystemTime, age: Duration) -> bool {
    now.duration_since(changed_at(meta))
        .map(|d| d > age)
        .unwrap_or(false)
}

/// Delete everything under `root` older than `keep`, as of `now`. `root`
/// itself is kept. A `root` that is missing is nothing to do; one that is a
/// link or a file is refused (counted as an error) and not entered.
pub fn sweep_dir(root: &Path, keep: Duration, now: SystemTime) -> Sweep {
    sweep_dir_keeping(root, keep, now, None)
}

/// [`sweep_dir`], leaving the direct child `keep_child` of `root` alone (a
/// directory that is cleaned as a root of its own).
pub fn sweep_dir_keeping(
    root: &Path,
    keep: Duration,
    now: SystemTime,
    keep_child: Option<&str>,
) -> Sweep {
    let mut sweep = Sweep::default();
    match std::fs::symlink_metadata(root) {
        Ok(m) if m.is_dir() => {
            clean(root, keep, now, 0, keep_child, &mut sweep);
        }
        Ok(_) => {
            tracing::warn!(root = %root.display(), "an agent files directory is a link or a file; not cleaned");
            sweep.errors += 1;
        }
        Err(_) => {}
    }
    sweep
}

/// Cleans `dir`; returns true when it is empty afterwards.
fn clean(
    dir: &Path,
    keep: Duration,
    now: SystemTime,
    depth: usize,
    keep_child: Option<&str>,
    sweep: &mut Sweep,
) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        sweep.errors += 1;
        return false;
    };
    let mut empty = true;
    for entry in entries {
        let Ok(entry) = entry else {
            sweep.errors += 1;
            empty = false;
            continue;
        };
        if keep_child.is_some_and(|k| entry.file_name() == k) {
            empty = false;
            continue;
        }
        let path = entry.path();
        // Never follows a link: a link is an entry like any other file.
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            sweep.errors += 1;
            empty = false;
            continue;
        };
        if meta.is_dir() {
            if depth + 1 >= MAX_DEPTH {
                empty = false;
                continue;
            }
            let before = sweep.files_removed + sweep.dirs_removed;
            let child_empty = clean(&path, keep, now, depth + 1, None, sweep);
            let emptied_now = sweep.files_removed + sweep.dirs_removed > before;
            if child_empty
                && (emptied_now || older_than(&meta, now, EMPTY_DIR_GRACE.min(keep)))
                && std::fs::remove_dir(&path).is_ok()
            {
                sweep.dirs_removed += 1;
            } else {
                empty = false;
            }
        } else if older_than(&meta, now, keep) {
            match std::fs::remove_file(&path) {
                Ok(()) => {
                    sweep.files_removed += 1;
                    if meta.is_file() {
                        sweep.bytes_freed += meta.len();
                    }
                }
                Err(_) => {
                    sweep.errors += 1;
                    empty = false;
                }
            }
        } else {
            empty = false;
        }
    }
    empty
}

/// Files and bytes under `dir` (regular files only; links are not
/// followed). For `hexactra-agent files` and the doctor.
pub fn usage(dir: &Path) -> (u64, u64) {
    fn walk(dir: &Path, depth: usize, files: &mut u64, bytes: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                if depth + 1 < MAX_DEPTH {
                    walk(&path, depth + 1, files, bytes);
                }
            } else if meta.is_file() {
                *files += 1;
                *bytes += meta.len();
            }
        }
    }
    let (mut files, mut bytes) = (0, 0);
    if std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) {
        walk(dir, 0, &mut files, &mut bytes);
    }
    (files, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: Duration = Duration::from_secs(3600);
    const KEEP: Duration = Duration::from_secs(24 * 3600);

    fn created(path: &Path) -> SystemTime {
        changed_at(&std::fs::symlink_metadata(path).unwrap())
    }

    #[test]
    fn deletes_a_25_hour_old_file_and_keeps_a_1_hour_old_one() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("downloads");
        let d = root.join("Hexactra/s1/7");
        std::fs::create_dir_all(&d).unwrap();
        let file = d.join("report.csv");
        std::fs::write(&file, b"12345").unwrap();
        let born = created(&file);

        // One hour after the file was written: kept.
        assert!(sweep_dir(&root, KEEP, born + HOUR).is_empty());
        assert!(file.exists());
        // Just under 24 hours: kept.
        assert!(sweep_dir(&root, KEEP, born + KEEP - Duration::from_secs(1)).is_empty());
        assert!(file.exists());
        // 25 hours after: deleted, with the directories Chrome made for it.
        let s = sweep_dir(&root, KEEP, born + 25 * HOUR);
        assert_eq!(s.files_removed, 1);
        assert_eq!(s.bytes_freed, 5);
        assert_eq!(s.dirs_removed, 3);
        assert_eq!(s.errors, 0);
        assert!(!root.join("Hexactra").exists());
        // The root itself stays.
        assert!(root.is_dir());
    }

    #[test]
    fn an_old_file_goes_and_a_newer_one_beside_it_stays() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("staging");
        std::fs::create_dir_all(root.join("s1/u1")).unwrap();
        let old = root.join("s1/u1/old.bin");
        std::fs::write(&old, b"old").unwrap();
        std::thread::sleep(Duration::from_millis(60));
        let new = root.join("s1/u1/new.bin");
        std::fs::write(&new, b"new").unwrap();
        let (a, b) = (created(&old), created(&new));
        assert!(b > a, "the second file was written later");
        // A clock at which only the first is older than 24 hours.
        let now = a + KEEP + b.duration_since(a).unwrap() / 2;
        let s = sweep_dir(&root, KEEP, now);
        assert_eq!(s.files_removed, 1);
        assert_eq!(s.dirs_removed, 0);
        assert!(!old.exists());
        assert!(new.exists());
    }

    #[test]
    fn age_is_not_the_modification_time_a_writer_can_choose() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("downloads");
        std::fs::create_dir_all(&root).unwrap();
        // A date the writer chose: years ago, and a year ahead.
        let ancient = root.join("ancient.pdf");
        let f = std::fs::File::create(&ancient).unwrap();
        f.set_modified(UNIX_EPOCH + Duration::from_secs(946_684_800))
            .unwrap();
        drop(f);
        let future = root.join("future.pdf");
        let f = std::fs::File::create(&future).unwrap();
        f.set_modified(SystemTime::now() + 400 * 24 * HOUR).unwrap();
        drop(f);
        // Just downloaded: both stay, whatever their stamps say.
        assert!(sweep_dir(&root, KEEP, SystemTime::now() + HOUR).is_empty());
        assert!(ancient.exists() && future.exists());
        // A day later both go, the "future" one too.
        let s = sweep_dir(&root, KEEP, SystemTime::now() + 25 * HOUR);
        assert_eq!(s.files_removed, 2);
    }

    #[test]
    fn a_fresh_empty_directory_is_left_for_chrome_and_an_old_one_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("downloads");
        let d = root.join("Hexactra/s1/9");
        std::fs::create_dir_all(&d).unwrap();
        let born = created(&d);
        assert!(sweep_dir(&root, KEEP, born + Duration::from_secs(10)).is_empty());
        assert!(d.is_dir());
        let s = sweep_dir(
            &root,
            KEEP,
            born + EMPTY_DIR_GRACE + Duration::from_secs(60),
        );
        assert_eq!(s.dirs_removed, 3);
        assert!(!root.join("Hexactra").exists());
    }

    #[test]
    fn a_link_is_removed_never_followed() {
        let dir = tempfile::tempdir().unwrap();
        let person = dir.path().join("person");
        std::fs::create_dir_all(&person).unwrap();
        std::fs::write(person.join("taxes.pdf"), b"keep me").unwrap();
        let root = dir.path().join("downloads");
        std::fs::create_dir_all(root.join("Hexactra")).unwrap();
        std::os::unix::fs::symlink(&person, root.join("Hexactra/out")).unwrap();
        std::os::unix::fs::symlink(person.join("taxes.pdf"), root.join("Hexactra/f")).unwrap();
        let s = sweep_dir(&root, KEEP, SystemTime::now() + 25 * HOUR);
        assert_eq!(s.files_removed, 2, "the two links");
        assert_eq!(s.bytes_freed, 0);
        assert_eq!(std::fs::read(person.join("taxes.pdf")).unwrap(), b"keep me");
        // A root that is itself a link is not entered at all.
        let link_root = dir.path().join("link-root");
        std::os::unix::fs::symlink(&person, &link_root).unwrap();
        let s = sweep_dir(&link_root, KEEP, SystemTime::now() + 25 * HOUR);
        assert_eq!((s.files_removed, s.errors), (0, 1));
        assert!(person.join("taxes.pdf").exists());
        // A missing root is nothing to do.
        assert!(sweep_dir(&dir.path().join("none"), KEEP, SystemTime::now()).is_empty());
    }

    #[test]
    fn usage_counts_regular_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("r");
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        std::fs::write(root.join("a/one"), b"123").unwrap();
        std::fs::write(root.join("a/b/two"), b"4567").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", root.join("a/link")).unwrap();
        assert_eq!(usage(&root), (2, 7));
        assert_eq!(usage(&dir.path().join("none")), (0, 0));
    }
}
