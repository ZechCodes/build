//! Acceptance tests exercise the running service without ChangeBus subscribers.
use super::reconcile::tests::Fixture;
use super::*;
use crate::reviews::records::Review;
use tokio::sync::mpsc;

// Allow the 30-second recovery poll as well as scheduling and Git work.
const WATCHDOG: Duration = Duration::from_secs(45);

struct Running {
    alive: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    handle: Option<ReviewSyncHandle>,
    invalidations: mpsc::UnboundedReceiver<SyncResult>,
}
impl Running {
    fn start(fixture: &Fixture) -> Self {
        let alive = Arc::new(AtomicBool::new(true));
        let living = alive.clone();
        let paused = Arc::new(AtomicBool::new(false));
        let admission_paused = paused.clone();
        let (sender, invalidations) = mpsc::unbounded_channel();
        let handle = spawn_admitted(
            fixture.store.clone(),
            Arc::new(move || living.load(Ordering::Acquire)),
            Arc::new(move |result| {
                let _ = sender.send(result.clone());
                PublicationOutcome::Complete
            }),
            Arc::new(move |_| {
                (!admission_paused.load(Ordering::Acquire)).then(|| Box::new(()) as Box<dyn Send>)
            }),
            mpsc::unbounded_channel().1,
        );
        Self {
            alive,
            paused,
            handle: Some(handle),
            invalidations,
        }
    }
    async fn invalidated(&mut self, task: &str) {
        let result = tokio::time::timeout(WATCHDOG, self.invalidations.recv())
            .await
            .expect("service reconciles without connected clients")
            .expect("service keeps its invalidation sender alive");
        assert_eq!(result.task_id, task);
        assert!(result.persisted);
    }
    async fn published(&mut self, fixture: &Fixture, expected_head: &str) -> Review {
        tokio::time::timeout(WATCHDOG, async {
            loop {
                let result = self
                    .invalidations
                    .recv()
                    .await
                    .expect("service keeps its invalidation sender alive");
                assert_eq!(result.task_id, fixture.task_id());
                assert!(result.persisted);
                let saved = review(fixture).await;
                // Metadata-only invalidations may precede publication of the push.
                if saved.snapshots.last().unwrap().directories[0]
                    .head
                    .as_deref()
                    == Some(expected_head)
                {
                    return saved;
                }
            }
        })
        .await
        .expect("service publishes the expected head without connected clients")
    }
    async fn stop(&mut self) {
        self.alive.store(false, Ordering::Release);
        self.drop_handle().await;
    }
    async fn drop_handle(&mut self) {
        let Some(handle) = self.handle.take() else {
            return;
        };
        stop_and_check(handle).await;
    }
}

async fn stop_and_check(mut handle: ReviewSyncHandle) {
    let turns = handle.completed_turn.clone();
    let worker = handle.worker_task.take().expect("worker task is available");
    drop(handle);
    tokio::time::timeout(WATCHDOG, worker)
        .await
        .expect("review sync worker stops after its handle is dropped")
        .expect("review sync worker panicked");
    assert!(!*turns.borrow(), "review sync worker panicked");
}
impl Drop for Running {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        self.handle.take();
    }
}
async fn fixture() -> Fixture {
    tokio::task::spawn_blocking(Fixture::new).await.unwrap()
}
async fn review(fixture: &Fixture) -> Review {
    let store = fixture.store.clone();
    let task = fixture.task_id().to_string();
    tokio::task::spawn_blocking(move || store.load_review(&task).unwrap().unwrap())
        .await
        .unwrap()
}
async fn push(fixture: Fixture, names: &'static [&'static str]) -> (Fixture, String) {
    tokio::task::spawn_blocking(move || {
        let mut head = String::new();
        for name in names {
            head = fixture.commit(name);
            fixture.push();
        }
        (fixture, head)
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn startup_recovers_a_push_that_happened_before_service_registration() {
    let fixture = fixture().await;
    let (fixture, head) = push(fixture, &["before-startup.txt"]).await;
    let mut running = Running::start(&fixture);
    let saved = running.published(&fixture, &head).await;
    assert_eq!(saved.snapshots.len(), 2);
    assert_eq!(
        saved.snapshots[1].directories[0].head.as_deref(),
        Some(head.as_str())
    );
    running.stop().await;
}

#[tokio::test]
async fn terminal_pushes_publish_while_alive_and_a_burst_collapses_to_the_latest_head() {
    let fixture = fixture().await;
    let mut running = Running::start(&fixture);
    // The startup invalidation is also a barrier: metadata watchers are installed.
    running.invalidated(fixture.task_id()).await;
    let (fixture, head) = push(fixture, &["terminal-push.txt"]).await;
    let saved = running.published(&fixture, &head).await;
    assert_eq!(saved.snapshots.len(), 2);
    assert_eq!(
        saved.snapshots[1].directories[0].head.as_deref(),
        Some(head.as_str())
    );

    // Keep admissions queued until both pushes land. Let any turn already
    // in flight finish before the first push changes the receiver.
    running.paused.store(true, Ordering::Release);
    tokio::time::timeout(
        WATCHDOG,
        running.handle.as_mut().unwrap().wait_for_completed_turn(),
    )
    .await
    .expect("review sync completes a turn with admission paused");
    let (fixture, latest) = push(fixture, &["burst-first.txt", "burst-latest.txt"]).await;
    running.paused.store(false, Ordering::Release);
    let saved = running.published(&fixture, &latest).await;
    assert_eq!(
        saved.snapshots.len(),
        3,
        "burst creates a single new snapshot"
    );
    assert_eq!(
        saved.snapshots[2].directories[0].head.as_deref(),
        Some(latest.as_str())
    );
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(review(&fixture).await.snapshots.len(), 3);
    running.stop().await;
}

#[tokio::test]
async fn dropping_service_handle_stops_future_push_admission() {
    let fixture = fixture().await;
    let mut running = Running::start(&fixture);
    running.invalidated(fixture.task_id()).await;
    // Keep the liveness condition true: this tests handle cancellation itself.
    running.drop_handle().await;
    let (fixture, _) = push(fixture, &["after-stop.txt"]).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(review(&fixture).await.snapshots.len(), 1);
    assert!(running.invalidations.try_recv().is_err());
    running.stop().await;
}

#[tokio::test]
async fn a_panicking_publication_keeps_its_receipt_and_the_worker() {
    let fixture = fixture().await;
    let (requested, requests) = mpsc::unbounded_channel();
    let (published, mut published_rx) = mpsc::unbounded_channel();
    let first_attempt = AtomicBool::new(true);
    let _handle = spawn_admitted(
        fixture.store.clone(),
        Arc::new(|| true),
        Arc::new(move |result| {
            let first = first_attempt.swap(false, Ordering::AcqRel);
            assert!(!first, "injected publication panic");
            published.send(result.task_id.clone()).unwrap();
            PublicationOutcome::Complete
        }),
        Arc::new(|_| None),
        requests,
    );
    requested.send(receipt(&fixture)).unwrap();

    let task = tokio::time::timeout(WATCHDOG, published_rx.recv())
        .await
        .expect("the publication retry runs")
        .expect("a panic does not stop the review sync worker");
    assert_eq!(task, fixture.task_id());
}

#[tokio::test]
#[should_panic(expected = "review sync worker panicked")]
async fn service_teardown_reports_a_panic_in_its_final_turn() {
    use std::future::{poll_fn, Future};
    use std::task::Poll;

    let fixture = fixture().await;
    let (requested, requests) = mpsc::unbounded_channel();
    let (entered, mut entered_rx) = mpsc::unbounded_channel();
    let (released, release) = std::sync::mpsc::channel();
    let release = std::sync::Mutex::new(release);
    let handle = spawn_admitted(
        fixture.store.clone(),
        Arc::new(|| true),
        Arc::new(move |_| {
            entered.send(()).unwrap();
            release.lock().unwrap().recv_timeout(WATCHDOG).unwrap();
            panic!("injected final turn panic");
        }),
        Arc::new(|_| None),
        requests,
    );
    requested.send(receipt(&fixture)).unwrap();
    tokio::time::timeout(WATCHDOG, entered_rx.recv())
        .await
        .expect("the last turn started")
        .unwrap();

    let mut stopping = Box::pin(stop_and_check(handle));
    poll_fn(|cx| {
        assert!(stopping.as_mut().poll(cx).is_pending());
        Poll::Ready(())
    })
    .await;
    released.send(()).unwrap();
    stopping.await;
}

fn receipt(fixture: &Fixture) -> SyncResult {
    SyncResult {
        project_path: String::new(),
        task_id: fixture.task_id().into(),
        workspace_id: String::new(),
        persisted: true,
        retry: false,
    }
}

#[tokio::test(start_paused = true)]
async fn a_panic_after_settling_the_task_delays_the_whole_turn() {
    struct PanickingLease;
    impl Drop for PanickingLease {
        fn drop(&mut self) {
            panic!("injected panic after the admitted task settled");
        }
    }

    let fixture = fixture().await;
    let (requested, requests) = mpsc::unbounded_channel();
    let (published, mut published_rx) = mpsc::unbounded_channel();
    let mut handle = spawn_admitted(
        fixture.store.clone(),
        Arc::new(|| true),
        Arc::new(move |result| {
            if result.workspace_id.is_empty() {
                published.send(()).unwrap();
            }
            PublicationOutcome::Complete
        }),
        Arc::new(|_| Some(Box::new(PanickingLease))),
        requests,
    );
    tokio::time::timeout(WATCHDOG, handle.completed_turn.changed())
        .await
        .expect("the first turn completes")
        .unwrap();
    assert!(
        *handle.completed_turn.borrow(),
        "the settled lease panicked"
    );

    requested.send(receipt(&fixture)).unwrap();
    tokio::time::sleep(Duration::from_millis(1900)).await;
    assert!(
        published_rx.try_recv().is_err(),
        "the worker backs off for two seconds"
    );

    tokio::time::timeout(Duration::from_millis(300), published_rx.recv())
        .await
        .expect("publication resumes after the whole-turn delay")
        .unwrap();
}
