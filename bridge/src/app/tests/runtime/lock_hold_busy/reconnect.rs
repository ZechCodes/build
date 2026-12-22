//! Measure a client resuming beside the production status pumps. Use the HTTP
//! execution boundary with an already verified caller and in-memory sinks.
use super::*;
use crate::app::tests::session_control::{all_state, http_caller, HttpClient};
use crate::execution::ExecutionService;

const RUNNING: usize = 40;
const FRAME_LIMIT: Duration = Duration::from_secs(1);
pub(super) const RESUME_METHODS: [&str; 4] = [
    "session.hello",
    "changes.subscribe",
    "user.present",
    "sync.snapshot",
];

pub(super) fn resume_requests(task_id: &str) -> impl IntoIterator<Item = (&'static str, Value)> {
    RESUME_METHODS.into_iter().zip([
        json!({}),
        all_state("reconnected"),
        json!({}),
        json!({"scope":{"kind":"task","task_id":task_id},"limit":10}),
    ])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "release timing: client resume while 40 independent agents report status"]
async fn resume_during_40_busy_agents() {
    let (busy, ()) = Busy::with_seeded_tasks(RUNNING, "", HISTORY_ITEMS, |_, _, _| ());
    assert_eq!(busy.sessions.len(), RUNNING);
    let service = ExecutionService::new(AppState::handler(Arc::clone(&busy.state)));
    let mut client = HttpClient::open(&service);
    let start = Arc::new(tokio::sync::Barrier::new(RUNNING + 1));
    let observers = status_observers(&busy, &start);
    wait_for_fixture_idle(&busy).await;
    busy.samples.clear();
    start.wait().await;

    // Verify a real observation completed, and that client submissions overlap
    // the remaining work. A barrier alone can measure an idle bridge.
    tokio::time::timeout(REQUEST_PATIENCE, async {
        while busy.samples.snapshot()["agent.poll_status"]["frame.total"].is_null() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("the first status observation completed");
    client.session = service
        .sessions()
        .resume(http_caller(), client.session.id())
        .unwrap();
    for (method, params) in resume_requests(&busy.tasks[0]) {
        assert!(
            observers.iter().any(|task| !task.is_finished()),
            "all status pumps finished before {method}"
        );
        let requested = Instant::now();
        let answer = client.answer(method, params, FRAME_LIMIT).await;
        busy.samples
            .record_client_total(method, requested.elapsed());
        assert_eq!(answer["ok"], true, "{method}: {answer}");
        if method == "sync.snapshot" {
            assert_eq!(answer["result"]["status"], "ok", "{answer}");
        }
    }

    for task in observers {
        task.await.unwrap();
    }
    let measurements = wait_for_fixture_idle(&busy).await;
    println!("BUSY_RESUME agents={RUNNING} phases={measurements}");
    assert_eq!(
        measurements["agent.poll_status"]["frame.total"]["count"],
        RUNNING * STATUS_OBSERVATIONS_PER_AGENT
    );
    for method in RESUME_METHODS {
        let phases = &measurements[method];
        assert_eq!(phases["frame.lock_wait"]["count"], 1, "{method}: {phases}");
        assert_eq!(
            phases["frame.lock_wait"]["max_ms"], 0.0,
            "{method}: {phases}"
        );
        assert!(
            phases["client.total"]["max_ms"].as_f64().unwrap() <= FRAME_LIMIT.as_millis() as f64,
            "{method}: {phases}"
        );
    }
}
