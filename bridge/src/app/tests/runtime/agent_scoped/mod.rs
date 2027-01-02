//! Interleaving tests for scoped agent operations.
mod background_admission;
mod choose;
mod deferred_settlement;
mod lineage;
#[cfg(unix)]
mod mcp_drain;
mod physical;
mod reset;
mod seen;
mod sent;
mod tracker_settlement;
use super::*;
use crate::app::runtime::pumps::activity_probe::ActivityProbe;
use crate::app::runtime::pumps::status_publication_probe::StatusPublicationProbe;

use crate::app::transactions::save_probe;
use crate::app::AppMutex;
use crate::harness::{ActivityReport, AgentActivity, SessionStatusSnapshot};
use crate::timing::install_test_lock_witness;
use std::sync::mpsc;
use std::time::Duration;

const A: &str = "run-save-a";
const B: &str = "run-save-b";
const WATCHDOG: Duration = Duration::from_secs(10);

fn report_done(
    state: &Arc<AppMutex>,
    generation: &crate::app::mcp::McpConversationGeneration,
    summary: &str,
) -> Option<Value> {
    use crate::app::mcp::{handle_coding_mcp_frame, ControlPlane, Turn as ControlTurn};
    use crate::mcp::{DoneReport, DoneStatus};

    let (clock, plane) = {
        let app = state.lock().unwrap();
        (app.frame_clock.clone(), ControlPlane::new(&app))
    };
    let timer = clock.frame("mcp.done");
    let frame = json!({"report": DoneReport::new(DoneStatus::Completed, summary)});
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let mut turn = ControlTurn::take(&plane, &timer).await;
            handle_coding_mcp_frame(state, &frame, generation, &timer, &mut turn).await
        })
}

struct Fixture {
    _dir: tempfile::TempDir,
    state: Arc<AppMutex>,
    keys: [TabKey; 2],
}

impl Fixture {
    fn new() -> Self {
        let (dir, repo) = init_repo();
        let mut app = qa_state_before_admission(&repo, dir.path());
        let keys = [A, B].map(|owner| {
            let root = insert_run(&mut app, &repo, dir.path(), owner, RunState::Building);
            let agent = crate::agent::derived_agent_id(owner);
            insert_agent_tab(
                &mut app,
                &root,
                owner,
                &agent,
                DictatedSession::reporting(AgentStatus::Working).named(owner),
            )
        });
        app.delivery_queue.clear_queued();
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        Self {
            _dir: dir,
            state: Arc::new(AppMutex::new(app)),
            keys,
        }
    }

    fn activity(&self, index: usize, summary: &'static str) -> impl FnOnce() + Send + 'static {
        let key = self.keys[index].clone();
        let app = self.state.lock().unwrap();
        let tab = app.session_registry.test_tab(&key).unwrap();
        let session = Arc::clone(&tab.session);
        let instance = tab.session_instance.clone().unwrap();
        drop(app);
        let pump = ActivityProbe::new(&self.state, key, &session, instance);
        move || {
            assert!(
                pump.report(&ActivityReport::own_work(AgentActivity::Narration {
                    summary: summary.into(),
                }))
            )
        }
    }

    fn status(&self) -> impl FnOnce() + Send + 'static {
        let key = self.keys[0].clone();
        let app = self.state.lock().unwrap();
        let tab = app.session_registry.test_tab(&key).unwrap();
        let session = Arc::clone(&tab.session);
        let instance = tab.session_instance.clone().unwrap();
        drop(app);
        let mut pump = StatusPublicationProbe::new(&self.state, key, &session, instance);
        move || assert!(pump.observe(&SessionStatusSnapshot::new(AgentStatus::Working)))
    }

    fn durable(&self, owner: &str) -> String {
        let app = self.state.lock().unwrap();
        let run = app
            .store
            .as_ref()
            .unwrap()
            .load_all_runs()
            .unwrap()
            .into_iter()
            .find(|run| run.id == owner)
            .unwrap();
        serde_json::to_string(&run.agents).unwrap()
    }
}

// A contended admission sends a signal. An independent operation must finish
// before the pause is lifted, dropping its thread-local sender on thread exit.
fn during_save(
    first: impl FnOnce() + Send + 'static,
    second: impl FnOnce() + Send + 'static,
    inspect: impl FnOnce(),
) -> bool {
    let (entered, paused) = mpsc::channel();
    let (resume, go) = mpsc::channel();
    let writer = std::thread::spawn(move || {
        save_probe::on_next_save(move || {
            entered.send(()).unwrap();
            go.recv_timeout(WATCHDOG).unwrap();
        });
        first();
    });
    paused
        .recv_timeout(WATCHDOG)
        .expect("first writer did not reach SQL");
    let (signal, observed) = mpsc::channel();
    let other = std::thread::spawn(move || {
        install_test_lock_witness(signal);
        second();
    });
    let result = observed.recv_timeout(WATCHDOG);
    if result == Err(mpsc::RecvTimeoutError::Disconnected) {
        inspect();
    }
    resume.send(()).unwrap();
    writer.join().unwrap();
    other.join().unwrap();
    assert_ne!(result, Err(mpsc::RecvTimeoutError::Timeout));
    result.is_ok()
}

#[test]
fn unrelated_activity_publishes_during_save_and_survives_later_install() {
    let fixture = Fixture::new();
    let view = fixture.state.lock().unwrap().read_view.clone();
    let history = |owner: &str| {
        let snapshot = view.load();
        let agent = crate::agent::derived_agent_id(owner);
        serde_json::to_string(&snapshot.history(&agent).unwrap().render(&json!({}))).unwrap()
    };
    let before = history(A);
    let samples = fixture.state.lock().unwrap().frame_clock.capture_phases();
    let first = fixture.activity(0, "first narration");
    let second = fixture.activity(1, "second narration");
    let blocked = during_save(first, second, || {
        assert!(history(B).contains("second narration"));
        assert_eq!(history(A), before);
    });
    // A witness distinguishes actual contention from bookkeeping, whose
    // duration is included in each frame's scope wait even on a free key.
    let waits = &samples.snapshot()["agent.activity"]["frame.scope_wait"];
    assert_eq!(waits["count"], 2, "{waits}");
    assert!(
        !blocked,
        "independent activity queued during persistence: {waits}"
    );
    eprintln!("two independent activity frames, zero waits on another owner, scope_wait={waits}");
    for (owner, summary) in [(A, "first narration"), (B, "second narration")] {
        assert!(fixture.durable(owner).contains(summary));
        assert!(history(owner).contains(summary));
    }
}

#[test]
fn same_record_activity_waits_and_preserves_both_edits() {
    let fixture = Fixture::new();
    assert!(during_save(
        fixture.activity(0, "first narration"),
        fixture.activity(0, "second narration"),
        || {}
    ));
    let record = fixture.durable(A);
    assert!(record.contains("first narration") && record.contains("second narration"));
}

#[test]
fn tracker_notice_waits_for_status_save_then_reads_committed_roster() {
    let fixture = Fixture::new();
    let state = Arc::clone(&fixture.state);
    let agent = crate::agent::derived_agent_id(A);
    let timer = crate::timing::FrameClock::new().frame("tracker.notice");
    assert!(during_save(
        fixture.status(),
        move || {
            let app = state.lock_agent(&timer, A, &agent);
            assert!(app.runs[A]
                .agents
                .by_id(&agent)
                .unwrap()
                .working_since
                .is_some());
            assert!(app
                .committed_run_snapshot(A)
                .unwrap()
                .agents
                .iter()
                .any(|a| a.id == agent && a.working_since.is_some()));
        },
        || {}
    ));
}

#[test]
fn frame_posts_hold_only_their_record_during_persistence() {
    for owner in [B, A] {
        let fixture = Fixture::new();
        let handler = AppState::handler(Arc::clone(&fixture.state));
        let post = |owner: &'static str, body: &'static str| {
            let handler = handler.clone();
            move || {
                let reply = handler.call(
                    SessionSender::detached(body),
                    req(
                        "thread.post",
                        json!({"entity_id":owner,"operation_id":body,"body":body}),
                    ),
                );
                assert_eq!(reply["ok"], true, "{reply}");
            }
        };
        let blocked = during_save(post(A, "first-post"), post(owner, "second-post"), || {});
        assert_eq!(blocked, owner == A);
        assert!(fixture.durable(A).contains("first-post"));
        assert!(fixture.durable(owner).contains("second-post"));
    }
}

#[test]
fn activity_projects_existing_stat_before_invalidating_the_cache() {
    let fixture = Fixture::new();
    fixture.activity(0, "warm identity")();
    let stat = json!({"additions":42,"deletions":1});
    let activity = fixture.activity(0, "with cached stat");
    fixture
        .state
        .lock()
        .unwrap()
        .store_run_stat(A.into(), stat.clone(), std::time::Instant::now());
    activity();
    let app = fixture.state.lock().unwrap();
    let snapshot = app.read_view.load();
    let board = snapshot.get("board.list", "").unwrap();
    let run = board["runs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["run_id"] == A)
        .unwrap();
    assert_eq!(run["stat"], stat);
    assert!(app.board.diff().run_stat(A).is_none());
}

fn scoped_post(state: &AppMutex, id: &str) -> Result<Value, crate::api::ApiError> {
    let params = json!({"entity_id":A,"body":"parked reply","operation_id":id});
    let timer = FrameClock::new().frame("thread.post");
    let app = state
        .dispatch_lock(&timer, "thread.post", &params, None)
        .unwrap();
    let route = crate::app::runtime::agents::scoped::route("thread.post").unwrap();
    route(
        state,
        &timer,
        app,
        "thread.post",
        &params,
        &SessionSender::detached("post"),
    )
    .0
}

#[test]
fn second_parked_post_save_unlocks_and_retains_the_accepted_prefix_on_failure() {
    let fixture = Fixture::new();
    let state = Arc::clone(&fixture.state);
    let store = {
        let mut app = state.lock().unwrap();
        app.runs.get_mut(A).unwrap().run.state = RunState::Blocked;
        app.require_store().unwrap().clone()
    };
    save_probe::on_next_save(move || {
        save_probe::on_next_save(move || {
            std::thread::spawn(move || {
                let app = state
                    .try_project_read("proj-1")
                    .expect("resume save must unlock");
                assert_eq!(app.runs[A].run.state, RunState::Blocked);
                assert!(app.delivery_queue.is_idle());
            })
            .join()
            .unwrap();
            store.fail_next_write();
        })
    });
    let answer = scoped_post(&fixture.state, "operation-accepted-prefix").unwrap();
    assert!(answer["operation_error"]
        .as_str()
        .unwrap()
        .contains("injected store failure"));
    let app = fixture.state.lock().unwrap();
    assert_eq!(app.runs[A].run.state, RunState::Blocked);
    assert_eq!(app.delivery_queue.queued_len(), 1);
    assert!(app
        .operation_receipt("operation-accepted-prefix")
        .unwrap()
        .is_some());
}

#[test]
fn retry_lookup_releases_the_mutex_even_while_the_sql_writer_is_occupied() {
    let fixture = Fixture::new();
    let state = Arc::clone(&fixture.state);
    let store = state.lock().unwrap().require_store().unwrap().clone();
    let occupied = store.writer_for_test();
    // The receipt can use a reader even while the writer is busy. Park it
    // at the lookup so it cannot reacquire the app lock before our probe.
    let (gate, lookup) = OffLockGate::new();
    let post = std::thread::spawn(move || {
        save_probe::on_lookup(move || gate.arrive());
        scoped_post(&state, "operation-writer-busy").unwrap()
    });
    lookup.wait_for_arrival();
    let available = fixture.state.try_project_read("proj-1").is_ok();
    lookup.release();
    drop(occupied);
    post.join().unwrap();
    assert!(available, "receipt read queued for SQL under the app lock");
}

#[test]
fn pending_registry_reconciliation_keeps_the_post_on_device() {
    let fixture = Fixture::new();
    let state = Arc::clone(&fixture.state);
    let handler = AppState::handler(Arc::clone(&state));
    let store = {
        let app = state.lock().unwrap();
        app.mark_device_lifecycle_dirty().unwrap();
        app.require_store().unwrap().clone()
    };
    let generation = || store.writer().device_registry_generation().unwrap();
    assert!(generation().is_some());
    for (owner, id, expect_sibling) in [
        (A, "operation-registry", false),
        (B, "operation-clean", true),
    ] {
        let (signal, seen) = mpsc::channel();
        let peer = Arc::clone(&state);
        save_probe::on_next_save(move || {
            let free = std::thread::spawn(move || peer.try_project_read("proj-1").is_ok())
                .join()
                .unwrap();
            signal.send(free).unwrap();
        });
        let answer = handler.call(
            SessionSender::detached("registry"),
            req(
                "thread.post",
                json!({"entity_id":owner,"body":"registry","operation_id":id}),
            ),
        );
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(seen.recv_timeout(WATCHDOG).unwrap(), expect_sibling, "{id}");
        assert!(generation().is_none());
        assert!(!state.lock().unwrap().device_lifecycle_dirty.get());
    }
}

#[test]
fn reserved_post_refuses_a_missing_agent_key_before_sql() {
    use crate::app::scopes::{ScopeLevel, ScopeSet};
    let fixture = Fixture::new();
    let state = &*fixture.state;
    let agent = crate::agent::derived_agent_id(A);
    let owner = state
        .lock()
        .unwrap()
        .resolve_scope_owner(None, Some(&agent))
        .unwrap();
    let missing_agent = ScopeSet::builder()
        .exclusive(&owner, ScopeLevel::Record)
        .exclusive(&owner, ScopeLevel::Conversation)
        .build();
    let timer = FrameClock::new().frame("thread.post");
    let grant = state
        .scopes()
        .reserve(timer.family(), missing_agent, None)
        .unwrap();
    let app = timer.lock_reserved(state, grant);
    let route = crate::app::runtime::agents::scoped::route("thread.post").unwrap();
    let id = "operation-without-agent";
    let (answer, _) = route(
        state,
        &timer,
        app,
        "thread.post",
        &json!({"entity_id": A,"agent_id":agent,"body":"incomplete","operation_id":id}),
        &SessionSender::detached("incomplete"),
    );
    assert!(answer.is_err(), "{answer:?}");
    let app = state.lock().unwrap();
    assert!(app.operation_receipt(id).unwrap().is_none());
    assert!(app.delivery_queue.is_idle());
}

fn expect_unlocked_lookup(state: &Arc<AppMutex>) -> mpsc::Receiver<bool> {
    let (signal, seen) = mpsc::channel();
    let other = Arc::clone(state);
    save_probe::on_lookup(move || {
        let free = std::thread::spawn(move || other.try_project_read("proj-1").is_ok())
            .join()
            .unwrap();
        signal.send(free).unwrap();
    });
    seen
}

#[test]
fn delivery_operation_claim_unlocks_for_sql() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    scoped_post(state, "operation-claim").unwrap();
    let seen = expect_unlocked_lookup(state);
    crate::app::DeliveryRunner::drain(state, &FrameClock::new().frame("agent.deliver"));
    assert!(
        seen.recv_timeout(WATCHDOG).unwrap(),
        "claimed with the mutex held"
    );
}

#[test]
fn consumed_operation_read_unlocks_for_sql() {
    let fixture = Fixture::new();
    let state = &fixture.state;
    let agent = crate::agent::derived_agent_id(A);
    let id = "operation-consumed";
    scoped_post(state, id).unwrap();
    let timer = FrameClock::new().frame("agent.deliver");
    let mut writer = crate::app::transactions::AgentWrite::reserved(
        state,
        &timer,
        state.lock_agent(&timer, A, &agent),
    );
    let seen = expect_unlocked_lookup(state);
    writer.record_consumed_failure_operation(A, &agent, id);
    assert!(
        seen.recv_timeout(WATCHDOG).unwrap(),
        "read with the mutex held"
    );
}
