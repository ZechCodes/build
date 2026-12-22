//! Keeps the last line count of each checkout against each base, so a refresh
//! that finds the checkout as it was does not read every changed file again.
//!
//! Finding what changed is cheap beside counting its lines, so every read still
//! walks the checkout. The walk gives a key, and only a count stored under that
//! same key is reused. Nothing has to invalidate a stored count: a checkout
//! that moved no longer matches it. No lock is held while git works.
//!
//! What the key cannot see, and what is done about it:
//!
//! - An edit during a count. The files' metadata is read again afterwards and
//!   a count they moved under is answered but not stored. An edit between the
//!   walk and the first metadata read needs nothing: the next walk names
//!   different files, or the same files with newer metadata.
//! - A second edit within the same filesystem clock tick, of the same size. A
//!   count over a file changed in the last [`SETTLE`] is not stored.
//! - An edit inside a submodule. A delta that names one is always counted.
//! - An edit to a file whose metadata cannot be read. Unless git calls the
//!   file deleted, the checkout is always counted.
//! - A write through a shared memory map the writer already dirtied, which the
//!   kernel may stamp only once; an attributes file that is Git-ignored, or
//!   the machine-wide default one. These are missed until something else in
//!   the key moves.

use super::key::{delta_key, file_marks, marks_tell_edits_apart, FileMark};
use super::{
    diff_stat_without_rendering, dirty_workdir_options, worktree_diff_from_git_diff, DiffError,
    DiffStat,
};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

/// More than any device's checkouts times the few bases each is read against.
const CAPACITY: usize = 4096;

/// How long a file must have been left alone before its metadata is trusted to
/// tell the next edit apart. Covers the coarsest common filesystem clock.
const SETTLE: Duration = Duration::from_secs(2);

static COUNTS: LazyLock<Mutex<CountStore>> = LazyLock::new(Mutex::default);

fn counts() -> MutexGuard<'static, CountStore> {
    COUNTS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where the line numbers come from. The two can differ over an untracked file
/// (one that attributes mark as binary, say), so their counts are kept apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum LineSource {
    /// libgit2's line stats, with untracked lines read off disk.
    Stats,
    /// The rendered patch's own lines.
    Patch,
}

impl LineSource {
    fn options(self) -> git2::DiffOptions {
        dirty_workdir_options(self == Self::Patch)
    }

    fn count(self, repo: &git2::Repository, diff: &git2::Diff<'_>) -> Result<DiffStat, DiffError> {
        match self {
            Self::Stats => diff_stat_without_rendering(repo, diff),
            Self::Patch => Ok(worktree_diff_from_git_diff(diff)?.stat()),
        }
    }
}

/// The counts of `old_tree` against the dirty checkout, reused when neither has
/// changed since they were last taken.
pub(super) fn stat_dirty_workdir(
    repo: &git2::Repository,
    old_tree: Option<&git2::Tree<'_>>,
    source: LineSource,
) -> Result<DiffStat, DiffError> {
    reuse_or_count(repo, old_tree, source, |diff| source.count(repo, diff))
}

fn reuse_or_count(
    repo: &git2::Repository,
    old_tree: Option<&git2::Tree<'_>>,
    source: LineSource,
    count: impl FnOnce(&git2::Diff<'_>) -> Result<DiffStat, DiffError>,
) -> Result<DiffStat, DiffError> {
    let read = counts().begin_read();
    let diff = repo.diff_tree_to_workdir_with_index(old_tree, Some(&mut source.options()))?;
    let base = old_tree.map(|tree| tree.id());
    let Some((slot, observed)) =
        Slot::of(repo, base, source).zip(Observation::of(repo, base, &diff))
    else {
        return count(&diff);
    };
    let held = counts().reuse(&slot, read, &observed.key);
    if let Some(stat) = held {
        return Ok(stat);
    }
    let stat = count(&diff)?;
    if observed.settled && Marks::of(repo, &diff) == observed.marks {
        counts().keep(slot, read, observed.key, stat);
    }
    Ok(stat)
}

/// Drop the counts of every checkout that is no longer on disk, whoever removed
/// it. The disk is read with no lock held.
pub(crate) fn forget_missing_checkouts() {
    let checkouts = counts().checkouts();
    let missing: HashSet<PathBuf> = checkouts
        .into_iter()
        .filter(|checkout| !checkout.is_dir())
        .collect();
    if !missing.is_empty() {
        counts().forget(&missing);
    }
}

#[cfg(test)]
pub(crate) fn holds_counts_of(checkout: &std::path::Path) -> bool {
    counts().checkouts().contains(checkout)
}

/// What a checkout looked like when its count began.
struct Observation {
    key: String,
    marks: Marks,
    /// Nothing the key reads changed too recently to tell a later edit apart.
    settled: bool,
}

impl Observation {
    /// `None` when the checkout cannot be told apart from a changed one.
    fn of(repo: &git2::Repository, base: Option<git2::Oid>, diff: &git2::Diff<'_>) -> Option<Self> {
        if diff.deltas().any(|delta| names_a_submodule(&delta)) {
            return None;
        }
        let settled_by = now().checked_sub(SETTLE)?.as_nanos();
        let marks = Marks::of(repo, diff);
        if !marks_tell_edits_apart(diff, &marks.files) {
            return None;
        }
        let mut key = delta_key(base, diff, &marks.files);
        let _ = write!(
            key,
            " {} {:?}",
            content_settings(repo).ok()?,
            marks.attributes
        );
        Some(Self {
            settled: marks.all_changed_before(settled_by),
            key,
            marks,
        })
    }
}

fn names_a_submodule(delta: &git2::DiffDelta<'_>) -> bool {
    [delta.old_file().mode(), delta.new_file().mode()].contains(&git2::FileMode::Commit)
}

/// The time since the Unix epoch.
fn now() -> Duration {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    #[cfg(test)]
    let now = now + super::spy::clock_ahead();
    now
}

/// The filesystem's word on every file a count depends on.
#[derive(Debug, PartialEq, Eq)]
struct Marks {
    files: Vec<Option<FileMark>>,
    attributes: Vec<Option<FileMark>>,
}

impl Marks {
    fn of(repo: &git2::Repository, diff: &git2::Diff<'_>) -> Self {
        Self {
            files: file_marks(repo, diff),
            attributes: attribute_files(repo)
                .iter()
                .map(|path| FileMark::of(path))
                .collect(),
        }
    }

    fn all_changed_before(&self, nanos: u128) -> bool {
        self.files
            .iter()
            .chain(&self.attributes)
            .flatten()
            .all(|mark| mark.changed_nanos() < nanos)
    }
}

/// The attribute files outside the checkout that this repository names. One
/// inside it is part of the delta whenever it differs from the base.
fn attribute_files(repo: &git2::Repository) -> Vec<PathBuf> {
    let configured = repo
        .config()
        .and_then(|config| config.get_path("core.attributesfile"));
    std::iter::once(repo.commondir().join("info/attributes"))
        .chain(configured.ok())
        .collect()
}

/// The settings that decide how a file's bytes become lines, such as line
/// ending conversion. Only these sections: branches come and go in a config
/// that every worktree of a repository shares.
fn content_settings(repo: &git2::Repository) -> Result<String, git2::Error> {
    let mut settings = String::new();
    repo.config()?.entries(None)?.for_each(|entry| {
        let name = entry.name().unwrap_or_default();
        if ["core.", "diff.", "filter."]
            .iter()
            .any(|section| name.starts_with(section))
        {
            let value = entry.has_value().then(|| entry.value_bytes());
            let _ = write!(settings, "\0{name}\0{value:?}");
        }
    })?;
    Ok(super::fnv1a64_hex(&settings))
}

/// One checkout, counted one way against one base. Runs, scans and workspaces
/// that ask the same question share the answer.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct Slot {
    checkout: PathBuf,
    base: Option<git2::Oid>,
    source: LineSource,
}

impl Slot {
    fn of(repo: &git2::Repository, base: Option<git2::Oid>, source: LineSource) -> Option<Self> {
        Some(Self {
            checkout: repo.workdir()?.canonicalize().ok()?,
            base,
            source,
        })
    }
}

#[derive(Debug)]
struct Held {
    /// The latest read that found this count true.
    read: u64,
    key: String,
    stat: DiffStat,
}

#[derive(Debug, Default)]
struct CountStore {
    reads: u64,
    held: HashMap<Slot, Held>,
}

impl CountStore {
    /// A read's place in line, taken before it looks at the checkout.
    fn begin_read(&mut self) -> u64 {
        self.reads += 1;
        self.reads
    }

    fn reuse(&mut self, slot: &Slot, read: u64, key: &str) -> Option<DiffStat> {
        let held = self.held.get_mut(slot).filter(|held| held.key == key)?;
        held.read = held.read.max(read);
        Some(held.stat)
    }

    /// Store a count, unless a read that began later has already answered.
    fn keep(&mut self, slot: Slot, read: u64, key: String, stat: DiffStat) {
        match self.held.get(&slot) {
            Some(newer) if newer.read > read => return,
            None if self.held.len() >= CAPACITY => self.evict_least_recent(),
            _ => {}
        }
        self.held.insert(slot, Held { read, key, stat });
    }

    fn evict_least_recent(&mut self) {
        let oldest = self
            .held
            .iter()
            .min_by_key(|(_, count)| count.read)
            .map(|(slot, _)| slot.clone());
        if let Some(slot) = oldest {
            self.held.remove(&slot);
        }
    }

    fn checkouts(&self) -> HashSet<PathBuf> {
        self.held.keys().map(|slot| slot.checkout.clone()).collect()
    }

    fn forget(&mut self, checkouts: &HashSet<PathBuf>) {
        self.held
            .retain(|slot, _| !checkouts.contains(&slot.checkout));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::spy::{line_counts_in, once_settled};
    use crate::diff::tests::mixed_fixture;

    fn slot(name: &str) -> Slot {
        Slot {
            checkout: PathBuf::from(name),
            base: None,
            source: LineSource::Stats,
        }
    }

    fn lines(insertions: usize) -> DiffStat {
        DiffStat {
            files_changed: 1,
            insertions,
            deletions: 0,
        }
    }

    #[test]
    fn a_slow_count_does_not_replace_one_that_began_after_it() {
        let mut store = CountStore::default();
        let slow = store.begin_read();
        let quick = store.begin_read();
        store.keep(slot("a"), quick, "after the edit".into(), lines(2));
        store.keep(slot("a"), slow, "before the edit".into(), lines(1));

        let next = store.begin_read();
        assert_eq!(
            store.reuse(&slot("a"), next, "after the edit"),
            Some(lines(2))
        );
        assert_eq!(store.reuse(&slot("a"), next, "before the edit"), None);
    }

    /// A read that reused the held count vouches for it as much as one that
    /// took it, so a slow count from before that read still loses.
    #[test]
    fn a_slow_count_does_not_replace_one_a_later_read_reused() {
        let mut store = CountStore::default();
        let first = store.begin_read();
        store.keep(slot("a"), first, "now".into(), lines(2));
        let slow = store.begin_read();
        let later = store.begin_read();
        assert!(store.reuse(&slot("a"), later, "now").is_some());
        store.keep(slot("a"), slow, "earlier".into(), lines(1));

        assert_eq!(store.reuse(&slot("a"), later, "now"), Some(lines(2)));
    }

    #[test]
    fn a_full_store_drops_the_count_unread_for_longest() {
        let mut store = CountStore::default();
        for index in 0..CAPACITY {
            let read = store.begin_read();
            store.keep(slot(&index.to_string()), read, "key".into(), lines(index));
        }
        let read = store.begin_read();
        assert!(store.reuse(&slot("0"), read, "key").is_some());
        store.keep(slot("one more"), read, "key".into(), lines(0));

        assert_eq!(store.held.len(), CAPACITY);
        assert!(store.reuse(&slot("0"), read, "key").is_some());
        assert!(store.reuse(&slot("1"), read, "key").is_none());
        assert!(store.reuse(&slot("one more"), read, "key").is_some());
    }

    #[test]
    fn an_edit_during_a_count_keeps_the_count_out_of_the_store() {
        let (_dir, path) = mixed_fixture();
        let repo = git2::Repository::open(&path).unwrap();
        let head = repo.head().unwrap().peel_to_tree().unwrap();
        once_settled(|| {
            crate::diff::spy::let_the_clock_tick();
            reuse_or_count(&repo, Some(&head), LineSource::Stats, |diff| {
                let stat = LineSource::Stats.count(&repo, diff);
                std::fs::write(path.join("untracked.txt"), "alpha beta no-newline").unwrap();
                stat
            })
            .unwrap();
            assert!(!holds_counts_of(&path.canonicalize().unwrap()));

            let (_, counted) = line_counts_in(|| {
                stat_dirty_workdir(&repo, Some(&head), LineSource::Stats).unwrap()
            });
            assert_eq!(counted, 1);
        });
    }

    /// Without its metadata a file's next edit could pass unseen. A deleted file
    /// has none to read and stays gone until the delta says otherwise.
    #[test]
    fn only_a_deleted_file_may_lack_metadata() {
        let (_dir, path) = mixed_fixture();
        let repo = git2::Repository::open(&path).unwrap();
        let head = repo.head().unwrap().peel_to_tree().unwrap();
        let mut options = LineSource::Stats.options();
        let diff = repo
            .diff_tree_to_workdir_with_index(Some(&head), Some(&mut options))
            .unwrap();
        assert!(diff
            .deltas()
            .any(|delta| delta.status() == git2::Delta::Deleted));
        assert!(Observation::of(&repo, Some(head.id()), &diff).is_some());

        std::fs::remove_file(path.join("tracked-modify.txt")).unwrap();
        assert!(Observation::of(&repo, Some(head.id()), &diff).is_none());
        let key = delta_key(Some(head.id()), &diff, &file_marks(&repo, &diff));
        assert!(!key.is_empty(), "a delta has a key whatever can be read");
    }

    #[test]
    fn a_failed_count_is_not_kept() {
        let (_dir, path) = mixed_fixture();
        let repo = git2::Repository::open(&path).unwrap();
        once_settled(|| {
            let failed = reuse_or_count(&repo, None, LineSource::Stats, |_| {
                Err(git2::Error::from_str("unreadable").into())
            });
            assert!(failed.is_err());
            assert!(!holds_counts_of(&path.canonicalize().unwrap()));
        });
    }

    #[test]
    fn a_checkout_that_left_the_disk_takes_its_counts_with_it() {
        let (gone_dir, gone) = mixed_fixture();
        let (_kept_dir, kept) = mixed_fixture();
        let canonical = [&gone, &kept].map(|path| path.canonicalize().unwrap());
        once_settled(|| {
            for checkout in &canonical {
                crate::diff::stat_uncommitted(checkout).unwrap();
                assert!(holds_counts_of(checkout));
            }
            drop(gone_dir);
            forget_missing_checkouts();
        });
        assert!(!holds_counts_of(&canonical[0]));
        assert!(holds_counts_of(&canonical[1]));
    }

    /// Readers racing an editor may each answer for a moment in the middle,
    /// but once the edits stop nothing stale is left to answer from.
    #[test]
    fn readers_racing_an_editor_settle_on_the_final_count() {
        let (_dir, path) = mixed_fixture();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    once_settled(|| {
                        for _ in 0..25 {
                            // libgit2 refuses a file that shrank under it.
                            let _ = crate::diff::stat_uncommitted(&path);
                        }
                    });
                });
            }
            for lines in 1..=25 {
                std::fs::write(path.join("untracked.txt"), "line\n".repeat(lines)).unwrap();
                crate::diff::spy::let_the_clock_tick();
            }
        });
        once_settled(|| {
            assert_eq!(
                crate::diff::stat_uncommitted(&path).unwrap(),
                crate::diff::diff_uncommitted(&path).unwrap().stat()
            );
        });
    }
}
