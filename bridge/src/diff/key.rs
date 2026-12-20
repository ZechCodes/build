//! A cheap identity for a dirty checkout's delta: what changed and what the
//! filesystem says about each changed file, read without opening a file body.

use super::{delta_path, fnv1a64_hex, is_mcp_config, native_delta_path};
use std::fmt::Write as _;
use std::path::Path;

/// What the filesystem says about one file. Any write moves it: the change
/// time cannot be set back, unlike the modification time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct FileMark {
    len: u64,
    modified_nanos: u128,
    #[cfg(unix)]
    inode: u64,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl FileMark {
    /// `None` when there is no file at `path`, or its metadata cannot be read.
    pub(super) fn of(path: &Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt as _;

        let metadata = std::fs::symlink_metadata(path).ok()?;
        Some(Self {
            len: metadata.len(),
            modified_nanos: metadata
                .modified()
                .ok()
                .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |duration| duration.as_nanos()),
            #[cfg(unix)]
            inode: metadata.ino(),
            #[cfg(unix)]
            changed: (metadata.ctime(), metadata.ctime_nsec()),
        })
    }

    /// When the file last changed, in nanoseconds since the Unix epoch.
    #[cfg(unix)]
    pub(super) fn changed_nanos(&self) -> u128 {
        let (seconds, nanos) = self.changed;
        u128::try_from(seconds).unwrap_or(0) * 1_000_000_000 + u128::try_from(nanos).unwrap_or(0)
    }

    #[cfg(not(unix))]
    pub(super) fn changed_nanos(&self) -> u128 {
        self.modified_nanos
    }

    fn write_into(&self, material: &mut String) {
        let _ = write!(material, "\0{}\0{}", self.len, self.modified_nanos);
        #[cfg(unix)]
        {
            let (seconds, nanos) = self.changed;
            let _ = write!(material, "\0{}\0{seconds}\0{nanos}", self.inode);
        }
    }
}

/// The paths `diff` names, less the MCP config, which counts for nothing.
fn counted_deltas<'a>(
    diff: &'a git2::Diff<'_>,
) -> impl Iterator<Item = (git2::DiffDelta<'a>, String)> {
    diff.deltas()
        .map(|delta| {
            let path = delta_path(&delta);
            (delta, path)
        })
        .filter(|(_, path)| !is_mcp_config(path))
}

/// The mark of every file `diff` names, in delta order. `None` for one that
/// is deleted or cannot be read; [`marks_tell_edits_apart`] knows which.
pub(super) fn file_marks(repo: &git2::Repository, diff: &git2::Diff<'_>) -> Vec<Option<FileMark>> {
    let root = repo.workdir().unwrap_or_else(|| repo.path());
    counted_deltas(diff)
        .map(|(delta, _)| FileMark::of(&root.join(native_delta_path(&delta)?)))
        .collect()
}

/// Whether the [`file_marks`] of `diff` would show the next edit to any of its
/// files. A file git did not call deleted needs a mark for that.
pub(super) fn marks_tell_edits_apart(diff: &git2::Diff<'_>, marks: &[Option<FileMark>]) -> bool {
    counted_deltas(diff)
        .zip(marks)
        .all(|((delta, _), mark)| mark.is_some() || delta.status() == git2::Delta::Deleted)
}

/// The identity of `diff` against `old_tree`, given the [`file_marks`] of its
/// files. Read it before counting: libgit2 writes the object ids it learns
/// while loading a file back into the diff's deltas.
pub(super) fn delta_key(
    old_tree: Option<git2::Oid>,
    diff: &git2::Diff<'_>,
    marks: &[Option<FileMark>],
) -> String {
    let mut material = old_tree.map(|tree| tree.to_string()).unwrap_or_default();
    for ((delta, path), mark) in counted_deltas(diff).zip(marks) {
        let old = delta.old_file();
        let new = delta.new_file();
        let _ = write!(
            material,
            "\0{:?}\0{}\0{}\0{}\0{:?}\0{:?}",
            delta.status(),
            path,
            old.id(),
            new.id(),
            old.mode(),
            new.mode()
        );
        match mark {
            Some(mark) => mark.write_into(&mut material),
            None => material.push_str("\0deleted"),
        }
    }
    fnv1a64_hex(&material)
}
