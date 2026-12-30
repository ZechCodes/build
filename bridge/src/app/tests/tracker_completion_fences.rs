//! A completed turn cannot revive assignment authority retired by a task edit.

use super::project_agent::workspace;
use super::tracker::{filed, tracked};
use super::*;
use crate::tracker::Actor;

struct DispatchedTask {
    _root: tempfile::TempDir,
    _home: tempfile::TempDir,
    app: AppState,
    project_id: String,
    task_id: String,
    entity_id: String,
    agent_id: String,
}

impl DispatchedTask {
    fn new() -> Self {
        Self::prepared(false).0
    }

    fn prepared(with_finished_prerequisite: bool) -> (Self, Option<String>) {
        let root = tempfile::tempdir().unwrap();
        let (home, mut app, project_id) = tracked(root.path());
        let ws = workspace(&mut app, &project_id, "completion-fence");
        let task_id = filed(&mut app, &project_id, "started task")["id"]
            .as_str()
            .unwrap()
            .to_string();
        let prerequisite = with_finished_prerequisite
            .then(|| Self::finished_prerequisite(&mut app, &project_id, &task_id));
        let assigned = app.handle(req(
            "tasks.assign",
            json!({"task_id":task_id,"assignee":{"kind":"new_agent","workspace_id":ws}}),
        ));
        assert_eq!(assigned["ok"], true, "{assigned}");
        let dispatch = &assigned["result"]["dispatch"];
        let dispatched = Self {
            _root: root,
            _home: home,
            app,
            project_id,
            task_id,
            entity_id: dispatch["entity_id"].as_str().unwrap().to_string(),
            agent_id: dispatch["agent_id"].as_str().unwrap().to_string(),
        };
        (dispatched, prerequisite)
    }

    fn finished_prerequisite(app: &mut AppState, project_id: &str, task_id: &str) -> String {
        let prerequisite = filed(app, project_id, "finished prerequisite")["id"]
            .as_str()
            .unwrap()
            .to_string();
        let closed = app.handle(req("tasks.close", json!({"task_id":prerequisite})));
        assert_eq!(closed["ok"], true, "{closed}");
        let project = app.tracker_project_path(project_id).unwrap();
        app.tracker_store()
            .unwrap()
            .edit_waiting_on(
                &project,
                task_id,
                std::slice::from_ref(&prerequisite),
                &[],
                &Actor::User,
                &crate::store::now_rfc3339(),
            )
            .unwrap();
        prerequisite
    }

    fn call(&mut self, method: &str, mut params: Value) {
        params["task_id"] = json!(self.task_id);
        let answered = self.app.handle(req(method, params));
        assert_eq!(answered["ok"], true, "{answered}");
    }

    fn assert_complete_leaves_task(&mut self, status: &str) {
        let before = self
            .app
            .handle(req("tasks.get", json!({"task_id":self.task_id})));
        self.app
            .move_held_task_on_complete(&self.entity_id, &self.agent_id);
        let after = self
            .app
            .handle(req("tasks.get", json!({"task_id":self.task_id})));
        assert_eq!(after["result"]["task"]["status"], status, "{after}");
        assert_eq!(after["result"]["timeline"], before["result"]["timeline"]);
        assert!(!self.app.dispatched_task.contains_key(&self.agent_id));
    }

    fn add_blocker(&mut self) -> String {
        let blocker = filed(&mut self.app, &self.project_id, "new prerequisite")["id"]
            .as_str()
            .unwrap()
            .to_string();
        let project = self.app.tracker_project_path(&self.project_id).unwrap();
        self.app
            .tracker_store()
            .unwrap()
            .edit_waiting_on(
                &project,
                &self.task_id,
                &[blocker],
                &[],
                &Actor::User,
                &crate::store::now_rfc3339(),
            )
            .unwrap();
        project
    }

    fn consume_turn(&mut self) {
        let mut pending = self.app.take_pending_turns();
        let mut consumed = false;
        while let Some((turn, mark)) = pending.next_turn() {
            if turn.agent_id == self.agent_id {
                assert!(turn.operation_id.is_some(), "the assignment has a receipt");
                self.app.consume_task_completion_operation(
                    &turn.owner,
                    &turn.agent_id,
                    turn.operation_id.as_deref().unwrap(),
                );
                consumed = true;
            }
            mark.settle(&mut self.app);
        }
        assert!(consumed, "the dispatched turn was consumed");
    }

    fn queue_consumed_promotion(&mut self) {
        self.consume_turn();
        self.app.record_agent_working_since(
            &self.entity_id,
            &self.agent_id,
            Some("old turn".into()),
        );
        self.call(
            "tasks.assign",
            json!({"assignee":{"kind":"agent","agent_id":self.agent_id}}),
        );
        self.consume_turn();
        // Seen while the old interval is still Working belongs to the queued turn.
        self.assert_complete_leaves_task("in_progress");
        self.app
            .record_agent_working_since(&self.entity_id, &self.agent_id, None);
    }

    fn operation_id(&self) -> String {
        self.app
            .tracker_store()
            .unwrap()
            .current_delivery_intent(&self.task_id)
            .unwrap()
            .unwrap()
            .operation_id
    }

    fn assert_finish_reviews_task(&mut self) {
        self.app
            .move_held_task_on_complete(&self.entity_id, &self.agent_id);
        let after = self
            .app
            .handle(req("tasks.get", json!({"task_id":self.task_id})));
        assert_eq!(after["result"]["task"]["status"], "in_review", "{after}");
    }

    fn abandon_owner(&mut self) {
        let abandoned = self
            .app
            .handle(req("run.abandon", json!({"run_id":self.entity_id})));
        assert_eq!(abandoned["ok"], true, "{abandoned}");
        let owner = self.app.runs.get(&self.entity_id).unwrap();
        assert!(owner.run.state.is_terminal());
        assert!(owner.agents.by_id(&self.agent_id).is_some());
    }

    fn reset_target(&mut self) -> String {
        let address = self
            .app
            .resolve_conversation_address(&self.entity_id, Some(&self.agent_id))
            .unwrap();
        let old_thread = self.app.conversation_at(&address).unwrap().id.clone();
        let reset = self.app.handle(req(
            "conversation.reset",
            json!({
                "project_id":self.project_id,"entity_id":self.entity_id,"agent_id":self.agent_id,
                "conversation_id":address.conversation_id,"expected_thread_id":old_thread,
            }),
        ));
        assert_eq!(reset["ok"], true, "{reset}");
        let current = self
            .app
            .resolve_conversation_address(&self.entity_id, Some(&self.agent_id))
            .unwrap();
        assert_eq!(current.conversation_id, address.conversation_id);
        let new_thread = self.app.conversation_at(&current).unwrap().id.clone();
        assert_ne!(new_thread, old_thread);
        assert!(!self
            .app
            .task_completion_authority
            .contains_key(&self.agent_id));
        assert!(!self
            .app
            .pending_task_completion_authority
            .contains_key(&self.agent_id));
        new_thread
    }

    fn assign_another_task(&mut self, title: &str) -> String {
        let id = filed(&mut self.app, &self.project_id, title)["id"]
            .as_str()
            .unwrap()
            .to_string();
        let assigned = self.app.handle(req(
            "tasks.assign",
            json!({
                "task_id":id,"assignee":{"kind":"agent","agent_id":self.agent_id},
            }),
        ));
        assert_eq!(assigned["ok"], true, "{assigned}");
        id
    }
}

#[test]
fn completion_fence_rejects_pre_reset_receipt_reconstruction() {
    let mut task = DispatchedTask::new();
    // Keep the second assignment admitted but unsettled, as at a recovery
    // boundary. The receipt can survive independently of the resident marker.
    task.app
        .stop_task_delivery_after_for_test(crate::app::tracker::DeferredDeliveryBoundary::Posted);
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    let operation = task.operation_id();
    let receipt = task
        .app
        .tracker_store()
        .unwrap()
        .operation(&operation)
        .unwrap()
        .unwrap();
    let new_thread = task.reset_target();
    assert!(task.app.operation_receipt(&operation).unwrap().is_none());
    let agents = task
        .app
        .entity_agents(&task.entity_id)
        .unwrap()
        .iter()
        .cloned()
        .collect::<Vec<_>>();
    task.app
        .tracker_store()
        .unwrap()
        .accept_thread_post(&task.entity_id, &agents, &receipt)
        .unwrap();
    let address = task
        .app
        .resolve_conversation_address(&task.entity_id, Some(&task.agent_id))
        .unwrap();
    assert_eq!(task.app.conversation_at(&address).unwrap().id, new_thread);
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.app.begin_task_completion_turn(&task.agent_id);
    assert!(!task
        .app
        .task_completion_authority
        .contains_key(&task.agent_id));
    assert!(!task
        .app
        .pending_task_completion_authority
        .contains_key(&task.agent_id));
    assert!(!task.app.dispatched_task.contains_key(&task.agent_id));
    task.assert_complete_leaves_task("in_progress");
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    task.consume_turn();
    task.assert_finish_reviews_task();
}

#[test]
fn completion_fence_rechecks_reset_generation_of_captured_turn() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    let captured = task
        .app
        .task_completion_authority
        .remove(&task.agent_id)
        .unwrap();
    task.reset_target();
    // A callback holding the preceding turn's marker must not restore it.
    task.app
        .task_completion_authority
        .insert(task.agent_id.clone(), captured);
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_rejects_late_complete_from_abandoned_owner() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.abandon_owner();
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_rejects_native_reconstruction_on_abandoned_owner() {
    let mut task = DispatchedTask::new();
    let operation = task.operation_id();
    task.abandon_owner();
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_keeps_consumed_pending_task_when_another_assignment_is_accepted() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, Some("task A".into()));
    let second = task.assign_another_task("task B already consumed");
    task.consume_turn();
    let third = task.assign_another_task("task C still unconsumed");
    task.assert_finish_reviews_task();
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, None);
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, Some("task B".into()));
    task.app
        .move_held_task_on_complete(&task.entity_id, &task.agent_id);
    let second = task.app.handle(req("tasks.get", json!({"task_id":second})));
    let third = task.app.handle(req("tasks.get", json!({"task_id":third})));
    assert_eq!(second["result"]["task"]["status"], "in_review", "{second}");
    assert_eq!(third["result"]["task"]["status"], "in_progress", "{third}");
}

#[test]
fn completion_fence_two_queued_assignments_keep_unrelated_turn_fenced() {
    let mut task = DispatchedTask::new();
    // Finish A, then start a turn with no task completion authority.
    task.consume_turn();
    task.assert_finish_reviews_task();
    task.app.record_agent_working_since(
        &task.entity_id,
        &task.agent_id,
        Some("unrelated turn".into()),
    );
    let second = task.assign_another_task("task B awaiting consumption");
    let operation = task
        .app
        .tracker_store()
        .unwrap()
        .current_delivery_intent(&second)
        .unwrap()
        .unwrap()
        .operation_id;
    let third = task.assign_another_task("task C awaiting consumption");
    // C has replaced B's unconsumed pending marker when B's Seen arrives.
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.app
        .move_held_task_on_complete(&task.entity_id, &task.agent_id);
    for id in [&second, &third] {
        let task = task.app.handle(req("tasks.get", json!({"task_id":id})));
        assert_eq!(task["result"]["task"]["status"], "in_progress", "{task}");
    }
    // Waiting again must also remain fenced against another old Complete.
    task.task_id = second;
    task.call("tasks.update", json!({"status":"ready"}));
    task.add_blocker();
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    task.assert_complete_leaves_task("ready");
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, None);
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, Some("task B".into()));
    task.assert_complete_leaves_task("ready");
}

#[test]
fn completion_fence_requires_delivery_consumption() {
    let mut task = DispatchedTask::new();
    task.assert_complete_leaves_task("in_progress");
    task.consume_turn();
    task.assert_finish_reviews_task();
}

#[test]
fn completion_fence_does_not_promote_an_abandoned_queue_mark() {
    let mut task = DispatchedTask::new();
    let mut pending = task.app.take_pending_turns();
    while let Some((_, mark)) = pending.next_turn() {
        mark.settle(&mut task.app);
    }
    task.app.record_agent_working_since(
        &task.entity_id,
        &task.agent_id,
        Some("unrelated turn".into()),
    );
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_receipt_replay_cannot_rearm_a_completed_turn() {
    let mut task = DispatchedTask::new();
    let operation = task.operation_id();
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.assert_finish_reviews_task();
    task.call("tasks.update", json!({"status":"in_progress"}));
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_reconstructs_from_checked_native_receipt() {
    let mut task = DispatchedTask::new();
    let operation = task.operation_id();
    task.app.task_completion_authority.clear();
    task.app.pending_task_completion_authority.clear();
    task.app.dispatched_task.clear();
    task.app.record_agent_working_since(
        &task.entity_id,
        &task.agent_id,
        Some(crate::store::now_rfc3339()),
    );
    task.app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, &operation)
        .unwrap();
    task.assert_finish_reviews_task();
}

#[test]
fn completion_fence_rejects_unknown_and_foreign_native_receipts() {
    let mut task = DispatchedTask::new();
    let operation = task.operation_id();
    assert!(task
        .app
        .record_native_operation_seen(&task.entity_id, &task.agent_id, "unknown")
        .is_err());
    assert!(task
        .app
        .record_native_operation_seen(&task.entity_id, "foreign-agent", &operation)
        .is_err());
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_promotes_seen_pending_on_next_working_boundary() {
    let mut task = DispatchedTask::new();
    task.queue_consumed_promotion();
    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, Some("new turn".into()));
    task.assert_finish_reviews_task();
}

#[test]
fn a_consumed_promotion_owns_its_task_without_waiting_on_unrelated_work() {
    use crate::app::scopes::{ScopeKey, ScopeMode};
    use crate::app::transactions::AgentWrite;
    use std::time::Duration;

    let mut task = DispatchedTask::new();
    task.queue_consumed_promotion();
    let peer = filed(&mut task.app, &task.project_id, "Independent work");
    let peer = peer["id"].as_str().unwrap();
    let generation = task
        .app
        .mcp_conversation_generation(&task.entity_id, &task.agent_id)
        .unwrap();
    let clock = task.app.frame_clock.clone();
    let state = task.app.shared();
    state.lock().unwrap().initialize_read_context();
    let grant = state
        .scopes()
        .reserve(
            "test.unrelated_task",
            unrelated_task_scope(&task.project_id, peer),
            None,
        )
        .unwrap();
    let (send, receive) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let params = json!({"action":"post_thread_message","body":"Working","still_working":true});
        let action = serde_json::from_value(params.clone()).unwrap();
        let timer = clock.frame("post_thread_message");
        let (guard, _) = crate::app::runtime::agents::scoped::mcp::lock_action(
            &state,
            &timer,
            &action,
            &params,
            &generation,
        )
        .unwrap();
        let owns_task = guard
            .reservation()
            .covers(&ScopeKey::Task(task.task_id.clone()), ScopeMode::Exclusive);
        let mut app = AgentWrite::reserved(&state, &timer, guard);
        app.start_agent_working(&generation.entity_id, &generation.agent_id, "new turn");
        let promoted = app.dispatched_task.get(&generation.agent_id) == Some(&task.task_id);
        send.send((owns_task, promoted)).unwrap();
    });
    let before_release = receive.recv_timeout(Duration::from_secs(5));
    drop(grant);
    worker.join().unwrap();
    assert_eq!(
        before_release.expect("independent grant blocked promotion"),
        (true, true)
    );
}

fn unrelated_task_scope(project: &str, task_id: &str) -> crate::app::scopes::ScopeSet {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    let peer = OwnerChain {
        task: Some(task_id.to_owned()),
        ..OwnerChain::project(project)
    };
    ScopeSet::builder()
        .exclusive(&peer, ScopeLevel::Task)
        .build()
}

#[test]
fn authenticated_done_completes_beside_an_unrelated_task_grant() {
    use crate::app::mcp::ControlPlane;

    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.app
        .test_install_mcp_token(task.agent_id.clone(), "test-done-scope".into());
    let peer = filed(&mut task.app, &task.project_id, "Independent work");
    let store = task.app.tracker_store().unwrap().clone();
    let frame = json!({
        "task_id": task.agent_id,
        "session_token": "test-done-scope",
        "report": {"status":"completed","summary":"The scoped work is complete"}
    });
    let scope = unrelated_task_scope(&task.project_id, peer["id"].as_str().unwrap());
    let state = task.app.shared();
    let (clock, plane) = {
        let app = state.lock().unwrap();
        app.initialize_read_context();
        (app.frame_clock.clone(), ControlPlane::new(&app))
    };
    let grant = state
        .scopes()
        .reserve("test.unrelated_task", scope, None)
        .unwrap();
    let answer = begin_done_request(state, clock, plane, frame);
    let completed = answer.recv_timeout(std::time::Duration::from_secs(5));
    let before_release = store.load_tracker_task(&task.task_id).unwrap().unwrap();
    drop(grant);
    assert!(completed
        .or_else(|_| answer.recv_timeout(std::time::Duration::from_secs(30)))
        .unwrap()
        .is_none());
    assert_eq!(before_release.status, "in_review");
}

#[test]
fn authenticated_filing_commits_beside_an_unrelated_task_grant() {
    use crate::app::mcp::ControlPlane;
    use std::time::Duration;

    let mut fixture = DispatchedTask::new();
    let token = "test-filing-scope";
    fixture
        .app
        .test_install_mcp_token(fixture.agent_id.clone(), token.into());
    let peer = filed(&mut fixture.app, &fixture.project_id, "Independent task");
    let scope = unrelated_task_scope(&fixture.project_id, peer["id"].as_str().unwrap());
    let store = fixture.app.tracker_store().unwrap().clone();
    let frame = json!({
        "task_id":fixture.agent_id,"session_token":token,
        "request":{"action":"tracker_create_task","title":"A newly scoped child","labels":[],"attachments":[],
            "placement":{"parent":{"under":fixture.task_id}}}
    });
    let state = fixture.app.shared();
    let (clock, plane) = {
        let app = state.lock().unwrap();
        app.initialize_read_context();
        (app.frame_clock.clone(), ControlPlane::new(&app))
    };
    let independent = state
        .scopes()
        .reserve("test.unrelated_task", scope, None)
        .unwrap();
    let answer = begin_done_request(state, clock, plane, frame);
    let completed = answer.recv_timeout(Duration::from_secs(5));
    drop(independent);
    let independent = completed.is_ok();
    let reply = completed
        .or_else(|_| answer.recv_timeout(Duration::from_secs(30)))
        .unwrap()
        .unwrap();
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(independent, "an unrelated task grant blocked filing");
    let child = reply["result"]["task"]["id"].as_str().unwrap();
    let durable = store.load_tracker_task(child).unwrap().unwrap();
    assert_eq!(
        durable.links.parent_task_id.as_deref(),
        Some(fixture.task_id.as_str())
    );
}

fn begin_done_request(
    state: Arc<crate::app::AppMutex>,
    clock: Arc<crate::timing::FrameClock>,
    plane: Arc<crate::app::mcp::ControlPlane>,
    frame: Value,
) -> std::sync::mpsc::Receiver<Option<Value>> {
    use crate::app::mcp::{handle_authenticated_mcp_frame, Turn, MCP_CONTROL_METHOD};
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let reply = runtime.block_on(async {
            let timer = clock.frame(MCP_CONTROL_METHOD);
            let mut turn = Turn::take(&plane, &timer).await;
            handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn).await
        });
        let _ = send.send(reply);
    });
    receive
}

#[test]
fn completion_fence_cannot_review_consumed_work_with_reopened_prerequisite() {
    let (mut task, prerequisite) = DispatchedTask::prepared(true);
    task.consume_turn();
    let reopened = task.app.handle(req(
        "tasks.reopen",
        json!({"task_id":prerequisite.unwrap()}),
    ));
    assert_eq!(reopened["ok"], true, "{reopened}");
    let project = task.app.tracker_project_path(&task.project_id).unwrap();
    assert!(
        task.app
            .tracker_store()
            .unwrap()
            .waiting_on_summary(&project, &task.task_id)
            .unwrap()
            .blocked
    );
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_survives_return_to_ready() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.call("tasks.update", json!({"status":"ready"}));
    task.assert_complete_leaves_task("ready");
}

#[test]
fn completion_fence_survives_done_then_resume_without_assignment() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.call("tasks.update", json!({"status":"done"}));
    task.call("tasks.update", json!({"status":"in_progress"}));
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_survives_close_then_reopen() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.call("tasks.close", json!({}));
    task.call("tasks.update", json!({"status":"in_progress"}));
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_survives_unassignment_then_same_agent_assignment_waiting() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.call("tasks.assign", json!({"assignee":null}));
    task.call("tasks.update", json!({"status":"ready"}));
    task.add_blocker();
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    task.assert_complete_leaves_task("ready");
}

#[test]
fn completion_fence_survives_target_removal() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    let removed = task.app.handle(req(
        "agent.remove",
        json!({"entity_id":task.entity_id,"agent_id":task.agent_id}),
    ));
    assert_eq!(removed["ok"], true, "{removed}");
    task.assert_complete_leaves_task("in_progress");
}

#[test]
fn completion_fence_keeps_new_wait_in_ready() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.call("tasks.update", json!({"status":"ready"}));
    let project = task.add_blocker();
    task.assert_complete_leaves_task("ready");
    assert!(
        task.app
            .tracker_store()
            .unwrap()
            .waiting_on_summary(&project, &task.task_id)
            .unwrap()
            .blocked
    );
}

#[test]
fn completion_fence_survives_same_agent_reassignment_waiting_after_consumed_turn() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.app.record_agent_working_since(
        &task.entity_id,
        &task.agent_id,
        Some(crate::store::now_rfc3339()),
    );
    task.call("tasks.update", json!({"status":"ready"}));
    task.add_blocker();
    let reassigned = task.app.handle(req(
        "tasks.assign",
        json!({"task_id":task.task_id,"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    ));
    assert_eq!(reassigned["ok"], true, "{reassigned}");
    assert_eq!(
        reassigned["result"]["dispatch"],
        Value::Null,
        "{reassigned}"
    );
    task.assert_complete_leaves_task("ready");
}

#[test]
fn completion_fence_preserves_running_generation_until_reassigned_turn_is_consumed() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    task.app.record_agent_working_since(
        &task.entity_id,
        &task.agent_id,
        Some(crate::store::now_rfc3339()),
    );
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    task.assert_complete_leaves_task("in_progress");

    task.app
        .record_agent_working_since(&task.entity_id, &task.agent_id, None);
    task.consume_turn();
    task.app
        .move_held_task_on_complete(&task.entity_id, &task.agent_id);
    let after = task
        .app
        .handle(req("tasks.get", json!({"task_id":task.task_id})));
    assert_eq!(after["result"]["task"]["status"], "in_review", "{after}");
}

#[test]
fn delivered_receipt_reconstructs_completion_authority_without_payload() {
    let mut task = DispatchedTask::new();
    let operation = task.operation_id();
    task.app
        .store
        .as_ref()
        .unwrap()
        .writer_for_test()
        .execute(
            "UPDATE operations SET status = 'delivered', delivery = NULL WHERE operation_id = ?1",
            [&operation],
        )
        .unwrap();
    task.app.task_completion_authority.clear();
    task.app.pending_task_completion_authority.clear();
    task.app.dispatched_task.clear();
    task.app
        .consume_task_completion_operation(&task.entity_id, &task.agent_id, &operation);
    task.assert_finish_reviews_task();
}

#[test]
fn completed_turn_settles_the_task_with_all_standard_readers_borrowed() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    let store = task.app.tracker_store().unwrap().clone();
    let pool = store.read_pool();
    let borrowers: Vec<_> = (0..8).map(|_| pool.try_acquire().unwrap()).collect();
    assert!(pool.try_acquire().is_none());

    let read = store.load_tracker_task(&task.task_id);
    let registry = store.writer().device_registry_markers();
    task.app
        .move_held_task_on_complete(&task.entity_id, &task.agent_id);
    drop(borrowers);

    let settled = store.load_tracker_task(&task.task_id).unwrap().unwrap();
    assert_eq!(settled.status, "in_review");
    assert_eq!(read.unwrap().unwrap().status, "in_progress");
    registry.unwrap();
}

#[test]
fn completion_rechecks_assignment_generation_inside_the_status_write() {
    let mut task = DispatchedTask::new();
    task.consume_turn();
    let store = task.app.tracker_store().unwrap().clone();
    let store_for_reassignment = store.clone();
    let task_id = task.task_id.clone();
    let agent_id = task.agent_id.clone();
    let previous = store.current_delivery_intent(&task_id).unwrap().unwrap();
    let generation = previous.generation;

    task.app.before_task_completion_save_for_test(move || {
        let before = store_for_reassignment
            .load_tracker_task(&task_id)
            .unwrap()
            .unwrap();
        let replacement = crate::store::DeliveryIntent {
            id: String::new(),
            operation_id: String::new(),
            target: json!({"kind":"agent","agent_id":agent_id}),
            ..previous
        };
        let accepted = store_for_reassignment
            .accept_delivery_intent(&before, &[], replacement)
            .unwrap();
        assert!(accepted.generation > generation);
        assert_eq!(
            store_for_reassignment
                .load_tracker_task(&task_id)
                .unwrap()
                .unwrap(),
            before,
            "the assignment changes authority without changing the task version",
        );
    });
    task.assert_complete_leaves_task("in_progress");
    assert!(
        store
            .current_delivery_intent(&task.task_id)
            .unwrap()
            .unwrap()
            .generation
            > generation
    );
}

#[test]
fn posted_assignment_cannot_replay_after_reset_and_prerequisite_change() {
    use crate::store::{ConditionalEdge, DependencyCondition, WaitingOnEdge};
    use crate::thread::ThreadItem;

    let mut task = DispatchedTask::new();
    task.app
        .stop_task_delivery_after_for_test(crate::app::tracker::DeferredDeliveryBoundary::Posted);
    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    let store = task.app.tracker_store().unwrap().clone();
    let intent = store
        .current_delivery_intent(&task.task_id)
        .unwrap()
        .unwrap();
    assert_eq!(intent.state, "provisioning");
    let operation = &intent.operation_id;
    let receipt = store.operation(operation).unwrap().expect("accepted post");
    let frozen = intent.admitted.as_ref().expect("frozen post");
    assert_eq!(frozen["assessed_prerequisite_ids"], json!([]));

    let replacement = task.reset_target();
    assert_ne!(frozen["params"]["thread_id"], replacement);
    assert!(store.operation(operation).unwrap().is_none());

    let row = store.load_tracker_task(&task.task_id).unwrap().unwrap();
    let now = crate::store::now_rfc3339();
    let mut draft = crate::tracker::Task::drafted(
        &row.project_path,
        "Closed without review approval",
        Actor::User,
        &now,
    );
    draft.state = crate::tracker::TaskState::Closed;
    let prerequisite = store.create_tracker_task(draft, &[]).unwrap();
    let edge = WaitingOnEdge::Conditional(ConditionalEdge {
        task_id: prerequisite.id,
        condition: DependencyCondition::ReviewApproved,
    });
    let observed = store
        .edit_waiting_on_observed(&row, &[edge], &[], &Actor::User, &now)
        .unwrap();
    assert!(!observed.current.dependencies.blocked);
    for _ in 0..10 {
        if !task.app.pump_task_deliveries_for_test().unwrap() {
            break;
        }
    }

    let recovered = store.load_delivery_intent(&intent.id).unwrap().unwrap();
    assert!(
        store.operation(operation).unwrap().is_none(),
        "retired assignment posted again with intent state {}",
        recovered.state,
    );
    assert_ne!(recovered.state, "delivered");
    assert!(!store
        .thread_items(&receipt.conversation_id)
        .unwrap()
        .iter()
        .any(|item| matches!(
            item,
            ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some(operation.as_str())
        )));

    task.call(
        "tasks.assign",
        json!({"assignee":{"kind":"agent","agent_id":task.agent_id}}),
    );
    let fresh = store
        .current_delivery_intent(&task.task_id)
        .unwrap()
        .unwrap();
    assert_ne!(&fresh.operation_id, operation);
    assert_eq!(fresh.state, "delivered");
    assert_eq!(fresh.admitted.unwrap()["params"]["thread_id"], replacement);
    let fresh_receipt = store
        .operation(&fresh.operation_id)
        .unwrap()
        .expect("fresh accepted post");
    assert!(store
        .thread_items(&fresh_receipt.conversation_id)
        .unwrap()
        .iter()
        .any(|item| matches!(
            item, ThreadItem::Message(message)
                if message.operation_id.as_deref() == Some(fresh.operation_id.as_str())
        )));
}

#[test]
fn complete_reminder_keeps_task_and_prerequisite_reads_in_one_snapshot() {
    use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
    use crate::store::Store;
    use crate::test_support::off_lock::OffLockGate;
    use std::time::{Duration, Instant};

    let (mut fixture, prerequisite) = DispatchedTask::prepared(true);
    let prerequisite = prerequisite.unwrap();
    let token = "test-reminder-snapshot";
    fixture
        .app
        .test_install_mcp_token(fixture.agent_id.clone(), token.into());
    update_reminder_prerequisite(&mut fixture, &prerequisite);
    let store = fixture.app.tracker_store().unwrap().clone();
    let project = fixture
        .app
        .tracker_project_path(&fixture.project_id)
        .unwrap();
    for task in [&prerequisite, &fixture.task_id] {
        assert_eq!(
            store.current_delivery_intent(task).unwrap().unwrap().state,
            "delivered"
        );
        // Keep the accepted deliveries but remove their fixture workspace links.
        // The writer and Complete should share only the SQLite records in this race.
        let mut row = store.load_tracker_task(task).unwrap().unwrap();
        row.links.workspace_ids.clear();
        store.save_tracker_task_activity(&row, &[], &[]).unwrap();
    }
    assert!(
        store
            .waiting_on_summary(&project, &fixture.task_id)
            .unwrap()
            .blocked
    );
    assert!(fixture
        .app
        .task_completion_claim(&fixture.agent_id)
        .is_none());

    let state = fixture.app.shared();
    let handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let (clock, plane) = {
        let app = state.lock().unwrap();
        (app.frame_clock.clone(), ControlPlane::new(&app))
    };
    let (gate, parked) = OffLockGate::new();
    let writer = std::thread::spawn({
        let prerequisite = prerequisite.clone();
        move || {
            Store::pause_next_task_activity_save_for_test(gate);
            handler.call(
                SessionSender::detached("prerequisite completion"),
                req(
                    "tasks.update",
                    json!({"task_id":prerequisite,"status":"done"}),
                ),
            )
        }
    });
    parked.wait_for_arrival();
    let (listed, observed) = std::sync::mpsc::channel();
    let release = std::thread::spawn(move || {
        let listed = observed.recv_timeout(Duration::from_secs(30)).is_ok();
        parked.release();
        listed
    });
    let probe = AppState::after_reminder_task_list_for_test({
        let store = store.clone();
        move || {
            listed.send(()).unwrap();
            // The writer publishes after it regains the app guard. Observe
            // its SQLite commit while Complete still holds that guard.
            let deadline = Instant::now() + Duration::from_secs(30);
            while store
                .load_tracker_task(&prerequisite)
                .unwrap()
                .unwrap()
                .status
                != "done"
            {
                assert!(
                    Instant::now() < deadline,
                    "prerequisite write did not commit"
                );
                std::thread::yield_now();
            }
        }
    });

    let frame = json!({
        "task_id":fixture.agent_id,
        "session_token":token,
        "report":{"status":"completed","summary":"An unrelated turn completed"}
    });
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let timer = clock.frame(MCP_CONTROL_METHOD);
            let mut turn = Turn::take(&plane, &timer).await;
            handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn).await
        });
    drop(probe);
    assert!(
        release.join().unwrap(),
        "Complete waited for the writer's task grant"
    );
    let moved = writer.join().unwrap();
    assert_eq!(moved["ok"], true, "{moved}");
    assert!(result.is_none());
    assert!(
        !store
            .waiting_on_summary(&project, &fixture.task_id)
            .unwrap()
            .blocked
    );

    let reminders = stored_complete_reminders(&store, &fixture.agent_id);
    assert_eq!(reminders.len(), 1, "{reminders:?}");
    assert!(
        reminders[0].contains("finished prerequisite"),
        "{reminders:?}"
    );
    assert!(!reminders[0].contains("started task"), "{reminders:?}");
}

fn update_reminder_prerequisite(fixture: &mut DispatchedTask, prerequisite: &str) {
    let reopened = fixture
        .app
        .handle(req("tasks.reopen", json!({"task_id":prerequisite})));
    assert_eq!(reopened["ok"], true, "{reopened}");
    let assigned = fixture.app.handle(req(
        "tasks.assign",
        json!({"task_id":prerequisite,"assignee":{"kind":"agent","agent_id":fixture.agent_id}}),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
}

#[test]
fn complete_reminder_still_reads_when_the_read_pool_is_busy() {
    let mut fixture = DispatchedTask::new();
    let store = fixture.app.tracker_store().unwrap().clone();
    let pool = store.read_pool();
    let mut readers = Vec::new();
    while let Some(reader) = pool.try_acquire() {
        readers.push(reader);
    }
    assert!(!readers.is_empty());

    for _ in 0..2 {
        fixture
            .app
            .remind_of_open_tasks(&fixture.entity_id, &fixture.agent_id);
    }
    drop(readers);
    let reminders = stored_complete_reminders(&store, &fixture.agent_id);
    assert_eq!(reminders.len(), 1, "{reminders:?}");
    assert!(reminders[0].contains("started task"), "{reminders:?}");
}

fn stored_complete_reminders(store: &crate::store::Store, agent: &str) -> Vec<String> {
    use crate::thread::ThreadItem;

    store
        .thread_items(agent)
        .unwrap()
        .into_iter()
        .filter_map(|item| match item {
            ThreadItem::Message(message) if message.body.starts_with("You reported Complete") => {
                Some(message.body)
            }
            _ => None,
        })
        .collect()
}
