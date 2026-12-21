//! Session preflight, user activity and the QA gate read published leaves,
//! so they answer while a legacy whole-device writer is queued (#158 S7).
use super::*;
use crate::app::scopes::legacy_waiter::with_device_waiter_behind_narrow;
use crate::timing::FrameClock;

struct Fixture {
    _home: tempfile::TempDir,
    state: Arc<AppMutex>,
    _handler: FrameHandler,
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(home.path(), "main", false, "unused").shared();
        let handler = AppState::handler(Arc::clone(&state));
        Self {
            _home: home,
            state,
            _handler: handler,
        }
    }

    fn last_activity(&self) -> Option<i64> {
        self.state.lock().unwrap().user_session().last_activity_ms
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_preflight_without_guarded_ids_admits_while_a_device_writer_waits() {
    let f = Fixture::new();
    let state = Arc::clone(&f.state);
    let admitted = with_device_waiter_behind_narrow(&f.state, move || {
        let timer = FrameClock::new().frame("term.input");
        session_mutation_preflight(&state, "term.input", &json!({"term_id": "term-1"}), &timer)
            .is_ok()
    });
    assert!(admitted);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn qa_gate_reads_no_state_while_a_device_writer_waits() {
    let f = Fixture::new();
    let state = Arc::clone(&f.state);
    let answered = with_device_waiter_behind_narrow(&f.state, move || {
        let timer = FrameClock::new().frame("stream.start");
        crate::execution::FrameReply::capture(|after_reply| {
            let outcome = session_scoped(
                &state,
                &SessionSender::detached("s-qa"),
                "stream.start",
                &json!({}),
                &timer,
                after_reply,
            );
            json!({ "handled": outcome.is_some() })
        })
        .into_payload()
    });
    assert_eq!(
        answered["handled"], false,
        "stream.start is unknown off QA: {answered}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn user_activity_is_noted_while_a_device_writer_waits() {
    let f = Fixture::new();
    let state = Arc::clone(&f.state);
    with_device_waiter_behind_narrow(&f.state, move || {
        let timer = FrameClock::new().frame("agent.start");
        noted_as_user_activity(&state, "agent.start", Ok::<_, ApiError>(json!({})), &timer)
            .unwrap();
    });
    assert!(f.last_activity().is_some(), "the activity was noted");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn terminal_activity_is_noted_while_a_device_writer_waits() {
    let f = Fixture::new();
    let state = Arc::clone(&f.state);
    with_device_waiter_behind_narrow(&f.state, move || {
        let timer = FrameClock::new().frame("term.create");
        noted_as_user_activity(&state, "term.create", Ok::<_, ApiError>(json!({})), &timer)
            .unwrap();
    });
    assert!(f.last_activity().is_some(), "the activity was noted");
}
