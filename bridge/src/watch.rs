//! One filesystem watcher per worktree: the change *producer* the push
//! subscriptions read from (Bridge Wire Protocol Spec, part 1 step 1.2).
//!
//! The old `diff::watch` recomputed a whole `WorktreeDiff` per burst. This one
//! never touches git. It classifies raw `notify` paths and notes kinds on the
//! [`ChangeBus`], which is a leaf-mutex insert:
//!
//! - a path under `.git/` notes [`Kind::Git`] — `index`, `HEAD`, `refs/`,
//!   `MERGE_HEAD`, `logs/HEAD` count; `*.lock` and `objects/` churn is dropped;
//! - any other path notes [`Kind::Files`] with the path relative to the
//!   worktree root, *and* [`Kind::Git`], because a working-tree edit moves
//!   status too;
//! - a path the repository ignores (root `.gitignore`, `.git/info/exclude`,
//!   the user's global excludes) notes [`Kind::Git`] only. A `node_modules`
//!   write is not a change the human reads, but it can move status.
//!
//! Raw events are debounced for [`DEBOUNCE`] before anything is noted, so a
//! build tool rewriting a tree costs one `note_files` rather than thousands.
//! Everything after the debounce is set arithmetic; no git process, no libgit2
//! call, and no lock but the bus's own is taken on the watcher thread.
//!
//! Ignored directories are never watched at all. A recursive watch on the root
//! would put an inotify watch on every directory under `target/` and
//! `node_modules/` — three to five thousand per checkout — and every file a
//! test run writes there would wake the backend thread, cross the channel and
//! be classified only to be dropped. On 2026-09-24 ten such watchers had two
//! `notify-rs inotify` threads at the top of the bridge's CPU table (task
//! #128). So the tree is walked once at start, the directories the repository
//! ignores are skipped along with everything beneath them, and each watched
//! directory is watched on its own; a directory created later is adopted the
//! same way when its creation is seen. An ignored directory that holds a tracked
//! file is watched, because edits to that file are still counted. Linked worktrees also watch their actual
//! Git directory and common directory through shared metadata subscriptions.
//! Object databases, private refs and their reflogs are excluded before watches
//! are registered. Multiple linked checkouts share their common coverage.
//!
//! The sink is also told, before the debounce, when the checkout's counts may
//! have moved, and when the watcher can no longer promise to see that: lost
//! events, a directory it could not watch, rewritten ignore rules or a replaced
//! root. It never recovers from that itself; its owner starts a new one.
//! [`metadata`] supplies subscription-independent committed-ref notifications.

mod classifier;
pub mod metadata;
mod worktree_metadata;

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use notify::event::{Flag, ModifyKind};
use notify::{Event, EventKind, Watcher};

use classifier::{slash_path, Classifier};

/// How long a burst of raw filesystem events collapses before it is noted.
/// Short enough that the focused workspace's git pane still updates "within a
/// second of a write", long enough that a compiler's output tree is one note.
pub const DEBOUNCE: Duration = Duration::from_millis(100);

/// Why a worktree could not be watched. The caller answers `watch: "polled"`
/// for this worktree and lets the TTL refresh keep serving it.
#[derive(Debug, thiserror::Error)]
pub enum WatchError {
    /// `notify` refused the path: inotify watch limit, a filesystem it cannot
    /// follow, or a root that does not exist.
    #[error("cannot watch {path}: {message}")]
    Notify {
        /// The worktree root that was asked for.
        path: String,
        /// The underlying `notify` (or path resolution) failure.
        message: String,
    },
}

/// A live watcher on one worktree. Holds working-directory coverage and shared
/// metadata subscriptions. Dropping it removes its metadata subscribers and
/// closes the raw channel so its classifying thread can finish.
pub struct WorktreeWatcher {
    _watcher: SharedWatcher,
    _metadata: Vec<worktree_metadata::MetadataSubscription>,
    /// How many directories were watched at start, and how many ignored
    /// subtrees were left alone: the two numbers that say what the watcher
    /// costs.
    watched: usize,
    skipped: usize,
}

/// The `notify` watcher, shared with the classifying thread so a directory
/// created later can be adopted from there.
type SharedWatcher = Arc<Mutex<notify::RecommendedWatcher>>;

impl WorktreeWatcher {
    /// Begin watching `worktree_root`, noting what it sees on `sink`.
    ///
    /// Runs on a blocking task: `notify`'s backend and the classifying thread
    /// are both synchronous.
    pub fn start(
        worktree_root: &Path,
        sink: Arc<impl ChangeSink>,
    ) -> Result<WorktreeWatcher, WatchError> {
        start_with_sink(worktree_root, sink, DEBOUNCE)
    }

    /// How many directories carry a watch, and how many ignored subtrees do
    /// not.
    pub fn coverage(&self) -> (usize, usize) {
        (self.watched, self.skipped)
    }
}

/// Everything one debounced burst amounts to.
#[derive(Debug, Default, PartialEq, Eq)]
struct Burst {
    /// Any classified event at all moves git.
    git: bool,
    /// Deduped, sorted, root-relative working-tree paths.
    files: BTreeSet<String>,
}

/// Where the watcher of one checkout notes what it saw. The app fans it out to
/// the push subscriptions and the cached counts; the tests record instead,
/// which keeps this module free of both.
pub trait ChangeSink: Send + Sync + 'static {
    /// These working-tree paths moved (relative to the worktree root).
    fn note_files(&self, paths: &[String]);
    /// Git state for this checkout moved.
    fn note_git(&self);
    /// Something the checkout's counts are taken from may have moved. Called
    /// as each event arrives, ahead of the debounce, so a count read before
    /// the event can never be mistaken for one taken after it.
    fn note_counts_moved(&self);
    /// Events were missed, or may be from here on. What this watcher covers
    /// is no longer all that can move, so it has to be started again.
    fn note_coverage_lost(&self, reason: &str);
}

/// [`WorktreeWatcher::start`] over any sink and debounce — the seam the tests
/// drive.
fn start_with_sink<S: ChangeSink>(
    worktree_root: &Path,
    sink: Arc<S>,
    debounce: Duration,
) -> Result<WorktreeWatcher, WatchError> {
    let fail = |message: String| WatchError::Notify {
        path: worktree_root.display().to_string(),
        message,
    };
    // Canonical, because notify reports canonical paths and the classifier
    // strips the root off them.
    let root = std::fs::canonicalize(worktree_root).map_err(|err| fail(err.to_string()))?;

    let (raw_tx, raw_rx) = std::sync::mpsc::channel::<Event>();
    let metadata_tx = raw_tx.clone();
    let watcher = notify::recommended_watcher(move |result| {
        let _ = raw_tx.send(event_or_rescan(result));
    })
    .map_err(|err| fail(err.to_string()))?;
    let watcher: SharedWatcher = Arc::new(Mutex::new(watcher));

    let classifier = Arc::new(Classifier::for_root(&root));
    let mut coverage = Coverage::default();
    watch_tree(&watcher, &classifier, &root, &mut coverage).map_err(fail)?;
    let metadata = subscribe_metadata(&classifier, metadata_tx).map_err(fail)?;
    coverage.watched += metadata
        .iter()
        .map(|subscription| subscription.coverage())
        .sum::<usize>();

    // Weak, so the thread's hold on the watcher is not a hold at all: the
    // owner dropping it is what stops the watching and closes the channel.
    let adopter = Adopter {
        watcher: Arc::downgrade(&watcher),
        classifier: Arc::clone(&classifier),
    };
    std::thread::spawn(move || classify_loop(raw_rx, &classifier, &adopter, &*sink, debounce));

    Ok(WorktreeWatcher {
        _watcher: watcher,
        _metadata: metadata,
        watched: coverage.watched,
        skipped: coverage.skipped,
    })
}

/// A backend that failed to read its events has missed some, which is what a
/// rescan says of a queue that overflowed.
fn event_or_rescan(result: notify::Result<Event>) -> Event {
    result.unwrap_or_else(|_| Event::new(EventKind::Other).set_flag(Flag::Rescan))
}

/// Linked checkouts share common metadata coverage and subscribe separately to
/// their own Git directory. Subscriptions release coverage when the last drops.
fn subscribe_metadata(
    classifier: &Classifier,
    sender: std::sync::mpsc::Sender<Event>,
) -> Result<Vec<worktree_metadata::MetadataSubscription>, String> {
    classifier
        .metadata
        .iter()
        .map(|root| worktree_metadata::subscribe(root, sender.clone()))
        .collect()
}

/// What one walk of the tree registered and what it left alone.
#[derive(Default)]
struct Coverage {
    watched: usize,
    skipped: usize,
    /// The files found under a directory adopted after start, relative to
    /// the root: written before the watch existed, so noted here instead.
    files: Vec<String>,
}

/// Watch `dir` and, beneath it, every directory the repository does not
/// ignore. Git metadata is covered by the shared metadata subscriptions,
/// which exclude private history before registering any directories. A
/// directory that cannot be watched, listed or typed ends the walk so the
/// checkout can fall back to counting on every ask, unless it has gone: a
/// build tool's scratch directory must not cost the checkout its watcher.
fn watch_tree(
    watcher: &SharedWatcher,
    classifier: &Classifier,
    dir: &Path,
    coverage: &mut Coverage,
) -> Result<(), String> {
    if classifier.metadata.contains(dir) {
        return Ok(());
    }
    watch_listing(watcher, classifier, dir, coverage).or_else(|error| {
        if dir != classifier.root && is_gone(dir) {
            Ok(())
        } else {
            Err(error)
        }
    })
}

/// Watch `dir` itself, then each entry in it.
fn watch_listing(
    watcher: &SharedWatcher,
    classifier: &Classifier,
    dir: &Path,
    coverage: &mut Coverage,
) -> Result<(), String> {
    watcher
        .lock()
        .unwrap()
        .watch(dir, notify::RecursiveMode::NonRecursive)
        .map_err(|error| error.to_string())?;
    coverage.watched += 1;
    for entry in std::fs::read_dir(dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        watch_entry(watcher, classifier, &entry, coverage)?;
    }
    Ok(())
}

/// Recurse into a directory entry, or name a file the counts cover.
fn watch_entry(
    watcher: &SharedWatcher,
    classifier: &Classifier,
    entry: &std::fs::DirEntry,
    coverage: &mut Coverage,
) -> Result<(), String> {
    let path = entry.path();
    let Ok(relative) = path.strip_prefix(&classifier.root) else {
        return Ok(());
    };
    let kind = match entry.file_type() {
        Ok(kind) => kind,
        Err(_) if is_gone(&path) => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if kind.is_dir() {
        if relative == Path::new(".git") {
            return Ok(());
        }
        if classifier.skips_dir(relative) {
            coverage.skipped += 1;
            return Ok(());
        }
        watch_tree(watcher, classifier, &path, coverage)
    } else {
        if kind.is_file() && !classifier.is_ignored(relative) {
            coverage.files.push(slash_path(relative));
        }
        Ok(())
    }
}

/// Whether a walk may pass over `path`: it no longer exists, or is no longer
/// a directory, so nothing beneath it can move. Any other failure to read it
/// leaves edits beneath it unseen.
fn is_gone(path: &Path) -> bool {
    look_at(path).is_ok_and(|found| found.is_none_or(|metadata| !metadata.is_dir()))
}

/// What is at `path` now, without following a symlink (one to a directory is
/// a file here, as it is to git, and following it could leave the worktree).
/// `None` once nothing is there; an error when something may be there but
/// cannot be looked at, so what happens beneath it goes unseen.
fn look_at(path: &Path) -> std::io::Result<Option<std::fs::Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// What the classifying thread needs to watch a directory it first hears of
/// after start.
struct Adopter {
    watcher: Weak<Mutex<notify::RecommendedWatcher>>,
    classifier: Arc<Classifier>,
}

impl Adopter {
    /// A directory was created or moved into place: watch it and what is
    /// under it, unless the repository ignores it, and name the files already
    /// inside it (written before any watch could see them).
    fn adopt<S: ChangeSink>(&self, dir: &Path, burst: &mut Burst, sink: &S) {
        let Ok(relative) = dir.strip_prefix(&self.classifier.root) else {
            return;
        };
        if relative.starts_with(".git") || self.classifier.skips_dir(relative) {
            return;
        }
        let Some(watcher) = self.watcher.upgrade() else {
            return; // the owner let go: nothing is watched any more
        };
        let mut coverage = Coverage::default();
        if let Err(reason) = watch_tree(&watcher, &self.classifier, dir, &mut coverage) {
            sink.note_coverage_lost(&format!("cannot watch {}: {reason}", dir.display()));
        }
        // Whatever landed in it since its creation was seen had no watch.
        sink.note_counts_moved();
        for file in coverage.files {
            burst.git = true;
            burst.files.insert(file);
        }
    }
}

/// Block for the first event of a burst, drain until the filesystem has been
/// quiet for `debounce`, then note the burst once. Ends when the watcher is
/// dropped and the channel closes.
fn classify_loop<S: ChangeSink>(
    raw_rx: Receiver<Event>,
    classifier: &Classifier,
    adopter: &Adopter,
    sink: &S,
    debounce: Duration,
) {
    while let Ok(first) = raw_rx.recv() {
        let mut burst = Burst::default();
        take_in(&first, classifier, adopter, sink, &mut burst);
        while let Ok(more) = raw_rx.recv_timeout(debounce) {
            take_in(&more, classifier, adopter, sink, &mut burst);
        }
        note(&burst, sink);
    }
    // The outer `recv` only fails once the channel is closed: the watcher was
    // dropped, so this thread is done.
}

/// Tell the counts about one event now, and fold the rest into the burst.
fn take_in<S: ChangeSink>(
    event: &Event,
    classifier: &Classifier,
    adopter: &Adopter,
    sink: &S,
    burst: &mut Burst,
) {
    let lost = classifier.loses_coverage(event);
    if let Some(reason) = lost {
        sink.note_coverage_lost(reason);
    }
    if lost.is_some() || event.paths.iter().any(|path| classifier.moves_counts(path)) {
        sink.note_counts_moved();
    }
    // What was dropped is unknown, so readers look again.
    burst.git |= event.need_rescan();
    classifier.absorb(burst, &event.paths);
    adopt_new_directories(adopter, event, burst, sink);
}

/// Whether an event can be a directory appearing under a watched one: a
/// creation, or a rename landing (`mv build-tmp src/generated`).
fn may_add_a_directory(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
    )
}

fn adopt_new_directories<S: ChangeSink>(
    adopter: &Adopter,
    event: &Event,
    burst: &mut Burst,
    sink: &S,
) {
    if !may_add_a_directory(&event.kind) {
        return;
    }
    for path in &event.paths {
        match look_at(path) {
            Ok(Some(metadata)) if metadata.is_dir() => adopter.adopt(path, burst, sink),
            Ok(_) => {}
            // It may be a directory nobody watches.
            Err(error) => {
                sink.note_coverage_lost(&format!("cannot look at {}: {error}", path.display()));
            }
        }
    }
}

/// Put one debounced burst on the sink: the named paths first, then git, so a
/// single flush carries both kinds.
fn note<S: ChangeSink>(burst: &Burst, sink: &S) {
    if !burst.files.is_empty() {
        let paths: Vec<String> = burst.files.iter().cloned().collect();
        sink.note_files(&paths);
    }
    if burst.git {
        sink.note_git();
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    mod count_tests;
    #[cfg(target_os = "linux")]
    mod resource_tests;

    use super::classifier::Class;
    use super::*;
    use std::sync::Mutex;
    use std::time::Instant;

    /// A sink that remembers, so a test can assert on what the watcher decided
    /// without standing up the bus's flush loop.
    #[derive(Default)]
    struct Recorder {
        files: Mutex<Vec<Vec<String>>>,
        git: Mutex<usize>,
        counts_moved: Mutex<usize>,
        lost: Mutex<Vec<String>>,
    }

    impl Recorder {
        fn noted_paths(&self) -> Vec<String> {
            self.files
                .lock()
                .unwrap()
                .iter()
                .flatten()
                .cloned()
                .collect()
        }

        fn git_notes(&self) -> usize {
            *self.git.lock().unwrap()
        }

        /// Forget everything recorded so far.
        ///
        /// Called once the watcher is up, so a test asserts on what the
        /// watcher decided about ITS OWN writes. Building the fixture touches
        /// the tree — `git init`, `src/`, `.gitignore` — and those events are
        /// only reliably ahead of the watcher on an idle machine. Under load
        /// they arrive after it registers, and a test that says "this churn is
        /// dropped" then fails holding `.gitignore`, which no assertion here
        /// is about.
        fn forget(&self) {
            self.files.lock().unwrap().clear();
            *self.git.lock().unwrap() = 0;
            *self.counts_moved.lock().unwrap() = 0;
            self.lost.lock().unwrap().clear();
        }

        fn counts_moved(&self) -> bool {
            *self.counts_moved.lock().unwrap() > 0
        }

        fn lost(&self) -> bool {
            !self.lost.lock().unwrap().is_empty()
        }

        /// How much of everything it has recorded, which grows with each note.
        fn recorded(&self) -> usize {
            self.files.lock().unwrap().len()
                + self.git_notes()
                + *self.counts_moved.lock().unwrap()
                + self.lost.lock().unwrap().len()
        }
    }

    impl ChangeSink for Recorder {
        fn note_files(&self, paths: &[String]) {
            self.files.lock().unwrap().push(paths.to_vec());
        }

        fn note_git(&self) {
            *self.git.lock().unwrap() += 1;
        }

        fn note_counts_moved(&self) {
            *self.counts_moved.lock().unwrap() += 1;
        }

        fn note_coverage_lost(&self, reason: &str) {
            self.lost.lock().unwrap().push(reason.to_string());
        }
    }

    /// A tempdir repository: a real `.git`, one committed file, so the ignore
    /// matcher and the `.git/` rules both have something true to work against.
    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        git2::Repository::init(root).expect("git init");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join(".gitignore"), "node_modules/\n*.log\n").unwrap();
        dir
    }

    fn start_recording(root: &Path) -> (WorktreeWatcher, Arc<Recorder>) {
        let sink = Arc::new(Recorder::default());
        let watcher = start_with_sink(root, sink.clone(), Duration::from_millis(60))
            .expect("watcher starts on a real repo");
        // notify's backend registers asynchronously on some platforms; give it
        // a beat so the write under test is not missed.
        std::thread::sleep(Duration::from_millis(150));
        // Then drop whatever building the fixture produced: the beat above
        // makes the watcher ready, not the setup's events gone.
        sink.forget();
        (watcher, sink)
    }

    /// Poll until `ready` or the deadline; returns whether it came true.
    fn settle(sink: &Recorder, ready: impl Fn(&Recorder) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if ready(sink) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    /// Wait until none of `sinks` has recorded anything for five debounces, so
    /// a late notice about one write is not counted against the next.
    fn wait_until_quiet(sinks: &[&Recorder]) {
        let recorded = || sinks.iter().map(|sink| sink.recorded()).sum::<usize>();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut last = recorded();
        let mut since = Instant::now();
        while since.elapsed() < Duration::from_millis(300) {
            assert!(Instant::now() < deadline, "the watchers never went quiet");
            std::thread::sleep(Duration::from_millis(20));
            let now = recorded();
            if now != last {
                last = now;
                since = Instant::now();
            }
        }
    }

    #[test]
    fn a_working_tree_write_notes_the_path_and_git() {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());

        std::fs::write(dir.path().join("src/lib.rs"), "fn main() {}\n").unwrap();

        assert!(
            settle(&sink, |s| s
                .noted_paths()
                .contains(&"src/lib.rs".to_string())),
            "expected src/lib.rs, got {:?}",
            sink.noted_paths()
        );
        assert!(sink.git_notes() >= 1, "a working-tree edit moves git too");
    }

    #[test]
    fn object_churn_notes_nothing() {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());

        let objects = dir.path().join(".git/objects/ab");
        std::fs::create_dir_all(&objects).unwrap();
        std::fs::write(objects.join("cdef0123456789"), b"loose object").unwrap();
        std::fs::write(dir.path().join(".git/index.lock"), b"").unwrap();

        assert!(
            !settle(&sink, |s| s.git_notes() > 0 || !s.noted_paths().is_empty()),
            "objects/ and *.lock churn is dropped, got {:?}/{}",
            sink.noted_paths(),
            sink.git_notes()
        );
    }

    #[test]
    fn git_metadata_notes_git_with_no_path() {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());

        std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();

        assert!(settle(&sink, |s| s.git_notes() > 0), "HEAD counts");
        assert!(
            sink.noted_paths().is_empty(),
            "no working-tree path for a .git write, got {:?}",
            sink.noted_paths()
        );
    }

    #[test]
    fn an_ignored_path_notes_git_only() {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());

        std::fs::create_dir_all(dir.path().join("node_modules/left-pad")).unwrap();
        std::fs::write(
            dir.path().join("node_modules/left-pad/index.js"),
            "module.exports = 1\n",
        )
        .unwrap();

        assert!(
            settle(&sink, |s| s.git_notes() > 0),
            "an ignored write can still move status"
        );
        assert!(
            !sink
                .noted_paths()
                .iter()
                .any(|path| path.starts_with("node_modules/")),
            "ignored paths are not files the human reads, got {:?}",
            sink.noted_paths()
        );
    }

    /// The point of the walk: a checkout's `target/` and `node_modules/` are
    /// thousands of directories a test run writes to constantly, and not one
    /// of them carries a watch. A write under one is not seen at all — not
    /// noted, not classified, not even read off the kernel.
    #[test]
    fn nothing_under_an_ignored_directory_is_watched() {
        let dir = repo();
        std::fs::create_dir_all(dir.path().join("node_modules/left-pad")).unwrap();
        let (watcher, sink) = start_recording(dir.path());
        let (_, skipped) = watcher.coverage();
        assert_eq!(skipped, 1, "node_modules is the one ignored subtree");

        std::fs::write(
            dir.path().join("node_modules/left-pad/index.js"),
            "module.exports = 1\n",
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(300));

        assert_eq!(sink.git_notes(), 0, "an unwatched write moves nothing");
        assert!(sink.noted_paths().is_empty(), "{:?}", sink.noted_paths());
    }

    /// A directory that appears after start is adopted: watched, and the files
    /// written into it before the watch existed are named in the same burst.
    #[test]
    fn a_directory_created_later_is_watched_and_its_files_noted() {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());

        std::fs::create_dir_all(dir.path().join("src/generated")).unwrap();
        std::fs::write(dir.path().join("src/generated/early.rs"), "// first\n").unwrap();
        assert!(
            settle(&sink, |s| s
                .noted_paths()
                .contains(&"src/generated/early.rs".to_string())),
            "a file written as the directory appeared is named, got {:?}",
            sink.noted_paths()
        );

        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(dir.path().join("src/generated/later.rs"), "// second\n").unwrap();
        assert!(
            settle(&sink, |s| s
                .noted_paths()
                .contains(&"src/generated/later.rs".to_string())),
            "the adopted directory is watched from then on, got {:?}",
            sink.noted_paths()
        );
    }

    #[test]
    fn start_on_an_unwatchable_path_is_an_error() {
        let dir = repo();
        let missing = dir.path().join("no-such-worktree");

        let sink = Arc::new(Recorder::default());
        let Err(err) = start_with_sink(&missing, sink, DEBOUNCE) else {
            panic!("a path that cannot be watched must not yield a watcher");
        };

        let WatchError::Notify { path, .. } = &err;
        assert!(path.contains("no-such-worktree"), "{err}");
    }

    #[test]
    fn dropping_the_watcher_stops_noting() {
        let dir = repo();
        let (watcher, sink) = start_recording(dir.path());
        drop(watcher);
        std::thread::sleep(Duration::from_millis(100));

        std::fs::write(dir.path().join("src/after.rs"), "// late\n").unwrap();

        assert!(
            !settle(&sink, |s| !s.noted_paths().is_empty()),
            "a dropped watcher notes nothing, got {:?}",
            sink.noted_paths()
        );
    }

    #[test]
    fn classification_rules() {
        let dir = repo();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let classifier = Classifier::for_root(&root);

        let cases = [
            ("src/lib.rs", Class::File("src/lib.rs".into())),
            (".git/index", Class::Git),
            (".git/refs/heads/main", Class::Git),
            (".git/refs/remotes/build-review/topic", Class::Git),
            (".git/refs/tags/version", Class::Git),
            (".git/refs/custom/label", Class::Git),
            (".git/refs/build/reviews/task/snapshot/head", Class::Drop),
            (
                ".git/logs/refs/build/reviews/task/snapshot/head",
                Class::Drop,
            ),
            (".git/refs/build/review-import/id", Class::Drop),
            (".git/logs/HEAD", Class::Git),
            (".git/MERGE_HEAD", Class::Git),
            (".git/index.lock", Class::Drop),
            (".git/refs/heads/main.lock", Class::Drop),
            (".git/objects/ab/cdef", Class::Drop),
            ("node_modules/x/index.js", Class::Git),
            ("build.log", Class::Git),
        ];
        for (relative, want) in cases {
            assert_eq!(
                classifier.classify(&root.join(relative)),
                want,
                "{relative}"
            );
        }
        assert_eq!(classifier.classify(Path::new("/elsewhere/x")), Class::Drop);
    }
    #[test]
    fn linked_worktree_metadata_is_not_a_working_tree_file() {
        let dir = repo();
        let repo = git2::Repository::open(dir.path()).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let oid = repo.index().unwrap().write_tree().unwrap();
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "initial",
            &repo.find_tree(oid).unwrap(),
            &[],
        )
        .unwrap();
        let linked = dir.path().join("linked");
        repo.worktree("linked", &linked, None).unwrap();
        let classifier = Classifier::for_root(&linked.canonicalize().unwrap());
        let linked_repo = git2::Repository::open(&linked).unwrap();
        assert_eq!(
            classifier.classify(&linked_repo.path().join("HEAD")),
            Class::Git
        );
        assert_eq!(
            classifier.classify(&repo.path().join("refs/heads/main")),
            Class::Git
        );
        assert_eq!(
            classifier.classify(&repo.path().join("objects/ab/oid")),
            Class::Drop
        );
    }
    #[test]
    fn linked_worktree_notifies_external_head_and_common_refs() {
        let source = repo();
        let repo = git2::Repository::open(source.path()).unwrap();
        let sig = git2::Signature::now("Test", "test@example.com").unwrap();
        let oid = repo.index().unwrap().write_tree().unwrap();
        repo.commit(
            Some("HEAD"),
            &sig,
            &sig,
            "initial",
            &repo.find_tree(oid).unwrap(),
            &[],
        )
        .unwrap();
        let linked = source.path().join("linked");
        repo.worktree("linked", &linked, None).unwrap();
        let linked_repo = git2::Repository::open(&linked).unwrap();
        let (_watcher, sink) = start_recording(&linked);
        std::fs::write(linked_repo.path().join("HEAD"), "ref: refs/heads/linked\n").unwrap();
        assert!(settle(&sink, |s| s.git_notes() > 0));
        assert!(sink.noted_paths().is_empty());
        std::thread::sleep(Duration::from_millis(150));
        sink.forget();
        std::fs::write(repo.path().join("refs/heads/main"), format!("{oid}\n")).unwrap();
        assert!(settle(&sink, |s| s.git_notes() > 0));
        assert!(sink.noted_paths().is_empty());
    }
}
