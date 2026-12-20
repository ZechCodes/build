//! Whether a checkout has been worked in recently enough to be worth watching.
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

/// A checkout nobody has touched for this long gives its watches back.
const ACTIVE_WINDOW: Duration = Duration::from_secs(5 * 24 * 60 * 60);

/// How often an inactive checkout is looked at again.
pub(super) const INACTIVE_CHECK: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Activity {
    #[default]
    Unknown,
    /// Worked in, and so watched until then.
    Active {
        until: SystemTime,
    },
    Inactive {
        since: Instant,
    },
}

impl Activity {
    /// Read the evidence off the disk. `Unknown` when the checkout cannot be
    /// read, which neither watches it nor slows its checks down.
    pub(super) fn probe(root: &Path) -> Self {
        let now = SystemTime::now();
        let Ok(repository) = git2::Repository::open(root) else {
            return Self::Unknown;
        };
        let cutoff = now - ACTIVE_WINDOW;
        match moved_in_git(repository.path(), cutoff).or_else(|| moved_in_tree(root, cutoff)) {
            // A stamp from the future must not hold the watches for longer.
            Some(moved) => Self::Active {
                until: moved.min(now) + ACTIVE_WINDOW,
            },
            None => Self::Inactive {
                since: Instant::now(),
            },
        }
    }

    pub(super) fn is_due(&self) -> bool {
        match self {
            Self::Unknown => true,
            Self::Active { until } => *until <= SystemTime::now(),
            Self::Inactive { since } => since.elapsed() >= INACTIVE_CHECK,
        }
    }

    pub(super) fn is_active(&self) -> bool {
        matches!(self, Self::Active { .. })
    }

    pub(super) fn is_inactive(&self) -> bool {
        matches!(self, Self::Inactive { .. })
    }
}

/// A commit, a checkout or a staged file. Cheap, so it is asked first.
fn moved_in_git(git_dir: &Path, cutoff: SystemTime) -> Option<SystemTime> {
    ["HEAD", "logs/HEAD", "index"]
        .into_iter()
        .filter_map(|name| modified(&git_dir.join(name)))
        .max()
        .filter(|moved| *moved > cutoff)
}

/// The first recently written file or directory the repository does not
/// ignore. A directory's own stamp moves when an entry is removed or renamed.
fn moved_in_tree(root: &Path, cutoff: SystemTime) -> Option<SystemTime> {
    ignore::WalkBuilder::new(root)
        .hidden(false)
        .filter_entry(|entry| entry.file_name() != ".git")
        .build()
        .flatten()
        .filter_map(|entry| entry.metadata().ok()?.modified().ok())
        .find(|moved| *moved > cutoff)
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}
