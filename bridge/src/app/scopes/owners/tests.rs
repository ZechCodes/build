mod admission;
mod publication;

use super::*;
use crate::agent::{derived_agent_id, AgentRoster};
use crate::orchestrator::ActiveRun;
use crate::run::{RunId, RunState};
use std::path::Path;

fn fixture() -> (tempfile::TempDir, AppState) {
    let root = tempfile::tempdir().unwrap();
    let repository = root.path().join("repository");
    std::fs::create_dir(&repository).unwrap();
    let app = AppState::new(
        repository,
        root.path().join("worktrees"),
        "main",
        true,
        "unused.sock",
    );
    (root, app)
}

fn insert_run(app: &mut AppState, id: &str, checkout: &Path) {
    let mut run = ActiveRun::workspace_conversation(
        RunId::new(id),
        id.into(),
        checkout.into(),
        Default::default(),
    );
    run.agents = AgentRoster::with_first(id, Default::default(), "");
    app.runs.insert(id.into(), run);
    app.projects.bind_entity(id.into(), "proj-1".into());
}

fn adopt_workspace(app: &mut AppState, id: &str, checkout: &Path) {
    app.workspaces.adopt_root(
        "proj-1",
        id.into(),
        id.into(),
        checkout.into(),
        "root".into(),
        false,
    );
}

fn run_key(id: &str) -> ScopeKey {
    ScopeKey::Run(id.into())
}

#[test]
fn roots_include_every_workspace_alias_and_preserve_borrowed_owners() {
    let (root, mut app) = fixture();
    let checkout = root.path().join("checkout");
    let alias = root.path().join("alias");
    std::fs::create_dir(&checkout).unwrap();
    std::os::unix::fs::symlink(&checkout, &alias).unwrap();
    adopt_workspace(&mut app, "first", &checkout);
    adopt_workspace(&mut app, "second", &alias);
    insert_run(&mut app, "one", &checkout);
    insert_run(&mut app, "two", &alias);
    app.warm_snapshot_observations_for_test();
    let workspace_changes = app.workspaces.observation_changes();
    let captured = workspace_changes.snapshot();
    let observation = Arc::new(crate::app::observation_reads::ObservationContext::capture(
        &app,
    ));
    assert!(app.read_view.publish_delta(
        crate::app::read_view::SnapshotDelta::new(app.read_view.next_version())
            .set_observations(observation)
    ));
    workspace_changes.acknowledge(&captured);
    app.initialize_read_context();

    let agent = derived_agent_id("one");
    let one = app.resolve_scope_owner(None, Some(&agent)).unwrap();
    assert_eq!(one.record, Some(run_key("one")));
    assert_eq!(one.project.as_deref(), Some("proj-1"));
    assert_eq!(one.workspaces, ["first", "second"]);
    assert_eq!(one.conversation.as_deref(), Some(agent.as_str()));
    assert_eq!(one.agent.as_deref(), Some(agent.as_str()));
    let two = app
        .resolve_scope_owner(Some(&run_key("two")), None)
        .unwrap();
    assert_eq!(two.record, Some(run_key("two")));
    assert_eq!(two.workspaces, one.workspaces);
    assert_eq!(two.project, one.project);

    let borrowed = app.take_run("one").unwrap();
    assert_eq!(app.resolve_scope_owner(None, Some(&agent)).unwrap(), one);
    app.publish_read_metadata_only();
    assert_eq!(app.resolve_scope_owner(None, Some(&agent)).unwrap(), one);

    // The accepted observation still contains the removed alias while this
    // owner is borrowed. Registry metadata has its own committed cut.
    app.workspaces.forget("second");
    app.publish_read_metadata_only();
    assert_eq!(
        app.resolve_scope_owner(None, Some(&agent))
            .unwrap()
            .workspaces,
        ["first"]
    );
    assert_eq!(
        app.resolve_scope_owner(Some(&run_key("two")), None)
            .unwrap()
            .workspaces,
        ["first"]
    );
    app.runs.insert("one".into(), borrowed);
}

#[test]
fn publishes_created_rebound_and_removed_agents_and_retains_old_context() {
    let (root, mut app) = fixture();
    insert_run(&mut app, "canonical", root.path());
    app.initialize_read_context();
    let agent = derived_agent_id("new");
    let canonical = derived_agent_id("canonical");
    assert!(app.resolve_scope_owner(None, Some(&agent)).is_err());

    insert_run(&mut app, "new", root.path());
    app.publish_read_owner("new", false);
    assert!(app.resolve_scope_owner(None, Some(&agent)).is_err());
    app.publish_read_owner("new", true);
    let before = app.read_context.load_full().unwrap();
    let original = before.resolve_scope_owner(None, Some(&agent)).unwrap();
    assert_eq!(original.conversation.as_deref(), Some(agent.as_str()));

    app.runs
        .get_mut("new")
        .unwrap()
        .agents
        .primary_mut()
        .unwrap()
        .bind_conversation(canonical.clone());
    app.publish_read_owner("new", false);
    assert_eq!(
        app.resolve_scope_owner(None, Some(&agent)).unwrap(),
        original
    );
    app.publish_read_owner("new", true);
    let rebound = app.resolve_scope_owner(None, Some(&agent)).unwrap();
    assert_eq!(rebound.record, original.record);
    assert_eq!(rebound.conversation, Some(canonical));
    assert_eq!(
        before.resolve_scope_owner(None, Some(&agent)).unwrap(),
        original
    );

    app.runs.remove("canonical").unwrap();
    app.forget_read_owner(&run_key("canonical"));
    assert!(app.resolve_scope_owner(None, Some(&agent)).is_err());
    assert!(app
        .resolve_scope_owner(Some(&run_key("canonical")), None)
        .is_err());
}

#[test]
fn shared_agent_ids_need_an_explicit_record() {
    let (root, mut app) = fixture();
    insert_run(&mut app, "one", root.path());
    insert_run(&mut app, "two", root.path());
    let agent = derived_agent_id("one");
    let shared = app.runs["one"].agents.clone();
    app.runs.get_mut("two").unwrap().agents = shared;
    app.initialize_read_context();

    assert!(app.resolve_scope_owner(None, Some(&agent)).is_err());
    assert!(app
        .resolve_scope_owner(Some(&run_key("missing")), Some(&agent))
        .is_err());
    let one = app
        .resolve_scope_owner(Some(&run_key("one")), Some(&agent))
        .unwrap();
    let two = app
        .resolve_scope_owner(Some(&run_key("two")), Some(&agent))
        .unwrap();
    assert_eq!(one.conversation, two.conversation);
    assert_ne!(one.record, two.record);
}

#[test]
fn terminal_runs_keep_registration_and_project_runs_stay_project_scoped() {
    let (root, mut app) = fixture();
    let scratch = crate::app::projects::scratch_dir_for_project(
        &app.state_root,
        app.projects.get("proj-1").unwrap(),
    );
    adopt_workspace(&mut app, "scratch", &scratch);
    insert_run(&mut app, "project", &scratch);
    adopt_workspace(&mut app, "workspace", root.path());
    insert_run(&mut app, "terminal", root.path());
    app.runs.get_mut("terminal").unwrap().run.state = RunState::Archived;
    app.initialize_read_context();

    let project = app
        .resolve_scope_owner(Some(&run_key("project")), None)
        .unwrap();
    assert_eq!(project.project.as_deref(), Some("proj-1"));
    assert!(project.workspaces.is_empty());
    let terminal = app
        .resolve_scope_owner(Some(&run_key("terminal")), None)
        .unwrap();
    assert_eq!(terminal.project, project.project);
    assert_eq!(terminal.workspaces, ["workspace"]);
}

#[test]
fn parked_runs_keep_their_project_and_workspace_ancestors() {
    let (root, mut app) = fixture();
    insert_run(&mut app, "parked", root.path());
    adopt_workspace(&mut app, "parked-workspace", root.path());
    let retained_key = root.path().join("parked-repository");
    app.projects.park(serde_json::json!({
        "id": "proj-2",
        "path": retained_key
    }));
    app.projects.unbind_live_entity("parked");
    app.projects
        .retain_entity_path("parked".into(), retained_key.to_str().unwrap().into());
    app.workspaces.adopt_root(
        "proj-2",
        "parked-match".into(),
        "parked-match".into(),
        root.path().into(),
        "root".into(),
        false,
    );
    app.initialize_read_context();

    let result = app
        .resolve_scope_owner(Some(&run_key("parked")), None)
        .unwrap();
    assert_eq!(result.project.as_deref(), Some("proj-2"));
    assert_eq!(result.workspaces, ["parked-match"]);
}

#[test]
fn plan_and_run_keys_remain_distinct_for_equal_record_ids() {
    let (root, mut app) = fixture();
    let id = "same";
    let plan = app.projects.get("proj-1").unwrap().orch.create_plan(
        crate::plan::PlanId::new(id),
        "goal",
        "main",
        Default::default(),
    );
    app.plans.insert(id.into(), plan);
    insert_run(&mut app, id, root.path());
    app.initialize_read_context();

    let plan = app
        .resolve_scope_owner(Some(&ScopeKey::Plan(id.into())), None)
        .unwrap();
    let run = app.resolve_scope_owner(Some(&run_key(id)), None).unwrap();
    assert_eq!(plan.project, run.project);
    assert_ne!(plan.record, run.record);
    assert!(plan.task.is_none());
    assert!(run.task.is_none());

    let borrowed = app.take_plan(id).unwrap();
    assert_eq!(
        app.resolve_scope_owner(Some(&ScopeKey::Plan(id.into())), None)
            .unwrap(),
        plan
    );
    app.plans.insert(id.into(), borrowed);
}

#[test]
fn metadata_rebinds_a_borrowed_record_without_publishing_a_candidate_roster() {
    let (root, mut app) = fixture();
    let other_root = root.path().join("other-repository");
    std::fs::create_dir(&other_root).unwrap();
    let other = app.add_project(other_root, "main".into());
    insert_run(&mut app, "run", root.path());
    adopt_workspace(&mut app, "original", root.path());
    app.workspaces.adopt_root(
        &other,
        "rebound".into(),
        "rebound".into(),
        root.path().into(),
        "root".into(),
        false,
    );
    app.initialize_read_context();

    let agent = derived_agent_id("run");
    let before = app.read_context.load_full().unwrap();
    let mut borrowed = app.take_run("run").unwrap();
    borrowed
        .agents
        .primary_mut()
        .unwrap()
        .bind_conversation("uncommitted");
    app.projects.bind_entity("run".into(), other.clone());
    app.publish_read_metadata_only();

    let old = before.resolve_scope_owner(None, Some(&agent)).unwrap();
    assert_eq!(old.project.as_deref(), Some("proj-1"));
    assert_eq!(old.workspaces, ["original"]);
    let rebound = app.resolve_scope_owner(None, Some(&agent)).unwrap();
    assert_eq!(rebound.project, Some(other));
    assert_eq!(rebound.workspaces, ["rebound"]);
    assert_eq!(rebound.conversation, Some(agent));
    app.runs.insert("run".into(), borrowed);
}
