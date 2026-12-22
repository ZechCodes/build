use super::*;
use crate::reviews::sync::reconcile::tests::Fixture;

#[test]
fn publication_sql_errors_back_off_until_the_record_is_repaired() {
    let fixture = Fixture::new();
    let result = fixture.sync();
    assert!(result.persisted);
    let (event, record): (String, String) = {
        let writer = fixture.store.writer_for_test();
        let saved = writer
            .query_row(
                "SELECT id, record FROM tracker_events WHERE task_id = ?1 ORDER BY id LIMIT 1",
                [fixture.task_id()],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .unwrap();
        writer
            .execute(
                "UPDATE tracker_events SET record = '{}' WHERE id = ?1",
                [&saved.0],
            )
            .unwrap();
        saved
    };
    let (sender, attempts) = mpsc::channel();
    let store = fixture.store.clone();
    let mut worker = Worker::new_admitted(
        store.clone(),
        Arc::new(move |result| {
            let outcome = match store.load_review_sync_task_publication(
                &result.project_path,
                &result.task_id,
                &[],
            ) {
                Ok(Some(_)) => PublicationOutcome::Complete,
                Ok(None) => panic!("the saved task disappeared"),
                Err(_) => PublicationOutcome::SqlError,
            };
            let published = outcome == PublicationOutcome::Complete;
            sender.send(published).unwrap();
            outcome
        }),
        Arc::new(|_| None),
    );
    let start = Instant::now();
    let stopped = AtomicBool::new(false);
    worker.publish_reconciled(result, || start);
    assert!(!attempts.try_recv().unwrap());

    // The successive waits are 2, 4, 8, 16, 30 and 30 seconds.
    for seconds in [2, 6, 14, 30, 60, 90] {
        let due = start + Duration::from_secs(seconds);
        worker.retry_publications(&stopped, || due - Duration::from_millis(100));
        assert!(attempts.try_recv().is_err(), "retried before {seconds}s");
        worker.retry_publications(&stopped, || due);
        assert!(!attempts.try_recv().unwrap());
        assert!(attempts.try_recv().is_err());
    }

    fixture
        .store
        .writer_for_test()
        .execute(
            "UPDATE tracker_events SET record = ?1 WHERE id = ?2",
            [record, event],
        )
        .unwrap();
    worker.retry_publications(&stopped, || start + Duration::from_secs(119));
    assert!(attempts.try_recv().is_err());
    worker.retry_publications(&stopped, || start + Duration::from_secs(120));
    assert!(
        attempts.try_recv().unwrap(),
        "the repaired record publishes"
    );
    assert!(worker.pending_publications.is_empty());
}

#[test]
fn panicking_publications_keep_their_receipt_and_back_off() {
    let home = tempfile::tempdir().unwrap();
    let (sender, attempts) = mpsc::channel();
    let failing = Arc::new(AtomicBool::new(true));
    let publish_fails = Arc::clone(&failing);
    let mut worker = Worker::new_admitted(
        Store::new(home.path()).unwrap(),
        Arc::new(move |result| {
            sender.send(result.task_id.clone()).unwrap();
            assert!(result.task_id != "interrupted" || !publish_fails.load(Ordering::Acquire));
            PublicationOutcome::Complete
        }),
        Arc::new(|_| None),
    );
    worker.scanning.as_mut().unwrap().after = Some("discovered".into());
    let stopped = AtomicBool::new(false);
    let start = Instant::now();
    assert!(super::super::catch_turn_panic(|| {
        worker.publish_reconciled(result("interrupted"), || start);
    }));
    assert!(matches!(
        worker.recover_after_panic(start),
        PanicRetry::Item
    ));
    assert_eq!(attempts.try_recv().unwrap(), "interrupted");

    assert_eq!(
        worker.scanning.as_ref().unwrap().after.as_deref(),
        Some("discovered")
    );
    worker.publish_reconciled(result("sibling"), || start);
    assert_eq!(attempts.try_recv().unwrap(), "sibling");
    let first_retry = start + Duration::from_secs(2);
    worker.retry_publications(&stopped, || first_retry - Duration::from_millis(1));
    assert!(attempts.try_recv().is_err());
    assert!(super::super::catch_turn_panic(|| {
        worker.retry_publications(&stopped, || first_retry);
    }));
    assert!(matches!(
        worker.recover_after_panic(first_retry),
        PanicRetry::Item
    ));
    assert_eq!(attempts.try_recv().unwrap(), "interrupted");

    failing.store(false, Ordering::Release);
    let second_retry = start + Duration::from_secs(6);
    worker.retry_publications(&stopped, || second_retry - Duration::from_millis(1));
    assert!(attempts.try_recv().is_err());
    worker.retry_publications(&stopped, || second_retry);
    assert_eq!(attempts.try_recv().unwrap(), "interrupted");
    assert!(worker.pending_publications.is_empty());
}

#[test]
fn a_panic_after_commit_releases_the_capture_and_later_publishes_the_save() {
    use crate::reviews::sync::reconcile::recovery::{CaptureJournal, PANIC_AFTER_COMMIT};

    let fixture = Fixture::new();
    let head = fixture.commit("interrupted.txt");
    fixture.push();
    let task = fixture.task_id();
    let (sender, publications) = mpsc::channel();
    let mut worker = Worker::new(
        fixture.store.clone(),
        Arc::new(move |result| sender.send(result).unwrap()),
    );
    let stopped = AtomicBool::new(false);
    let start = Instant::now();
    PANIC_AFTER_COMMIT.set(true);
    assert!(super::super::catch_turn_panic(|| {
        worker.turn_at(&stopped, start);
    }));
    let review = fixture.review();
    assert_eq!(review.snapshots.len(), 2);
    assert_eq!(
        review.snapshots.last().unwrap().directories[0]
            .head
            .as_deref(),
        Some(head.as_str())
    );
    let journal = CaptureJournal::acquire(task, &review.bindings)
        .expect("unwinding released the review capture lock");
    drop(journal);
    assert!(publications.try_recv().is_err());

    worker.recover_after_panic(start);
    // Retry the saved receipt before journal recovery can supply a new one.
    worker.retry_publications(&stopped, || start + Duration::from_secs(2));
    let receipt = publications
        .try_recv()
        .expect("the committed save is published");
    assert_eq!(receipt.task_id, task);
    assert_eq!(receipt.workspace_id, review.workspace_id);
    assert_eq!(fixture.review().snapshots.len(), 2);
}

#[test]
fn a_new_result_replaces_a_delayed_result_and_can_retry_on_the_next_turn() {
    let home = tempfile::tempdir().unwrap();
    let (sender, attempts) = mpsc::channel();
    let ready = Arc::new(AtomicBool::new(false));
    let can_publish = ready.clone();
    let mut worker = Worker::new_admitted(
        Store::new(home.path()).unwrap(),
        Arc::new(move |result| {
            sender.send(result.retry).unwrap();
            if result.retry {
                PublicationOutcome::SqlError
            } else if can_publish.load(Ordering::Acquire) {
                PublicationOutcome::Complete
            } else {
                PublicationOutcome::Retry
            }
        }),
        Arc::new(|_| None),
    );
    let start = Instant::now();
    let stopped = AtomicBool::new(false);
    let mut old = result("task");
    old.retry = true;
    worker.publish_reconciled(old, || start);
    worker.publish_reconciled(result("task"), || start + Duration::from_millis(10));
    assert_eq!(attempts.try_iter().collect::<Vec<_>>(), [true, false]);
    assert_eq!(worker.pending_publications.len(), 1);

    ready.store(true, Ordering::Release);
    worker.retry_publications(&stopped, || start + Duration::from_millis(100));
    assert!(!attempts.try_recv().unwrap());
    assert!(worker.pending_publications.is_empty());
    worker.retry_publications(&stopped, || start + Duration::from_secs(30));
    assert!(attempts.try_recv().is_err());
}

#[test]
fn a_user_retry_wakes_only_its_review_and_keeps_the_failure_backoff() {
    let home = tempfile::tempdir().unwrap();
    let (sender, attempts) = mpsc::channel();
    let mut worker = Worker::new_admitted(
        Store::new(home.path()).unwrap(),
        Arc::new(move |result| {
            sender.send(result.task_id.clone()).unwrap();
            PublicationOutcome::SqlError
        }),
        Arc::new(|_| None),
    );
    let stopped = AtomicBool::new(false);
    // Park both reviews beyond the live clock used by Worker::turn.
    let start = Instant::now() + Duration::from_secs(60);
    worker.publish_reconciled(result("one"), || start);
    worker.publish_reconciled(result("two"), || start);
    worker.retry_publications(&stopped, || start + Duration::from_secs(2));
    assert_eq!(
        attempts.try_iter().collect::<Vec<_>>(),
        ["one", "two", "one", "two"]
    );

    let (sender, mut receipts) = tokio::sync::mpsc::unbounded_channel();
    let retries = super::super::PublicationRetries::default();
    retries.attach(sender);
    retries.request(result("one"));
    retries.request(result("one"));
    let action_at = Instant::now();
    worker.turn(&stopped, &mut receipts);
    assert_eq!(
        attempts.try_iter().collect::<Vec<_>>(),
        ["one"],
        "only the review requested by the user gets an immediate attempt"
    );

    let second = worker
        .pending_publications
        .iter()
        .find(|entry| entry.result.task_id == "two")
        .unwrap()
        .backoff
        .as_ref()
        .unwrap();
    assert_eq!(second.failures, 2);
    assert_eq!(second.after, start + Duration::from_secs(6));
    let first = worker
        .pending_publications
        .iter()
        .find(|entry| entry.result.task_id == "one")
        .unwrap()
        .backoff
        .as_ref()
        .unwrap();
    assert_eq!(first.failures, 3);
    let due = first.after;
    assert!(due >= action_at + Duration::from_secs(8));
    worker.retry_publications(&stopped, || due - Duration::from_millis(1));
    assert!(attempts.try_recv().is_err());
    worker.retry_publications(&stopped, || due);
    assert_eq!(attempts.try_iter().collect::<Vec<_>>(), ["one"]);
}

#[test]
fn a_publication_hold_preserves_the_sql_failure_backoff() {
    let home = tempfile::tempdir().unwrap();
    let (sender, attempts) = mpsc::channel();
    let outcomes = std::sync::Mutex::new(
        [
            PublicationOutcome::SqlError,
            PublicationOutcome::Retry,
            PublicationOutcome::SqlError,
            PublicationOutcome::Complete,
        ]
        .into_iter(),
    );
    let mut worker = Worker::new_admitted(
        Store::new(home.path()).unwrap(),
        Arc::new(move |_| {
            sender.send(()).unwrap();
            outcomes.lock().unwrap().next().unwrap()
        }),
        Arc::new(|_| None),
    );
    let start = Instant::now();
    let stopped = AtomicBool::new(false);
    worker.publish_reconciled(result("held"), || start);
    attempts.try_recv().unwrap();
    let due = start + Duration::from_secs(2);
    worker.retry_publications(&stopped, || due);
    attempts.try_recv().unwrap();

    let released_at = due + Duration::from_millis(100);
    worker.retry_publications(&stopped, || released_at);
    attempts.try_recv().unwrap();
    let next = released_at + Duration::from_secs(4);
    worker.retry_publications(&stopped, || next - Duration::from_millis(1));
    assert!(
        attempts.try_recv().is_err(),
        "the next SQL failure must back off by four seconds after the hold"
    );
    worker.retry_publications(&stopped, || next);
    attempts.try_recv().unwrap();
    assert!(worker.pending_publications.is_empty());
}

#[test]
fn publication_retries_respect_the_turn_limit_and_stop_between_attempts() {
    let home = tempfile::tempdir().unwrap();
    let stopped = Arc::new(AtomicBool::new(false));
    let stop_after_attempt = stopped.clone();
    let (sender, attempts) = mpsc::channel();
    let mut worker = Worker::new_admitted(
        Store::new(home.path()).unwrap(),
        Arc::new(move |result| {
            sender.send(result.task_id.clone()).unwrap();
            if result.task_id == "stop" {
                stop_after_attempt.store(true, Ordering::Release);
            }
            PublicationOutcome::Complete
        }),
        Arc::new(|_| None),
    );
    let mut tasks: Vec<_> = (0..WORK_PER_TURN).map(|n| n.to_string()).collect();
    tasks.extend(["stop".into(), "next".into()]);
    worker.pending_publications.extend(
        tasks
            .iter()
            .map(|task| PendingPublication::fresh(result(task))),
    );

    let start = Instant::now();
    worker.retry_publications(&stopped, || start);
    assert_eq!(
        attempts.try_iter().collect::<Vec<_>>(),
        tasks[..WORK_PER_TURN]
    );
    worker.retry_publications(&stopped, || start);
    assert_eq!(attempts.try_iter().collect::<Vec<_>>(), ["stop"]);
    assert!(stopped.load(Ordering::Acquire));
    assert_eq!(worker.pending_publications[0].result.task_id, "next");
}

fn result(task: &str) -> SyncResult {
    SyncResult {
        project_path: "project".into(),
        task_id: task.into(),
        workspace_id: "workspace".into(),
        persisted: true,
        retry: false,
    }
}
