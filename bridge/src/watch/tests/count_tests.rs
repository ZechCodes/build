//! What the watcher says about a checkout's cached counts: which writes can
//! move them, and when it can no longer vouch for them.
use super::*;
use notify::event::Flag;
use std::path::PathBuf;

fn committed(dir: &Path) -> git2::Repository {
    let repo = git2::Repository::open(dir).unwrap();
    let signature = git2::Signature::now("Test", "test@example.com").unwrap();
    let tree = repo.index().unwrap().write_tree().unwrap();
    repo.commit(
        Some("HEAD"),
        &signature,
        &signature,
        "initial",
        &repo.find_tree(tree).unwrap(),
        &[],
    )
    .unwrap();
    repo
}

/// Feed the classifying loop raw events, as the backend would.
fn classify_events(root: &Path, events: Vec<Event>) -> Recorder {
    let classifier = Arc::new(Classifier::for_root(&root.canonicalize().unwrap()));
    let adopter = Adopter {
        watcher: Weak::new(),
        classifier: Arc::clone(&classifier),
    };
    let (sender, receiver) = std::sync::mpsc::channel();
    for event in events {
        sender.send(event).unwrap();
    }
    drop(sender);
    let sink = Recorder::default();
    classify_loop(receiver, &classifier, &adopter, &sink, Duration::ZERO);
    sink
}

#[test]
fn a_working_tree_write_and_a_staged_file_move_the_counts() {
    for path in ["src/lib.rs", ".git/index"] {
        let dir = repo();
        let (_watcher, sink) = start_recording(dir.path());
        std::fs::write(dir.path().join(path), "changed").unwrap();
        assert!(settle(&sink, Recorder::counts_moved), "{path}");
        assert!(!sink.lost(), "{path}");
    }
}

/// The counts are marked as the event arrives. A tree written to without a
/// pause never ends its burst, and must not keep serving the old numbers.
#[test]
fn a_write_moves_the_counts_before_its_burst_settles() {
    let dir = repo();
    let sink = Arc::new(Recorder::default());
    let _watcher = start_with_sink(dir.path(), sink.clone(), Duration::from_secs(30)).unwrap();
    std::thread::sleep(Duration::from_millis(150));
    sink.forget();
    std::fs::write(dir.path().join("src/lib.rs"), "changed").unwrap();
    assert!(settle(&sink, Recorder::counts_moved));
    assert!(sink.noted_paths().is_empty(), "the burst is still open");
}

/// Branch tips are compared when an answer is reused, so a sibling's commit
/// does not make every checkout of the repository count again. Nor does the
/// fetch a scan runs itself.
#[test]
fn git_bookkeeping_and_branch_tips_do_not_move_the_counts() {
    let dir = repo();
    let repository = committed(dir.path());
    let linked = dir.path().join("linked");
    repository.worktree("linked", &linked, None).unwrap();
    let root = linked.canonicalize().unwrap();
    let classifier = Classifier::for_root(&root);
    let own = git2::Repository::open(&linked)
        .unwrap()
        .path()
        .canonicalize()
        .unwrap();
    let common = repository.path().canonicalize().unwrap();
    for (path, moves) in [
        (own.join("index"), true),
        (own.join("HEAD"), true),
        (own.join("MERGE_HEAD"), true),
        (own.join("FETCH_HEAD"), false),
        (own.join("COMMIT_EDITMSG"), false),
        (own.join("index.lock"), false),
        (own.join("logs/HEAD"), false),
        (common.join("index"), false),
        (common.join("HEAD"), false),
        (common.join("FETCH_HEAD"), false),
        (common.join("refs/heads/main"), false),
        (common.join("logs/refs/heads/main"), false),
        (common.join("refs/remotes/origin/main"), true),
        (common.join("packed-refs"), true),
        (common.join("config"), true),
        (common.join("info/exclude"), true),
        (common.join("objects/ab/cd"), false),
        (root.join("src/lib.rs"), true),
        (root.clone(), false),
    ] {
        assert_eq!(classifier.moves_counts(&path), moves, "{}", path.display());
    }
}

#[test]
fn a_failed_backend_read_is_delivered_as_a_rescan() {
    assert!(event_or_rescan(Err(notify::Error::generic("read failed"))).need_rescan());
    let seen = event_or_rescan(Ok(Event::new(EventKind::Any)));
    assert!(!seen.need_rescan());
}

#[test]
fn an_overflow_moves_the_counts_notes_git_and_loses_coverage() {
    let dir = repo();
    let overflow = Event::new(EventKind::Other).set_flag(Flag::Rescan);
    let sink = classify_events(dir.path(), vec![overflow]);
    assert!(sink.lost());
    assert!(sink.counts_moved());
    assert_eq!(sink.git_notes(), 1);
}

/// The matcher is built once, so editing the rules leaves the wrong
/// directories watched until the watcher is started again.
#[test]
fn editing_the_ignore_rules_loses_coverage() {
    for path in [".gitignore", ".git/info/exclude"] {
        let dir = repo();
        std::fs::create_dir_all(dir.path().join(".git/info")).unwrap();
        let (_watcher, sink) = start_recording(dir.path());
        std::fs::write(dir.path().join(path), "target/\n").unwrap();
        assert!(settle(&sink, Recorder::lost), "{path}");
        assert!(sink.counts_moved(), "{path}");
    }
}

#[test]
fn a_removed_or_moved_root_loses_coverage() {
    let parent = tempfile::tempdir().unwrap();
    for name in ["removed", "moved"] {
        let root = parent.path().join(name);
        git2::Repository::init(&root).unwrap();
        let (_watcher, sink) = start_recording(&root);
        if name == "removed" {
            std::fs::remove_dir_all(&root).unwrap();
        } else {
            std::fs::rename(&root, parent.path().join("elsewhere")).unwrap();
        }
        assert!(settle(&sink, Recorder::lost), "{name}");
    }
}

/// Git counts a tracked file wherever it sits, ignored directory or not.
#[test]
fn an_ignored_directory_holding_a_tracked_file_is_watched() {
    let dir = repo();
    let vendored = dir.path().join("node_modules/kept");
    std::fs::create_dir_all(&vendored).unwrap();
    std::fs::create_dir_all(dir.path().join("node_modules/other")).unwrap();
    std::fs::write(vendored.join("index.js"), "1\n").unwrap();
    let repository = git2::Repository::open(dir.path()).unwrap();
    let mut index = repository.index().unwrap();
    index
        .add_path(Path::new("node_modules/kept/index.js"))
        .unwrap();
    index.write().unwrap();

    let (watcher, sink) = start_recording(dir.path());
    assert_eq!(
        watcher.coverage().1,
        1,
        "only the untracked sibling is skipped"
    );
    std::fs::write(vendored.join("index.js"), "2\n").unwrap();
    assert!(settle(&sink, Recorder::counts_moved));
    assert!(sink.noted_paths().is_empty(), "{:?}", sink.noted_paths());
}

/// Shared metadata coverage that missed an event is missed by every checkout
/// subscribed to it, and a checkout started afterwards must not join it.
#[test]
fn lost_metadata_coverage_reaches_every_subscriber_and_is_replaced() {
    let dir = repo();
    let repository = committed(dir.path());
    let common = repository.path().canonicalize().unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    let first = worktree_metadata::subscribe(&common, sender.clone()).unwrap();
    first.lose_coverage_for_test();
    let event = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(event.need_rescan());
    let second = worktree_metadata::subscribe(&common, sender).unwrap();
    assert!(!first.shares_tree_with(&second));
}

/// A directory that can be listed but not searched: every child's metadata
/// and watch fail with a permission error, though the child is there.
struct Unsearchable(PathBuf);

impl Unsearchable {
    /// `None` where this process searches it anyway, as root or with
    /// `CAP_DAC_READ_SEARCH` does: there is no failure to walk into.
    fn holding_a_directory(dir: PathBuf) -> Option<Self> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o400)).unwrap();
        let locked = Self(dir);
        if std::fs::symlink_metadata(locked.0.join("inner")).is_ok() {
            eprintln!("skipped: this process ignores directory permissions");
            return None;
        }
        Some(locked)
    }
}

impl Drop for Unsearchable {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
    }
}

/// Coverage that skipped a directory still there would claim edits beneath
/// it never happened, so the start fails and counts are taken on every ask.
#[test]
fn a_directory_that_cannot_be_walked_fails_the_start() {
    let dir = repo();
    let Some(_locked) = Unsearchable::holding_a_directory(dir.path().join("src/locked")) else {
        return;
    };
    let started = start_with_sink(dir.path(), Arc::new(Recorder::default()), Duration::ZERO);
    assert!(started.is_err(), "the start claimed coverage it lacks");
}

#[test]
fn a_directory_moved_in_that_cannot_be_walked_loses_coverage() {
    let dir = repo();
    let outside = tempfile::tempdir_in(dir.path().parent().unwrap()).unwrap();
    let Some(locked) = Unsearchable::holding_a_directory(outside.path().join("late/locked")) else {
        return;
    };
    let (_watcher, sink) = start_recording(dir.path());
    // Moving the locked directory itself needs write access to it.
    std::fs::rename(outside.path().join("late"), dir.path().join("src/late")).unwrap();
    drop(locked);
    let _locked = Unsearchable(dir.path().join("src/late/locked"));
    assert!(
        settle(&sink, Recorder::lost),
        "the adoption claimed coverage"
    );
    assert!(sink.counts_moved());
}

fn walk(root: &Path, dir: &Path) -> Result<(), String> {
    let watcher: SharedWatcher = Arc::new(Mutex::new(
        notify::recommended_watcher(|_: notify::Result<Event>| {}).unwrap(),
    ));
    let classifier = Classifier::for_root(root);
    watch_tree(&watcher, &classifier, dir, &mut Coverage::default())
}

/// Gone is the one failure a walk may pass over: nothing beneath it can move.
#[test]
fn a_directory_gone_before_its_watch_is_not_a_failure() {
    let dir = repo();
    let root = dir.path().canonicalize().unwrap();
    let gone = root.join("src/removed");
    assert_eq!(walk(&root, &gone), Ok(()));
    std::fs::write(&gone, "now a file").unwrap();
    assert!(is_gone(&gone), "a directory replaced by a file is gone too");
    assert_eq!(walk(&root, &root), Ok(()));
}

#[test]
fn a_directory_still_there_but_unreadable_is_not_gone() {
    let dir = repo();
    let root = dir.path().canonicalize().unwrap();
    let Some(locked) = Unsearchable::holding_a_directory(root.join("src/locked")) else {
        return;
    };
    assert!(!is_gone(&locked.0.join("inner")));
    assert!(walk(&root, &root).is_err());
}

#[test]
fn metadata_that_cannot_be_walked_fails_the_subscription() {
    let dir = repo();
    let repository = committed(dir.path());
    let common = repository.path().canonicalize().unwrap();
    let Some(_locked) = Unsearchable::holding_a_directory(common.join("refs/heads/locked")) else {
        return;
    };
    let (sender, _receiver) = std::sync::mpsc::channel();
    assert!(worktree_metadata::subscribe(&common, sender).is_err());
}

/// A create event names a child, and a parent that lost search permission
/// before the event was handled hides it. The child is still there, and
/// edits beneath it would go unseen, so coverage is lost rather than the
/// event read as the child having gone.
#[test]
fn a_new_directory_that_cannot_be_looked_at_loses_coverage() {
    let dir = repo();
    let root = dir.path().canonicalize().unwrap();
    let Some(locked) = Unsearchable::holding_a_directory(root.join("src/locked")) else {
        return;
    };
    let created = Event::new(EventKind::Create(notify::event::CreateKind::Folder))
        .add_path(locked.0.join("inner"));
    let sink = classify_events(&root, vec![created]);
    assert!(sink.lost(), "the hidden child was taken for gone");
    assert!(sink.counts_moved());
}

#[test]
fn a_new_directory_gone_before_its_event_keeps_coverage() {
    let dir = repo();
    let root = dir.path().canonicalize().unwrap();
    let created = Event::new(EventKind::Create(notify::event::CreateKind::Folder))
        .add_path(root.join("src/vanished"));
    let sink = classify_events(&root, vec![created]);
    assert!(!sink.lost(), "{:?}", sink.lost.lock().unwrap());
    assert!(sink.counts_moved());
}

fn metadata_create(path: PathBuf) -> Event {
    Event::new(EventKind::Create(notify::event::CreateKind::Folder)).add_path(path)
}

#[test]
fn metadata_that_cannot_be_looked_at_on_an_event_loses_coverage() {
    let dir = repo();
    let repository = committed(dir.path());
    let common = repository.path().canonicalize().unwrap();
    let (sender, _receiver) = std::sync::mpsc::channel();
    let subscription = worktree_metadata::subscribe(&common, sender).unwrap();
    let Some(locked) = Unsearchable::holding_a_directory(common.join("refs/heads/locked")) else {
        return;
    };
    assert!(
        !subscription.follows_for_test(&metadata_create(locked.0.join("inner"))),
        "the hidden ref directory was taken for removed"
    );
}

#[test]
fn metadata_gone_before_its_event_keeps_coverage() {
    let dir = repo();
    let repository = committed(dir.path());
    let common = repository.path().canonicalize().unwrap();
    let (sender, _receiver) = std::sync::mpsc::channel();
    let subscription = worktree_metadata::subscribe(&common, sender).unwrap();
    let vanished = common.join("refs/heads/vanished");
    assert!(subscription.follows_for_test(&metadata_create(vanished.clone())));
    std::os::unix::fs::symlink(common.join("refs"), &vanished).unwrap();
    assert!(
        subscription.follows_for_test(&metadata_create(vanished)),
        "a symlink is not followed, and is not a failure"
    );
}
