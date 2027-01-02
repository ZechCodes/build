use super::{DiskId, RelativePath};
use crate::reclaim::Budget;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Inventory(BTreeMap<PathBuf, Entry>);

pub(super) struct MovedLinks(HashMap<DiskId, (PathBuf, [u8; 32])>);

const CHANGED_AFTER_MOVE: &str =
    "A staged checkout changed after the final move. Stop processes writing to it and retry.";

#[derive(Debug, PartialEq, Eq)]
struct Entry {
    identity: DiskId,
    modified: (i64, i64),
    changed: (i64, i64),
    mode: u32,
    len: u64,
    blocks: u64,
    directory: bool,
    regular: bool,
}

#[derive(PartialEq, Eq)]
struct DiscardGuard {
    identity: DiskId,
    mode: u32,
    file_len: Option<u64>,
    file_modified: Option<(i64, i64)>,
    file_changed: Option<(i64, i64)>,
}

impl Inventory {
    pub(super) fn read(root: &Path, budget: &Budget, checkout: bool) -> Result<Self> {
        let mut entries = BTreeMap::new();
        let mut pending = vec![PathBuf::new()];
        let device = fs::metadata(root).map_err(display)?.dev();
        #[cfg(target_os = "linux")]
        let mount = mount_id(root);
        while let Some(relative) = pending.pop() {
            let directory = root.join(&relative);
            if directory.canonicalize().map_err(display)? != directory {
                return Err(format!(
                    "{} was replaced by a link. Restore its original path before retrying.",
                    directory.display()
                ));
            }
            #[cfg(target_os = "linux")]
            if let Some(expected) = mount {
                if mount_id(&directory) != Some(expected) {
                    return Err(format!(
                        "{} crosses a mount boundary. Unmount it before suspending.",
                        directory.display()
                    ));
                }
            }
            for child in fs::read_dir(&directory).map_err(display)? {
                budget.spend().map_err(|_| {
                    "File inspection exceeded its budget. Reduce the number of files and retry."
                })?;
                let child = child.map_err(display)?;
                let name = child.file_name();
                let path = relative.join(&name);
                let metadata = child.path().symlink_metadata().map_err(display)?;
                check_entry(&path, &metadata, device, checkout)?;
                if metadata.is_dir() {
                    pending.push(path.clone());
                }
                entries.insert(path, Entry::of(&metadata));
            }
        }
        Ok(Self(entries))
    }

    pub(super) fn capture_moved_links(
        &self,
        retained: &[RelativePath],
        open: &impl Fn(&Path) -> io::Result<fs::File>,
        budget: &Budget,
    ) -> Result<MovedLinks> {
        let retained = retained_paths(retained)?;
        let mut moved: HashSet<_> = retained
            .iter()
            .filter_map(|path| self.0.get(path))
            .filter(|entry| entry.regular)
            .map(|entry| entry.identity)
            .collect();
        let mut proofs = HashMap::new();
        for (path, entry) in self.discarded(&retained) {
            if moved.remove(&entry.identity) {
                let digest = entry.fingerprint(open(path).map_err(display)?, budget)?;
                proofs.insert(entry.identity, (path.clone(), digest));
            }
        }
        Ok(MovedLinks(proofs))
    }

    pub(super) fn verify_discard(
        &self,
        current: &Self,
        retained: &[RelativePath],
        moved: &MovedLinks,
        open: &impl Fn(&Path) -> io::Result<fs::File>,
        budget: &Budget,
    ) -> Result<()> {
        let retained = retained_paths(retained)?;
        let values = |entry: &Entry| entry.guard_values(moved.0.contains_key(&entry.identity));
        let expected = self.discarded(&retained);
        if !expected
            .map(|(path, entry)| (path, values(entry)))
            .eq(current.0.iter().map(|(path, entry)| (path, values(entry))))
        {
            return Err(CHANGED_AFTER_MOVE.into());
        }
        // Renaming a kept name changes ctime through every hard link. Only
        // accept that change for an inode whose contents still match.
        for (path, digest) in moved.0.values() {
            let entry = current.0.get(path).ok_or(CHANGED_AFTER_MOVE)?;
            if entry.fingerprint(open(path).map_err(display)?, budget)? != *digest {
                return Err(CHANGED_AFTER_MOVE.into());
            }
        }
        Ok(())
    }

    fn discarded<'a>(
        &'a self,
        retained: &'a BTreeSet<PathBuf>,
    ) -> impl Iterator<Item = (&'a PathBuf, &'a Entry)> {
        self.0
            .iter()
            .filter(|(path, _)| !path.ancestors().any(|ancestor| retained.contains(ancestor)))
    }

    pub(super) fn retained(
        &self,
        repository: &git2::Repository,
        root: &Path,
        budget: &Budget,
        marker: Option<&Path>,
    ) -> Result<Vec<RelativePath>> {
        let tracked = tracked_paths(repository)?;
        let cli_ignored = if self
            .0
            .iter()
            .any(|(path, entry)| entry.is_build_output(path) && !path.starts_with(".git"))
        {
            super::git::ignored_paths(root, repository.path(), budget)?
        } else {
            BTreeSet::new()
        };
        let mut covered = BTreeSet::<PathBuf>::new();
        let mut retained = Vec::new();
        for (path, entry) in &self.0 {
            if tracked.contains(path) || path.starts_with(".git") || marker == Some(path) {
                continue;
            }
            if path.ancestors().any(|ancestor| covered.contains(ancestor)) {
                continue;
            }
            if entry.directory && has_descendant(&tracked, path) {
                continue;
            }
            covered.insert(path.clone());
            if entry.is_build_output(path)
                && self.ignored_subtree(path, repository, &cli_ignored, budget)?
            {
                continue;
            }
            retained.push(RelativePath::new(path)?);
        }
        Ok(retained)
    }

    fn ignored_subtree(
        &self,
        root: &Path,
        repository: &git2::Repository,
        cli: &BTreeSet<PathBuf>,
        budget: &Budget,
    ) -> Result<bool> {
        for (path, entry) in self.subtree(root) {
            budget.spend().map_err(|_| {
                "Ignore inspection exceeded its budget. Reduce the number of files and retry."
            })?;
            // Git's listing can omit descendants of an ignored directory,
            // including empty directories. Require explicit Git evidence for
            // the output root and every file, and libgit2 agreement throughout.
            if !(cli.contains(path) || entry.directory && path != root)
                || !repository.status_should_ignore(path).map_err(display)?
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) fn private_metadata(&self, rift: bool) -> Result<Vec<RelativePath>> {
        self.0
            .keys()
            .filter(|path| {
                (path.parent() == Some(Path::new(".git")) && *path != Path::new(".git/objects"))
                    || (rift && *path == Path::new(".rift"))
            })
            .map(|path| RelativePath::new(path))
            .collect()
    }

    pub(super) fn restore_bytes(
        &self,
        repository: &git2::Repository,
        private: bool,
    ) -> Result<u64> {
        let checkout = tracked_paths(repository)?
            .into_iter()
            .filter_map(|path| self.0.get(&path))
            .map(|entry| entry.bytes().max(entry.len))
            .fold(0, u64::saturating_add);
        let objects = if private {
            self.subtree_bytes(Path::new(".git/objects"))
        } else {
            0
        };
        Ok(checkout.saturating_add(objects))
    }

    fn subtree<'a>(&'a self, path: &'a Path) -> impl Iterator<Item = (&'a PathBuf, &'a Entry)> {
        self.0
            .range(path.to_path_buf()..)
            .take_while(move |(child, _)| child.starts_with(path))
    }

    fn subtree_bytes(&self, path: &Path) -> u64 {
        self.subtree(path)
            .map(|(_, entry)| entry.bytes())
            .fold(0, u64::saturating_add)
    }
}

impl Entry {
    fn of(metadata: &fs::Metadata) -> Self {
        Self {
            identity: DiskId::of(metadata),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            mode: metadata.mode(),
            len: metadata.len(),
            blocks: metadata.blocks(),
            directory: metadata.is_dir(),
            regular: metadata.is_file(),
        }
    }

    fn guard_values(&self, allow_changed_time: bool) -> DiscardGuard {
        DiscardGuard {
            identity: self.identity,
            mode: self.mode,
            file_len: (!self.directory).then_some(self.len),
            file_modified: (!self.directory).then_some(self.modified),
            file_changed: (!self.directory && !allow_changed_time).then_some(self.changed),
        }
    }

    fn fingerprint(&self, mut file: fs::File, budget: &Budget) -> Result<[u8; 32]> {
        self.verify_open_file(&file)?;
        let mut hash = Sha256::new();
        let mut buffer = [0; 64 * 1024];
        loop {
            budget
                .check()
                .map_err(|_| "Hard-link verification exceeded its budget.")?;
            let count = file.read(&mut buffer).map_err(display)?;
            if count == 0 {
                break;
            }
            hash.update(&buffer[..count]);
        }
        self.verify_open_file(&file)?;
        Ok(hash.finalize().into())
    }

    fn verify_open_file(&self, file: &fs::File) -> Result<()> {
        let current = Self::of(&file.metadata().map_err(display)?);
        if current.guard_values(false) != self.guard_values(false) {
            return Err(CHANGED_AFTER_MOVE.into());
        }
        Ok(())
    }

    fn bytes(&self) -> u64 {
        self.blocks.saturating_mul(512)
    }

    fn is_build_output(&self, path: &Path) -> bool {
        self.directory
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    crate::reclaim::artifacts::ARTIFACT_DIRS.contains(&name)
                        || name == "__pycache__"
                })
    }
}

fn retained_paths(retained: &[RelativePath]) -> Result<BTreeSet<PathBuf>> {
    retained.iter().map(RelativePath::path).collect()
}

fn check_entry(path: &Path, metadata: &fs::Metadata, device: u64, checkout: bool) -> Result<()> {
    if metadata.dev() != device {
        return Err(format!(
            "{} is on another filesystem. Unmount it before suspending.",
            path.display()
        ));
    }
    if !metadata.is_dir() && !metadata.is_file() && !metadata.is_symlink() {
        return Err(format!(
            "{} is a special file. Stop its owner and move it outside the checkout.",
            path.display()
        ));
    }
    if checkout && nested_git(path, metadata) {
        return Err(format!("{} belongs to a nested repository. Move the repository out of the checkout or remove it safely.", path.display()));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn mount_id(path: &Path) -> Option<u64> {
    use rustix::fs::{statx, AtFlags, StatxFlags, CWD};
    let stat = statx(
        CWD,
        path,
        AtFlags::SYMLINK_NOFOLLOW | AtFlags::NO_AUTOMOUNT,
        StatxFlags::MNT_ID,
    )
    .ok()?;
    (stat.stx_mask & StatxFlags::MNT_ID.bits() != 0).then_some(stat.stx_mnt_id)
}

fn nested_git(path: &Path, metadata: &fs::Metadata) -> bool {
    (path.file_name().is_some_and(|name| name == ".git") && path != Path::new(".git"))
        || (path == Path::new(".git") && metadata.is_symlink())
}

fn tracked_paths(repository: &git2::Repository) -> Result<BTreeSet<PathBuf>> {
    use std::os::unix::ffi::OsStringExt;
    repository.index().map_err(display)?.iter().map(|entry| {
        if entry.mode == 0o160000 {
            return Err("The index contains a submodule. Preserve its checkout separately before suspending.".to_string());
        }
        Ok(PathBuf::from(std::ffi::OsString::from_vec(entry.path)))
    }).collect()
}

fn has_descendant(paths: &BTreeSet<PathBuf>, path: &Path) -> bool {
    use std::ops::Bound::{Excluded, Unbounded};
    paths
        .range((Excluded(path.to_path_buf()), Unbounded))
        .next()
        .is_some_and(|child| child.starts_with(path))
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}
