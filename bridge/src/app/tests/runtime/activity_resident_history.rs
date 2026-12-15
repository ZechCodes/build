//! Activity admission cost against the conversation history resident in memory.
//!
//! A live bridge keeps every item appended since boot in memory, on top of the
//! boot tail. These measurements separate app-lock wait from hold and break the
//! hold into exclusive phases, so growth with resident history is attributable.
use super::*;
use crate::app::runtime::pumps::activity_probe::ActivityProbe;
use crate::app::AppMutex;
use crate::harness::{ActivityReport, AgentActivity};
use serde_json::json;

const OWNER: &str = "run-activity-resident";

struct Fixture {
    _directory: tempfile::TempDir,
    state: Arc<AppMutex>,
    pump: ActivityProbe,
    clock: Arc<crate::timing::FrameClock>,
}

impl Fixture {
    fn with_resident_items(items: usize) -> Self {
        let (directory, repo) = init_repo();
        let mut app = qa_state_before_admission(&repo, directory.path());
        let root = insert_run(&mut app, &repo, directory.path(), OWNER, RunState::Building);
        let agent = crate::agent::derived_agent_id(OWNER);
        let key = insert_agent_tab(
            &mut app,
            &root,
            OWNER,
            &agent,
            DictatedSession::reporting(AgentStatus::Working).named("resident-provider-session"),
        );
        let mut active = app.take_run(OWNER).unwrap();
        let thread = active.agents.sole_thread_mut();
        for index in 0..items {
            thread.push_drafted_event(
                crate::thread::ThreadEventDraft {
                    event: crate::thread::ThreadEventKind::ToolUse,
                    summary: Some(format!("resident tool call {index}: read a project file")),
                    session_id: None,
                    revision_id: None,
                    links: Vec::new(),
                    parent_sequence: None,
                },
                "2026-12-13T12:00:00Z",
            );
        }
        app.finish_run_mutation(OWNER.into(), active).unwrap();
        app.delivery_queue.clear_queued();
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let tab = app.session_registry.test_tab(&key).unwrap();
        let session = Arc::clone(&tab.session);
        let instance = tab.session_instance.clone().unwrap();
        let clock = crate::timing::FrameClock::reporting_to(Arc::new(|_| {}));
        app.frame_clock = Arc::clone(&clock);
        let state = Arc::new(AppMutex::new(app));
        let pump = ActivityProbe::new(&state, key, &session, instance);
        Self {
            _directory: directory,
            state,
            pump,
            clock,
        }
    }

    fn resident_items(&self) -> usize {
        let app = self.state.lock().unwrap();
        app.runs[OWNER].agents.sole_thread().items.len()
    }

    fn report(&self, index: usize) {
        assert!(self
            .pump
            .report(&ActivityReport::own_work(AgentActivity::Narration {
                summary: format!("measured narration {index}"),
            })));
    }
}

fn count(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .map(|value| value.parse().expect("positive count"))
        .unwrap_or(default)
}

#[test]
#[ignore = "diagnostic: agent.activity hold against resident conversation history"]
fn activity_hold_against_resident_history() {
    let reports = count("BUILD_ACTIVITY_BENCH_REPORTS", 32);
    for resident in [200, 2_000, 8_000] {
        let fixture = Fixture::with_resident_items(resident);
        fixture.report(0);
        let samples = fixture.clock.capture_phases();
        for index in 1..=reports {
            fixture.report(index);
        }
        let captured = samples.snapshot();
        println!(
            "TASK1551_ACTIVITY_RESIDENT {}",
            json!({"resident_items":fixture.resident_items(),"reports":reports,
                "phases_exclusive":true,"phases":captured["agent.activity"]})
        );
    }
}

/// Saving without copying the since-boot history keeps both halves of what
/// the commit used to produce: every resident item durable, and the committed
/// copy holding the same bounded tail it held before.
#[test]
fn an_activity_commit_keeps_history_durable_and_the_committed_copy_bounded() {
    let tail = crate::store::RESIDENT_CONVERSATION_TAIL;
    let fixture = Fixture::with_resident_items(tail + 60);
    fixture.report(1);

    let app = fixture.state.lock().unwrap();
    let live = app.runs[OWNER].agents.sole_thread().clone();
    let committed = app.committed_run_snapshot(OWNER).unwrap();
    let kept = &committed.agents[0].thread;
    assert_eq!(kept.items, live.items[live.items.len() - tail..]);
    assert_eq!(kept.total_item_count(), live.total_item_count());
    assert_eq!(kept.last_sequence(), live.last_sequence());

    let agent = &committed.agents[0].id;
    let stored = app
        .store
        .as_ref()
        .unwrap()
        .thread_page(agent, None, live.items.len() + 10)
        .unwrap();
    assert_eq!(stored, live.items);
}
