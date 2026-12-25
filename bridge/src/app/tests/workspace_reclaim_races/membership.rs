//! A first MCP task link to a contained alias uses the destructive boundary.

mod live_agent;
mod probe_grants;
mod removal_settlement;
mod revalidation;

use super::lifecycle::install_alias;
use super::{next_reclaim_work, root_and_checkout, Arc, DeferredNext, Value};
use crate::app::mcp::{handle_authenticated_mcp_frame, ControlPlane, Turn, MCP_CONTROL_METHOD};
use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::tests::workflow::lifecycle_offlock::frame_on_a_thread;
use crate::app::tests::{project_agent, tracker, tracker_tools::coding_agent};
use crate::app::{AppMutex, OffLockGate};
use crate::mcp::BridgeAction;
use crate::store::Store;
use crate::thread::ThreadItem;
use crate::timing::FrameClock;
use crate::tracker::{TaskEventKind, TimelineEntry};
use serde_json::json;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

const TOKEN: &str = "test-workspace-membership-capability";
const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);

struct Fixture {
    _home: tempfile::TempDir,
    state: Arc<AppMutex>,
    store: Store,
    control: Arc<ControlPlane>,
    clock: Arc<FrameClock>,
    agent: String,
    independent_agent: String,
    watcher: String,
    project: String,
    root: String,
    alias: String,
    independent: String,
    first_task: String,
    other_task: String,
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let home_path = home.path().canonicalize().unwrap();
        let (mut app, root_project) = tracker::tracked_with_origin(&home_path);
        app = app.with_config(home_path.join("config.json")).unwrap();
        app.persist();
        let root = project_agent::workspace(&mut app, &root_project, "Root without links");
        let other_repo = crate::git_fixture::init_repo_named(home.path(), "membership-project");
        let project = project_agent::added_project(&mut app, &other_repo);
        let alias = install_alias(&mut app, &root, "contained-membership-alias", &project).id;
        let independent = project_agent::workspace(&mut app, &project, "Outside deletion");
        let (_, agent) = project_agent::project_agent(&mut app, &project);
        app.test_install_mcp_token(agent.clone(), TOKEN.into());
        let first_task = task_id(&mut app, &project, "First alias link");
        let other_task = task_id(&mut app, &project, "Independent link");
        let watcher = track_task(&mut app, &project, &first_task);
        let (_, independent_agent) = coding_agent(&mut app, &project, "Independent writer");
        app.test_install_mcp_token(independent_agent.clone(), TOKEN.into());
        let store = app.require_store().unwrap().clone();
        let control = ControlPlane::new(&app);
        let clock = app.frame_clock.clone();
        let state = app.shared();
        state.lock().unwrap().initialize_read_context();
        Self {
            _home: home,
            state,
            store,
            control,
            clock,
            agent,
            independent_agent,
            watcher,
            project,
            root,
            alias,
            independent,
            first_task,
            other_task,
        }
    }

    fn start_link(&self, task: &str, workspace: &str) -> Receiver<Value> {
        self.start_link_as(&self.agent, task, workspace)
    }

    fn start_link_as(&self, agent: &str, task: &str, workspace: &str) -> Receiver<Value> {
        let frame = json!({
            "task_id": agent, "session_token": TOKEN,
            "request": {
                "action": "tracker_link_task",
                "task_id": task,
                "workspace_id": workspace,
            }
        });
        let state = Arc::clone(&self.state);
        let control = Arc::clone(&self.control);
        let timer = self.clock.frame(MCP_CONTROL_METHOD);
        let (send, receive) = mpsc::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            let answer = runtime.block_on(async move {
                let mut turn = Turn::take(&control, &timer).await;
                handle_authenticated_mcp_frame(&state, &frame, &timer, &mut turn).await
            });
            let _ = send.send(answer.expect("link task receives a reply"));
        });
        receive
    }

    fn links(&self, task: &str) -> Vec<String> {
        self.store
            .load_tracker_task(task)
            .unwrap()
            .unwrap()
            .links
            .workspace_ids
    }

    fn assert_no_alias_link(&self) {
        assert!(self.links(&self.first_task).is_empty());
        assert!(!self.store.load_tracker_timeline(&self.first_task).unwrap().iter().any(
            |entry| matches!(entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::Linked)
        ));
        assert_eq!(self.link_notice_count(), 0);
    }

    fn link_notice_count(&self) -> usize {
        self.store
            .thread_items(&self.watcher)
            .unwrap()
            .iter()
            .filter(|item| {
                matches!(
                    item,
                    ThreadItem::Message(message)
                        if message.task_notice.as_ref().is_some_and(|notice| notice.action == "linked")
                            && message.from_task.as_ref().is_some_and(|source| source.task_id == self.first_task)
                )
            })
            .count()
    }
}

#[test]
fn mcp_first_link_claims_the_workspace_and_allows_an_independent_link() {
    let fixture = Fixture::new();
    let alias = OwnerChain {
        project: Some(fixture.project.clone()),
        workspaces: vec![fixture.alias.clone()],
        ..OwnerChain::default()
    };
    let scope = ScopeSet::builder()
        .exclusive(&alias, ScopeLevel::Workspace)
        .build();
    let grant = fixture
        .state
        .scopes()
        .reserve("test.alias", scope, None)
        .unwrap();
    let linking = fixture.start_link(&fixture.first_task, &fixture.alias);
    fixture.state.scopes().wait_for_queue_len(1);
    let early_membership = fixture.links(&fixture.first_task);
    let independent = fixture.start_link_as(
        &fixture.independent_agent,
        &fixture.other_task,
        &fixture.independent,
    );
    let reply = independent.recv_timeout(Duration::from_secs(5));
    let independent_links = fixture.links(&fixture.other_task);
    drop(grant);

    let linked = linking.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(linked["ok"], true, "{linked}");
    assert!(early_membership.is_empty());
    assert_eq!(
        reply.expect("unrelated workspace link was blocked")["ok"],
        true
    );
    assert_eq!(independent_links, [fixture.independent.as_str()]);
    assert_eq!(fixture.link_notice_count(), 1);
}

fn track_task(app: &mut crate::app::AppState, project: &str, task: &str) -> String {
    let (owner, watcher) = coding_agent(app, project, "Membership watcher");
    app.on_agent_mcp_action(
        &owner,
        &watcher,
        BridgeAction::TrackerTrackTask {
            task_id: task.to_owned(),
        },
    )
    .unwrap();
    watcher
}

fn task_id(app: &mut crate::app::AppState, project: &str, title: &str) -> String {
    tracker::filed(app, project, title)["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn mcp_first_alias_link_wins_before_reclaim_settlement() {
    let fixture = Fixture::new();
    fixture.assert_no_alias_link();
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let (accepted, measuring) = fixture
        .state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(accepted.is_ok(), "{accepted:?}");
    let measured = next_reclaim_work(&fixture.state, &params, measuring.unwrap()).run();

    let link = fixture
        .start_link(&fixture.first_task, &fixture.alias)
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(link["ok"], true, "{link}");
    assert_eq!(fixture.links(&fixture.first_task), [fixture.alias.as_str()]);

    let next =
        fixture
            .state
            .lock()
            .unwrap()
            .apply_deferred_stage("workspace.reclaim", &params, measured);
    let DeferredNext::Answered(refusal) = next else {
        panic!("reclaim must recheck membership before removing the root");
    };
    assert!(refusal
        .unwrap_err()
        .contains("a task linked to it is not Done"));
    assert!(root.exists());
    assert!(fixture
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&fixture.alias)
        .is_some());
    assert_eq!(fixture.link_notice_count(), 1);
}

#[test]
fn routed_reclaim_admission_claims_the_alias_but_allows_an_unrelated_workspace() {
    use crate::app::tests::{req, tracker_scoped::scoped_tracker_handler, SessionSender};

    let fixture = Fixture::new();
    let (gate, probe) = OffLockGate::new();
    fixture.state.lock().unwrap().reclaim_probe_gate = Some(gate);
    let handler = scoped_tracker_handler(&fixture.state);
    let independent = hold_workspace(&fixture, &fixture.independent);
    let alias = hold_workspace(&fixture, &fixture.alias);

    let frame = req("workspace.reclaim", json!({"workspace_id": fixture.root}));
    let (answer, reclaiming) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer.send(handler.call(SessionSender::detached("scoped-reclaim"), frame));
    });
    fixture.state.scopes().wait_for_queue_len(1);
    drop(alias);
    // Keep the unrelated grant through admission and the first settlement.
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    drop(independent);

    let link = fixture
        .start_link(&fixture.first_task, &fixture.alias)
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(link["ok"], true, "{link}");
    assert_eq!(fixture.links(&fixture.first_task), [fixture.alias.as_str()]);
    probe.release();

    let refusal = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(refusal["ok"], false, "{refusal}");
    assert!(refusal["error"]
        .as_str()
        .unwrap()
        .contains("a task linked to it is not Done"));
    assert!(root_and_checkout(&fixture.state, &fixture.root).1.is_dir());
    assert_eq!(fixture.link_notice_count(), 1);
}

fn hold_workspace(fixture: &Fixture, id: &str) -> crate::app::scopes::Reservation {
    let owner = OwnerChain {
        workspaces: vec![id.to_owned()],
        ..OwnerChain::project(&fixture.project)
    };
    fixture
        .state
        .scopes()
        .reserve(
            "test.workspace",
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Workspace)
                .build(),
            None,
        )
        .unwrap()
}

#[test]
fn mcp_late_alias_link_leaves_no_membership_after_deletion_claims_the_root() {
    let fixture = Fixture::new();
    fixture.assert_no_alias_link();
    let (root, _) = root_and_checkout(&fixture.state, &fixture.root);
    let (gate, parked) = OffLockGate::new();
    fixture.state.lock().unwrap().off_lock_gate = Some(gate);
    let deleting = frame_on_a_thread(
        &fixture.state,
        "delete-root",
        "workspace.delete",
        json!({"workspace_id": fixture.root}),
    );
    parked.wait_for_arrival();

    let late = fixture.start_link(&fixture.first_task, &fixture.alias);
    let independent = fixture.start_link(&fixture.other_task, &fixture.independent);
    let independent_reply = independent.recv_timeout(Duration::from_secs(5));
    let independent_links = fixture.links(&fixture.other_task);
    let early_link = late.recv_timeout(Duration::from_secs(5));
    let early_membership = fixture.links(&fixture.first_task);
    let early_notices = fixture.link_notice_count();
    parked.release();

    let deleted = deleting.recv_timeout(ANSWER_TIMEOUT).unwrap();
    let refused = early_link.unwrap_or_else(|_| late.recv_timeout(ANSWER_TIMEOUT).unwrap());
    assert_eq!(deleted["ok"], true, "{deleted}");
    assert!(
        early_membership.is_empty(),
        "the link committed during removal"
    );
    assert_eq!(early_notices, 0, "the tracker was notified during removal");
    assert_removal_refusal(&refused, &fixture.alias);
    assert_eq!(
        independent_reply.expect("outside workspace was blocked")["ok"],
        true
    );
    assert_eq!(independent_links, [fixture.independent.as_str()]);
    assert!(!root.exists());
    assert!(fixture
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&fixture.alias)
        .is_none());
    fixture.assert_no_alias_link();
}

fn assert_removal_refusal(reply: &Value, alias: &str) {
    assert_eq!(reply["ok"], false, "{reply}");
    let missing = format!("unknown workspace_id: {alias}");
    assert!(
        [crate::reclaim::BUSY, missing.as_str()]
            .into_iter()
            .any(|reason| reply["error"] == reason),
        "expected removal busy or the deleted alias to be missing: {reply}"
    );
}
