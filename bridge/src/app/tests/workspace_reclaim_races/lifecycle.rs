use super::super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use crate::orchestrator::ActiveRun;
use crate::run::{RunId, RunState};
use std::time::Duration;

#[test]
fn linking_an_open_task_to_an_alias_after_the_final_probe_refuses_reclaim() {
    let (tmp, state, _project, id, task) = linked_workspace();
    finish(&state, &task);
    let (root, _checkout) = root_and_checkout(&state, &id);
    let (alias, alias_task) = file_unlinked_alias_task(tmp.path(), &state, &id);
    let params = json!({ "workspace_id": id });
    let (answer, measuring) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let measured = next_reclaim_work(&state, &params, measuring.unwrap()).run();

    let mut app = state.lock().unwrap();
    link_open_alias_task(&mut app, &alias, &alias_task);
    let DeferredNext::Answered(answer) =
        app.apply_deferred_stage("workspace.reclaim", &params, measured)
    else {
        panic!("an open task linked to the alias must prevent removal");
    };
    assert_eq!(
        answer.unwrap_err(),
        "Build cannot reclaim quiet yet: a task linked to it is not Done."
    );
    assert!(root.exists());
    assert!(app.workspaces.get(&id).is_some());
    assert!(app.workspaces.get(&alias).is_some());
    assert!(!app.workspace_reserved(&id));
}

#[test]
fn linking_an_open_task_to_an_alias_during_prune_preserves_build_output() {
    let (tmp, state, _project, id, task) = linked_workspace();
    finish(&state, &task);
    let (_root, checkout) = root_and_checkout(&state, &id);
    let output = build_output_in(&checkout);
    let (alias, alias_task) = file_unlinked_alias_task(tmp.path(), &state, &id);
    let linked = std::cell::Cell::new(false);

    AppState::sweep_workspaces_racing(
        &state,
        &pruning(),
        now_ms(),
        &at(PrunePhase::Validated, || {
            link_open_alias_task(&mut state.lock().unwrap(), &alias, &alias_task);
            linked.set(true);
        }),
    );

    assert!(linked.get(), "prune reached its final check");
    assert!(output.exists());
    assert_eq!(holds(&lifecycle(&state, &id)), ["task_open"]);
}

fn file_unlinked_alias_task(
    tmp: &Path,
    state: &Arc<AppMutex>,
    workspace_id: &str,
) -> (String, String) {
    let repo = crate::git_fixture::init_repo_named(tmp, "alias-project");
    let mut app = state.lock().unwrap();
    let project = super::super::project_agent::added_project(&mut app, &repo);
    let alias = install_alias(&mut app, workspace_id, "workspace-alias", &project);
    let task = super::super::tracker::filed(&mut app, &project, "Keep the alias");
    (alias.id, task["id"].as_str().unwrap().to_owned())
}

fn link_open_alias_task(app: &mut AppState, alias: &str, task: &str) {
    let linked = link_task(app, json!({ "task_id": task, "workspace_id": alias }));
    assert_eq!(linked["ok"], true, "{linked:?}");
}

#[test]
fn reclaim_retires_finished_and_live_runs_and_the_workspace_alias() {
    let (tmp, state, project, id, task) = linked_workspace();
    finish(&state, &task);
    let (root, checkout) = root_and_checkout(&state, &id);
    let alias_repo = crate::git_fixture::init_repo_named(tmp.path(), "alias-project");
    let run_ids = ["finished-run", "idle-run", "nested-run"];
    let alias_id = "workspace-alias";
    let store = {
        let mut app = state.lock().unwrap();
        let alias_project = super::super::project_agent::added_project(&mut app, &alias_repo);
        let alias = install_alias(&mut app, &id, alias_id, &alias_project);
        let mut shared = alias;
        shared.id = "partial-alias".into();
        let mut external = shared.directories[0].clone();
        external.id = "external-checkout".into();
        external.path = alias_repo.clone();
        shared.directories.push(external);
        app.workspaces.install_shared_workspace(Arc::new(shared));
        add_run(&mut app, run_ids[0], &project, &root, RunState::Merged);
        add_run(&mut app, run_ids[1], &project, &root, RunState::Review);
        add_run(&mut app, run_ids[2], &project, &checkout, RunState::Review);
        app.publish_read_metadata_only();
        app.store.clone().unwrap()
    };
    let before = store.load_all_runs().unwrap();
    assert!(run_ids
        .iter()
        .all(|id| before.iter().any(|run| run.id == *id)));

    let reply = frame_on_a_thread(
        &state,
        "reclaim",
        "workspace.reclaim",
        json!({ "workspace_id": id }),
    )
    .recv_timeout(Duration::from_secs(30))
    .unwrap();
    assert_eq!(reply["ok"], true, "{reply:?}");
    let app = state.lock().unwrap();
    assert!(run_ids.iter().all(|id| !app.runs.contains_key(*id)));
    assert!(store
        .load_all_runs()
        .unwrap()
        .iter()
        .all(|run| !run_ids.contains(&run.id.as_str())));
    assert!(!root.exists());
    assert!(app.workspaces.get(&id).is_none());
    assert!(
        app.workspaces.get(alias_id).is_none(),
        "alias of the removed root is still published"
    );
    assert!(app.workspaces.get("partial-alias").is_some());
}

#[test]
fn removal_preserves_an_alias_rebound_after_the_destructive_claim() {
    let (tmp, state, _project, id, _task) = linked_workspace();
    let outside = crate::git_fixture::init_repo_named(tmp.path(), "alias-project");
    let params = json!({ "workspace_id": id });
    let (mut alias, removing) = {
        let mut app = state.lock().unwrap();
        let alias_project = super::super::project_agent::added_project(&mut app, &outside);
        let alias = install_alias(&mut app, &id, "workspace-alias", &alias_project);
        let (ack, removing) = app.dispatch_deferring("workspace.delete", &params);
        assert!(ack.is_ok(), "{ack:?}");
        (alias, removing.unwrap())
    };

    let removed = removing.run();
    let mut app = state.lock().unwrap();
    alias.root = outside.clone();
    alias.directories[0].path = outside.clone();
    let alias_id = alias.id.clone();
    app.workspaces.install_shared_workspace(Arc::new(alias));
    let DeferredNext::Answered(answer) =
        app.apply_deferred_stage("workspace.delete", &params, removed)
    else {
        panic!("workspace deletion has already run");
    };
    assert!(answer.is_ok(), "{answer:?}");
    assert_eq!(app.workspaces.get(&alias_id).unwrap().root, outside);
    assert!(outside.join(".git").is_dir());
}

pub(super) fn install_alias(
    app: &mut AppState,
    id: &str,
    alias_id: &str,
    project: &str,
) -> crate::workspace::Workspace {
    let mut alias = app.workspaces.get(id).unwrap().clone();
    alias.id = alias_id.into();
    alias.project_id = project.into();
    alias.managed = false;
    app.workspaces
        .install_shared_workspace(Arc::new(alias.clone()));
    alias
}

fn add_run(app: &mut AppState, id: &str, project: &str, root: &Path, state: RunState) {
    let mut active = ActiveRun::workspace_conversation(
        RunId::new(id),
        id.to_owned(),
        root.to_owned(),
        crate::models::ModelChoice::default(),
    );
    active.run.state = state;
    app.projects.bind_entity(id.to_owned(), project.to_owned());
    app.persist_run_record(id, &active).unwrap();
    app.runs.insert(id.to_owned(), active);
}
