//! Watchers started for a checkout's counts, with no client connected.
use super::*;
use crate::app::checkout_counts::{Answers, Reuse};
use crate::carrier::SessionSender;
use crate::changes::{Kind, Mode, Priority, Scope, SubscriptionSpec};

struct Fixture {
    dir: tempfile::TempDir,
    watchers: Arc<WorktreeWatchers>,
    bus: Arc<ChangeBus>,
    session: SessionSender,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let repository = git2::Repository::init_opts(
            dir.path(),
            git2::RepositoryInitOptions::new().initial_head("main"),
        )
        .unwrap();
        std::fs::write(dir.path().join("kept.txt"), "one\n").unwrap();
        let mut index = repository.index().unwrap();
        index.add_path(Path::new("kept.txt")).unwrap();
        index.write().unwrap();
        let tree = repository.find_tree(index.write_tree().unwrap()).unwrap();
        let signature = git2::Signature::now("Test", "test@example.com").unwrap();
        repository
            .commit(Some("HEAD"), &signature, &signature, "one", &tree, &[])
            .unwrap();
        let watchers = WorktreeWatchers::new();
        let entities = Arc::clone(&watchers);
        let bus = ChangeBus::with_sources(
            Duration::from_millis(250),
            Arc::new(move || entities.entity_ids()),
            Arc::new(|_| Vec::new()),
        );
        Self {
            dir,
            watchers,
            bus,
            session: SessionSender::detached("s-1"),
        }
    }

    fn root(&self) -> PathBuf {
        self.dir.path().canonicalize().unwrap()
    }

    /// What the background task does each time it is woken.
    fn pass(&self) {
        self.watchers.reconcile(&self.bus);
        self.watchers.watch_counted(&self.bus);
    }

    fn insertions(&self) -> u64 {
        let answers = Answers::kept(Arc::clone(self.watchers.counts()), Reuse::Unmoved);
        answers.run_stat(self.dir.path(), "main")["uncommitted"]["insertions"]
            .as_u64()
            .unwrap()
    }

    fn is_watched(&self) -> bool {
        self.watchers.running().contains_key(&self.root())
    }

    fn holds(&self) -> bool {
        let root = self.root();
        self.watchers
            .running()
            .get(&root)
            .is_some_and(|checkout| checkout.holds(&root))
    }

    fn subscribe(&self, entity: &str) {
        self.bus.subscribe(
            &self.session,
            SubscriptionSpec {
                id: entity.into(),
                scope: Scope::Entity(entity.into()),
                kinds: [Kind::Git, Kind::Files].into_iter().collect(),
                mode: Mode::Realtime,
                priority: Priority::Foreground,
            },
        );
    }
}

fn settles(ready: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if ready() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

/// Counting refreshes Git's index, which is itself an event. That must settle
/// into answers that stand, not count for ever.
#[test]
fn a_counted_checkout_is_watched_with_no_client_and_its_edits_are_counted() {
    let fixture = Fixture::new();
    assert_eq!(fixture.insertions(), 0);
    fixture.pass();
    assert!(fixture.is_watched());

    let counts = fixture.watchers.counts();
    assert!(settles(|| {
        fixture.insertions();
        counts.stands_for_test(&fixture.root())
    }));
    for lines in ["one\ntwo\n", "one\ntwo\nthree\n"] {
        std::fs::write(fixture.dir.path().join("kept.txt"), lines).unwrap();
        let expected = lines.lines().count() as u64 - 1;
        assert!(settles(|| fixture.insertions() == expected), "{lines:?}");
    }
}

#[test]
fn edited_ignore_rules_start_the_watcher_again_but_not_over_and_over() {
    let fixture = Fixture::new();
    fixture.insertions();
    fixture.pass();
    std::fs::write(fixture.dir.path().join(".gitignore"), "target/\n").unwrap();
    assert!(settles(|| !fixture.holds()));
    assert!(fixture.watchers.take_wake(), "the loss rings the bell");
    assert_eq!(fixture.watchers.next_sweep(), RESTART_AFTER);
    fixture.pass();
    assert!(!fixture.holds(), "it only just started");

    let root = fixture.root();
    fixture
        .watchers
        .running()
        .get_mut(&root)
        .unwrap()
        .age(RESTART_AFTER);
    fixture.pass();
    assert!(fixture.holds());
    assert_eq!(fixture.watchers.next_sweep(), SWEEP_INTERVAL);
}

/// A run and its workspace can be two entities over one checkout.
#[test]
fn one_watcher_serves_every_entity_and_the_counts_of_a_checkout() {
    let fixture = Fixture::new();
    let root = fixture.dir.path().to_path_buf();
    fixture.watchers.set_roots(
        ["run-1", "run-2"]
            .map(|id| (id.to_string(), root.clone()))
            .into(),
    );
    fixture.subscribe("run-1");
    fixture.subscribe("run-2");
    fixture.insertions();
    fixture.pass();
    assert_eq!(fixture.watchers.running().len(), 1);
    assert!(fixture.watchers.is_watching("run-1"));
    assert!(fixture.watchers.is_watching("run-2"));

    let before = fixture.watchers.running()[&fixture.root()].coverage();
    fixture.bus.unsubscribe_one("s-1", "run-1");
    fixture.bus.unsubscribe_one("s-1", "run-2");
    fixture.pass();
    assert!(!fixture.watchers.is_watching("run-1"));
    let after = fixture.watchers.running()[&fixture.root()].coverage();
    assert!(
        Arc::ptr_eq(&before, &after),
        "the counts keep the same watcher"
    );
}

#[test]
fn a_subscribed_checkout_nobody_counts_loses_its_watcher_with_its_client() {
    let fixture = Fixture::new();
    let root = fixture.dir.path().to_path_buf();
    fixture
        .watchers
        .set_roots([("run-1".to_string(), root)].into());
    fixture.subscribe("run-1");
    fixture.pass();
    assert!(fixture.is_watched());
    fixture.bus.unsubscribe_one("s-1", "run-1");
    fixture.pass();
    assert!(!fixture.is_watched());
}

#[test]
fn a_checkout_that_goes_away_takes_its_watcher_with_it() {
    let mut fixture = Fixture::new();
    fixture.insertions();
    fixture.pass();
    let root = fixture.root();
    let gone = std::mem::replace(&mut fixture.dir, tempfile::tempdir().unwrap());
    gone.close().unwrap();
    assert!(settles(|| {
        !fixture.watchers.running()[&root].holds(&root)
    }));
    fixture
        .watchers
        .running()
        .get_mut(&root)
        .unwrap()
        .age(RESTART_AFTER);
    fixture.pass();
    assert!(!fixture.watchers.running().contains_key(&root));
    assert!(
        fixture.watchers.was_refused(&root),
        "and is not retried at once"
    );
}
