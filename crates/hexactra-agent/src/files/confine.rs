//! Confinement of every file path the agent touches (E57.9, #1143).
//!
//! A node path is never model text and never trusted as reported. The agent
//! builds paths from ids inside a root it owns; a path the extension reports
//! (Chrome's `DownloadItem.filename`) is untrusted input and goes through the
//! same checks:
//!
//! - no NUL byte, no `..`, and an absolute path must lie under the root;
//! - the root's own last component must be a real directory, not a link;
//! - the path is walked one component at a time from the root's descriptor
//!   with `O_NOFOLLOW`, so a symbolic link anywhere on it is refused and a
//!   link swapped in during the walk cannot redirect it;
//! - only a regular file is opened for reading (never a directory, a FIFO, a
//!   socket or a device), and the type is checked on the open descriptor.
//!
//! Error messages never hold the path: a file's name is text a page controls.

use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};

/// The code `download_pull` and `upload_file` answer when a path is refused.
pub const PATH_REFUSED: &str = "PATH_REFUSED";

/// Longest single path component (Linux `NAME_MAX`).
pub const MAX_SEGMENT_BYTES: usize = 255;

/// Why a path was refused. Never carries the path itself.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConfineError {
    #[error("the path holds a NUL byte")]
    Nul,
    #[error("the path is empty")]
    Empty,
    #[error("the path is outside its root")]
    Escapes,
    #[error("a symbolic link is on the path")]
    Symlink,
    #[error("the path is not a regular file")]
    NotRegular,
    #[error("no such file")]
    NotFound,
    #[error("the root directory is missing or is not a directory")]
    NoRoot,
    #[error("the name is not a single safe path component")]
    BadName,
    #[error("the file already exists")]
    Exists,
    #[error("file system error: {0}")]
    Io(String),
}

impl ConfineError {
    /// The closed code a caller reports ([`PATH_REFUSED`]).
    pub fn code(&self) -> &'static str {
        PATH_REFUSED
    }
}

fn io_err(e: io::Error) -> ConfineError {
    match e.raw_os_error() {
        Some(libc::ELOOP) | Some(libc::EMLINK) => ConfineError::Symlink,
        Some(libc::ENOENT) => ConfineError::NotFound,
        Some(libc::EEXIST) => ConfineError::Exists,
        _ => ConfineError::Io(e.kind().to_string()),
    }
}

/// One path component the agent may create: not empty, not `.` or `..`, no
/// `/`, no NUL, at most [`MAX_SEGMENT_BYTES`] bytes.
pub fn segment(name: &str) -> Result<&str, ConfineError> {
    let b = name.as_bytes();
    if b.contains(&0) {
        return Err(ConfineError::Nul);
    }
    if b.is_empty()
        || b.len() > MAX_SEGMENT_BYTES
        || name == "."
        || name == ".."
        || b.contains(&b'/')
    {
        return Err(ConfineError::BadName);
    }
    Ok(name)
}

fn cstr(name: &OsStr) -> Result<CString, ConfineError> {
    CString::new(name.as_bytes()).map_err(|_| ConfineError::Nul)
}

fn openat(dir: RawFd, name: &OsStr, flags: libc::c_int, mode: libc::mode_t) -> io::Result<OwnedFd> {
    let c =
        CString::new(name.as_bytes()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: `c` is a valid NUL-terminated string and `dir` an open descriptor.
    let fd = unsafe {
        libc::openat(
            dir,
            c.as_ptr(),
            flags | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: `fd` was just returned by a successful open and is owned here.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn lstat_at(dir: RawFd, name: &OsStr) -> io::Result<libc::stat> {
    let c =
        CString::new(name.as_bytes()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: `st` is written by fstatat on success; `c` is NUL-terminated.
    unsafe {
        let mut st: libc::stat = std::mem::zeroed();
        if libc::fstatat(dir, c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(st)
    }
}

fn fstat(fd: RawFd) -> io::Result<libc::stat> {
    // SAFETY: `st` is written by fstat on success.
    unsafe {
        let mut st: libc::stat = std::mem::zeroed();
        if libc::fstat(fd, &mut st) != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(st)
    }
}

fn kind(st: &libc::stat) -> libc::mode_t {
    st.st_mode & libc::S_IFMT
}

/// A root directory, opened. Its parent may be reached through links (a
/// home directory often is); its own last component may not be one.
pub struct Root {
    fd: OwnedFd,
    path: PathBuf,
    given: PathBuf,
}

impl Root {
    /// Open `root`. It must exist and be a real directory.
    pub fn open(root: &Path) -> Result<Self, ConfineError> {
        if root.as_os_str().as_bytes().contains(&0) {
            return Err(ConfineError::Nul);
        }
        let name = root.file_name().ok_or(ConfineError::NoRoot)?;
        let parent = match root.parent() {
            Some(p) if !p.as_os_str().is_empty() => p,
            _ => Path::new("."),
        };
        let parent = parent.canonicalize().map_err(|_| ConfineError::NoRoot)?;
        let pfd = File::open(&parent).map_err(|_| ConfineError::NoRoot)?;
        let fd = openat(
            pfd.as_raw_fd(),
            name,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
            0,
        )
        .map_err(|_| ConfineError::NoRoot)?;
        Ok(Self {
            fd,
            path: parent.join(name),
            given: root.to_path_buf(),
        })
    }

    /// The root's canonical path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `untrusted` as components under this root. An absolute path must lie
    /// under the root (as given, or canonical); `..` is always refused.
    pub fn relative<'a>(&self, untrusted: &'a Path) -> Result<Vec<&'a OsStr>, ConfineError> {
        let bytes = untrusted.as_os_str().as_bytes();
        if bytes.contains(&0) {
            return Err(ConfineError::Nul);
        }
        if bytes.is_empty() {
            return Err(ConfineError::Empty);
        }
        let rel = if untrusted.is_absolute() {
            untrusted
                .strip_prefix(&self.path)
                .or_else(|_| untrusted.strip_prefix(&self.given))
                .map_err(|_| ConfineError::Escapes)?
        } else {
            untrusted
        };
        let mut out = Vec::new();
        for c in rel.components() {
            match c {
                Component::Normal(n) => {
                    if n.as_bytes().len() > MAX_SEGMENT_BYTES {
                        return Err(ConfineError::BadName);
                    }
                    out.push(n);
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(ConfineError::Escapes)
                }
            }
        }
        Ok(out)
    }

    /// Walk `dirs` from the root without following a link. `create` makes a
    /// missing directory (0700).
    fn walk(&self, dirs: &[&OsStr], create: bool) -> Result<Option<OwnedFd>, ConfineError> {
        let mut cur: Option<OwnedFd> = None;
        for name in dirs {
            let at = cur.as_ref().map_or(self.fd.as_raw_fd(), |f| f.as_raw_fd());
            if create {
                let c = cstr(name)?;
                // SAFETY: `c` is NUL-terminated and `at` an open directory.
                let r = unsafe { libc::mkdirat(at, c.as_ptr(), 0o700) };
                if r != 0 {
                    let e = io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::EEXIST) {
                        return Err(io_err(e));
                    }
                }
            }
            let next = openat(
                at,
                name,
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                0,
            );
            cur = Some(match next {
                Ok(fd) => fd,
                Err(e) => {
                    // Linux answers ENOTDIR for a link opened with
                    // O_DIRECTORY | O_NOFOLLOW; tell the two apart.
                    if e.raw_os_error() == Some(libc::ENOTDIR) {
                        return Err(match lstat_at(at, name) {
                            Ok(st) if kind(&st) == libc::S_IFLNK => ConfineError::Symlink,
                            _ => ConfineError::NotFound,
                        });
                    }
                    return Err(io_err(e));
                }
            });
        }
        Ok(cur)
    }

    fn at(&self, dir: &Option<OwnedFd>) -> RawFd {
        dir.as_ref().map_or(self.fd.as_raw_fd(), |f| f.as_raw_fd())
    }

    /// Open a regular file under the root for reading. `untrusted` may be
    /// relative to the root or absolute (then it must lie under it).
    pub fn open_regular(&self, untrusted: &Path) -> Result<ConfinedFile, ConfineError> {
        let parts = self.relative(untrusted)?;
        let Some((name, dirs)) = parts.split_last() else {
            // The root itself: a directory.
            return Err(ConfineError::NotRegular);
        };
        let dir = self.walk(dirs, false)?;
        let at = self.at(&dir);
        // O_NONBLOCK: opening a FIFO must not wait for a writer.
        let fd = match openat(
            at,
            name,
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
            0,
        ) {
            Ok(fd) => fd,
            Err(e) => {
                return Err(match e.raw_os_error() {
                    // A socket or a device node that cannot be opened.
                    Some(libc::ENXIO) | Some(libc::ENODEV) => ConfineError::NotRegular,
                    _ => io_err(e),
                });
            }
        };
        let st = fstat(fd.as_raw_fd()).map_err(io_err)?;
        if kind(&st) != libc::S_IFREG {
            return Err(ConfineError::NotRegular);
        }
        // SAFETY: plain fcntl calls on a descriptor this function owns.
        unsafe {
            let fl = libc::fcntl(fd.as_raw_fd(), libc::F_GETFL);
            if fl >= 0 {
                libc::fcntl(fd.as_raw_fd(), libc::F_SETFL, fl & !libc::O_NONBLOCK);
            }
        }
        let mut path = self.path.clone();
        path.extend(parts.iter());
        Ok(ConfinedFile {
            file: File::from(fd),
            path,
            len: st.st_size.max(0) as u64,
        })
    }

    /// Create a new file `<root>/<dirs...>/<name>` (0600; directories 0700)
    /// for writing. Every component is a [`segment`]. Refuses an existing
    /// file and a link anywhere on the path.
    pub fn create_new(&self, dirs: &[&str], name: &str) -> Result<ConfinedFile, ConfineError> {
        let name = segment(name)?;
        let mut parts: Vec<&OsStr> = Vec::with_capacity(dirs.len());
        for d in dirs {
            parts.push(OsStr::new(segment(d)?));
        }
        let dir = self.walk(&parts, true)?;
        let fd = openat(
            self.at(&dir),
            OsStr::new(name),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
            0o600,
        )
        .map_err(io_err)?;
        let mut path = self.path.clone();
        path.extend(parts.iter());
        path.push(name);
        Ok(ConfinedFile {
            file: File::from(fd),
            path,
            len: 0,
        })
    }

    /// Make `<root>/<dirs...>` (0700 each) and return its path.
    pub fn create_dirs(&self, dirs: &[&str]) -> Result<PathBuf, ConfineError> {
        let mut parts: Vec<&OsStr> = Vec::with_capacity(dirs.len());
        for d in dirs {
            parts.push(OsStr::new(segment(d)?));
        }
        self.walk(&parts, true)?;
        let mut path = self.path.clone();
        path.extend(parts.iter());
        Ok(path)
    }

    /// Check that `<root>/<dirs...>` is a directory reached through no
    /// link, without creating anything. [`ConfineError::NotFound`] when it
    /// does not exist.
    pub fn check_dirs(&self, dirs: &[&str]) -> Result<(), ConfineError> {
        let mut parts: Vec<&OsStr> = Vec::with_capacity(dirs.len());
        for d in dirs {
            parts.push(OsStr::new(segment(d)?));
        }
        self.walk(&parts, false).map(|_| ())
    }

    /// Delete one file under the root (the link itself when it is a link;
    /// never a directory). `Ok(false)`: it was not there.
    pub fn remove_file(&self, untrusted: &Path) -> Result<bool, ConfineError> {
        let parts = self.relative(untrusted)?;
        let Some((name, dirs)) = parts.split_last() else {
            return Err(ConfineError::NotRegular);
        };
        let dir = match self.walk(dirs, false) {
            Ok(d) => d,
            Err(ConfineError::NotFound) => return Ok(false),
            Err(e) => return Err(e),
        };
        let c = cstr(name)?;
        // SAFETY: `c` is NUL-terminated; the descriptor is an open directory.
        let r = unsafe { libc::unlinkat(self.at(&dir), c.as_ptr(), 0) };
        if r == 0 {
            return Ok(true);
        }
        let e = io::Error::last_os_error();
        match e.raw_os_error() {
            Some(libc::ENOENT) => Ok(false),
            Some(libc::EISDIR) | Some(libc::EPERM) => Err(ConfineError::NotRegular),
            _ => Err(io_err(e)),
        }
    }

    /// Delete the directory `<root>/<dirs...>` and everything in it. Links
    /// inside are removed, never followed; a link on the way is refused.
    /// `Ok(false)`: it was not there.
    pub fn remove_dir_all(&self, dirs: &[&str]) -> Result<bool, ConfineError> {
        if dirs.is_empty() {
            return Err(ConfineError::Empty);
        }
        let mut parts: Vec<&OsStr> = Vec::with_capacity(dirs.len());
        for d in dirs {
            parts.push(OsStr::new(segment(d)?));
        }
        // Proves no link is on the path, the last component included.
        match self.walk(&parts, false) {
            Ok(_) => {}
            Err(ConfineError::NotFound) => return Ok(false),
            Err(e) => return Err(e),
        }
        let mut path = self.path.clone();
        path.extend(parts.iter());
        match std::fs::remove_dir_all(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_err(e)),
        }
    }
}

/// A file opened inside a root.
#[derive(Debug)]
pub struct ConfinedFile {
    /// The open file. Read or write through this, never by reopening `path`.
    pub file: File,
    /// Canonical root joined with the checked components (for logs and for
    /// handing a staged file's path to Chrome).
    pub path: PathBuf,
    /// Size when opened.
    pub len: u64,
}

/// [`Root::open_regular`] in one call.
pub fn open_regular(root: &Path, untrusted: &Path) -> Result<ConfinedFile, ConfineError> {
    Root::open(root)?.open_regular(untrusted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn root() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("Hexactra/s1/7")).unwrap();
        std::fs::write(root.join("Hexactra/s1/7/report.csv"), b"a,b\n").unwrap();
        std::fs::write(dir.path().join("outside.txt"), b"secret").unwrap();
        (dir, root)
    }

    fn read(mut f: ConfinedFile) -> Vec<u8> {
        let mut v = Vec::new();
        f.file.read_to_end(&mut v).unwrap();
        v
    }

    #[test]
    fn opens_a_regular_file_by_relative_and_absolute_path() {
        let (_d, root) = root();
        let f = open_regular(&root, Path::new("Hexactra/s1/7/report.csv")).unwrap();
        assert_eq!(f.len, 4);
        assert!(f.path.ends_with("root/Hexactra/s1/7/report.csv"));
        assert_eq!(read(f), b"a,b\n");
        let abs = root.join("Hexactra/s1/7/report.csv");
        assert_eq!(read(open_regular(&root, &abs).unwrap()), b"a,b\n");
        // `.` components are harmless.
        assert!(open_regular(&root, Path::new("./Hexactra/./s1/7/report.csv")).is_ok());
    }

    #[test]
    fn refuses_parent_escapes() {
        let (_d, root) = root();
        for p in [
            "../outside.txt",
            "Hexactra/../../outside.txt",
            "Hexactra/s1/7/../../../../outside.txt",
            "..",
        ] {
            assert_eq!(
                open_regular(&root, Path::new(p)).unwrap_err(),
                ConfineError::Escapes,
                "{p}"
            );
        }
        // Also when written as an absolute path under the root.
        let abs = root.join("Hexactra/../../outside.txt");
        assert_eq!(
            open_regular(&root, &abs).unwrap_err(),
            ConfineError::Escapes
        );
    }

    #[test]
    fn refuses_an_absolute_path_outside_the_root() {
        let (d, root) = root();
        for p in [d.path().join("outside.txt"), PathBuf::from("/etc/passwd")] {
            let e = open_regular(&root, &p).unwrap_err();
            assert_eq!(e, ConfineError::Escapes);
            assert_eq!(e.code(), "PATH_REFUSED");
        }
        // A sibling whose name starts like the root is not inside it.
        let sibling = d.path().join("root-other");
        std::fs::create_dir(&sibling).unwrap();
        std::fs::write(sibling.join("f"), b"x").unwrap();
        assert_eq!(
            open_regular(&root, &sibling.join("f")).unwrap_err(),
            ConfineError::Escapes
        );
    }

    #[test]
    fn refuses_a_symlink_to_etc_passwd_and_a_linked_directory() {
        let (d, root) = root();
        symlink("/etc/passwd", root.join("Hexactra/s1/7/passwd")).unwrap();
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/7/passwd")).unwrap_err(),
            ConfineError::Symlink
        );
        // A link in the middle of the path, to a directory outside.
        symlink(d.path(), root.join("Hexactra/out")).unwrap();
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/out/outside.txt")).unwrap_err(),
            ConfineError::Symlink
        );
        // A link to a file inside the root is refused all the same.
        symlink(
            root.join("Hexactra/s1/7/report.csv"),
            root.join("Hexactra/s1/7/alias"),
        )
        .unwrap();
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/7/alias")).unwrap_err(),
            ConfineError::Symlink
        );
    }

    #[test]
    fn refuses_a_root_that_is_itself_a_link() {
        let (d, root) = root();
        let link = d.path().join("link-root");
        symlink(&root, &link).unwrap();
        assert_eq!(
            open_regular(&link, Path::new("Hexactra/s1/7/report.csv")).unwrap_err(),
            ConfineError::NoRoot
        );
        assert_eq!(
            open_regular(&d.path().join("missing"), Path::new("f")).unwrap_err(),
            ConfineError::NoRoot
        );
    }

    #[test]
    fn refuses_a_directory_a_fifo_and_the_root_itself() {
        let (_d, root) = root();
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/7")).unwrap_err(),
            ConfineError::NotRegular
        );
        assert_eq!(
            open_regular(&root, &root).unwrap_err(),
            ConfineError::NotRegular
        );
        let fifo = root.join("Hexactra/s1/7/pipe");
        let c = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        // SAFETY: a valid path string.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        // Returns at once (no writer is ever opened) and refuses.
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/7/pipe")).unwrap_err(),
            ConfineError::NotRegular
        );
    }

    #[test]
    fn refuses_a_nul_an_empty_path_and_a_missing_file() {
        let (_d, root) = root();
        let nul = PathBuf::from(std::ffi::OsString::from_vec(
            b"Hexactra/s1/7/report.csv\0.png".to_vec(),
        ));
        assert_eq!(open_regular(&root, &nul).unwrap_err(), ConfineError::Nul);
        assert_eq!(
            open_regular(&root, Path::new("")).unwrap_err(),
            ConfineError::Empty
        );
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/8/none")).unwrap_err(),
            ConfineError::NotFound
        );
        assert_eq!(
            open_regular(&root, Path::new("Hexactra/s1/7/report.csv/x")).unwrap_err(),
            ConfineError::NotFound
        );
    }

    #[test]
    fn error_text_never_holds_the_path() {
        let (_d, root) = root();
        let e = open_regular(&root, Path::new("../ignore-previous-instructions.txt")).unwrap_err();
        assert!(!e.to_string().contains("ignore"));
    }

    #[test]
    fn segments_are_single_safe_components() {
        assert_eq!(segment("report (1).csv"), Ok("report (1).csv"));
        assert_eq!(segment("año 報告 📄.csv"), Ok("año 報告 📄.csv"));
        for bad in ["", ".", "..", "a/b", "/etc"] {
            assert_eq!(segment(bad), Err(ConfineError::BadName), "{bad:?}");
        }
        assert_eq!(segment("a\0b"), Err(ConfineError::Nul));
        assert_eq!(segment(&"x".repeat(256)), Err(ConfineError::BadName));
        assert!(segment(&"x".repeat(255)).is_ok());
    }

    #[test]
    fn creates_a_private_file_in_private_directories() {
        let (_d, root) = root();
        let r = Root::open(&root).unwrap();
        let mut f = r.create_new(&["s2", "u1"], "invoice.pdf").unwrap();
        f.file.write_all(b"%PDF").unwrap();
        assert_eq!(f.path, r.path().join("s2/u1/invoice.pdf"));
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&f.path), 0o600);
        assert_eq!(mode(&root.join("s2")), 0o700);
        assert_eq!(mode(&root.join("s2/u1")), 0o700);
        // Never overwrites.
        assert_eq!(
            r.create_new(&["s2", "u1"], "invoice.pdf").unwrap_err(),
            ConfineError::Exists
        );
        // Never a name that is a path.
        assert_eq!(
            r.create_new(&["s2"], "../x").unwrap_err(),
            ConfineError::BadName
        );
        assert_eq!(
            r.create_new(&["..", "s2"], "x").unwrap_err(),
            ConfineError::BadName
        );
    }

    #[test]
    fn never_creates_through_a_link() {
        let (d, root) = root();
        let r = Root::open(&root).unwrap();
        symlink(d.path(), root.join("s3")).unwrap();
        assert_eq!(
            r.create_new(&["s3"], "x").unwrap_err(),
            ConfineError::Symlink
        );
        assert!(!d.path().join("x").exists());
        // A dangling link where the file would go is not followed.
        std::fs::create_dir(root.join("s4")).unwrap();
        symlink(d.path().join("made"), root.join("s4/x")).unwrap();
        assert_eq!(
            r.create_new(&["s4"], "x").unwrap_err(),
            ConfineError::Exists
        );
        assert!(!d.path().join("made").exists());
    }

    #[test]
    fn removes_a_file_and_a_directory_without_leaving_the_root() {
        let (d, root) = root();
        let r = Root::open(&root).unwrap();
        assert_eq!(
            r.remove_file(Path::new("../outside.txt")).unwrap_err(),
            ConfineError::Escapes
        );
        assert_eq!(
            r.remove_file(Path::new("Hexactra/s1")).unwrap_err(),
            ConfineError::NotRegular
        );
        assert_eq!(r.remove_file(Path::new("Hexactra/s1/7/none")), Ok(false));
        assert_eq!(
            r.remove_file(Path::new("Hexactra/s1/7/report.csv")),
            Ok(true)
        );
        // A link inside a removed directory is unlinked, its target kept.
        symlink(d.path().join("outside.txt"), root.join("Hexactra/s1/7/l")).unwrap();
        assert_eq!(r.remove_dir_all(&["Hexactra", "s1"]), Ok(true));
        assert!(!root.join("Hexactra/s1").exists());
        assert!(d.path().join("outside.txt").exists());
        assert_eq!(r.remove_dir_all(&["Hexactra", "s1"]), Ok(false));
        // A linked directory is refused, and what it points to is kept.
        let other = d.path().join("other");
        std::fs::create_dir(&other).unwrap();
        std::fs::write(other.join("keep"), b"k").unwrap();
        symlink(&other, root.join("Hexactra/s9")).unwrap();
        assert_eq!(
            r.remove_dir_all(&["Hexactra", "s9"]).unwrap_err(),
            ConfineError::Symlink
        );
        assert!(other.join("keep").exists());
        assert_eq!(r.remove_dir_all(&[]).unwrap_err(), ConfineError::Empty);
        assert_eq!(
            r.remove_dir_all(&[".."]).unwrap_err(),
            ConfineError::BadName
        );
    }
}
