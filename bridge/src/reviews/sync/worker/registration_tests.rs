use super::*;
use crate::reviews::sync::reconcile::tests::Fixture;
use crate::watch::metadata::operations;
use rusqlite::{params, Connection};
use std::cell::{Cell, RefCell};

thread_local! {
    static LOADS: Cell<usize> = const { Cell::new(0) };
    static ITEM_FAULT: RefCell<Option<(String, usize)>> = const { RefCell::new(None) };
    static DISCOVERY_FAULT: Cell<(bool, usize)> = const { Cell::new((false, 0)) };
}

pub(super) fn record_load(task: &str) {
    LOADS.set(LOADS.get() + 1);
    ITEM_FAULT.with_borrow_mut(|fault| {
        if let Some((bad, attempts)) = fault.as_mut().filter(|(bad, _)| bad == task) {
            *attempts += 1;
            panic!("injected metadata load panic for {bad}");
        }
    });
}

pub(super) fn before_discovery() {
    let (fails, attempts) = DISCOVERY_FAULT.get();
    DISCOVERY_FAULT.set((fails, attempts + 1));
    assert!(!fails, "injected review discovery panic");
}

fn counts() -> (usize, usize, usize) {
    let (resolutions, registrations) = operations::counts();
    (LOADS.get(), resolutions, registrations)
}

fn seed_review(connection: &Connection, fixture: &Fixture, task: &str) -> PathBuf {
    let repository = fixture._home.path().join(format!("receiver-{task}.git"));
    git2::Repository::init_bare(&repository).unwrap();
    let snapshot = format!("snapshot-{task}");
    connection
        .execute(
            "INSERT INTO reviews SELECT ?1, workspace_id, version,
         json_set(record, '$.task_id', ?1,
                  '$.pull_request.latest_published_snapshot_id', ?2)
         FROM reviews WHERE task_id = ?3",
            params![task, snapshot, fixture.task_id()],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO review_snapshots SELECT ?1, ?2, number,
         json_set(record, '$.id', ?1) FROM review_snapshots WHERE task_id = ?3",
            params![snapshot, task, fixture.task_id()],
        )
        .unwrap();
    seed_binding(connection, fixture, task, &repository);
    repository.canonicalize().unwrap()
}

fn seed_binding(
    connection: &Connection,
    fixture: &Fixture,
    task: &str,
    repository: &std::path::Path,
) {
    connection
        .execute(
            "INSERT INTO review_branch_bindings
         SELECT ?1, directory_id, ?1, dedicated_ref, ?2, receiving_ref,
         json_set(record, '$.working_repository', ?2,
                  '$.source_repository', ?2, '$.receiving_repository', ?2)
         FROM review_branch_bindings WHERE task_id = ?3",
            params![task, repository.to_str().unwrap(), fixture.task_id()],
        )
        .unwrap();
}

fn scan_to_completion(worker: &mut Worker, now: Instant) -> (usize, usize, usize) {
    let before = counts();
    let stopped = AtomicBool::new(true);
    for turn in 0..512 {
        let previous = counts();
        worker.turn_at(&stopped, now + Duration::from_millis(turn));
        let current = counts();
        let operations = current.0 - previous.0 + current.1 - previous.1 + current.2 - previous.2;
        assert!(
            operations <= 8,
            "turn {turn} performed {operations} loads, resolutions and registrations"
        );
        if worker.scanning.is_none() {
            return (
                current.0 - before.0,
                current.1 - before.1,
                current.2 - before.2,
            );
        }
    }
    panic!("metadata discovery did not finish");
}

#[test]
fn multipage_registration_and_refresh_are_bounded_per_worker_turn() {
    let fixture = Fixture::new();
    let connection = Connection::open(fixture._home.path().join("db/build.db")).unwrap();
    let roots: Vec<_> = (0..PAGE + 3)
        .map(|number| seed_review(&connection, &fixture, &format!("z-paged-{number:03}")))
        .collect();
    let mut worker = Worker::new(fixture.store.clone(), Arc::new(|_| {}));
    let started = Instant::now();
    let startup = scan_to_completion(&mut worker, started);
    assert_eq!(startup.0, PAGE + 4, "every active state is loaded once");
    assert_eq!(startup.1, PAGE + 6, "shared binding paths resolve once");
    assert_eq!(
        startup.2,
        PAGE + 6,
        "shared metadata identities register once"
    );
    for (number, root) in roots.iter().enumerate() {
        assert!(worker.identities[root].contains(&format!("z-paged-{number:03}")));
    }
    let refresh = scan_to_completion(&mut worker, started + POLL + Duration::from_secs(1));
    assert_eq!(
        refresh, startup,
        "poll refreshes roots incrementally each scan"
    );
    connection
        .execute("DELETE FROM reviews WHERE task_id LIKE 'z-paged-%'", [])
        .unwrap();
    scan_to_completion(&mut worker, started + POLL * 2 + Duration::from_secs(2));
    for root in roots {
        assert!(!worker.identities.contains_key(&root));
        assert!(
            !worker.watchers.identities().contains(&root),
            "stale watcher removed"
        );
    }
}

#[test]
fn discovered_metadata_routes_events_before_the_last_page_finishes() {
    let fixture = Fixture::new();
    let connection = Connection::open(fixture._home.path().join("db/build.db")).unwrap();
    for number in 0..PAGE {
        seed_review(&connection, &fixture, &format!("z-paged-{number:03}"));
    }
    let mut worker = Worker::new(fixture.store.clone(), Arc::new(|_| {}));
    let started = Instant::now();
    worker.turn_at(&AtomicBool::new(true), started);
    assert!(worker.scanning.is_some());
    let root = fixture.review().bindings[0]
        .receiving_repository
        .canonicalize()
        .unwrap();
    assert!(worker.identities[&root].contains(fixture.task_id()));
    assert!(worker.watchers.identities().contains(&root));
    worker.scheduler.ready(started, usize::MAX);
    let (sender, events) = mpsc::channel();
    worker.events = events;
    sender.send(root).unwrap();
    worker.drain_events(started);
    assert!(worker
        .scheduler
        .ready(started + Duration::from_millis(499), usize::MAX)
        .is_empty());
    assert_eq!(
        worker
            .scheduler
            .ready(started + Duration::from_millis(500), usize::MAX),
        [fixture.task_id()]
    );
}

fn run_turn(worker: &mut Worker, now: Instant) {
    let stopped = AtomicBool::new(false);
    if super::super::catch_turn_panic(|| {
        worker.turn_at(&stopped, now);
    }) {
        worker.recover_after_panic(now);
    }
}

fn assert_saved_head(fixture: &Fixture, expected: &str) {
    let review = fixture.review();
    assert_eq!(review.snapshots.len(), 2);
    assert_eq!(
        review.snapshots.last().unwrap().directories[0]
            .head
            .as_deref(),
        Some(expected)
    );
}

#[test]
fn panicking_metadata_item_does_not_starve_pushes_on_either_page() {
    let fixture = Fixture::new();
    let sibling = fixture.sibling();
    let (early, late) = if fixture.task_id() < sibling.task_id() {
        (&fixture, &sibling)
    } else {
        (&sibling, &fixture)
    };
    let connection = Connection::open(fixture._home.path().join("db/build.db")).unwrap();
    let bad_task = "a-paged-fault";
    seed_review(&connection, &fixture, bad_task);
    let between = |number| format!("{}-paged-{number:03}", early.task_id());
    for number in 1..PAGE {
        seed_review(&connection, &fixture, &between(number));
    }
    let first_page = fixture
        .store
        .list_active_review_sync_tasks(None, PAGE)
        .unwrap();
    assert_eq!(&first_page[..2], [bad_task, early.task_id()]);
    assert!(!first_page.iter().any(|task| task == late.task_id()));

    let early_head = early.commit("early.txt");
    early.push();
    let late_head = late.commit("late.txt");
    late.push();
    let mut worker = Worker::new_admitted(
        fixture.store.clone(),
        Arc::new(|_| PublicationOutcome::Complete),
        Arc::new(|task| (!task.contains("-paged-")).then(|| Box::new(()) as Box<dyn Send>)),
    );
    ITEM_FAULT.replace(Some((bad_task.into(), 0)));
    let started = Instant::now();
    for turn in 0..128 {
        run_turn(&mut worker, started + Duration::from_millis(turn * 100));
    }
    assert!(worker.scanning.is_none());
    let receiver = early.review().bindings[0]
        .receiving_repository
        .canonicalize()
        .unwrap();
    assert!(
        worker.watchers.identities().contains(&receiver),
        "the first scan registers the receiver watcher queued behind the panicking review"
    );
    assert_saved_head(early, &early_head);
    assert_saved_head(late, &late_head);
    assert_eq!(ITEM_FAULT.with_borrow(|fault| fault.as_ref().unwrap().1), 1);

    let due = worker.poll_after;
    for turn in 0..128 {
        run_turn(&mut worker, due + Duration::from_millis(turn * 100));
    }
    assert_eq!(
        ITEM_FAULT.replace(None).unwrap().1,
        2,
        "the next scan retries the bad item"
    );
}

#[test]
fn panicking_discovery_backs_off_while_known_review_events_are_served() {
    let fixture = Fixture::new();
    let (sender, publications) = mpsc::channel();
    let mut worker = Worker::new(
        fixture.store.clone(),
        Arc::new(move |result| {
            sender.send(result.task_id).unwrap();
        }),
    );
    let started = Instant::now();
    run_turn(&mut worker, started);
    assert!(worker.scanning.is_none());
    assert_eq!(publications.try_recv().unwrap(), fixture.task_id());

    let root = fixture.review().bindings[0]
        .receiving_repository
        .canonicalize()
        .unwrap();
    let (sender, events) = mpsc::channel();
    worker.events = events;
    let expected = fixture.commit("during-discovery-delay.txt");
    fixture.push();
    sender.send(root).unwrap();

    let due = worker.poll_after;
    DISCOVERY_FAULT.set((true, 0));
    run_turn(&mut worker, due);
    assert_eq!(DISCOVERY_FAULT.get().1, 1);
    run_turn(&mut worker, due + Duration::from_millis(500));
    assert_saved_head(&fixture, &expected);
    assert_eq!(publications.try_recv().unwrap(), fixture.task_id());
    run_turn(&mut worker, due + Duration::from_millis(1999));
    assert_eq!(DISCOVERY_FAULT.get().1, 1);
    run_turn(&mut worker, due + Duration::from_secs(2));
    assert_eq!(DISCOVERY_FAULT.get().1, 2);
    run_turn(&mut worker, due + Duration::from_millis(5999));
    assert_eq!(DISCOVERY_FAULT.get().1, 2);
    DISCOVERY_FAULT.set((false, 2));
    run_turn(&mut worker, due + Duration::from_secs(6));
    assert_eq!(DISCOVERY_FAULT.get().1, 3);
    assert!(worker.scanning.is_none());
}
