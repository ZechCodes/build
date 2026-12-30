//! An activity commit holds a narrow reservation while all periodic jobs are due.
use super::*;
use crate::app::runtime::restored_recovery::RestoredRecoveryPoll;
use crate::app::snapshot_projection::PeriodicMaintenance;
use crate::timing::LoggedAppLock;
use rusqlite::trace::{TraceEvent, TraceEventCodes};
use std::cell::RefCell;

thread_local! {
    static COMMIT_PAUSE: RefCell<Option<OffLockGate>> = const { RefCell::new(None) };
}

fn pause_activity_commit(event: TraceEvent<'_>) {
    if let TraceEvent::Stmt(statement, _) = event {
        if statement.sql() == "COMMIT" {
            if let Some(pause) = COMMIT_PAUSE.take() {
                pause.arrive();
            }
        }
    }
}

fn observe_attempt<'a>(
    threads: &'a std::thread::Scope<'a, '_>,
    run: impl FnOnce() + Send + 'a,
) -> mpsc::Receiver<()> {
    let (queued, observed) = mpsc::channel();
    threads.spawn(move || {
        install_test_lock_witness(queued);
        run();
    });
    observed
}

#[test]
fn background_jobs_leave_independent_requests_available_during_activity_commit() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    let handler = AppState::handler(Arc::clone(state));
    let store = state.store().unwrap();
    let clock = {
        let mut app = state.lock().unwrap();
        app.restored_recovery.provider_discovery_retry = true;
        app.frame_clock.clone()
    };

    let activity = fixture.activity(0, "commit held with four jobs due");
    let (gate, held) = OffLockGate::new();
    store.writer_for_test().trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(pause_activity_commit),
    );
    let weak = Arc::downgrade(state);
    let mut maintenance = PeriodicMaintenance::default();
    let mut recovery = RestoredRecoveryPoll::default();
    let (queued, replied) = std::thread::scope(|threads| {
        let save = threads.spawn(|| {
            COMMIT_PAUSE.set(Some(gate));
            activity();
        });
        held.wait_for_arrival();

        let attempts = [
            observe_attempt(threads, || {
                let _ = handler.cleanup_outputs();
            }),
            observe_attempt(threads, || {
                assert_eq!(recovery.run(state, &clock), Duration::from_millis(25));
            }),
            observe_attempt(threads, || {
                crate::app::tracker::review_delivery_step(&weak, &store, &clock)
                    .unwrap()
                    .unwrap();
            }),
            observe_attempt(threads, || {
                maintenance.run(state, |_| {});
            }),
        ];
        let queued = attempts.map(|attempt| attempt.recv_timeout(WATCHDOG));
        let (owner_reply, owner_done) = mpsc::channel();
        let (device_reply, device_done) = mpsc::channel();
        let agent_clock = &clock;
        threads.spawn(move || {
            let timer = agent_clock.frame("agent.read_test");
            let agent = crate::agent::derived_agent_id(B);
            let app = state.lock_agent(&timer, B, &agent);
            let _ = owner_reply.send(app.runs[B].agents.by_id(&agent).is_some());
        });
        threads.spawn(move || {
            let app = LoggedAppLock::lock_device_read(state, "device.read_test");
            let _ = device_reply.send(app.runs.len() == 2);
        });
        let budget = Duration::from_millis(100);
        let deadline = std::time::Instant::now() + budget;
        let receive = |channel: mpsc::Receiver<bool>| {
            channel.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
        };
        let replied = [receive(owner_done), receive(device_done)];
        held.release();
        save.join().unwrap();
        (queued, replied)
    });
    store
        .writer_for_test()
        .trace_v2(TraceEventCodes::empty(), None);
    assert_eq!(
        replied,
        [Ok(true), Ok(true)],
        "requests waited behind {queued:?}"
    );
    assert_eq!(queued, [Err(mpsc::RecvTimeoutError::Disconnected); 4]);

    // A skipped recovery did not clear its work before the device grant.
    assert!(
        state
            .lock()
            .unwrap()
            .restored_recovery
            .provider_discovery_retry
    );
    assert_eq!(recovery.run(state, &clock), Duration::from_secs(1));
    assert!(
        maintenance.run(state, |_| {}),
        "deferred maintenance must publish"
    );
    assert!(
        !state
            .lock()
            .unwrap()
            .restored_recovery
            .provider_discovery_retry
    );
    assert!(fixture
        .durable(A)
        .contains("commit held with four jobs due"));
}
