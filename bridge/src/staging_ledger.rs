//! Ownership markers for upload staging.
//!
//! A staging file sits in a directory that another bridge on this machine may
//! also serve, so nothing beside it says whose it is. Before a bridge creates
//! one it writes a marker, named for the upload, into its own state directory,
//! and removes the marker when the upload settles. A marker found at startup
//! therefore names a staging file an earlier process of this bridge left
//! behind. Startup removes that file and no other: it looks each marker up
//! once and never lists a directory outside the state directory.

use crate::scoped_upload::{staging_name, stat_at, unlink_at};
use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const LEDGER_DIRECTORY: &str = "upload-staging";
const HEADER: &[u8] = b"build upload staging marker 1\n";
/// A marker holds one path and one number; anything longer is not a marker.
const MARKER_LIMIT: u64 = 16 * 1024;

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
    generation: PathBuf,
}

impl StagingLedger {
    pub(crate) fn for_process(state_root: &Path) -> Self {
        Self::for_generation(state_root, process_generation())
    }

    fn for_generation(state_root: &Path, generation: &str) -> Self {
        Self {
            generation: state_root.join(LEDGER_DIRECTORY).join(generation),
        }
    }

    /// Record that this process is about to stage `upload_id` in `directory`.
    /// The marker is on disk when this returns; the caller creates the staging
    /// file only afterwards, so no staging file exists without one.
    pub(crate) fn claim(&self, upload_id: &str, directory: &Path) -> io::Result<Marker> {
        let upload = canonical_upload_id(upload_id)
            .ok_or_else(|| invalid("upload id is not a version 4 UUID"))?;
        if !directory.is_absolute() {
            return Err(invalid("staging directory is not absolute"));
        }
        self.create_generation()?;
        let path = self.generation.join(upload);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        let mut marker = Marker {
            path,
            file: Some(file),
            kept: false,
        };
        marker.write(&encode_directory(directory))?;
        File::open(&self.generation)?.sync_all()?;
        Ok(marker)
    }

    fn create_generation(&self) -> io::Result<()> {
        if self.generation.is_dir() {
            return Ok(());
        }
        crate::private_dir::create_all(&self.generation)?;
        // The new directories must outlive a power cut as surely as the marker.
        for created in self.generation.ancestors().skip(1).take(2) {
            File::open(created)?.sync_all()?;
        }
        Ok(())
    }
}

/// One upload's claim on a staging file. Dropping it removes the marker.
pub(crate) struct Marker {
    path: PathBuf,
    file: Option<File>,
    kept: bool,
}

impl Marker {
    /// Record which file the claim became, once that file exists. Until this
    /// is on disk the marker stands only for an empty file.
    pub(crate) fn identify(&mut self, inode: libc::ino_t) -> io::Result<()> {
        self.write(format!("inode {inode}\n").as_bytes())?;
        self.file = None;
        Ok(())
    }

    /// Leave the marker for the next start: the staging file is still there.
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
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// What startup cleanup did with the markers earlier processes left.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Cleanup {
    /// Staging files of an earlier process, removed.
    pub removed: usize,
    /// Entries now at a recorded name that are not the staged file, kept.
    pub left: usize,
    /// Markers kept for the next start because their file could not be reached.
    pub deferred: usize,
}

/// Remove the staging files earlier processes of this bridge left unsettled.
/// It is handed the state directory and nothing else.
pub fn clean_previous_uploads(state_root: &Path) -> io::Result<Cleanup> {
    clean_generations_before(state_root, process_generation())
}

pub(crate) fn clean_generations_before(state_root: &Path, current: &str) -> io::Result<Cleanup> {
    let mut cleanup = Cleanup::default();
    let generations = match std::fs::read_dir(state_root.join(LEDGER_DIRECTORY)) {
        Ok(generations) => generations,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(cleanup),
        Err(error) => return Err(error),
    };
    for generation in generations {
        let generation = generation?;
        if generation.file_name() != current && generation.file_type()?.is_dir() {
            cleanup.settle_generation(&generation.path())?;
        }
    }
    Ok(cleanup)
}

enum Outcome {
    Removed,
    Left,
    Gone,
    Deferred,
}

impl Cleanup {
    fn settle_generation(&mut self, generation: &Path) -> io::Result<()> {
        for marker in std::fs::read_dir(generation)? {
            self.settle(&marker?.path());
        }
        // A generation that still holds a deferred marker stays for the next start.
        let _ = std::fs::remove_dir(generation);
        Ok(())
    }

    fn settle(&mut self, marker: &Path) {
        match read_claim(marker).map_or(Outcome::Gone, |(upload, claim)| claim.settle(&upload)) {
            Outcome::Removed => self.removed += 1,
            Outcome::Left => self.left += 1,
            Outcome::Gone => {}
            Outcome::Deferred => {
                self.deferred += 1;
                return;
            }
        }
        let _ = std::fs::remove_file(marker);
    }
}

/// What a marker says: where the upload staged, and which file it created.
#[derive(Debug, PartialEq, Eq)]
struct Claim {
    directory: PathBuf,
    /// `None` until the staging file existed and its identity reached disk.
    inode: Option<libc::ino_t>,
}

impl Claim {
    fn settle(&self, upload: &str) -> Outcome {
        let directory = match open_directory(&self.directory) {
            Ok(directory) => directory,
            Err(error) => return unreachable_directory(&error),
        };
        let name = staging_name(upload);
        let entry = match stat_at(&directory, &name) {
            Ok(Some(entry)) => entry,
            Ok(None) => return Outcome::Gone,
            Err(_) => return Outcome::Deferred,
        };
        if !self.owns(&entry, effective_user()) {
            return Outcome::Left;
        }
        match unlink_at(&directory, &name) {
            Ok(()) => Outcome::Removed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Outcome::Gone,
            Err(_) => Outcome::Deferred,
        }
    }

    /// Whether the entry now at the staging name is the file this claim
    /// staged. Device numbers are not compared: they can change across a
    /// reboot, and the name already fixes the directory.
    fn owns(&self, entry: &libc::stat, user: libc::uid_t) -> bool {
        entry.st_mode & libc::S_IFMT == libc::S_IFREG
            && entry.st_uid == user
            && match self.inode {
                Some(inode) => entry.st_ino == inode,
                // Nothing was written before the identity was recorded.
                None => entry.st_size == 0,
            }
    }
}

/// A directory that is gone, or is now a symlink (refused as `ENOTDIR` or
/// `ELOOP` by platform), retires its marker; any other failure may pass.
fn unreachable_directory(error: &io::Error) -> Outcome {
    match error.raw_os_error() {
        Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP) => Outcome::Gone,
        _ => Outcome::Deferred,
    }
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)
}

fn effective_user() -> libc::uid_t {
    // SAFETY: geteuid has no preconditions and cannot fail.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { libc::geteuid() }
}

fn read_claim(marker: &Path) -> Option<(String, Claim)> {
    let upload = canonical_upload_id(marker.file_name()?.to_str()?)?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(marker)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MARKER_LIMIT).read_to_end(&mut bytes).ok()?;
    Some((upload, parse_claim(&bytes)?))
}

fn encode_directory(directory: &Path) -> Vec<u8> {
    let path = directory.as_os_str().as_bytes();
    let mut marker = HEADER.to_vec();
    marker.extend_from_slice(format!("directory {}\n", path.len()).as_bytes());
    marker.extend_from_slice(path);
    marker.push(b'\n');
    marker
}

/// The directory is length-prefixed raw bytes, so any path round-trips. A
/// marker whose directory is cut short was never finished, and its upload
/// never created a file.
fn parse_claim(marker: &[u8]) -> Option<Claim> {
    let body = marker.strip_prefix(HEADER)?;
    let line_end = body.iter().position(|byte| *byte == b'\n')?;
    let length: usize = std::str::from_utf8(&body[..line_end])
        .ok()?
        .strip_prefix("directory ")?
        .parse()
        .ok()?;
    let path = body.get(line_end + 1..)?;
    if path.get(length) != Some(&b'\n') {
        return None;
    }
    let directory = PathBuf::from(OsString::from_vec(path[..length].to_vec()));
    directory.is_absolute().then(|| Claim {
        directory,
        inode: parse_inode(&path[length + 1..]),
    })
}

fn parse_inode(trailer: &[u8]) -> Option<libc::ino_t> {
    std::str::from_utf8(trailer)
        .ok()?
        .strip_prefix("inode ")?
        .strip_suffix('\n')?
        .parse()
        .ok()
}

fn canonical_upload_id(id: &str) -> Option<String> {
    let uuid = uuid::Uuid::parse_str(id).ok()?;
    (uuid.get_version_num() == 4 && uuid.to_string() == id).then(|| id.to_string())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scoped_upload::{Destination, StagedFile};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    const EARLIER: &str = "earlier-process";
    const RESTARTED: &str = "restarted-process";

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

        fn ledger(&self) -> StagingLedger {
            StagingLedger::for_generation(&self.state, EARLIER)
        }

        fn stage(&self, id: &str) -> StagedFile {
            Destination::open(&self.source, "", "report.bin")
                .unwrap()
                .stage(id, false, &self.ledger())
                .unwrap()
        }

        /// An upload the earlier process never settled: it died holding it.
        fn unsettled(&self, bytes: &[u8]) -> String {
            let id = upload_id();
            let mut staged = self.stage(&id);
            staged.write_chunk(0, bytes).unwrap();
            std::mem::forget(staged);
            id
        }

        fn staging(&self, id: &str) -> PathBuf {
            self.source.join(format!(".build-upload-{id}.part"))
        }

        fn marker(&self, id: &str) -> PathBuf {
            self.state.join(LEDGER_DIRECTORY).join(EARLIER).join(id)
        }

        fn restart(&self) -> Cleanup {
            clean_generations_before(&self.state, RESTARTED).unwrap()
        }
    }

    fn upload_id() -> String {
        uuid::Uuid::new_v4().to_string()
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
        let claimed = fixture.ledger().claim(&id, &fixture.source).unwrap();
        assert!(!fixture.staging(&id).exists());
        assert_eq!(
            parse_claim(&std::fs::read(fixture.marker(&id)).unwrap()),
            Some(Claim {
                directory: fixture.source.clone(),
                inode: None,
            })
        );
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
                inode: Some(std::fs::metadata(fixture.staging(&id)).unwrap().ino()),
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
    fn an_upload_id_that_is_not_a_uuid_is_never_a_marker_name() {
        let fixture = Fixture::new();
        for id in ["../escape", "binding-upload", &upload_id().to_uppercase()] {
            assert!(fixture.ledger().claim(id, &fixture.source).is_err(), "{id}");
        }
        assert!(fixture
            .ledger()
            .claim(&upload_id(), Path::new("relative"))
            .is_err());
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
    fn a_marker_without_an_identity_removes_only_an_empty_file() {
        let fixture = Fixture::new();
        let ledger = fixture.ledger();
        let (empty, written) = (upload_id(), upload_id());
        for id in [&empty, &written] {
            std::mem::forget(ledger.claim(id, &fixture.source).unwrap());
        }
        std::fs::write(fixture.staging(&empty), b"").unwrap();
        std::fs::write(fixture.staging(&written), b"not ours to judge").unwrap();

        assert_eq!(
            fixture.restart(),
            Cleanup {
                removed: 1,
                left: 1,
                deferred: 0,
            }
        );

        assert!(!fixture.staging(&empty).exists());
        assert_eq!(
            std::fs::read(fixture.staging(&written)).unwrap(),
            b"not ours to judge"
        );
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
        let ledger = fixture.ledger();
        let lost = upload_id();
        std::mem::forget(
            ledger
                .claim(&lost, &fixture.source.join("deleted"))
                .unwrap(),
        );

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
        let generation = fixture.state.join(LEDGER_DIRECTORY).join(EARLIER);
        std::fs::create_dir_all(&generation).unwrap();
        let bystander = fixture.staging(&upload_id());
        std::fs::write(&bystander, b"").unwrap();
        let named = bystander.file_name().unwrap().to_str().unwrap();
        let cut_short = upload_id();
        let whole = encode_directory(&fixture.source);
        std::fs::write(generation.join(&cut_short), &whole[..whole.len() - 4]).unwrap();
        std::fs::write(generation.join(named), &whole).unwrap();
        std::fs::write(generation.join(upload_id()), b"").unwrap();
        std::fs::write(fixture.state.join(LEDGER_DIRECTORY).join("stray"), b"").unwrap();

        assert_eq!(fixture.restart(), Cleanup::default());

        assert!(bystander.exists());
        assert!(!generation.exists());
    }

    #[test]
    fn the_startup_entry_cleans_earlier_processes_and_spares_this_one() {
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

    fn entry(mode: libc::mode_t, user: libc::uid_t, inode: libc::ino_t, size: i64) -> libc::stat {
        // SAFETY: stat is plain integers, for which all-zero bytes are a valid value.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let mut entry: libc::stat = unsafe { std::mem::zeroed() };
        entry.st_mode = mode;
        entry.st_uid = user;
        entry.st_ino = inode;
        entry.st_size = size;
        entry
    }

    const USER: libc::uid_t = 1000;
    const FILE: libc::mode_t = libc::S_IFREG | 0o600;

    fn identified() -> Claim {
        Claim {
            directory: PathBuf::from("/staged"),
            inode: Some(7),
        }
    }

    #[test]
    fn only_the_recorded_inode_is_owned() {
        assert!(identified().owns(&entry(FILE, USER, 7, 9), USER));
        assert!(!identified().owns(&entry(FILE, USER, 8, 9), USER));
    }

    #[test]
    fn only_a_regular_file_is_owned() {
        assert!(!identified().owns(&entry(libc::S_IFLNK | 0o777, USER, 7, 9), USER));
        assert!(!identified().owns(&entry(libc::S_IFDIR | 0o700, USER, 7, 9), USER));
    }

    #[test]
    fn only_this_users_file_is_owned() {
        assert!(!identified().owns(&entry(FILE, USER + 1, 7, 9), USER));
    }

    #[test]
    fn a_claim_without_an_identity_owns_only_an_empty_file() {
        let pending = Claim {
            directory: PathBuf::from("/staged"),
            inode: None,
        };
        assert!(pending.owns(&entry(FILE, USER, 3, 0), USER));
        assert!(!pending.owns(&entry(FILE, USER, 3, 1), USER));
        assert!(!pending.owns(&entry(FILE, USER + 1, 3, 0), USER));
        assert!(!pending.owns(&entry(libc::S_IFDIR | 0o700, USER, 3, 0), USER));
    }
}
