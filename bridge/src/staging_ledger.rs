//! Ownership markers for upload staging.
//!
//! A staging file sits in a directory that another bridge on this machine may
//! also serve, so nothing beside it says whose it is. Before a bridge creates
//! one it writes a marker, named for the upload, into its own state directory,
//! and removes the marker when the upload settles. A marker found at startup
//! therefore names a staging file an earlier process of this bridge left
//! behind. Startup removes that file and no other: it looks each marker up
//! once and never lists a directory outside the state directory.
//!
//! A marker is acted on only when it is whole. It records the directory as
//! the writer spells it, the place that directory was (filesystem type,
//! volume and directory inode, where the filesystem gives a trustworthy one)
//! and the inode of the staging file. Cleanup unlinks only a regular file of
//! this user with that inode, in a directory it has opened without following
//! a link and found to be that place. Anything less leaves the file alone.

use crate::scoped_upload::{staging_name, stat_at, unlink_at};
use rustix::fs::{AtFlags, FileType, Mode, OFlags, Stat};
use rustix::io::Errno;
use std::ffi::{CStr, CString, OsString};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::OwnedFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

const LEDGER_DIRECTORY: &str = "upload-staging";
const HEADER: &[u8] = b"build upload staging marker 1\n";
/// A marker holds one path and four numbers; anything longer is not a marker.
const MARKER_LIMIT: usize = 16 * 1024;
/// Room the staging file's inode takes once the upload has one.
const INODE_LINE_LIMIT: usize = "inode 18446744073709551615\n".len();

/// One name per process. Markers are filed under it, so the cleanup a new
/// process runs while it already accepts uploads handles only the markers of
/// the processes before it.
fn process_generation() -> &'static str {
    static GENERATION: OnceLock<String> = OnceLock::new();
    GENERATION.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

/// The markers one process writes, under `<state>/upload-staging/<generation>`.
#[derive(Clone)]
pub(crate) struct StagingLedger {
    state_root: PathBuf,
    generation: String,
    observe: Observe,
}

impl StagingLedger {
    pub(crate) fn for_process(state_root: &Path) -> Self {
        Self::for_generation(state_root, process_generation())
    }

    fn for_generation(state_root: &Path, generation: &str) -> Self {
        Self {
            state_root: state_root.to_path_buf(),
            generation: generation.to_string(),
            observe: host_observer(),
        }
    }

    /// Record that this process is about to stage `upload_id` in `directory`,
    /// which it opened at `location`. The marker is on disk when this
    /// returns; the caller creates the staging file only afterwards, so no
    /// staging file exists without one.
    pub(crate) fn claim(
        &self,
        upload_id: &str,
        location: &Path,
        directory: &File,
    ) -> io::Result<Marker> {
        let upload = canonical_uuid(upload_id)
            .ok_or_else(|| invalid("upload id is not a version 4 UUID"))?;
        if !is_recordable(location) {
            return Err(invalid("staging directory is not a plain absolute path"));
        }
        let record = encode_claim(location, (self.observe)(directory)?.verified());
        if record.len() + INODE_LINE_LIMIT > MARKER_LIMIT {
            return Err(invalid("staging directory is too long to record"));
        }
        let generation = self.open_generation()?;
        let name = CString::new(upload).map_err(|_| invalid("upload id holds a NUL"))?;
        let create = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW;
        let private = Mode::RUSR | Mode::WUSR;
        let file = rustix::fs::openat(&generation, &name, create | OFlags::CLOEXEC, private)?;
        let mut marker = Marker {
            generation,
            name,
            file: Some(File::from(file)),
            kept: false,
        };
        marker.write(&record)?;
        rustix::fs::fsync(&marker.generation)?;
        Ok(marker)
    }

    /// This process's generation directory, private and on disk. Every claim
    /// syncs the directories above it, not only the claim that created them:
    /// an upload starting beside the first one finds the generation already
    /// there, and must not go on before it would survive a power cut.
    fn open_generation(&self) -> io::Result<OwnedFd> {
        crate::private_dir::create_all(&self.state_root)?;
        let state = open_state(&self.state_root)?;
        let ledger = create_private(&state, LEDGER_DIRECTORY)?;
        let generation = create_private(&ledger, self.generation.as_str())?;
        rustix::fs::fsync(&ledger)?;
        rustix::fs::fsync(&state)?;
        Ok(generation)
    }
}

fn open_state(state_root: &Path) -> io::Result<OwnedFd> {
    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
    Ok(rustix::fs::open(state_root, directory, Mode::empty())?)
}

fn create_private<Name: rustix::path::Arg + Copy>(
    parent: &OwnedFd,
    name: Name,
) -> io::Result<OwnedFd> {
    match rustix::fs::mkdirat(parent, name, Mode::RWXU) {
        Ok(()) | Err(Errno::EXIST) => open_private(parent, name),
        Err(error) => Err(error.into()),
    }
}

/// Open a ledger directory only if nobody else can have written in it: it is
/// a directory and not a link, this user's, and closed to group and others.
fn open_private<Name: rustix::path::Arg>(parent: &OwnedFd, name: Name) -> io::Result<OwnedFd> {
    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let opened = rustix::fs::openat(parent, name, directory, Mode::empty())?;
    if !is_private(&rustix::fs::fstat(&opened)?, effective_user()) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "upload staging ledger is not private to this user",
        ));
    }
    Ok(opened)
}

fn is_private(entry: &Stat, user: u32) -> bool {
    entry.st_uid == user && entry.st_mode & 0o077 == 0
}

fn is_private_marker(entry: &Stat, user: u32) -> bool {
    FileType::from_raw_mode(entry.st_mode) == FileType::RegularFile && is_private(entry, user)
}

fn effective_user() -> u32 {
    rustix::process::geteuid().as_raw()
}

/// One upload's claim on a staging file. Dropping it removes the marker.
pub(crate) struct Marker {
    /// The verified generation directory the marker was created in. The
    /// marker is removed through it, never by resolving a path again.
    generation: OwnedFd,
    name: CString,
    file: Option<File>,
    kept: bool,
}

impl Marker {
    /// Record which file the claim became, once that file exists. Until this
    /// is on disk the marker names no file and removes none.
    pub(crate) fn identify(&mut self, inode: libc::ino_t) -> io::Result<()> {
        self.write(format!("inode {inode}\n").as_bytes())?;
        self.file = None;
        Ok(())
    }

    /// Leave the marker for the next start: the staging file may still be there.
    pub(crate) fn keep(&mut self) {
        self.kept = true;
    }

    fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let file = self
            .file
            .as_mut()
            .ok_or_else(|| invalid("upload marker is already complete"))?;
        file.write_all(bytes)?;
        file.sync_all()
    }
}

impl Drop for Marker {
    fn drop(&mut self) {
        if !self.kept {
            let _ = rustix::fs::unlinkat(&self.generation, &self.name, AtFlags::empty());
        }
    }
}

/// Where a staging file was created: the type of the filesystem, the volume
/// it reports for the directory, and the directory's inode. All three are
/// read from one open directory, the one the staging name is created in and
/// later the one it would be unlinked from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Place {
    filesystem: u64,
    volume: u64,
    directory: u64,
}

/// The filesystems whose volume id has been read in their source: Btrfs
/// (filesystem UUID and subvolume), ext2/3/4 (UUID), XFS (device number) and
/// tmpfs (generated per mount). Everything else records no place.
const VERIFIED_FILESYSTEMS: [u64; 4] = [0x9123_683E, 0xEF53, 0x5846_5342, 0x0102_1994];

impl Place {
    /// The place, if it can stand as an identity: a listed filesystem that
    /// reports a volume. Zero is what a filesystem without one reports.
    fn verified(self) -> Option<Self> {
        (VERIFIED_FILESYSTEMS.contains(&self.filesystem) && self.volume != 0).then_some(self)
    }
}

/// How a place is read from an open directory. Production reads it from the
/// kernel; tests stand in for filesystems the test host does not have.
type Observe = fn(&File) -> io::Result<Place>;

/// One `fstatfs` gives the type and the volume together, and `fstat` the
/// inode, all on the descriptor the caller goes on to use.
#[cfg(target_os = "linux")]
fn observe_directory(directory: &File) -> io::Result<Place> {
    let filesystem = rustix::fs::fstatfs(directory)?;
    // SAFETY: rustix, pinned to one version, declares `Fsid` as `repr(C)` over
    // the kernel's two ints and gives no accessor. The assertion below fails
    // the build if its size or alignment is ever anything else.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let halves =
        unsafe { std::mem::transmute::<rustix::fs::Fsid, [libc::c_int; 2]>(filesystem.f_fsid) };
    Ok(Place {
        filesystem: u64::try_from(filesystem.f_type).unwrap_or(0),
        volume: volume_of(halves),
        directory: rustix::fs::fstat(directory)?.st_ino,
    })
}

#[cfg(target_os = "linux")]
const _: () = {
    use std::mem::{align_of, size_of};
    assert!(size_of::<rustix::fs::Fsid>() == size_of::<[libc::c_int; 2]>());
    assert!(align_of::<rustix::fs::Fsid>() == align_of::<[libc::c_int; 2]>());
};

/// The kernel's two ints as one number: the first is the high half, and
/// neither is sign-extended into the other.
#[cfg(target_os = "linux")]
fn volume_of(halves: [libc::c_int; 2]) -> u64 {
    let [high, low] = halves.map(|half| u64::from(u32::from_ne_bytes(half.to_ne_bytes())));
    high << 32 | low
}

/// No filesystem off Linux has been verified, so none records a place.
#[cfg(not(target_os = "linux"))]
fn observe_directory(directory: &File) -> io::Result<Place> {
    observe_nothing(directory)
}

/// What a directory reports where nothing identifies it.
#[cfg(any(test, not(target_os = "linux")))]
fn observe_nothing(_directory: &File) -> io::Result<Place> {
    Ok(Place {
        filesystem: 0,
        volume: 0,
        directory: 0,
    })
}

/// How this process reads a place: from the kernel.
#[cfg(not(test))]
fn host_observer() -> Observe {
    observe_directory
}

#[cfg(test)]
use test_filesystem::observer as host_observer;

/// Tests stage in the host's temporary directory, and what that reports is
/// not theirs to choose: overlayfs gives no place, and nothing does off
/// Linux. A test thread names the filesystem its ledgers and its restarts
/// see, until the guard it is handed drops.
#[cfg(test)]
pub(crate) mod test_filesystem {
    use super::{observe_directory, observe_nothing, Observe, Place, VERIFIED_FILESYSTEMS};
    use std::cell::Cell;
    use std::fs::File;
    use std::io;
    use std::os::unix::fs::MetadataExt;

    thread_local! {
        static STANDING_IN: Cell<Option<Observe>> = const { Cell::new(None) };
    }

    pub(super) fn observer() -> Observe {
        STANDING_IN.get().unwrap_or(observe_directory)
    }

    /// A listed filesystem that reports a volume, whatever the host has: the
    /// directory's own inode under a type and a volume that are made up.
    pub(super) fn verified(directory: &File) -> io::Result<Place> {
        Ok(Place {
            filesystem: VERIFIED_FILESYSTEMS[0],
            volume: 0x0005_EED0_0000_0001,
            directory: directory.metadata()?.ino(),
        })
    }

    /// Puts back what stood in before it.
    pub(crate) struct StandIn(Option<Observe>);

    impl Drop for StandIn {
        fn drop(&mut self) {
            STANDING_IN.set(self.0);
        }
    }

    pub(crate) fn with_a_verified_identity() -> StandIn {
        StandIn(STANDING_IN.replace(Some(verified)))
    }

    /// The host as it is off Linux, or on a filesystem that is not listed.
    pub(crate) fn without_an_identity() -> StandIn {
        StandIn(STANDING_IN.replace(Some(observe_nothing)))
    }
}

/// What startup cleanup did with the markers earlier processes left.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Cleanup {
    /// Staging files of an earlier process, removed.
    pub removed: usize,
    /// Markers retired with their file kept: what is at the recorded name is
    /// not the staged file, or its directory cannot be shown to be the one
    /// the upload staged in.
    pub left: usize,
    /// Markers kept for the next start because the marker, the directory or
    /// the file could not be read or unlinked.
    pub deferred: usize,
}

/// Remove the staging files earlier processes of this bridge left unsettled.
/// It is handed the state directory and nothing else.
pub fn clean_previous_uploads(state_root: &Path) -> io::Result<Cleanup> {
    clean_generations_before(state_root, process_generation())
}

pub(crate) fn clean_generations_before(state_root: &Path, current: &str) -> io::Result<Cleanup> {
    clean(state_root, current, host_observer())
}

/// Every earlier generation is opened, verified and listed before any marker
/// is acted on, so a ledger that fails the check removes nothing at all.
fn clean(state_root: &Path, current: &str, observe: Observe) -> io::Result<Cleanup> {
    let mut cleanup = Cleanup::default();
    let Some(ledger) = open_ledger(state_root)? else {
        return Ok(cleanup);
    };
    for generation in earlier_generations(&ledger, current)? {
        for marker in &generation.markers {
            cleanup.settle(&generation.directory, marker, observe);
        }
        // A generation that still holds a deferred marker stays for the next start.
        let _ = rustix::fs::unlinkat(&ledger, &generation.name, AtFlags::REMOVEDIR);
    }
    Ok(cleanup)
}

/// The markers an earlier process left, in its verified directory.
struct Generation {
    name: CString,
    directory: OwnedFd,
    markers: Vec<CString>,
}

fn open_ledger(state_root: &Path) -> io::Result<Option<OwnedFd>> {
    match open_state(state_root).and_then(|state| open_private(&state, LEDGER_DIRECTORY)) {
        Ok(ledger) => Ok(Some(ledger)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Every entry of the ledger named as a process names itself, but for the
/// running one. Each must be that process's private directory: a link, a
/// file or a directory open to others under such a name fails the whole
/// ledger. An entry with any other name is none of the bridge's and is not
/// opened.
fn earlier_generations(ledger: &OwnedFd, current: &str) -> io::Result<Vec<Generation>> {
    let mut generations = Vec::new();
    for name in entry_names(ledger)? {
        if name.as_bytes() == current.as_bytes() || !names_a_process(&name) {
            continue;
        }
        let directory = open_private(ledger, &name)?;
        generations.push(Generation {
            markers: entry_names(&directory)?,
            name,
            directory,
        });
    }
    Ok(generations)
}

/// Whether `name` is spelled as `process_generation` spells one.
fn names_a_process(name: &CStr) -> bool {
    name.to_str().ok().and_then(canonical_uuid).is_some()
}

fn entry_names(directory: &OwnedFd) -> io::Result<Vec<CString>> {
    let mut names = Vec::new();
    for entry in rustix::fs::Dir::read_from(directory)? {
        let name = entry?.file_name().to_owned();
        if !matches!(name.as_bytes(), b"." | b"..") {
            names.push(name);
        }
    }
    Ok(names)
}

/// What became of one staging name. An upload that settles while the bridge
/// runs and a marker found at startup are judged alike, and only the last
/// outcome keeps the marker.
pub(crate) enum Outcome {
    /// The staged file was at the name and is unlinked.
    Removed,
    /// What is there is verifiably not the staged file, or not verifiably in
    /// the place it was staged. It stays, and the marker has no more to say.
    Left,
    /// Nothing is at the name.
    Gone,
    /// The name could not be inspected or unlinked. The next start retries.
    Deferred,
}

/// Unlink `name` in `directory` if the entry there `is_staged`.
pub(crate) fn remove_staged(
    directory: &File,
    name: &CString,
    is_staged: impl FnOnce(&libc::stat) -> bool,
) -> Outcome {
    match stat_at(directory, name) {
        Err(_) => Outcome::Deferred,
        Ok(None) => Outcome::Gone,
        Ok(Some(entry)) if !is_staged(&entry) => Outcome::Left,
        Ok(Some(_)) => match unlink_at(directory, name) {
            Ok(()) => Outcome::Removed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Outcome::Gone,
            Err(_) => Outcome::Deferred,
        },
    }
}

impl Cleanup {
    fn settle(&mut self, generation: &OwnedFd, marker: &CStr, observe: Observe) {
        let outcome = match read_record(generation, marker) {
            Record::Claim(upload, claim) => claim.settle(&upload, observe),
            Record::Invalid => Outcome::Gone,
            Record::Unreadable => Outcome::Deferred,
        };
        match outcome {
            Outcome::Removed => self.removed += 1,
            Outcome::Left => self.left += 1,
            Outcome::Gone => {}
            Outcome::Deferred => {
                self.deferred += 1;
                return;
            }
        }
        // Retiring is one unlink of one name and is not checked: an entry it
        // cannot remove, such as a directory, stays and is passed over again
        // at the next start.
        let _ = rustix::fs::unlinkat(generation, marker, AtFlags::empty());
    }
}

/// What a whole marker says: where the upload staged, and which file it created.
#[derive(Debug, PartialEq, Eq)]
struct Claim {
    directory: PathBuf,
    /// `None` where the filesystem gave no identity for the directory.
    /// Nothing is unlinked for such a claim.
    place: Option<Place>,
    inode: libc::ino_t,
}

impl Claim {
    fn settle(&self, upload: &str, observe: Observe) -> Outcome {
        let Some(place) = self.place else {
            return Outcome::Left;
        };
        let directory = match open_directory(&self.directory) {
            Ok(directory) => directory,
            Err(error) => return unopened(&error),
        };
        match observe(&directory) {
            Ok(found) if found == place => {}
            Ok(_) => return Outcome::Left,
            Err(_) => return Outcome::Deferred,
        }
        let user = effective_user();
        remove_staged(&directory, &staging_name(upload), |entry| {
            self.owns(entry, user)
        })
    }

    /// Whether the entry now at the staging name is the file this claim
    /// staged: a regular file of this user with the recorded inode.
    fn owns(&self, entry: &libc::stat, user: libc::uid_t) -> bool {
        entry.st_mode & libc::S_IFMT == libc::S_IFREG
            && entry.st_uid == user
            && entry.st_ino == self.inode
    }
}

/// What becomes of a claim whose recorded directory did not open.
fn unopened(error: &io::Error) -> Outcome {
    match error.raw_os_error() {
        Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP) => Outcome::Gone,
        // A path too long to open is too long at every start: the file stays.
        Some(libc::ENAMETOOLONG) => Outcome::Left,
        _ => Outcome::Deferred,
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    Ok(File::from(rustix::fs::open(
        path,
        directory,
        Mode::empty(),
    )?))
}

enum Record {
    Claim(String, Claim),
    /// Not a marker this bridge wrote whole: retired, and no file is looked up.
    Invalid,
    /// Could not be read this time: kept.
    Unreadable,
}

fn read_record(generation: &OwnedFd, name: &CStr) -> Record {
    let Some(upload) = name.to_str().ok().and_then(canonical_uuid) else {
        return Record::Invalid;
    };
    match read_marker(generation, name) {
        Ok(Some(bytes)) => {
            parse_claim(&bytes).map_or(Record::Invalid, |claim| Record::Claim(upload, claim))
        }
        Ok(None) => Record::Invalid,
        Err(_) => Record::Unreadable,
    }
}

/// The bytes of a marker, or `None` for an entry that is not one: a link, a
/// pipe or other special file, a file that is not private to this user, or
/// more bytes than a marker holds. The open neither follows a link nor waits
/// on a pipe, and nothing is read before the entry is seen to be a marker.
fn read_marker(generation: &OwnedFd, name: &CStr) -> io::Result<Option<Vec<u8>>> {
    let unread = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let file = match rustix::fs::openat(generation, name, unread, Mode::empty()) {
        Ok(file) => File::from(file),
        Err(Errno::LOOP | Errno::NXIO | Errno::NOENT) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !is_private_marker(&rustix::fs::fstat(&file)?, effective_user()) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MARKER_LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() <= MARKER_LIMIT).then_some(bytes))
}

fn encode_claim(directory: &Path, place: Option<Place>) -> Vec<u8> {
    let path = directory.as_os_str().as_bytes();
    let mut marker = HEADER.to_vec();
    marker.extend_from_slice(format!("directory {}\n", path.len()).as_bytes());
    marker.extend_from_slice(path);
    marker.push(b'\n');
    if let Some(Place {
        filesystem,
        volume,
        directory,
    }) = place
    {
        marker.extend_from_slice(format!("place {filesystem} {volume} {directory}\n").as_bytes());
    }
    marker
}

/// The directory is length-prefixed raw bytes, so any path round-trips. A
/// record is a claim only when all of it is there, exactly as the writer
/// writes it: a marker cut short, padded or edited names no file.
fn parse_claim(marker: &[u8]) -> Option<Claim> {
    let body = marker.strip_prefix(HEADER)?;
    let line_end = body.iter().position(|byte| *byte == b'\n')?;
    let length: usize = std::str::from_utf8(&body[..line_end])
        .ok()?
        .strip_prefix("directory ")
        .and_then(canonical)?;
    let path = body.get(line_end + 1..)?;
    if path.get(length) != Some(&b'\n') {
        return None;
    }
    let directory = PathBuf::from(OsString::from_vec(path[..length].to_vec()));
    let (place, inode) = parse_identity(std::str::from_utf8(&path[length + 1..]).ok()?)?;
    is_recordable(&directory).then_some(Claim {
        directory,
        place,
        inode,
    })
}

/// The lines after the directory: the place, where one was recorded, then
/// the staging file's inode, each ended by a newline and nothing after.
fn parse_identity(trailer: &str) -> Option<(Option<Place>, libc::ino_t)> {
    let lines = trailer.strip_suffix('\n')?;
    let (place, inode) = match lines.split_once('\n') {
        Some((place, inode)) => (Some(parse_place(place)?), inode),
        None => (None, lines),
    };
    Some((place, inode.strip_prefix("inode ").and_then(canonical)?))
}

/// A place the writer could have recorded: it never records an unverified one.
fn parse_place(line: &str) -> Option<Place> {
    let mut fields = line.strip_prefix("place ")?.split(' ');
    let mut field = || fields.next().and_then(canonical::<u64>);
    let place = Place {
        filesystem: field()?,
        volume: field()?,
        directory: field()?,
    };
    if fields.next().is_some() {
        return None;
    }
    place.verified()
}

/// A number spelled as the writer formats it: no sign, padding or space.
fn canonical<Number: std::str::FromStr + ToString>(digits: &str) -> Option<Number> {
    let number: Number = digits.parse().ok()?;
    (number.to_string() == digits).then_some(number)
}

/// Whether `directory` is spelled as the writer spells one: absolute, plain
/// names only. An upload stages under a canonical root through plain
/// components, so `..`, `.`, a doubled or a trailing separator was never
/// written here.
fn is_recordable(directory: &Path) -> bool {
    let plain = directory
        .components()
        .all(|part| matches!(part, Component::RootDir | Component::Normal(_)));
    let bytes = directory.as_os_str().as_bytes();
    let respelled = directory.components().collect::<PathBuf>();
    plain
        && directory.is_absolute()
        && !bytes.contains(&0)
        && respelled.as_os_str().as_bytes() == bytes
}

/// A UUID the bridge could have generated, spelled as it writes one: version
/// 4, in the RFC 4122 variant. An upload's ID, or the name a process files
/// its markers under.
fn canonical_uuid(id: &str) -> Option<String> {
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    let generated = uuid.get_version_num() == 4 && uuid.get_variant() == uuid::Variant::RFC4122;
    (generated && uuid.to_string() == id).then(|| id.to_string())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::test_filesystem::verified;
    use super::*;
    use crate::scoped_upload::{Destination, StagedFile};
    use std::ffi::OsStr;
    use std::fs::OpenOptions;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::time::Duration;

    // Processes name themselves with a version 4 UUID.
    const EARLIER: &str = "00000000-0000-4000-8000-00000000000e";
    const OLDER: &str = "00000000-0000-4000-8000-000000000001";
    const RESTARTED: &str = "00000000-0000-4000-8000-0000000000f5";

    struct Fixture {
        _directory: tempfile::TempDir,
        state: PathBuf,
        source: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let directory = tempfile::tempdir().unwrap();
            let root = directory.path().canonicalize().unwrap();
            let (state, source) = (root.join("state"), root.join("source"));
            std::fs::create_dir(&state).unwrap();
            std::fs::create_dir(&source).unwrap();
            Self {
                _directory: directory,
                state,
                source,
            }
        }

        /// The earlier process's ledger, on a filesystem with a verified
        /// identity whatever the test host's temporary directory is on.
        fn ledger(&self) -> StagingLedger {
            self.ledger_observing(verified)
        }

        /// The earlier process's ledger on a filesystem that answers as `observe` does.
        fn ledger_observing(&self, observe: Observe) -> StagingLedger {
            StagingLedger {
                observe,
                ..StagingLedger::for_generation(&self.state, EARLIER)
            }
        }

        fn stage(&self, id: &str) -> StagedFile {
            Destination::open(&self.source, "", "report.bin")
                .unwrap()
                .stage(id, false, &self.ledger())
                .unwrap()
        }

        /// An upload the earlier process never settled: it died holding it.
        fn unsettled(&self, bytes: &[u8]) -> String {
            self.unsettled_in(bytes, &self.ledger())
        }

        fn unsettled_in(&self, bytes: &[u8], ledger: &StagingLedger) -> String {
            let id = upload_id();
            let mut staged = Destination::open(&self.source, "", "report.bin")
                .unwrap()
                .stage(&id, false, ledger)
                .unwrap();
            staged.write_chunk(0, bytes).unwrap();
            std::mem::forget(staged);
            id
        }

        /// The claim alone, as a process leaves it when it dies before staging.
        fn claim(&self, id: &str) -> Marker {
            let directory = File::open(&self.source).unwrap();
            self.ledger().claim(id, &self.source, &directory).unwrap()
        }

        /// What the fixture's filesystem reports for the staging directory.
        fn place(&self) -> Place {
            verified(&File::open(&self.source).unwrap()).unwrap()
        }

        /// The earlier process's generation directory, as that process made it.
        fn generation(&self) -> PathBuf {
            drop(self.stage(&upload_id()));
            self.ledger_directory().join(EARLIER)
        }

        fn staging(&self, id: &str) -> PathBuf {
            self.source.join(format!(".build-upload-{id}.part"))
        }

        fn marker(&self, id: &str) -> PathBuf {
            self.state.join(LEDGER_DIRECTORY).join(EARLIER).join(id)
        }

        /// A restart on the filesystem the fixture's ledger staged on.
        fn restart(&self) -> Cleanup {
            self.restart_observing(verified)
        }

        /// A restart on a filesystem that answers as `observe` does.
        fn restart_observing(&self, observe: Observe) -> Cleanup {
            clean(&self.state, RESTARTED, observe).unwrap()
        }

        fn ledger_directory(&self) -> PathBuf {
            self.state.join(LEDGER_DIRECTORY)
        }

        /// Give a marker the bytes only a damaged or forged ledger could hold.
        fn rewrite_marker(&self, id: &str, edit: impl FnOnce(&[u8]) -> Vec<u8>) {
            let record = edit(&std::fs::read(self.marker(id)).unwrap());
            std::fs::write(self.marker(id), record).unwrap();
        }
    }

    fn mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// A file in the ledger as private as a marker, holding `record`.
    fn plant(path: &Path, record: &[u8]) {
        std::fs::write(path, record).unwrap();
        mode(path, 0o600);
    }

    fn identity(inode: u64) -> Vec<u8> {
        format!("inode {inode}\n").into_bytes()
    }

    const FUSE: u64 = 0x6573_5546;

    /// The same directory as a snapshot of its volume would report it.
    fn on_a_snapshot(directory: &File) -> io::Result<Place> {
        let place = verified(directory)?;
        Ok(Place {
            volume: place.volume ^ 1,
            ..place
        })
    }

    /// The same numbers reported by another filesystem on the list.
    fn on_another_listed_filesystem(directory: &File) -> io::Result<Place> {
        let place = verified(directory)?;
        let filesystem = VERIFIED_FILESYSTEMS
            .into_iter()
            .find(|listed| *listed != place.filesystem)
            .unwrap();
        Ok(Place {
            filesystem,
            ..place
        })
    }

    /// A filesystem off the list that still reports a volume.
    fn on_fuse(directory: &File) -> io::Result<Place> {
        let place = verified(directory)?;
        Ok(Place {
            filesystem: FUSE,
            ..place
        })
    }

    /// A listed filesystem that reports no volume.
    fn without_a_volume(directory: &File) -> io::Result<Place> {
        let place = verified(directory)?;
        Ok(Place { volume: 0, ..place })
    }

    fn unobservable(_directory: &File) -> io::Result<Place> {
        Err(io::Error::other("the filesystem did not answer"))
    }

    /// The record with another spelling of its directory and the same identity.
    fn readdressed(record: &[u8], from: &Path, to: &Path) -> Vec<u8> {
        let (from, to) = (from.as_os_str().as_bytes(), to.as_os_str().as_bytes());
        let identity = HEADER.len() + format!("directory {}\n", from.len()).len() + from.len();
        let mut readdressed = HEADER.to_vec();
        readdressed.extend_from_slice(format!("directory {}\n", to.len()).as_bytes());
        readdressed.extend_from_slice(to);
        readdressed.extend_from_slice(&record[identity..]);
        readdressed
    }

    fn upload_id() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    /// UUIDs the bridge never generates: one of version 7, then one of each
    /// variant but RFC 4122, which the first digit of the fourth group gives
    /// (8, 9, a or b in a generated one).
    fn ungenerated_ids() -> [String; 4] {
        [(14, '7'), (19, '0'), (19, 'c'), (19, 'e')].map(|(at, digit)| {
            let id = upload_id();
            format!("{}{digit}{}", &id[..at], &id[at + 1..])
        })
    }

    fn removed(count: usize) -> Cleanup {
        Cleanup {
            removed: count,
            ..Cleanup::default()
        }
    }

    fn left(count: usize) -> Cleanup {
        Cleanup {
            left: count,
            ..Cleanup::default()
        }
    }

    fn deferred(count: usize) -> Cleanup {
        Cleanup {
            deferred: count,
            ..Cleanup::default()
        }
    }

    #[test]
    fn a_restart_removes_the_staging_an_earlier_process_left_unsettled() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"half an upload");
        assert!(fixture.staging(&id).exists());
        assert!(fixture.marker(&id).exists());

        assert_eq!(fixture.restart(), removed(1));

        assert!(!fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
        assert!(!fixture.marker(&id).parent().unwrap().exists());
    }

    #[test]
    fn the_running_process_keeps_the_uploads_it_began() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"still arriving");

        let cleanup = clean_generations_before(&fixture.state, EARLIER).unwrap();

        assert_eq!(cleanup, Cleanup::default());
        assert_eq!(
            std::fs::read(fixture.staging(&id)).unwrap(),
            b"still arriving"
        );
        assert!(fixture.marker(&id).exists());
    }

    #[test]
    fn staging_with_no_marker_in_this_state_directory_is_never_removed() {
        let fixture = Fixture::new();
        let own = fixture.unsettled(b"own");
        let peer = fixture.staging(&upload_id());
        std::fs::write(&peer, b"a peer bridge's live upload").unwrap();
        std::fs::set_permissions(&peer, std::fs::Permissions::from_mode(0o600)).unwrap();

        assert_eq!(fixture.restart(), removed(1));

        assert!(!fixture.staging(&own).exists());
        assert_eq!(
            std::fs::read(&peer).unwrap(),
            b"a peer bridge's live upload"
        );
    }

    #[test]
    fn a_marker_is_written_before_the_staging_file_and_names_it() {
        let fixture = Fixture::new();
        let id = upload_id();
        let place = fixture.place().verified();
        assert!(place.is_some());
        let claimed = fixture.claim(&id);
        assert!(!fixture.staging(&id).exists());
        let record = std::fs::read(fixture.marker(&id)).unwrap();
        assert_eq!(record, encode_claim(&fixture.source, place));
        assert_eq!(parse_claim(&record), None);
        let mode = std::fs::metadata(fixture.marker(&id)).unwrap().mode();
        assert_eq!(mode & 0o777, 0o600);
        let ledger = std::fs::metadata(fixture.marker(&id).parent().unwrap()).unwrap();
        assert_eq!(ledger.mode() & 0o777, 0o700);
        drop(claimed);

        let staged = fixture.stage(&id);
        assert_eq!(
            parse_claim(&std::fs::read(fixture.marker(&id)).unwrap()),
            Some(Claim {
                directory: fixture.source.clone(),
                place,
                inode: std::fs::metadata(fixture.staging(&id)).unwrap().ino(),
            })
        );
        drop(staged);
    }

    #[test]
    fn a_settled_upload_leaves_no_marker() {
        let fixture = Fixture::new();
        let abandoned = upload_id();
        drop(fixture.stage(&abandoned));
        assert!(!fixture.staging(&abandoned).exists());
        assert!(!fixture.marker(&abandoned).exists());

        let published = upload_id();
        let mut staged = fixture.stage(&published);
        staged.write_chunk(0, b"whole").unwrap();
        staged.finish(5).unwrap();
        drop(staged);
        assert!(!fixture.marker(&published).exists());
        assert_eq!(
            std::fs::read(fixture.source.join("report.bin")).unwrap(),
            b"whole"
        );
    }

    #[test]
    fn an_upload_is_refused_when_its_marker_cannot_be_written() {
        let fixture = Fixture::new();
        std::fs::write(fixture.state.join(LEDGER_DIRECTORY), b"not a directory").unwrap();
        let id = upload_id();

        let refused = Destination::open(&fixture.source, "", "report.bin")
            .unwrap()
            .stage(&id, false, &fixture.ledger());

        assert!(refused.is_err());
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn an_upload_is_refused_when_its_directory_cannot_be_identified() {
        let fixture = Fixture::new();
        let id = upload_id();

        let refused = Destination::open(&fixture.source, "", "report.bin")
            .unwrap()
            .stage(&id, false, &fixture.ledger_observing(unobservable));

        assert!(refused.is_err());
        assert!(!fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn an_upload_id_that_is_not_a_uuid_is_never_a_marker_name() {
        let fixture = Fixture::new();
        let (ledger, directory) = (fixture.ledger(), File::open(&fixture.source).unwrap());
        let mut refused = vec!["../escape".to_string(), "binding-upload".to_string()];
        refused.push(upload_id().to_uppercase());
        refused.extend(ungenerated_ids());
        for id in &refused {
            let claimed = ledger.claim(id, &fixture.source, &directory);
            assert!(claimed.is_err(), "{id}");
        }
    }

    #[test]
    fn a_directory_is_recorded_only_as_a_plain_absolute_path() {
        let fixture = Fixture::new();
        let (ledger, directory) = (fixture.ledger(), File::open(&fixture.source).unwrap());
        let source = fixture.source.to_str().unwrap();
        let too_long = format!("/{}", "a".repeat(MARKER_LIMIT));
        for spelling in [
            "relative",
            &format!("{source}/inner/.."),
            &format!("{source}/."),
            &format!("{source}/"),
            &format!("/{source}"),
            &too_long,
        ] {
            let id = upload_id();
            let claimed = ledger.claim(&id, Path::new(spelling), &directory);
            assert!(claimed.is_err(), "{spelling}");
            assert!(!fixture.marker(&id).exists(), "{spelling}");
        }
        assert!(is_recordable(Path::new("/")));
        assert!(is_recordable(&fixture.source));
        assert!(!is_recordable(Path::new(OsStr::from_bytes(b"/staged\0"))));
    }

    #[test]
    fn a_replacement_at_the_staging_name_is_left_and_its_marker_retired() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"original");
        // Both files exist at once, so the replacement has another inode.
        let replacement = fixture.source.join("replacement");
        std::fs::write(&replacement, b"someone else's file").unwrap();
        std::fs::rename(&replacement, fixture.staging(&id)).unwrap();

        assert_eq!(fixture.restart(), left(1));

        assert_eq!(
            std::fs::read(fixture.staging(&id)).unwrap(),
            b"someone else's file"
        );
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_staging_name_that_is_no_longer_a_regular_file_is_left() {
        let fixture = Fixture::new();
        let linked = fixture.unsettled(b"original");
        let target = fixture.source.join("target");
        std::fs::rename(fixture.staging(&linked), &target).unwrap();
        std::os::unix::fs::symlink(&target, fixture.staging(&linked)).unwrap();
        let directory = fixture.unsettled(b"original");
        std::fs::remove_file(fixture.staging(&directory)).unwrap();
        std::fs::create_dir(fixture.staging(&directory)).unwrap();

        assert_eq!(fixture.restart(), left(2));

        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        assert!(fixture.staging(&linked).is_symlink());
        assert!(fixture.staging(&directory).is_dir());
    }

    #[test]
    fn a_marker_without_a_complete_identity_removes_no_file() {
        let fixture = Fixture::new();
        let mut staged = Vec::new();
        for damage in [
            "",
            "inode {}",
            "inode +{}\n",
            "node {}\n",
            "inode {}\ninode {}\n",
        ] {
            let id = upload_id();
            std::mem::forget(fixture.claim(&id));
            // Empty, this user's, at the recorded name: all but provably staged.
            std::fs::write(fixture.staging(&id), b"").unwrap();
            let inode = std::fs::metadata(fixture.staging(&id)).unwrap().ino();
            let trailer = damage.replace("{}", &inode.to_string());
            let mut marker = OpenOptions::new()
                .append(true)
                .open(fixture.marker(&id))
                .unwrap();
            marker.write_all(trailer.as_bytes()).unwrap();
            staged.push(id);
        }

        assert_eq!(fixture.restart(), Cleanup::default());

        for id in &staged {
            assert!(fixture.staging(id).exists());
            assert!(!fixture.marker(id).exists());
        }
    }

    #[test]
    fn a_marker_whose_file_or_directory_is_gone_is_retired() {
        let fixture = Fixture::new();
        let published = fixture.unsettled(b"done");
        std::fs::rename(
            fixture.staging(&published),
            fixture.source.join("report.bin"),
        )
        .unwrap();
        let lost = upload_id();
        let deleted = fixture.source.join("deleted");
        std::fs::create_dir(&deleted).unwrap();
        let mut marker = fixture
            .ledger()
            .claim(&lost, &deleted, &File::open(&deleted).unwrap())
            .unwrap();
        marker.identify(7).unwrap();
        std::mem::forget(marker);
        std::fs::remove_dir(&deleted).unwrap();

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(!fixture.marker(&published).exists());
        assert!(!fixture.marker(&lost).exists());
        assert_eq!(
            std::fs::read(fixture.source.join("report.bin")).unwrap(),
            b"done"
        );
    }

    #[test]
    fn a_directory_that_cannot_be_opened_keeps_its_marker_for_the_next_start() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"behind a closed door");
        let closed = std::fs::Permissions::from_mode(0o000);
        std::fs::set_permissions(&fixture.source, closed).unwrap();

        let first = fixture.restart();

        std::fs::set_permissions(&fixture.source, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            first,
            Cleanup {
                deferred: 1,
                ..Cleanup::default()
            }
        );
        assert!(fixture.marker(&id).exists());
        assert!(fixture.staging(&id).exists());
        assert_eq!(fixture.restart(), removed(1));
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn staging_that_cannot_be_unlinked_keeps_its_marker_for_the_next_start() {
        let fixture = Fixture::new();
        let id = upload_id();
        let staged = fixture.stage(&id);
        let read_only = std::fs::Permissions::from_mode(0o500);
        std::fs::set_permissions(&fixture.source, read_only).unwrap();

        drop(staged);

        std::fs::set_permissions(&fixture.source, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(fixture.staging(&id).exists());
        assert!(fixture.marker(&id).exists());
        assert_eq!(fixture.restart(), removed(1));
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn a_staging_directory_replaced_by_a_symlink_is_not_followed() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"moved with its directory");
        let moved = fixture.source.with_file_name("moved");
        std::fs::rename(&fixture.source, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &fixture.source).unwrap();

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(moved.join(format!(".build-upload-{id}.part")).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn entries_that_are_not_markers_are_retired_without_touching_any_file() {
        let fixture = Fixture::new();
        let generation = fixture.generation();
        let bystander = fixture.staging(&upload_id());
        std::fs::write(&bystander, b"").unwrap();
        let named = bystander.file_name().unwrap().to_str().unwrap();
        let inode = std::fs::metadata(&bystander).unwrap().ino();
        let whole = [
            encode_claim(&fixture.source, fixture.place().verified()),
            identity(inode),
        ]
        .concat();
        plant(&generation.join(upload_id()), &whole[..whole.len() - 4]);
        plant(&generation.join(named), &whole);
        plant(&generation.join(upload_id()), b"");
        plant(&fixture.ledger_directory().join("stray"), b"");

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(bystander.exists());
        assert!(!generation.exists());
    }

    #[test]
    fn the_startup_entry_cleans_earlier_processes_and_spares_this_one() {
        let _filesystem = test_filesystem::with_a_verified_identity();
        let fixture = Fixture::new();
        let dead = fixture.unsettled(b"dead with its process");
        let live = upload_id();
        let staged = Destination::open(&fixture.source, "", "live.bin")
            .unwrap()
            .stage(&live, false, &StagingLedger::for_process(&fixture.state))
            .unwrap();

        assert_eq!(clean_previous_uploads(&fixture.state).unwrap(), removed(1));

        assert!(!fixture.staging(&dead).exists());
        assert!(fixture.staging(&live).exists());
        drop(staged);
        assert!(!fixture.staging(&live).exists());
    }

    #[test]
    fn a_state_directory_with_no_ledger_has_nothing_to_clean() {
        let fixture = Fixture::new();
        assert_eq!(
            clean_previous_uploads(&fixture.state).unwrap(),
            Cleanup::default()
        );
    }

    #[test]
    fn a_record_longer_than_a_marker_is_retired_without_a_lookup() {
        let fixture = Fixture::new();
        let generation = fixture.generation();
        // Cut at the limit this would be a whole record; it is one byte longer.
        let identity = b"inode 7\n";
        let length = MARKER_LIMIT - HEADER.len() - "directory 00000\n\n".len() - identity.len();
        assert_eq!(length.to_string().len(), 5);
        let mut record = HEADER.to_vec();
        record.extend_from_slice(format!("directory {length}\n/").as_bytes());
        record.resize(record.len() + length - 1, b'a');
        record.push(b'\n');
        record.extend_from_slice(identity);
        assert_eq!(record.len(), MARKER_LIMIT);
        record.push(b'\n');
        plant(&generation.join(upload_id()), &record);

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(!generation.exists());
    }

    #[test]
    fn a_recorded_directory_the_writer_could_not_emit_is_retired_untouched() {
        let fixture = Fixture::new();
        std::fs::create_dir(fixture.source.join("inner")).unwrap();
        let name = fixture.source.file_name().unwrap().to_str().unwrap();
        let above = fixture.source.parent().unwrap().to_str().unwrap();
        let spellings = [
            format!("{above}/{name}/inner/.."),
            format!("{above}/./{name}"),
            format!("{above}//{name}"),
            format!("{above}/{name}/"),
        ];
        let staged: Vec<String> = spellings
            .iter()
            .map(|spelling| {
                let id = fixture.unsettled(b"reached another way");
                fixture.rewrite_marker(&id, |record| {
                    readdressed(record, &fixture.source, Path::new(spelling))
                });
                id
            })
            .collect();

        assert_eq!(fixture.restart(), Cleanup::default());

        for id in &staged {
            assert!(fixture.staging(id).exists());
            assert!(!fixture.marker(id).exists());
        }
    }

    #[test]
    fn a_recorded_directory_too_long_to_open_is_left_and_its_marker_retired() {
        let fixture = Fixture::new();
        let generation = fixture.generation();
        // A whole record for a directory deeper than one path lookup reaches.
        let deep = Path::new("/").join(["deep"; 1200].join("/"));
        let record = [encode_claim(&deep, Some(fixture.place())), identity(7)].concat();
        let marker = generation.join(upload_id());
        plant(&marker, &record);

        assert_eq!(fixture.restart(), left(1));

        assert!(!marker.exists());
        assert!(!generation.exists());
    }

    #[test]
    fn the_staged_file_in_another_directory_at_the_recorded_path_is_left() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"redirected");
        let original = fixture.source.with_file_name("original");
        std::fs::rename(&fixture.source, &original).unwrap();
        std::fs::create_dir(&fixture.source).unwrap();
        // Same name, owner and inode: only the directory differs.
        let name = format!(".build-upload-{id}.part");
        std::fs::hard_link(original.join(&name), fixture.staging(&id)).unwrap();

        assert_eq!(fixture.restart(), left(1));

        assert!(fixture.staging(&id).exists());
        assert!(original.join(&name).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_ledger_that_is_a_symlink_is_not_used() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"claimed through a link");
        let elsewhere = fixture.state.with_file_name("elsewhere");
        std::fs::rename(fixture.ledger_directory(), &elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, fixture.ledger_directory()).unwrap();

        assert!(clean_generations_before(&fixture.state, RESTARTED).is_err());
        let refused = upload_id();
        let staged = Destination::open(&fixture.source, "", "report.bin")
            .unwrap()
            .stage(&refused, false, &fixture.ledger());

        assert!(staged.is_err());
        assert!(fixture.staging(&id).exists());
        assert!(!fixture.staging(&refused).exists());
    }

    #[test]
    fn a_ledger_others_could_write_makes_cleanup_unavailable_and_removes_nothing() {
        for exposed in [
            LEDGER_DIRECTORY.to_string(),
            format!("{LEDGER_DIRECTORY}/{OLDER}"),
        ] {
            let fixture = Fixture::new();
            let id = fixture.unsettled(b"claimed in a private generation");
            let older = StagingLedger::for_generation(&fixture.state, OLDER);
            let other = upload_id();
            let staged = Destination::open(&fixture.source, "", "other.bin")
                .unwrap()
                .stage(&other, false, &older)
                .unwrap();
            std::mem::forget(staged);
            mode(&fixture.state.join(&exposed), 0o770);

            assert!(
                clean_generations_before(&fixture.state, RESTARTED).is_err(),
                "{exposed}"
            );

            assert!(fixture.staging(&id).exists(), "{exposed}");
            assert!(fixture.staging(&other).exists(), "{exposed}");
            assert!(fixture.marker(&id).exists(), "{exposed}");
        }
    }

    /// A name a process files its markers under is that process's directory
    /// or it is a ledger this bridge did not write: no marker is acted on.
    #[test]
    fn a_process_name_that_is_not_a_private_directory_makes_cleanup_unavailable() {
        type Plant = fn(&Path, &Path);
        let linked: Plant = |slot, elsewhere| std::os::unix::fs::symlink(elsewhere, slot).unwrap();
        let dangling: Plant = |slot, elsewhere| {
            std::os::unix::fs::symlink(elsewhere.join("absent"), slot).unwrap();
        };
        let a_file: Plant = |slot, _| plant(slot, b"");
        for (case, plant_slot) in [("link", linked), ("dangling", dangling), ("file", a_file)] {
            let fixture = Fixture::new();
            let id = fixture.unsettled(b"claimed in a valid generation");
            let elsewhere = fixture.state.join("elsewhere");
            std::fs::create_dir(&elsewhere).unwrap();
            mode(&elsewhere, 0o700);
            plant_slot(&fixture.ledger_directory().join(OLDER), &elsewhere);

            let cleanup = clean(&fixture.state, RESTARTED, verified);

            assert!(cleanup.is_err(), "{case}");
            assert_eq!(
                std::fs::read(fixture.staging(&id)).unwrap(),
                b"claimed in a valid generation",
                "{case}"
            );
            assert!(fixture.marker(&id).exists(), "{case}");
        }
    }

    /// Only a name a process could have picked is a process directory: a
    /// UUID of the version and variant the bridge generates. Any other entry
    /// is not opened, listed or removed, whatever it is.
    #[test]
    fn a_ledger_entry_no_process_names_itself_is_ignored() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"claimed in a valid generation");
        let other = upload_id();
        let bystander = fixture.staging(&other);
        std::fs::write(&bystander, b"").unwrap();
        let inode = std::fs::metadata(&bystander).unwrap().ino();
        let claim = [
            encode_claim(&fixture.source, fixture.place().verified()),
            identity(inode),
        ]
        .concat();
        let ledger = fixture.ledger_directory();
        let (stray, link) = (ledger.join("stray"), ledger.join("l"));
        plant(&stray, b"");
        let mut folders = vec![ledger.join("notes")];
        folders.extend(ungenerated_ids().map(|name| ledger.join(name)));
        for folder in &folders {
            std::fs::create_dir(folder).unwrap();
            mode(folder, 0o700);
            plant(&folder.join(&other), &claim);
        }
        let empty = ledger.join(&ungenerated_ids()[1]);
        std::fs::create_dir(&empty).unwrap();
        mode(&empty, 0o700);
        std::os::unix::fs::symlink(&folders[0], &link).unwrap();

        assert_eq!(fixture.restart(), removed(1));

        assert!(!fixture.staging(&id).exists());
        assert!(bystander.exists());
        assert!(stray.exists() && link.is_symlink() && empty.is_dir());
        for folder in &folders {
            assert_eq!(std::fs::read_dir(folder).unwrap().count(), 1, "{folder:?}");
        }
    }

    /// Retiring a marker is one unlink of one name. It removes no directory,
    /// so a directory among the markers stays, with its process directory,
    /// and every start passes over it again.
    #[test]
    fn a_directory_among_the_markers_is_passed_over_and_stays() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"claimed beside a directory");
        let generation = fixture.ledger_directory().join(EARLIER);
        let (named, unnamed) = (generation.join(upload_id()), generation.join("folder"));
        for folder in [&named, &unnamed] {
            std::fs::create_dir(folder).unwrap();
            mode(folder, 0o700);
            plant(&folder.join("kept"), b"not a marker's to remove");
        }
        let empty = generation.join(upload_id());
        std::fs::create_dir(&empty).unwrap();

        assert_eq!(fixture.restart(), removed(1));
        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(!fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
        assert!(empty.is_dir());
        for folder in [&named, &unnamed] {
            assert_eq!(
                std::fs::read(folder.join("kept")).unwrap(),
                b"not a marker's to remove"
            );
        }
    }

    #[test]
    fn an_upload_is_refused_when_the_ledger_is_not_private() {
        let fixture = Fixture::new();
        drop(fixture.stage(&upload_id()));
        mode(&fixture.ledger_directory(), 0o755);
        let id = upload_id();

        let refused = Destination::open(&fixture.source, "", "report.bin")
            .unwrap()
            .stage(&id, false, &fixture.ledger());

        assert!(refused.is_err());
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn an_entry_that_is_not_a_private_regular_marker_is_retired_unread() {
        let fixture = Fixture::new();
        let linked = fixture.unsettled(b"its record is behind a link");
        let elsewhere = fixture.state.join("elsewhere");
        std::fs::rename(fixture.marker(&linked), &elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, fixture.marker(&linked)).unwrap();
        let exposed = fixture.unsettled(b"its record is open to others");
        mode(&fixture.marker(&exposed), 0o640);

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(fixture.staging(&linked).exists());
        assert!(fixture.staging(&exposed).exists());
        assert!(elsewhere.exists());
        assert!(!fixture.marker(&linked).parent().unwrap().exists());
    }

    #[test]
    fn staging_that_cannot_be_inspected_keeps_its_marker_for_the_next_start() {
        let fixture = Fixture::new();
        let id = upload_id();
        let staged = fixture.stage(&id);
        mode(&fixture.source, 0o000);

        drop(staged);

        mode(&fixture.source, 0o700);
        assert!(fixture.staging(&id).exists());
        assert!(fixture.marker(&id).exists());
        assert_eq!(fixture.restart(), removed(1));
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn a_replacement_found_when_an_upload_settles_is_left_and_the_marker_removed() {
        let fixture = Fixture::new();
        let id = upload_id();
        let staged = fixture.stage(&id);
        let replacement = fixture.source.join("replacement");
        std::fs::write(&replacement, b"someone else's file").unwrap();
        std::fs::rename(&replacement, fixture.staging(&id)).unwrap();

        drop(staged);

        assert_eq!(
            std::fs::read(fixture.staging(&id)).unwrap(),
            b"someone else's file"
        );
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_marker_that_cannot_be_read_is_kept_for_the_next_start() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"its record is unreadable for now");
        mode(&fixture.marker(&id), 0o000);

        let first = fixture.restart();

        mode(&fixture.marker(&id), 0o600);
        assert_eq!(first, deferred(1));
        assert!(fixture.staging(&id).exists());
        assert_eq!(fixture.restart(), removed(1));
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn staging_that_cannot_be_looked_up_or_unlinked_at_start_keeps_its_marker() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"behind a half-closed door");
        for closed in [0o400, 0o500] {
            mode(&fixture.source, closed);

            let attempt = fixture.restart();

            mode(&fixture.source, 0o700);
            assert_eq!(attempt, deferred(1), "{closed:o}");
            assert!(fixture.marker(&id).exists(), "{closed:o}");
            assert!(fixture.staging(&id).exists(), "{closed:o}");
        }
        assert_eq!(fixture.restart(), removed(1));
    }

    #[test]
    fn a_pipe_named_like_a_marker_is_retired_without_waiting_on_it() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"its record became a pipe");
        let pipe = fixture.marker(&id);
        std::fs::remove_file(&pipe).unwrap();
        let path = std::ffi::CString::new(pipe.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: mkfifo reads the NUL-terminated path and writes nothing.
        let made = unsafe { libc::mkfifo(path.as_ptr(), 0o600) };
        assert_eq!(made, 0);
        let state = fixture.state.clone();
        let (finished, cleanup) = std::sync::mpsc::channel();
        std::thread::spawn(move || finished.send(clean_generations_before(&state, RESTARTED)));

        let cleanup = cleanup.recv_timeout(Duration::from_secs(30)).map_err(|_| {
            // Release an open that waits for a writer, so the failure ends the test.
            let release = OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&pipe);
            drop(release);
        });

        let cleanup = cleanup.expect("cleanup waited on a pipe").unwrap();
        assert_eq!(cleanup, Cleanup::default());
        assert!(fixture.staging(&id).exists());
        assert!(!pipe.exists());
    }

    #[test]
    fn only_this_users_private_regular_file_is_a_marker() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"claimed");
        let user = effective_user();
        let marker = rustix::fs::stat(fixture.marker(&id)).unwrap();
        let generation = rustix::fs::stat(fixture.marker(&id).parent().unwrap()).unwrap();

        assert!(is_private_marker(&marker, user));
        assert!(!is_private_marker(&marker, user + 1));
        assert!(!is_private_marker(&generation, user));
        assert!(is_private(&generation, user));
        assert!(!is_private(&generation, user + 1));
    }

    #[test]
    fn staging_whose_directory_is_on_another_volume_is_left() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"the same names on a snapshot");

        assert_eq!(fixture.restart_observing(on_a_snapshot), left(1));

        assert!(fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn staging_on_another_filesystem_type_with_the_same_numbers_is_left() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"the same numbers elsewhere");

        let cleanup = fixture.restart_observing(on_another_listed_filesystem);

        assert_eq!(cleanup, left(1));
        assert!(fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_filesystem_without_a_verified_identity_records_no_place_and_is_never_cleaned() {
        for staged_on in [on_fuse as Observe, without_a_volume, observe_nothing] {
            // Not where it staged, and not where the directory has since
            // gained an identity either.
            for restarted_on in [staged_on, verified] {
                let fixture = Fixture::new();
                let ledger = fixture.ledger_observing(staged_on);
                let id = fixture.unsettled_in(b"staged where nothing identifies it", &ledger);
                let record = std::fs::read(fixture.marker(&id)).unwrap();
                assert_eq!(parse_claim(&record).unwrap().place, None);

                assert_eq!(fixture.restart_observing(restarted_on), left(1));

                assert_eq!(
                    std::fs::read(fixture.staging(&id)).unwrap(),
                    b"staged where nothing identifies it"
                );
                assert!(!fixture.marker(&id).exists());
            }
        }
    }

    #[test]
    fn staging_is_left_when_its_directory_no_longer_gives_an_identity() {
        for restarted_on in [on_fuse as Observe, without_a_volume, observe_nothing] {
            let fixture = Fixture::new();
            let id = fixture.unsettled(b"staged where it had an identity");

            assert_eq!(fixture.restart_observing(restarted_on), left(1));

            assert!(fixture.staging(&id).exists());
            assert!(!fixture.marker(&id).exists());
        }
    }

    /// The one test that stages on whatever the host's temporary directory
    /// is on: with nothing standing in, a ledger and a restart read the
    /// place from the kernel, and what that reports decides.
    #[test]
    fn with_nothing_standing_in_the_host_filesystem_decides() {
        let fixture = Fixture::new();
        let ledger = StagingLedger::for_generation(&fixture.state, EARLIER);
        let id = fixture.unsettled_in(b"on the host's own filesystem", &ledger);
        let source = File::open(&fixture.source).unwrap();
        let host = observe_directory(&source).unwrap().verified();
        let record = std::fs::read(fixture.marker(&id)).unwrap();
        assert_eq!(parse_claim(&record).unwrap().place, host);

        let cleanup = clean_generations_before(&fixture.state, RESTARTED).unwrap();

        let expected = if host.is_some() { removed(1) } else { left(1) };
        assert_eq!(cleanup, expected);
        assert_eq!(fixture.staging(&id).exists(), host.is_none());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_stand_in_filesystem_lasts_as_long_as_its_guard() {
        let fixture = Fixture::new();
        let source = File::open(&fixture.source).unwrap();
        let observed = || (StagingLedger::for_process(&fixture.state).observe)(&source).unwrap();
        let host = observe_directory(&source).unwrap();
        {
            let _outer = test_filesystem::with_a_verified_identity();
            assert_eq!(observed(), fixture.place());
            {
                let _inner = test_filesystem::without_an_identity();
                assert_eq!(observed().verified(), None);
            }
            assert_eq!(observed(), fixture.place());
        }
        assert_eq!(observed(), host);
        assert_ne!(fixture.place(), host);
    }

    #[test]
    fn a_recorded_place_the_writer_could_not_emit_is_not_a_claim() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"its marker names a filesystem off the list");
        let inode = std::fs::metadata(fixture.staging(&id)).unwrap().ino();
        let place = on_fuse(&File::open(&fixture.source).unwrap()).unwrap();
        fixture.rewrite_marker(&id, |_| {
            [encode_claim(&fixture.source, Some(place)), identity(inode)].concat()
        });

        assert_eq!(fixture.restart_observing(on_fuse), Cleanup::default());

        assert!(fixture.staging(&id).exists());
        assert!(!fixture.marker(&id).exists());
    }

    #[test]
    fn a_directory_that_cannot_be_identified_keeps_its_marker_for_the_next_start() {
        let fixture = Fixture::new();
        let id = fixture.unsettled(b"on a filesystem that did not answer");

        assert_eq!(fixture.restart_observing(unobservable), deferred(1));

        assert!(fixture.marker(&id).exists());
        assert!(fixture.staging(&id).exists());
        assert_eq!(fixture.restart(), removed(1));
        assert!(!fixture.staging(&id).exists());
    }

    #[test]
    fn only_a_listed_filesystem_that_reports_a_volume_gives_a_place() {
        for filesystem in VERIFIED_FILESYSTEMS {
            let place = Place {
                filesystem,
                volume: 5,
                directory: 9,
            };
            assert_eq!(place.verified(), Some(place));
            assert_eq!(Place { volume: 0, ..place }.verified(), None);
        }
        // FUSE, NFS, overlayfs, bcachefs, f2fs, ZFS: reporting a volume is not enough.
        let unlisted = [
            FUSE,
            0x6969,
            0x794c_7630,
            0xca45_1a4e,
            0xF2F5_2010,
            0x2fc1_2fc1,
            0,
        ];
        for filesystem in unlisted {
            let place = Place {
                filesystem,
                volume: 5,
                directory: 9,
            };
            assert_eq!(place.verified(), None, "{filesystem:#x}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_volume_is_the_two_ints_in_order_and_unsigned() {
        assert_eq!(volume_of([1, 2]), 0x0000_0001_0000_0002);
        assert_eq!(volume_of([-1, 1]), 0xFFFF_FFFF_0000_0001);
        assert_eq!(volume_of([1, -1]), 0x0000_0001_FFFF_FFFF);
        assert_eq!(volume_of([0, 0]), 0);
    }

    /// The filesystem type and volume as the C library reads them into the
    /// `libc` crate's structure: another system call wrapper and another
    /// declaration than the rustix ones `observe_directory` goes through.
    #[cfg(target_os = "linux")]
    fn read_through_libc(directory: &File) -> (u64, u64) {
        use std::os::fd::AsRawFd;
        let mut filesystem = std::mem::MaybeUninit::<libc::statfs>::zeroed();
        // SAFETY: fstatfs is handed a whole statfs to fill and its result is
        // checked; the id is then read as bytes where libc declares it.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let (kind, words) = unsafe {
            let filled = libc::fstatfs(directory.as_raw_fd(), filesystem.as_mut_ptr());
            assert_eq!(filled, 0, "{}", io::Error::last_os_error());
            let id = std::ptr::addr_of!((*filesystem.as_ptr()).f_fsid);
            (
                (*filesystem.as_ptr()).f_type,
                id.cast::<[u32; 2]>().read_unaligned(),
            )
        };
        (
            u64::try_from(kind).unwrap_or(0),
            u64::from(words[0]) << 32 | u64::from(words[1]),
        )
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_place_read_matches_the_c_librarys_read_of_the_same_directory() {
        let temporary = tempfile::tempdir().unwrap();
        let candidates = [
            temporary.path(),
            Path::new("/"),
            Path::new("/dev/shm"),
            Path::new(env!("CARGO_MANIFEST_DIR")),
        ];
        let mut volumes = Vec::new();
        for path in candidates {
            let Ok(directory) = File::open(path) else {
                continue;
            };
            let place = observe_directory(&directory).unwrap();
            let (filesystem, volume) = read_through_libc(&directory);
            assert_eq!(place.filesystem, filesystem, "{}", path.display());
            assert_eq!(place.volume, volume, "{}", path.display());
            assert_eq!(place.directory, directory.metadata().unwrap().ino());
            volumes.push(volume);
        }
        // All zero would compare nothing: some directory here must report a volume.
        assert!(volumes.iter().any(|volume| *volume != 0), "{volumes:x?}");
    }

    fn entry(mode: libc::mode_t, user: libc::uid_t, inode: libc::ino_t) -> libc::stat {
        // SAFETY: stat is plain integers, for which all-zero bytes are a valid value.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let mut entry: libc::stat = unsafe { std::mem::zeroed() };
        entry.st_mode = mode;
        entry.st_uid = user;
        entry.st_ino = inode;
        entry
    }

    const USER: libc::uid_t = 1000;
    const FILE: libc::mode_t = libc::S_IFREG | 0o600;

    fn identified() -> Claim {
        Claim {
            directory: PathBuf::from("/staged"),
            place: None,
            inode: 7,
        }
    }

    #[test]
    fn only_the_recorded_inode_is_owned() {
        assert!(identified().owns(&entry(FILE, USER, 7), USER));
        assert!(!identified().owns(&entry(FILE, USER, 8), USER));
    }

    #[test]
    fn only_a_regular_file_is_owned() {
        assert!(!identified().owns(&entry(libc::S_IFLNK | 0o777, USER, 7), USER));
        assert!(!identified().owns(&entry(libc::S_IFDIR | 0o700, USER, 7), USER));
    }

    #[test]
    fn only_this_users_file_is_owned() {
        assert!(!identified().owns(&entry(FILE, USER + 1, 7), USER));
    }

    #[test]
    fn only_a_complete_identity_makes_a_marker_a_claim() {
        let directory = encode_claim(Path::new("/staged"), None);
        let marker = |trailer: &str| [directory.as_slice(), trailer.as_bytes()].concat();
        assert_eq!(parse_claim(&marker("inode 7\n")), Some(identified()));
        let placed = Claim {
            place: Some(Place {
                filesystem: 0xEF53,
                volume: 5,
                directory: 9,
            }),
            ..identified()
        };
        let whole = marker("place 61267 5 9\ninode 7\n");
        assert_eq!(parse_claim(&whole), Some(placed));
        for damaged in [
            "",
            "inode 7",
            "inode \n",
            "inode +7\n",
            "inode 07\n",
            "inode seven\n",
            "node 7\n",
            "inode 7\ninode 7\n",
            "place 61267 5 9\n",
            "place 61267 5 9\ninode 7",
            "place 61267 5\ninode 7\n",
            "place 61267 5 9 1\ninode 7\n",
            "place 61267 05 9\ninode 7\n",
            "place 61267 5  9\ninode 7\n",
            "place 61267 0 9\ninode 7\n",
            "place 26985 5 9\ninode 7\n",
            "inode 7\nplace 61267 5 9\n",
            "place 61267 5 9\nplace 61267 5 9\ninode 7\n",
        ] {
            assert_eq!(parse_claim(&marker(damaged)), None, "{damaged:?}");
        }
    }
}
