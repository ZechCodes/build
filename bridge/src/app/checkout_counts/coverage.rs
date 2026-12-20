//! What one filesystem watcher vouches for: that nothing it covers has moved
//! since a count was taken.
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::SystemTime;

/// One watcher's word on one checkout, from the moment it is attached until
/// it misses something. A restarted watcher brings a new one, so nothing
/// counted under the old can be mistaken for covered by the new.
#[derive(Debug)]
pub(in crate::app) struct Coverage {
    /// The directory the watches sit on. A checkout removed and cut again at
    /// the same path is a different one, and these watches do not see it.
    root: Option<Identity>,
    moves: AtomicU64,
    lost: AtomicBool,
}

impl Coverage {
    /// Taken before the watches are registered, so a root replaced meanwhile
    /// is noticed.
    pub(in crate::app) fn of(root: &Path) -> Self {
        Self {
            root: Identity::of(root),
            moves: AtomicU64::new(0),
            lost: AtomicBool::new(false),
        }
    }

    pub(in crate::app) fn note_move(&self) {
        self.moves.fetch_add(1, Ordering::SeqCst);
    }

    /// Whether this is the first it was told.
    pub(in crate::app) fn lose(&self) -> bool {
        !self.lost.swap(true, Ordering::SeqCst)
    }

    /// Whether the watches still see every change to the checkout at `root`.
    pub(in crate::app) fn holds(&self, root: &Path) -> bool {
        !self.lost.load(Ordering::SeqCst) && self.root.is_some() && self.root == Identity::of(root)
    }

    pub(super) fn moves(&self) -> u64 {
        self.moves.load(Ordering::SeqCst)
    }
}

/// A directory itself rather than its path. The creation time separates a
/// directory from a later one handed the same inode number.
#[derive(Debug, PartialEq, Eq)]
struct Identity {
    inode: u64,
    created: Option<SystemTime>,
}

impl Identity {
    fn of(root: &Path) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::metadata(root).ok()?;
        Some(Self {
            inode: metadata.ino(),
            created: metadata.created().ok(),
        })
    }
}
