use super::super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use crate::test_support::close_state;
use std::time::Duration;

#[test]
fn reclaim_removal_excludes_checkout_writes_until_failed_settlement() {
    let (tmp, state, project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (root, checkout) = root_and_checkout(&state, &ws);
    let before = std::fs::read(checkout.join("README.md")).unwrap();
    let sibling = routed(
        &state,
        "workspace.create",
        json!({"project_id": project, "name": "sibling", "isolation": "worktree"}),
    );
    assert_eq!(sibling["ok"], true, "{sibling:?}");
    let sibling = sibling["result"]["workspace_id"].as_str().unwrap();
    let (_, sibling_checkout) = root_and_checkout(&state, sibling);
    let params = json!({"workspace_id": ws});
    let (answer, measuring) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let final_probe = next_reclaim_work(&state, &params, measuring.unwrap());
    let removing = next_reclaim_work(&state, &params, final_probe);

    let write = write_readme(&state, &ws);
    let stage = routed(
        &state,
        "git.stage",
        json!({"workspace_id": ws, "source_id": "source-1", "paths": ["README.md"]}),
    );
    assert_eq!(write["error_code"], "busy", "{write:?}");
    assert_eq!(stage["error_code"], "busy", "{stage:?}");
    assert_eq!(std::fs::read(checkout.join("README.md")).unwrap(), before);
    assert!(
        crate::git_process::run_git(&checkout, &["diff", "--cached", "--name-only"])
            .unwrap()
            .trim()
            .is_empty()
    );

    let sibling_write = write_readme(&state, sibling);
    assert_eq!(sibling_write["ok"], true, "{sibling_write:?}");
    assert_eq!(
        std::fs::read(sibling_checkout.join("README.md")).unwrap(),
        b"new content\n"
    );

    // Make removal fail on the managed-root boundary, then restore the same
    // directory before the failed job settles under the app guard.
    let displaced = tmp.path().join("displaced");
    std::fs::rename(&root, &displaced).unwrap();
    std::os::unix::fs::symlink(&displaced, &root).unwrap();
    let failed = removing.run();
    std::fs::remove_file(&root).unwrap();
    std::fs::rename(&displaced, &root).unwrap();
    let still_busy = write_readme(&state, &ws);
    assert_eq!(still_busy["error_code"], "busy", "{still_busy:?}");

    let next = state
        .lock()
        .unwrap()
        .apply_deferred_stage("workspace.reclaim", &params, failed);
    let DeferredNext::Answered(answer) = next else {
        panic!("the failed removal must settle without another job");
    };
    assert!(answer.is_err(), "removal followed a redirected root");
    assert_eq!(std::fs::read(checkout.join("README.md")).unwrap(), before);
    let after = write_readme(&state, &ws);
    assert_eq!(after["ok"], true, "{after:?}");
    assert_eq!(
        std::fs::read(checkout.join("README.md")).unwrap(),
        b"new content\n"
    );
}

fn routed(state: &Arc<AppMutex>, method: &'static str, params: Value) -> Value {
    frame_on_a_thread(state, "reclaim-writer", method, params)
        .recv_timeout(Duration::from_secs(30))
        .unwrap()
}

fn write_readme(state: &Arc<AppMutex>, workspace_id: &str) -> Value {
    let params =
        json!({"workspace_id": workspace_id, "source_id": "source-1", "path": "README.md"});
    let read = routed(state, "fs.read", params.clone());
    assert_eq!(read["ok"], true, "{read:?}");
    let mut write = params;
    write["expected_revision"] = read["result"]["revision"].clone();
    write["content_b64"] = json!("bmV3IGNvbnRlbnQK");
    routed(state, "fs.write", write)
}

#[test]
fn reclaim_holds_late_agent_turns_and_wakes_them_after_failed_removal() {
    let (tmp, state, project, workspace, task) = linked_workspace();
    finish(&state, &task);
    let agent = agent_in(&state, &workspace);
    let sibling = routed(
        &state,
        "workspace.create",
        json!({"project_id": project, "name": "sibling", "isolation": "worktree"}),
    );
    assert_eq!(sibling["ok"], true, "{sibling:?}");
    let sibling = sibling["result"]["workspace_id"].as_str().unwrap();
    let sibling_agent = agent_in(&state, sibling);
    let (root, checkout) = root_and_checkout(&state, &workspace);
    let (sibling_root, _) = root_and_checkout(&state, sibling);
    let (signal, opened) = std::sync::mpsc::channel();
    let (gate, paused) = crate::app::OffLockGate::new();
    {
        let mut app = state.lock().unwrap();
        app.off_lock_gate = Some(gate);
        app.session_locator_factory = Arc::new(move |cwd, _| {
            signal.send(cwd.to_path_buf()).ok();
            None
        });
    }
    let removing = frame_on_a_thread(
        &state,
        "removing",
        "workspace.reclaim",
        json!({"workspace_id": workspace}),
    );
    paused.wait_for_arrival();
    let start = start_agent(&state, &agent);
    let post = routed(
        &state,
        "thread.post",
        json!({"entity_id": agent.0, "agent_id": agent.1, "body": "Hold this turn", "operation_id": "late-removal-post"}),
    );
    assert_eq!(start["ok"], true, "{start:?}");
    assert_eq!(post["ok"], true, "{post:?}");
    assert!(
        opened.try_recv().is_err(),
        "the removing checkout opened an agent"
    );
    let sibling_start = start_agent(&state, &sibling_agent);
    assert_eq!(sibling_start["ok"], true, "{sibling_start:?}");
    assert!(opened
        .recv_timeout(Duration::from_secs(10))
        .unwrap()
        .starts_with(&sibling_root));

    // Discovery of an overlapping alias aborts the worker before it touches
    // the checkout. The failed RPC itself must wake the held work.
    let alias_path = tmp.path().join("new-physical-alias");
    std::os::unix::fs::symlink(&checkout, &alias_path).unwrap();
    {
        let mut app = state.lock().unwrap();
        let mut alias = crate::workspace::WorkspaceRegistry::prepare_root_adoption(
            app.workspaces.root(),
            &project,
            "late-alias".into(),
            "Late alias".into(),
            alias_path,
            "source-1".into(),
            true,
        );
        alias.locked = true;
        app.workspaces.install_prepared_root_adoption(alias);
    }
    paused.release();
    let failure = removing.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(failure["ok"], false, "{failure:?}");
    assert_eq!(
        failure["error"],
        "busy: workspace checkout paths changed before removal"
    );
    assert!(opened
        .recv_timeout(Duration::from_secs(10))
        .unwrap()
        .starts_with(&root));
    assert!(checkout.join("README.md").is_file());
}

#[test]
fn initial_reclaim_probe_refusal_wakes_a_held_post() {
    reclaim_probe_refusal_wakes_a_held_post(false);
}

#[test]
fn final_reclaim_probe_refusal_wakes_a_held_post() {
    reclaim_probe_refusal_wakes_a_held_post(true);
}

fn reclaim_probe_refusal_wakes_a_held_post(final_probe: bool) {
    let (_tmp, state, project, workspace, task) = linked_workspace();
    finish(&state, &task);
    let agent = agent_in(&state, &workspace);
    let (root, checkout) = root_and_checkout(&state, &workspace);
    let (gate, paused) = crate::app::OffLockGate::new();
    let opened = observe_agent_open(&mut state.lock().unwrap());
    let other_task = {
        let mut app = state.lock().unwrap();
        app.reclaim_probe_gate = Some(gate);
        super::super::tracker::filed(&mut app, &project, "New work")["id"].clone()
    };
    let reclaiming = frame_on_a_thread(
        &state,
        "paused-reclaim-probe",
        "workspace.reclaim",
        json!({"workspace_id": workspace}),
    );
    paused.wait_for_arrival();
    if final_probe {
        paused.release();
        paused.wait_for_arrival();
    }
    post_during_removal(&state, &agent);
    assert!(opened.try_recv().is_err());
    let linked = link_task(
        &mut state.lock().unwrap(),
        json!({"task_id": other_task, "workspace_id": workspace}),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    paused.release();

    let refusal = reclaiming.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(refusal["ok"], false, "{refusal:?}");
    assert_eq!(
        refusal["error"],
        "Build cannot reclaim quiet yet: a task linked to it is not Done.",
    );
    assert!(checkout.join("README.md").is_file());
    assert!(opened
        .recv_timeout(Duration::from_secs(2))
        .expect("the refused probe wakes the post without another drain")
        .starts_with(&root),);
}

#[test]
fn partial_checkout_removal_keeps_turns_out_of_the_surviving_root() {
    let (tmp, state, _, workspace, _) = linked_workspace();
    let agent = agent_in(&state, &workspace);
    let (root, checkout) = root_and_checkout(&state, &workspace);
    let source = state
        .lock()
        .unwrap()
        .workspaces
        .get(&workspace)
        .unwrap()
        .directories[0]
        .source_path
        .clone();
    // libgit2 refuses to prune a locked registration after the files are gone.
    git_in(&source, &["worktree", "lock", checkout.to_str().unwrap()]);
    let opened = observe_agent_open(&mut state.lock().unwrap());
    let (gate, paused) = crate::app::OffLockGate::new();
    state.lock().unwrap().off_lock_gate = Some(gate);
    let deleting = frame_on_a_thread(
        &state,
        "partial-removal",
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    paused.wait_for_arrival();
    post_during_removal(&state, &agent);
    paused.release();

    let failure = deleting.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(failure["ok"], false, "{failure:?}");
    assert!(root.join(crate::workspace::MANIFEST_FILE).is_file());
    assert!(!checkout.exists(), "the worktree must already be gone");
    assert!(
        opened.try_recv().is_err(),
        "the failed removal woke a damaged checkout"
    );
    assert!(!root.join(".build").exists(), "the checkout was scaffolded");
    crate::app::DeliveryRunner::drain(
        &state,
        &crate::timing::FrameClock::new().frame("test.drain"),
    );
    assert!(
        opened.try_recv().is_err(),
        "a later drain woke a damaged checkout"
    );
    assert!(!root.join(".build").exists(), "the checkout was scaffolded");
    assert_eq!(retained_turns(&state.lock().unwrap(), &agent.0), 1);
    close_state(state);

    let reopened = assert_partial_removal_hold_after_restart(tmp.path(), &agent.0, &root);
    assert_cleanup_retry_removes_workspace(
        &reopened, &workspace, &agent.0, &root, &checkout, &source,
    );
}

fn assert_partial_removal_hold_after_restart(
    state_path: &Path,
    owner: &str,
    root: &Path,
) -> Arc<AppMutex> {
    let state_root = std::fs::canonicalize(state_path).unwrap();
    let mut reopened = super::super::project_agent::rooted(&state_root)
        .with_config(state_root.join("config.json"))
        .unwrap()
        .with_task_store(state_root.join("store"))
        .unwrap();
    assert_eq!(reopened.entity_agent_root(owner).unwrap().as_path(), root);
    assert_eq!(retained_turns(&reopened, owner), 1);
    let opened = observe_agent_open(&mut reopened);
    let reopened = reopened.shared();
    crate::app::DeliveryRunner::drain(
        &reopened,
        &crate::timing::FrameClock::new().frame("test.restart_drain"),
    );
    assert_eq!(retained_turns(&reopened.lock().unwrap(), owner), 1);
    assert!(
        opened.try_recv().is_err(),
        "restart woke a damaged checkout"
    );
    assert!(
        !root.join(".build").exists(),
        "restart scaffolded a damaged checkout"
    );
    reopened
}

fn assert_cleanup_retry_removes_workspace(
    state: &Arc<AppMutex>,
    workspace: &str,
    owner: &str,
    root: &Path,
    checkout: &Path,
    source: &Path,
) {
    let marker = std::fs::read_dir(root.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".build-workspace-removing-")
        })
        .expect("the cleanup marker survives in the workspace parent");
    git_in(source, &["worktree", "unlock", checkout.to_str().unwrap()]);
    let removed = routed(
        state,
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    assert_eq!(removed["ok"], true, "{removed:?}");
    assert!(!root.exists());
    assert!(!marker.exists(), "cleanup retry left the marker behind");
    let app = state.lock().unwrap();
    assert!(!app.runs.contains_key(owner));
    assert_eq!(retained_turns(&app, owner), 0);
}

#[test]
fn removing_checkout_refuses_conversation_creation_through_its_alias() {
    let (tmp, state, project, workspace, _) = linked_workspace();
    let (root, _) = root_and_checkout(&state, &workspace);
    let alias_path = tmp.path().join("conversation-alias");
    std::os::unix::fs::symlink(&root, &alias_path).unwrap();
    let (gate, paused) = crate::app::OffLockGate::new();
    let store = {
        let mut app = state.lock().unwrap();
        let alias = crate::workspace::WorkspaceRegistry::prepare_root_adoption(
            app.workspaces.root(),
            &project,
            "conversation-alias".into(),
            "Conversation alias".into(),
            alias_path.clone(),
            "source-1".into(),
            false,
        );
        app.workspaces.install_prepared_root_adoption(alias);
        app.record_snapshot_root_observation(&alias_path, &root);
        app.off_lock_gate = Some(gate);
        assert!(app.runs.is_empty());
        app.require_store().unwrap().clone()
    };
    let deleting = frame_on_a_thread(
        &state,
        "remove-without-owner",
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    paused.wait_for_arrival();
    let conversations = ["conversation-alias", workspace.as_str()].map(|id| {
        routed(
            &state,
            "workspace.ensure_conversation",
            json!({"workspace_id": id}),
        )
    });
    paused.release();
    let deleted = deleting.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(deleted["ok"], true, "{deleted:?}");
    assert!(!root.exists());
    assert!(state.lock().unwrap().runs.is_empty(), "{conversations:?}");
    assert!(
        store.load_all_runs().unwrap().is_empty(),
        "{conversations:?}"
    );
    for conversation in conversations {
        assert_eq!(conversation["error_code"], "busy", "{conversation:?}");
    }
}

fn observe_agent_open(app: &mut AppState) -> std::sync::mpsc::Receiver<std::path::PathBuf> {
    let (signal, opened) = std::sync::mpsc::channel();
    app.session_locator_factory = Arc::new(move |cwd, _| {
        signal.send(cwd.to_path_buf()).ok();
        None
    });
    opened
}

fn post_during_removal(state: &Arc<AppMutex>, agent: &(String, String)) {
    let post = routed(
        state,
        "thread.post",
        json!({"entity_id": agent.0, "agent_id": agent.1, "body": "Hold this turn", "operation_id": "removal-post"}),
    );
    assert_eq!(post["ok"], true, "{post:?}");
}

#[test]
fn silent_start_holds_reclaim_and_delete_before_the_agent_tab_exists() {
    use super::super::runtime::frame_locks::spawns_parked_at;

    let (_tmp, state, _, workspace, task) = linked_workspace();
    finish(&state, &task);
    let agent = agent_in(&state, &workspace);
    let parked = spawns_parked_at(&state);
    let starting = frame_on_a_thread(
        &state,
        "parked-start",
        "agent.start",
        json!({"id": agent.0, "agent_id": agent.1}),
    );
    parked.wait_for_arrival();
    let (_, checkout) = root_and_checkout(&state, &workspace);
    {
        let app = state.lock().unwrap();
        let key = TabKey::agent(&app.entity_agent_root(&agent.0).unwrap(), &agent.1);
        assert!(app.delivery_queue.agent_in_flight(&key));
        assert!(app.session_registry.claim_is_held(&key));
        assert!(!app.session_registry.contains(&key));
        assert!(!app.delivery_queue.has_in_flight_at_root(&key.root));
    }
    for method in ["workspace.reclaim", "workspace.delete"] {
        let refusal = routed(&state, method, json!({"workspace_id": workspace}));
        assert_eq!(refusal["ok"], false, "{method}: {refusal:?}");
        assert!(checkout.join("README.md").is_file());
    }
    parked.release();
    let started = starting.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(started["ok"], true, "{started:?}");
    let app = state.lock().unwrap();
    let key = TabKey::agent(&app.entity_agent_root(&agent.0).unwrap(), &agent.1);
    assert!(!app.delivery_queue.agent_in_flight(&key));
    assert!(!app.session_registry.claim_is_held(&key));
}

fn start_agent(state: &Arc<AppMutex>, agent: &(String, String)) -> Value {
    routed(
        state,
        "agent.start",
        json!({"id": agent.0, "agent_id": agent.1}),
    )
}

#[test]
fn checkout_spawn_claim_and_silent_ticket_each_hold_removal() {
    let (_tmp, state, _, workspace, task) = linked_workspace();
    finish(&state, &task);
    let agent = agent_in(&state, &workspace);
    let (_, checkout) = root_and_checkout(&state, &workspace);
    let mut turn = turn_at(&checkout, &agent);
    turn.say = None;
    let key = turn.tab_key();
    let claim = state.lock().unwrap().session_registry.take_spawn_claim(key);
    assert_checkout_removal_refused(&state, &workspace);
    let ticket = {
        let mut app = state.lock().unwrap();
        app.session_registry.settle_spawn_claim(claim);
        app.delivery_queue.start(&turn)
    };
    assert_checkout_removal_refused(&state, &workspace);
    state.lock().unwrap().delivery_queue.settle(ticket);
    let deleted = routed(
        &state,
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    assert_eq!(deleted["ok"], true, "{deleted:?}");
}

fn assert_checkout_removal_refused(state: &Arc<AppMutex>, workspace: &str) {
    for method in ["workspace.reclaim", "workspace.delete"] {
        let refusal = routed(state, method, json!({"workspace_id": workspace}));
        assert_eq!(refusal["ok"], false, "{method}: {refusal:?}");
    }
}

#[test]
fn failed_removal_preserves_pending_turns_and_the_same_id_plan() {
    let (tmp, state, project, workspace, _) = linked_workspace();
    let first_run = agent_in(&state, &workspace).0;
    let (root, _) = root_and_checkout(&state, &workspace);
    let (store, deleted_run) = {
        let mut app = state.lock().unwrap();
        let deleted_run =
            seed_removal_runs_and_same_id_plan(&mut app, &first_run, &project, tmp.path());
        (app.require_store().unwrap().clone(), deleted_run)
    };
    store.writer_for_test().execute_batch(
        "CREATE TEMP TRIGGER fail_second_workspace_run_delete BEFORE DELETE ON implementations \
         WHEN (SELECT COUNT(*) FROM implementations) = 1 \
         BEGIN SELECT RAISE(ABORT,'second workspace run delete failed'); END;",
    ).unwrap();

    let failure = routed(
        &state,
        "workspace.delete",
        json!({"workspace_id": workspace}),
    );
    assert!(
        failure["error"]
            .as_str()
            .unwrap()
            .contains("second workspace run delete failed"),
        "{failure:?}"
    );
    assert!(!root.exists());
    let storage = root.parent().unwrap().parent().unwrap();
    let reopened = crate::workspace::WorkspaceRegistry::load(storage).unwrap();
    assert!(
        reopened
            .storage_anchor_for(&root)
            .checkout_cleanup_started(&root)
            .unwrap(),
        "the missing checkout must still be held after reopening the registry"
    );
    let persisted = store.load_all_runs().unwrap();
    assert_eq!(persisted.len(), 1);
    let survivor = &persisted[0].id;
    assert_ne!(survivor, &deleted_run);
    assert!(store
        .load_all_plans()
        .unwrap()
        .iter()
        .any(|plan| plan.id == deleted_run));

    let opened = assert_surviving_queues_and_observe_open(
        &mut state.lock().unwrap(),
        &deleted_run,
        survivor,
    );
    crate::app::DeliveryRunner::drain(
        &state,
        &crate::timing::FrameClock::new().frame("test.drain"),
    );
    assert!(
        opened.try_iter().all(|path| !path.starts_with(&root)),
        "the wake entered a removed checkout"
    );
    assert!(!root.exists());
    assert_eq!(retained_turns(&state.lock().unwrap(), survivor), 2);

    let agent = (survivor.clone(), persisted[0].agents[0].id.clone());
    post_during_removal(&state, &agent);
    close_state(state);
    drop(store);

    assert_reused_name_keeps_old_turn_held(tmp.path(), &project, &root, survivor);
}

fn seed_removal_runs_and_same_id_plan(
    app: &mut AppState,
    first_run: &str,
    project: &str,
    state_path: &Path,
) -> String {
    let mut copy = app.committed_run_snapshot(first_run).unwrap();
    copy.id = "other-run-in-workspace".into();
    copy.agents.clear();
    let other = crate::orchestrator::ActiveRun::reattach(&copy, ".build/plan.md".into());
    app.projects
        .bind_entity(copy.id.clone(), project.to_owned());
    app.finish_run_mutation(copy.id.clone(), other).unwrap();
    app.dispatch("agent.add", &json!({"entity_id": copy.id}))
        .unwrap();
    app.delivery_queue.clear_queued();
    let ids: Vec<_> = app.runs.keys().cloned().collect();
    assert_eq!(ids.len(), 2);
    let deleted_run = ids[0].clone();
    for owner in ids {
        let agent = app.entity_agents(&owner).unwrap().primary().unwrap();
        let location = app.entity_agent_root(&owner).unwrap();
        let conversation = agent.conversation_id().to_owned();
        let address = (owner, agent.id.clone());
        let mut pending = turn_at(&location, &address);
        pending.conversation_id = conversation.clone();
        let mut settling = turn_at(&location, &address);
        settling.conversation_id = conversation;
        app.delivery_queue.enqueue(pending);
        app.delivery_queue.enqueue_after_settle_window(settling);
    }
    let mut plan = app.orch_for(project).unwrap().create_plan(
        crate::plan::PlanId::new(deleted_run.clone()),
        "Keep this same-ID plan",
        "main",
        Default::default(),
    );
    let plan_checkout = state_path.join("plan-checkout");
    std::fs::create_dir(&plan_checkout).unwrap();
    let plan_agent = plan.agents.primary().unwrap();
    let mut plan_turn = turn_at(
        &plan_checkout,
        &(deleted_run.clone(), plan_agent.id.clone()),
    );
    plan_turn.conversation_id = plan_agent.conversation_id().to_owned();
    plan_turn.operation_id = Some("same-id-plan-turn".into());
    plan.workspace = Some(crate::orchestrator::PlanWorkspace {
        checkout: plan_checkout,
        docs_dir: state_path.join("plan-docs"),
    });
    app.finish_plan_mutation(deleted_run.clone(), plan).unwrap();
    app.delivery_queue.enqueue_after_settle_window(plan_turn);
    deleted_run
}

fn assert_surviving_queues_and_observe_open(
    app: &mut AppState,
    deleted_run: &str,
    survivor: &str,
) -> std::sync::mpsc::Receiver<std::path::PathBuf> {
    assert!(app.plans.contains_key(deleted_run));
    assert!(!app.runs.contains_key(deleted_run));
    assert!(app.runs.contains_key(survivor));
    assert_eq!(
        app.delivery_queue
            .queued()
            .filter(|turn| turn.owner == *survivor)
            .count(),
        1,
    );
    app.delivery_queue.lapse_settle_windows();
    assert_eq!(retained_turns(app, survivor), 2);
    assert!(app.delivery_queue.drain_candidates().any(|turn| {
        turn.owner == deleted_run && turn.operation_id.as_deref() == Some("same-id-plan-turn")
    }));
    observe_agent_open(app)
}

fn assert_reused_name_keeps_old_turn_held(
    state_path: &Path,
    project: &str,
    root: &Path,
    survivor: &str,
) {
    let state_root = std::fs::canonicalize(state_path).unwrap();
    let mut reopened = super::super::project_agent::rooted(&state_root)
        .with_config(state_root.join("config.json"))
        .unwrap()
        .with_task_store(state_root.join("store"))
        .unwrap();
    assert_eq!(retained_turns(&reopened, survivor), 1);
    let opened = observe_agent_open(&mut reopened);
    let reopened = reopened.shared();
    let replacement = routed(
        &reopened,
        "workspace.create",
        json!({"project_id": project, "name": "quiet", "isolation": "worktree"}),
    );
    assert_eq!(replacement["ok"], true, "{replacement:?}");
    assert_ne!(replacement["result"]["root"], json!(root));
    let replacement_id = replacement["result"]["workspace_id"].as_str().unwrap();
    let written = write_readme(&reopened, replacement_id);
    assert_eq!(written["ok"], true, "{written:?}");
    crate::app::DeliveryRunner::drain(
        &reopened,
        &crate::timing::FrameClock::new().frame("test.restart_drain"),
    );
    assert_eq!(retained_turns(&reopened.lock().unwrap(), survivor), 1);
    assert!(
        opened.try_recv().is_err(),
        "restart woke the retired checkout"
    );
    assert!(!root.exists(), "the surviving owner still names this root");
}

fn retained_turns(app: &AppState, owner: &str) -> usize {
    app.delivery_queue
        .drain_candidates()
        .filter(|turn| turn.owner == owner)
        .count()
}

#[cfg(target_os = "linux")]
#[test]
fn long_cleanup_marker_path_keeps_old_owner_out_of_a_reused_checkout() {
    use crate::reclaim::containment::WorkspaceBoundary;
    use crate::workspace::WorkspaceRegistry;
    use std::fs;

    let temp = tempfile::tempdir().unwrap();
    let state_root = fs::canonicalize(temp.path()).unwrap();
    let mut app = super::super::project_agent::rooted(&state_root)
        .with_task_store(state_root.join("store"))
        .unwrap();
    let source = state_root.join("source");
    fs::create_dir(&source).unwrap();
    let project = super::super::project_agent::added_project(&mut app, &source);
    let mut storage = state_root.join("managed");
    // The checkout and manifest fit in PATH_MAX. The marker's longer name does not.
    let storage_len = 4010 - project.len() - 1;
    while storage.as_os_str().len() < storage_len {
        let remaining = storage_len - storage.as_os_str().len();
        storage.push("d".repeat(if remaining > 201 { 199 } else { remaining - 1 }));
    }
    app.workspaces = WorkspaceRegistry::empty(storage);
    let workspace = super::super::project_agent::workspace(&mut app, &project, "quiet");
    let opened = observe_agent_open(&mut app);
    let state = app.shared();
    let agent = agent_in(&state, &workspace);
    let root = state.lock().unwrap().entity_agent_root(&agent.0).unwrap();
    let anchor = state.lock().unwrap().workspaces.storage_anchor_for(&root);
    let boundary = WorkspaceBoundary::new(anchor, &root, Vec::new()).unwrap();
    let pinned = boundary.validate_removal().unwrap();
    pinned.mark_cleanup_started().unwrap();
    pinned
        .remove_workspace(&crate::reclaim::Budget::new(
            100,
            Duration::from_secs(30),
            Default::default(),
        ))
        .unwrap();
    assert!(!root.exists());

    // Model a surviving owner after filesystem removal and a failed durable
    // delete. Normal creation must choose a different root.
    let replacement = routed(
        &state,
        "workspace.create",
        json!({"project_id": project, "name": "quiet", "isolation": "worktree"}),
    );
    let allocated_held_root = root.exists();

    // Also exercise delivery independently of the allocator. Even if the
    // directory appears again on disk, the surviving owner must stay held.
    fs::create_dir_all(&root).unwrap();
    post_during_removal(&state, &agent);
    let attempted_open = opened.try_recv();
    assert!(
        !allocated_held_root && attempted_open.is_err(),
        "allocated held root: {allocated_held_root}, locator called: {}, replacement: {replacement:?}",
        attempted_open.is_ok(),
    );
    assert_eq!(replacement["ok"], true, "{replacement:?}");
    assert_eq!(
        replacement["result"]["root"],
        json!(root.with_file_name("quiet-2"))
    );
    assert!(!root.join(".build").exists());
    assert_eq!(retained_turns(&state.lock().unwrap(), &agent.0), 1);
}
