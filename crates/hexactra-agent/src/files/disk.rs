//! The node's disk budget for agent files (E57.9, #1143): a download or a
//! staging fetch is refused when the file system has less free space than a
//! floor (`files_min_free_bytes`, default 2 GiB), with the typed code
//! [`NODE_DISK_FULL`].

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

/// The closed code for "this node has no room for the file".
pub const NODE_DISK_FULL: &str = "NODE_DISK_FULL";

/// Default floor: 2 GiB.
pub const DEFAULT_MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// The node is under its free-space floor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error(
    "NODE_DISK_FULL: the node has {free} bytes free and needs {needed} plus a floor of {floor}"
)]
pub struct DiskFull {
    /// Bytes free for this user on the file system.
    pub free: u64,
    /// The configured floor.
    pub floor: u64,
    /// Bytes the caller is about to write (0 when unknown).
    pub needed: u64,
}

impl DiskFull {
    pub fn code(&self) -> &'static str {
        NODE_DISK_FULL
    }
}

/// Bytes available to this user on the file system that holds `path`
/// (`statvfs`: `f_bavail * f_frsize`). `path` itself need not exist yet:
/// its nearest existing ancestor is asked.
pub fn free_bytes(path: &Path) -> std::io::Result<u64> {
    let mut at = path;
    loop {
        if at.exists() {
            break;
        }
        match at.parent() {
            Some(p) if !p.as_os_str().is_empty() => at = p,
            _ => {
                at = Path::new(".");
                break;
            }
        }
    }
    let c = CString::new(at.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    // SAFETY: `c` is NUL-terminated and `st` is written by statvfs on success.
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
    }
}

/// The rule itself: after writing `needed` bytes, at least `floor` must
/// remain free.
pub fn check(free: u64, floor: u64, needed: u64) -> Result<(), DiskFull> {
    if free < floor.saturating_add(needed) {
        return Err(DiskFull {
            free,
            floor,
            needed,
        });
    }
    Ok(())
}

/// [`check`] against the file system that holds `path`. A file system that
/// cannot be asked is treated as full: the agent does not start a write it
/// cannot account for.
pub fn check_free(path: &Path, floor: u64, needed: u64) -> Result<(), DiskFull> {
    match free_bytes(path) {
        Ok(free) => check(free, floor, needed),
        Err(_) => Err(DiskFull {
            free: 0,
            floor,
            needed,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn under_the_floor_is_node_disk_full() {
        const GIB: u64 = 1024 * 1024 * 1024;
        let e = check(GIB, 2 * GIB, 0).unwrap_err();
        assert_eq!(e.code(), "NODE_DISK_FULL");
        assert!(e.to_string().starts_with("NODE_DISK_FULL"));
        // Exactly at the floor is enough; one byte under is not.
        assert!(check(2 * GIB, 2 * GIB, 0).is_ok());
        assert!(check(2 * GIB - 1, 2 * GIB, 0).is_err());
        // The file about to be written counts.
        assert!(check(3 * GIB, 2 * GIB, GIB).is_ok());
        assert!(check(3 * GIB, 2 * GIB, GIB + 1).is_err());
        // No overflow on absurd sizes.
        assert!(check(u64::MAX - 1, u64::MAX, u64::MAX).is_err());
    }

    #[test]
    fn asks_the_real_file_system() {
        let dir = tempfile::tempdir().unwrap();
        let free = free_bytes(dir.path()).unwrap();
        assert!(free > 0);
        // A path that does not exist yet is answered by its ancestor.
        assert!(free_bytes(&dir.path().join("a/b/c")).is_ok());
        assert!(check_free(dir.path(), 0, 0).is_ok());
        // A floor no disk can meet.
        let e = check_free(&dir.path().join("a/b"), u64::MAX, 0).unwrap_err();
        assert_eq!(e.code(), NODE_DISK_FULL);
        assert_eq!(e.floor, u64::MAX);
    }
}
