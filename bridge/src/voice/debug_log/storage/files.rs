use std::fs::File;
use std::io::{self, Write};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Component, Path, PathBuf};

use rustix::fs::{self, AtFlags, FileType, FlockOperation, Mode, OFlags, RenameFlags, Stat};
use rustix::io::Errno;

pub(super) const FILE_LIMIT: u64 = 20_000_000;
pub(in crate::voice) const DIRECTORY: &str = "voice-logs";
pub(super) const NAMES: [&str; 3] = ["voice.jsonl", "voice.jsonl.1", "voice.jsonl.2"];

const SAFE_OPEN: OFlags = OFlags::CLOEXEC
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK);
const READ_DIRECTORY: OFlags = SAFE_OPEN.union(OFlags::RDONLY).union(OFlags::DIRECTORY);
const LOG_DIRECTORY_MODE: Mode = Mode::RWXU;
const LOG_FILE_MODE: Mode = Mode::RUSR.union(Mode::WUSR);

#[derive(Debug)]
pub(super) enum Refused {
    Storage,
    Directory(PathBuf, &'static str),
}

impl std::fmt::Display for Refused {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Storage => output.write_str("could not safely write the voice log"),
            Self::Directory(path, guidance) => {
                write!(output, "check directory {path:?}. {guidance}")
            }
        }
    }
}

impl From<Errno> for Refused {
    fn from(_: Errno) -> Self {
        Self::Storage
    }
}

impl From<io::Error> for Refused {
    fn from(_: io::Error) -> Self {
        Self::Storage
    }
}

pub(super) fn append(
    state_root: &Path,
    record: &[u8],
    limit: u64,
    live: impl Fn() -> bool,
) -> Result<(), Refused> {
    if !live() {
        return Ok(());
    }
    let bytes = record.len() as u64;
    if bytes > limit {
        return Err(Refused::Storage);
    }
    let owner = rustix::process::geteuid().as_raw();
    let log_dir = open_log_directory(state_root, owner)?;
    // Cooperating readers and writers can lock this descriptor without a
    // fourth file. A concurrent process costs records rather than blocking.
    fs::flock(&log_dir, FlockOperation::NonBlockingLockExclusive)?;
    let family = inspect_family(&log_dir, owner, limit)?;
    if !live() {
        return Ok(());
    }
    let (file, previous_size) = prepare_file(&log_dir, &family, owner, limit, bytes)?;
    append_line(file, previous_size, record, live)
}

fn open_log_directory(state_root: &Path, owner: u32) -> Result<File, Refused> {
    let base = open_state_root(state_root, owner)?;
    let refused = || {
        Refused::Directory(
            state_root.join(DIRECTORY),
            "Use a real directory owned by the bridge user with mode 0700.",
        )
    };
    match fs::mkdirat(&base, DIRECTORY, LOG_DIRECTORY_MODE) {
        Ok(()) | Err(Errno::EXIST) => {}
        Err(_) => return Err(refused()),
    }
    let directory = File::from(
        fs::openat(&base, DIRECTORY, READ_DIRECTORY, Mode::empty()).map_err(|_| refused())?,
    );
    let metadata = directory.metadata().map_err(|_| refused())?;
    if metadata.uid() != owner || metadata.mode() & 0o7777 != 0o700 {
        return Err(refused());
    }
    Ok(directory)
}

fn open_state_root(path: &Path, owner: u32) -> Result<File, Refused> {
    let state_refused = || {
        Refused::Directory(
            path.to_owned(),
            "Use an absolute state directory owned by the bridge user without symlinks, \
             and remove group and other write permissions.",
        )
    };
    let mut parts = path.components();
    if parts.next() != Some(Component::RootDir) {
        return Err(state_refused());
    }
    let mut checked = PathBuf::from("/");
    let mut directory = File::from(fs::open("/", READ_DIRECTORY, Mode::empty())?);
    for part in parts {
        let Component::Normal(name) = part else {
            return Err(state_refused());
        };
        checked.push(name);
        let refused = || {
            if checked == path {
                state_refused()
            } else {
                Refused::Directory(
                    checked.clone(),
                    "Use a directory owned by the bridge user or root without symlinks, \
                     and remove group and other write permissions from non-sticky directories.",
                )
            }
        };
        directory = File::from(
            fs::openat(&directory, name, READ_DIRECTORY, Mode::empty()).map_err(|_| refused())?,
        );
        let metadata = directory.metadata().map_err(|_| refused())?;
        if !trusted_ancestor(&metadata, owner) {
            return Err(refused());
        }
    }
    let metadata = directory.metadata().map_err(|_| state_refused())?;
    if metadata.uid() != owner || metadata.mode() & 0o022 != 0 || path == Path::new("/") {
        return Err(state_refused());
    }
    Ok(directory)
}

fn trusted_ancestor(directory: &std::fs::Metadata, owner: u32) -> bool {
    let mode = directory.mode();
    (directory.uid() == owner || directory.uid() == 0) && (mode & 0o022 == 0 || mode & 0o1000 != 0)
}

fn inspect_family(directory: &File, owner: u32, limit: u64) -> Result<[Option<Stat>; 3], Refused> {
    Ok([
        inspect(directory, NAMES[0], owner, limit)?,
        inspect(directory, NAMES[1], owner, limit)?,
        inspect(directory, NAMES[2], owner, limit)?,
    ])
}

fn inspect(directory: &File, name: &str, owner: u32, limit: u64) -> Result<Option<Stat>, Refused> {
    match fs::statat(directory, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) if private_file(&stat, owner, limit) => Ok(Some(stat)),
        Err(Errno::NOENT) => Ok(None),
        _ => Err(Refused::Storage),
    }
}

fn private_file(stat: &Stat, owner: u32, limit: u64) -> bool {
    FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
        && Mode::from_raw_mode(stat.st_mode) == LOG_FILE_MODE
        && stat.st_uid == owner
        && stat.st_nlink == 1
        && size(stat) <= limit
}

fn size(stat: &Stat) -> u64 {
    u64::try_from(stat.st_size).unwrap_or(u64::MAX)
}

fn rotate(directory: &File, family: &[Option<Stat>; 3]) -> Result<(), Refused> {
    if family[2].is_some() {
        fs::unlinkat(directory, NAMES[2], AtFlags::empty())?;
    }
    if family[1].is_some() {
        rename(directory, NAMES[1], NAMES[2])?;
    }
    rename(directory, NAMES[0], NAMES[1])
}

fn rename(directory: &File, from: &str, to: &str) -> Result<(), Refused> {
    fs::renameat_with(directory, from, directory, to, RenameFlags::NOREPLACE)?;
    Ok(())
}

fn prepare_file(
    directory: &File,
    family: &[Option<Stat>; 3],
    owner: u32,
    limit: u64,
    pending_bytes: u64,
) -> Result<(File, u64), Refused> {
    let current = family[0];
    let previous_size = current.as_ref().map_or(0, size);
    let active = open_active(directory, current, owner, limit)?;
    check_line_boundary(&active, previous_size)?;
    if previous_size + pending_bytes <= limit {
        return Ok((active, previous_size));
    }
    drop(active);
    rotate(directory, family)?;
    Ok((open_active(directory, None, owner, limit)?, 0))
}

fn open_active(
    directory: &File,
    previous: Option<Stat>,
    owner: u32,
    limit: u64,
) -> Result<File, Refused> {
    let mut flags = SAFE_OPEN | OFlags::RDWR | OFlags::APPEND;
    if previous.is_none() {
        flags |= OFlags::CREATE | OFlags::EXCL;
    }
    let file = File::from(fs::openat(directory, NAMES[0], flags, LOG_FILE_MODE)?);
    let current = fs::fstat(&file)?;
    if !private_file(&current, owner, limit)
        || previous.is_some_and(|prior| {
            (prior.st_dev, prior.st_ino, prior.st_size)
                != (current.st_dev, current.st_ino, current.st_size)
        })
    {
        return Err(Refused::Storage);
    }
    Ok(file)
}

fn check_line_boundary(file: &File, previous_size: u64) -> Result<(), Refused> {
    if previous_size != 0 {
        let mut last = [0];
        file.read_exact_at(&mut last, previous_size - 1)?;
        if last[0] != b'\n' {
            return Err(Refused::Storage);
        }
    }
    Ok(())
}

fn append_line(
    mut file: File,
    previous_size: u64,
    bytes: &[u8],
    live: impl Fn() -> bool,
) -> Result<(), Refused> {
    if !live() {
        return Ok(());
    }
    if file.write_all(bytes).is_err() {
        let _ = file.set_len(previous_size);
        return Err(Refused::Storage);
    }
    // A revocation racing the syscall also drops the in-flight record. The
    // descriptor lock remains held until the rollback finishes.
    if !live() {
        file.set_len(previous_size)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_failure_leaves_prior_records_readable() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("read-only-records");
        let prior = b"{\"event\":\"synthetic_start\"}\n";
        std::fs::write(&path, prior).unwrap();
        let read_only = File::open(&path).unwrap();
        let discarded = b"{\"event\":\"synthetic_tool\"}\n";
        assert!(append_line(read_only, prior.len() as u64, discarded, || true).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), prior);
    }

    #[test]
    fn revocation_during_append_rolls_back_only_that_record() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("synthetic-records");
        let prior = b"{\"event\":\"synthetic_start\"}\n";
        std::fs::write(&path, prior).unwrap();
        let file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        let checks = std::cell::Cell::new(0);
        append_line(file, prior.len() as u64, b"{\"drop\":true}\n", || {
            checks.set(checks.get() + 1);
            checks.get() == 1
        })
        .unwrap();
        assert_eq!(checks.get(), 2);
        assert_eq!(std::fs::read(&path).unwrap(), prior);
    }
}
