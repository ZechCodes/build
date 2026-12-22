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
    worker
        .pending_publications
        .extend(tasks.iter().map(|task| PendingPublication {
            result: result(task),
            sql_retry: None,
        }));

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
