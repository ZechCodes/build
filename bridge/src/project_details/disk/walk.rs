//! One place's allocated bytes, without following a link or entering a folder
//! that somebody else owns.

use crate::reclaim::artifacts::allocated;
use crate::reclaim::Budget;
use std::collections::HashSet;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// Hardlinked files already counted, by device and inode.
pub(super) type Counted = HashSet<(u64, u64)>;

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Walked {
    pub bytes: u64,
    pub unreadable: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Stopped {
    /// The place itself could not be opened.
    Unavailable,
    /// The budget ran out or the bridge is stopping.
    Unfinished,
}

/// `root` must be canonical, as must every path in `owned`. The files of a
/// walk that stops are not added to `counted`.
pub(super) fn measure(
    root: &Path,
    owned: &HashSet<PathBuf>,
    counted: &mut Counted,
    budget: &Budget,
) -> Result<Walked, Stopped> {
    let mut walked = Walked::default();
    let mut linked = Counted::new();
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        budget.spend().map_err(|_| Stopped::Unfinished)?;
        if path != root && owned.contains(&path) {
            continue;
        }
        match visit(&path, &mut pending) {
            Ok(metadata) => {
                let id = (metadata.dev(), metadata.ino());
                let one_of_many = !metadata.is_dir() && metadata.nlink() > 1;
                if !one_of_many || (!counted.contains(&id) && linked.insert(id)) {
                    walked.bytes += allocated(&metadata);
                }
            }
            Err(_) if path == root => return Err(Stopped::Unavailable),
            // Deleted since its folder was listed.
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => walked.unreadable += 1,
        }
    }
    counted.extend(linked);
    Ok(walked)
}

/// What `path` is, once everything inside it is waiting to be visited.
fn visit(path: &Path, pending: &mut Vec<PathBuf>) -> std::io::Result<std::fs::Metadata> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.is_dir() {
        for entry in std::fs::read_dir(path)? {
            pending.push(entry?.path());
        }
    }
    Ok(metadata)
}
