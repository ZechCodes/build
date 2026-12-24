//! The library's files on disk. Every folder below the root is opened from the
//! one above it without following a link, and stays open while its file is
//! read, saved or removed, so nothing swapped in on the way leads outside.
//! The root itself may be a link, or sit behind one: people move Build's state
//! to another disk.

use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::OwnedFd;
use std::path::{Component, Path, PathBuf};

use rustix::fs::{AtFlags, Mode, OFlags};
use rustix::io::Errno;

const FOLDER: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::CLOEXEC);

/// Opens one folder inside another.
type Step = fn(&OwnedFd, &OsStr) -> io::Result<OwnedFd>;

pub(super) struct Files {
    root: PathBuf,
}

impl Files {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn open(&self, path: &Path) -> io::Result<File> {
        let (folder, name) = self.reach(path, open_folder)?;
        // Without NONBLOCK, opening a pipe would wait for its writer.
        let read = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = File::from(rustix::fs::openat(&folder, name, read, Mode::empty())?);
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a file"));
        }
        Ok(file)
    }

    /// Put a whole file in place, or nothing. It is on the disk when this
    /// returns.
    pub fn save(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        crate::private_dir::create_all(&self.root)?;
        let (folder, name) = self.reach(path, open_or_create_folder)?;
        let temporary = format!(".tmp-{}", uuid::Uuid::new_v4());
        let saved = save_through(&folder, &temporary, name, bytes);
        if saved.is_err() {
            let _ = rustix::fs::unlinkat(&folder, &temporary, AtFlags::empty());
        }
        saved
    }

    pub fn remove(&self, path: &Path) -> io::Result<()> {
        let (folder, name) = self.reach(path, open_folder)?;
        Ok(rustix::fs::unlinkat(&folder, name, AtFlags::empty())?)
    }

    /// The open folder holding `path`, and the file's name in it.
    fn reach<'a>(&self, path: &'a Path, step: Step) -> io::Result<(OwnedFd, &'a OsStr)> {
        let mut names = path
            .strip_prefix(&self.root)
            .map_err(|_| outside())?
            .components()
            .map(plain_name)
            .collect::<io::Result<Vec<_>>>()?;
        let file = names.pop().ok_or_else(outside)?;
        let root = rustix::fs::open(&self.root, FOLDER, Mode::empty())?;
        let folder = names
            .into_iter()
            .try_fold(root, |folder, name| step(&folder, name))?;
        Ok((folder, file))
    }
}

fn save_through(folder: &OwnedFd, temporary: &str, name: &OsStr, bytes: &[u8]) -> io::Result<()> {
    let create = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
    let mode = Mode::from_bits_truncate(0o666);
    let mut file = File::from(rustix::fs::openat(folder, temporary, create, mode)?);
    file.write_all(bytes)?;
    file.sync_all()?;
    rustix::fs::renameat(folder, temporary, folder, name)?;
    Ok(rustix::fs::fsync(folder)?)
}

fn open_folder(parent: &OwnedFd, name: &OsStr) -> io::Result<OwnedFd> {
    let unlinked = FOLDER | OFlags::NOFOLLOW;
    Ok(rustix::fs::openat(parent, name, unlinked, Mode::empty())?)
}

fn open_or_create_folder(parent: &OwnedFd, name: &OsStr) -> io::Result<OwnedFd> {
    match rustix::fs::mkdirat(parent, name, Mode::RWXU) {
        Ok(()) | Err(Errno::EXIST) => open_folder(parent, name),
        Err(error) => Err(error.into()),
    }
}

fn plain_name(component: Component<'_>) -> io::Result<&OsStr> {
    match component {
        Component::Normal(name) => Ok(name),
        _ => Err(outside()),
    }
}

fn outside() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "that is not a file in the library",
    )
}
