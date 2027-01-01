//! When a kept count is served, and which checkouts deserve a watcher. The
//! watchers themselves are in `app/watchers/count_tests.rs`.
use super::activity::INACTIVE_CHECK;
use super::*;
use std::cell::Cell;
use std::time::SystemTime;

const MONTH: Duration = Duration::from_secs(30 * 24 * 60 * 60);

struct Fixture {
    dir: tempfile::TempDir,
    counts: CheckoutCounts,
    counted: Cell<usize>,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        git2::Repository::init_opts(
            dir.path(),
            git2::RepositoryInitOptions::new().initial_head("main"),
        )
        .unwrap();
        let fixture = Self {
            dir,
            counts: CheckoutCounts::default(),
            counted: Cell::new(0),
        };
        fixture.commit("refs/heads/main");
        fixture
    }

    fn watched() -> (Self, Arc<Coverage>) {
        let fixture = Self::new();
        let coverage = fixture.watch();
        (fixture, coverage)
    }

    /// A checkout asked about once, then left alone for a month.
    fn inactive() -> Self {
        let fixture = Self::new();
        fixture.ask();
        fixture.leave_for_a_month();
        assert!(fixture.counts.active_roots(false).is_empty());
        fixture
    }

    fn root(&self) -> PathBuf {
        self.dir.path().canonicalize().unwrap()
    }

    fn repository(&self) -> git2::Repository {
        git2::Repository::open(self.dir.path()).unwrap()
    }

    fn commit(&self, reference: &str) -> git2::Oid {
        let repository = self.repository();
        let signature = git2::Signature::now("Test", "test@example.com").unwrap();
        let tree = repository.index().unwrap().write_tree().unwrap();
        let parent = repository
            .find_reference(reference)
            .ok()
            .map(|tip| tip.peel_to_commit().unwrap());
        let message = format!("commit {}", self.counted.get());
        let id = repository
            .commit(
                Some(reference),
                &signature,
                &signature,
                &message,
                &repository.find_tree(tree).unwrap(),
                &parent.iter().collect::<Vec<_>>(),
            )
            .unwrap();
        id
    }

    fn watch(&self) -> Arc<Coverage> {
        let coverage = Arc::new(Coverage::of(&self.root()));
        self.counts.attach(&self.root(), Arc::clone(&coverage));
        coverage
    }

    fn ask_with(&self, project_base: Option<git2::Oid>, reuse: Reuse) -> usize {
        self.counts
            .answer(
                self.dir.path(),
                "main",
                project_base,
                reuse,
                CountDemand::Run,
                || {
                    self.counted.set(self.counted.get() + 1);
                    Ok::<_, ()>(self.counted.get())
                },
            )
            .unwrap()
    }

    /// Which count answered.
    fn ask(&self) -> usize {
        self.ask_with(None, Reuse::Unmoved)
    }

    /// Assert that the next ask counts and the one after it does not.
    fn counts_once(&self, why: &str) {
        let before = self.counted.get();
        assert_eq!(self.ask(), before + 1, "{why}");
        assert_eq!(self.ask(), before + 1, "{why}, then stands");
    }

    fn with_checkout<R>(&self, change: impl FnOnce(&mut Checkout) -> R) -> R {
        change(self.counts.checkouts().get_mut(&self.root()).unwrap())
    }

    /// Stamp everything in the checkout as last written a month ago.
    fn leave_for_a_month(&self) {
        fn age(path: &Path, to: SystemTime) {
            if path.is_dir() {
                for entry in std::fs::read_dir(path).unwrap().flatten() {
                    age(&entry.path(), to);
                }
            }
            std::fs::File::open(path).unwrap().set_modified(to).unwrap();
        }
        age(self.dir.path(), SystemTime::now() - MONTH);
    }
}

#[test]
fn an_unwatched_checkout_is_counted_on_every_ask() {
    let fixture = Fixture::new();
    assert_eq!((fixture.ask(), fixture.ask()), (1, 2));
}

#[test]
fn a_watched_checkout_is_counted_again_only_once_something_moves() {
    let (fixture, coverage) = Fixture::watched();
    fixture.counts_once("first");
    coverage.note_move();
    fixture.counts_once("an event");
}

/// The move is seen after the count read the file it was about, or before:
/// nobody can tell, so the count is not one to serve again.
#[test]
fn a_move_during_the_count_leaves_it_stale() {
    let (fixture, coverage) = Fixture::watched();
    fixture
        .counts
        .answer(
            fixture.dir.path(),
            "main",
            None,
            Reuse::Unmoved,
            CountDemand::Run,
            || {
                coverage.note_move();
                Ok::<_, ()>(0_usize)
            },
        )
        .unwrap();
    fixture.counts_once("moved while counting");
}

#[test]
fn a_moved_head_base_or_upstream_counts_again_without_an_event() {
    let (fixture, _coverage) = Fixture::watched();
    let repository = fixture.repository();
    let tip = repository.head().unwrap().target().unwrap();
    for branch in ["refs/heads/task", "refs/remotes/origin/task"] {
        repository.reference(branch, tip, true, "").unwrap();
    }
    let mut config = repository.config().unwrap();
    config
        .set_str("remote.origin.url", "https://example.com/repo.git")
        .unwrap();
    config
        .set_str("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*")
        .unwrap();
    fixture.counts_once("first");

    repository.set_head("refs/heads/task").unwrap();
    fixture.counts_once("another branch at the same commit");
    fixture.commit("refs/heads/task");
    fixture.counts_once("HEAD moved");
    fixture.commit("refs/heads/main");
    fixture.counts_once("the base moved");
    config.set_str("branch.task.remote", "origin").unwrap();
    config
        .set_str("branch.task.merge", "refs/heads/task")
        .unwrap();
    fixture.counts_once("an upstream was set");
    fixture.commit("refs/remotes/origin/task");
    fixture.counts_once("the upstream moved");

    let before = fixture.ask();
    repository
        .reference("refs/heads/sibling", tip, true, "")
        .unwrap();
    fixture.commit("refs/heads/sibling");
    assert_eq!(fixture.ask(), before, "a sibling's commit is not ours");
}

/// A clone's own base is brought up to date only when it is described, so the
/// project's is what says it moved.
#[test]
fn a_moved_project_base_counts_a_clone_again() {
    let (fixture, _coverage) = Fixture::watched();
    let old = fixture.commit("refs/heads/main");
    let new = fixture.commit("refs/heads/main");
    assert_eq!(fixture.ask_with(Some(old), Reuse::Unmoved), 1);
    assert_eq!(fixture.ask_with(Some(old), Reuse::Unmoved), 1);
    assert_eq!(fixture.ask_with(Some(new), Reuse::Unmoved), 2);
}

#[test]
fn an_explicit_recount_is_never_answered_from_what_is_kept() {
    let (fixture, _coverage) = Fixture::watched();
    assert_eq!(fixture.ask(), 1);
    assert_eq!(fixture.ask_with(None, Reuse::Never), 2);
    assert_eq!(fixture.ask(), 2, "and replaces it");
    assert_eq!(Reuse::replacing(None), Reuse::Never);
    assert_eq!(Reuse::replacing(Some(Instant::now())), Reuse::Unmoved);
}

#[test]
fn a_failed_count_is_not_kept_and_does_not_bring_back_the_last_one() {
    let (fixture, coverage) = Fixture::watched();
    assert_eq!(fixture.ask(), 1);
    coverage.note_move();
    let failed = fixture.counts.answer::<usize, _>(
        fixture.dir.path(),
        "main",
        None,
        Reuse::Unmoved,
        CountDemand::Run,
        || Err("index.lock"),
    );
    assert_eq!(failed, Err("index.lock"));
    fixture.counts_once("after a failure");
}

#[test]
fn a_lost_or_replaced_watcher_vouches_for_nothing() {
    let (fixture, coverage) = Fixture::watched();
    fixture.counts_once("first");
    assert!(coverage.lose());
    assert!(!coverage.lose(), "told once");
    assert_eq!((fixture.ask(), fixture.ask()), (2, 3));
    fixture.watch();
    fixture.counts_once("a fresh watcher");
    fixture.counts.detach(&fixture.root());
    assert_eq!((fixture.ask(), fixture.ask()), (5, 6));
}

#[test]
fn a_checkout_cut_again_at_the_same_path_is_not_the_one_watched() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("checkout");
    std::fs::create_dir(&root).unwrap();
    let coverage = Coverage::of(&root);
    assert!(coverage.holds(&root));
    std::fs::rename(&root, parent.path().join("elsewhere")).unwrap();
    assert!(!coverage.holds(&root));
    std::fs::create_dir(&root).unwrap();
    assert!(!coverage.holds(&root));
}

/// The safety net under a watcher that missed something without knowing it.
#[test]
fn a_watched_checkout_is_still_counted_in_full_now_and_then() {
    let (fixture, _coverage) = Fixture::watched();
    fixture.counts_once("first");
    fixture.with_checkout(|checkout| {
        for answer in checkout.answers.values_mut() {
            answer.counted -= FULL_CHECK;
        }
    });
    fixture.counts_once("the slow check");
}

#[test]
fn a_recently_touched_checkout_is_worth_a_watcher_while_it_is_asked_about() {
    let fixture = Fixture::new();
    assert!(
        fixture.counts.active_roots(false).is_empty(),
        "nobody asked"
    );
    fixture.ask();
    assert_eq!(
        fixture.counts.active_roots(false),
        BTreeSet::from([fixture.root()])
    );
    fixture.with_checkout(|checkout| checkout.asked = Some(Instant::now() - FORGET_AFTER));
    assert!(fixture.counts.active_roots(false).is_empty());
    assert!(fixture.counts.checkouts().is_empty(), "and is forgotten");
}

#[test]
fn a_watcher_started_for_a_subscription_does_not_count_as_asking() {
    let (fixture, _coverage) = Fixture::watched();
    assert!(fixture.counts.active_roots(false).is_empty());
    fixture.counts_once("and vouches once somebody does ask");
}

#[test]
fn an_inactive_checkout_gets_no_watcher_and_the_slow_check() {
    let fixture = Fixture::new();
    let counted = fixture.ask();
    fixture.leave_for_a_month();
    assert!(fixture.counts.active_roots(false).is_empty());
    assert_eq!(fixture.ask(), counted, "nothing was written since");
    fixture.with_checkout(|checkout| {
        for answer in checkout.answers.values_mut() {
            answer.counted -= FULL_CHECK;
        }
    });
    fixture.counts_once("the slow check");
}

#[test]
fn an_external_checkout_is_watched_for_a_board_even_if_inactive() {
    let fixture = Fixture::inactive();
    fixture
        .counts
        .answer(
            fixture.dir.path(),
            "main",
            None,
            Reuse::Unmoved,
            CountDemand::Board,
            || Ok::<_, ()>(0_usize),
        )
        .unwrap();
    assert!(fixture.counts.active_roots(false).is_empty());
    assert_eq!(
        fixture.counts.active_roots(true),
        BTreeSet::from([fixture.root()])
    );
}

#[test]
fn an_inactive_checkout_is_active_again_after_an_edit_a_commit_or_an_agent() {
    type Touch = fn(&Fixture);
    let touches: [(&str, Touch); 3] = [
        ("an edit", |fixture| {
            std::fs::write(fixture.dir.path().join("notes.md"), "back").unwrap();
            fixture.with_checkout(|checkout| {
                checkout.activity = Activity::Inactive {
                    since: Instant::now() - INACTIVE_CHECK,
                };
            });
        }),
        // Found by the comparison every ask makes, not by the slow look.
        ("a commit", |fixture| {
            fixture.commit("refs/heads/main");
            fixture.ask();
        }),
        ("an agent in a directory inside it", |fixture| {
            let inside = fixture.dir.path().join("src");
            std::fs::create_dir(&inside).unwrap();
            fixture.counts.set_agent_roots(BTreeSet::from([inside]));
        }),
    ];
    for (touch, apply) in touches {
        let fixture = Fixture::new();
        fixture.leave_for_a_month();
        fixture.ask();
        assert!(fixture.counts.active_roots(false).is_empty(), "{touch}");
        apply(&fixture);
        assert_eq!(
            fixture.counts.active_roots(false),
            BTreeSet::from([fixture.root()]),
            "{touch}"
        );
    }
}

#[test]
fn a_run_stat_missing_its_uncommitted_half_is_not_kept() {
    let (fixture, _coverage) = Fixture::watched();
    let counts = Arc::new(fixture.counts);
    let answers = Answers::kept(Arc::clone(&counts), Reuse::Unmoved);
    let index = fixture.dir.path().join(".git/index");
    std::fs::write(&index, "not an index").unwrap();
    assert!(answers.run_stat(fixture.dir.path(), "main")["uncommitted"].is_null());
    std::fs::remove_file(&index).unwrap();
    // No event says so, and it is counted again all the same.
    assert!(!answers.run_stat(fixture.dir.path(), "main")["uncommitted"].is_null());
}

/// A subscription or a live agent can watch a checkout nobody works in. What
/// that watcher saw still counts once it is gone.
#[test]
fn an_inactive_checkout_recounts_after_its_watcher_saw_a_change_and_left() {
    type Invalidate = fn(&Coverage);
    let invalidations: [(&str, Invalidate); 2] = [
        ("a move", Coverage::note_move),
        ("lost coverage", |coverage| {
            coverage.lose();
        }),
    ];
    for (what, invalidate) in invalidations {
        let fixture = Fixture::inactive();
        let coverage = fixture.watch();
        fixture.counts_once("watched");
        invalidate(&coverage);
        fixture.counts.detach(&fixture.root());
        fixture.counts_once(what);
    }
}

#[test]
fn a_count_taken_while_unwatched_is_not_served_after_a_watcher_came_and_went() {
    let fixture = Fixture::inactive();
    assert_eq!(fixture.ask(), 1, "counted unwatched, and it stands");
    let coverage = fixture.watch();
    coverage.note_move();
    fixture.counts.detach(&fixture.root());
    fixture.counts_once("the watcher saw a move");
}

/// The moves a watcher saw are not read once it has gone, so a count it
/// stopped vouching for halfway is thrown away.
#[test]
fn a_count_the_watcher_left_during_is_not_kept() {
    let fixture = Fixture::inactive();
    let coverage = fixture.watch();
    let answered = fixture
        .counts
        .answer(
            fixture.dir.path(),
            "main",
            None,
            Reuse::Unmoved,
            CountDemand::Run,
            || {
                coverage.note_move();
                fixture.counts.detach(&fixture.root());
                Ok::<_, ()>(usize::MAX)
            },
        )
        .unwrap();
    assert_eq!(answered, usize::MAX);
    fixture.counts_once("after the watcher left");
}
