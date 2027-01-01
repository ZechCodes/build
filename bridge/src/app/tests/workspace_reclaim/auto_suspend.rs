use super::*;

fn automatic() -> ReclaimPolicy {
    ReclaimPolicy {
        auto_suspend: true,
        ..at_nine()
    }
}

fn workspace_row(state: &Arc<AppMutex>, id: &str) -> crate::workspace::Workspace {
    state.lock().unwrap().workspaces.get(id).unwrap().clone()
}

#[test]
fn workspace_reclaim_auto_suspension_keeps_the_user_lock_and_reports_the_space_once() {
    let (_tmp, state, project, ws, _linked_open_task) = linked_workspace();
    let locked = call(
        &state,
        "workspace.set_locked",
        json!({ "workspace_id": ws, "locked": true }),
    );
    assert_eq!(locked["result"]["locked"], true, "{locked}");
    let day = quiet_day();
    let policy = automatic();
    AppState::sweep_workspaces(&state, &policy, day + 8 * HOUR_MS);
    assert!(workspace_row(&state, &ws).suspension.is_none());
    AppState::sweep_workspaces(&state, &policy, day + 9 * HOUR_MS);
    let row = workspace_row(&state, &ws);
    let record = row
        .suspension
        .as_ref()
        .expect("a quiet workspace was suspended");
    assert!(record.user_locked);
    {
        let app = state.lock().unwrap();
        app.reconcile_device_lifecycle().unwrap();
        let store = app.store.as_ref().unwrap();
        let synced = crate::app::tests::workspace_suspension::synced_workspace(store, &ws);
        assert_eq!(synced["status"], "suspended");
        assert_eq!(synced["locked"], true);
        assert_eq!(
            synced["suspension_size"]["freed_bytes"],
            record.space.freed_bytes
        );
        assert!(synced.get("suspension").is_none());
    }

    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("quiet"), "{}", notices[0]);
    assert!(notices[0].contains("freed"), "{}", notices[0]);
    assert!(
        notices[0].contains("Message or assign its agent, or resume it"),
        "{}",
        notices[0]
    );

    AppState::sweep_workspaces(&state, &policy, day + DAY_MS + 9 * HOUR_MS);
    assert_eq!(project_agent_notices(&state, &project), notices);
}

#[test]
fn workspace_reclaim_auto_suspension_reports_dirty_git_without_holding_back_another_workspace() {
    let (_tmp, state, project, dirty, _task) = linked_workspace();
    let checkout = workspace_row(&state, &dirty).directories[0].path.clone();
    let tracked = std::process::Command::new("git")
        .args(["ls-files", "-z"])
        .current_dir(&checkout)
        .output()
        .unwrap();
    assert!(tracked.status.success());
    let file = tracked
        .stdout
        .split(|byte| *byte == 0)
        .find(|name| !name.is_empty())
        .unwrap();
    let file = checkout.join(std::str::from_utf8(file).unwrap());
    std::fs::write(&file, "keep this local edit").unwrap();
    let clean = workspace(&mut state.lock().unwrap(), &project, "clean");
    AppState::sweep_workspaces(&state, &automatic(), quiet_day() + 9 * HOUR_MS);

    assert!(workspace_row(&state, &dirty).suspension.is_none());
    assert_eq!(
        std::fs::read_to_string(file).unwrap(),
        "keep this local edit"
    );
    assert!(workspace_row(&state, &clean).suspension.is_some());
    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("couldn't suspend automatically"),
        "{}",
        notices[0]
    );
    assert!(notices[0].contains("unstaged"), "{}", notices[0]);
    assert!(notices[0].contains("clean"), "{}", notices[0]);
}

#[test]
fn workspace_reclaim_auto_suspension_reports_a_failure_after_the_final_move() {
    let (_tmp, state, project, ws, task) = linked_workspace();
    let checkout = workspace_row(&state, &ws).directories[0].path.clone();
    let due = quiet_day() + 9 * HOUR_MS;
    crate::workspace::suspension::after_retained_move_for_test(|discard| {
        std::fs::write(discard.join("late-edit"), b"preserve this write").unwrap();
    });

    let (size_state, size_ws) = (state.clone(), ws.clone());
    crate::app::workspaces::before_idle_digest_for_test(move || {
        assert!(workspace_row(&size_state, &size_ws).suspension.is_none());
        let queued = call(
            &size_state,
            "workspace.measure_sizes",
            json!({ "workspace_ids": [size_ws] }),
        );
        assert_eq!(queued["result"]["queued"], json!([size_ws]), "{queued}");
        assert!(AppState::measure_next_workspace_size(&size_state, due + 1));
        let measured = lifecycle(&size_state, &size_ws);
        assert_eq!(measured["size_measured_at_ms"], due + 1, "{measured}");
        assert_eq!(measured["idle"], false, "{measured}");
    });

    AppState::sweep_workspaces(&state, &automatic(), due);

    assert!(workspace_row(&state, &ws).suspension.is_none());
    assert_eq!(
        std::fs::read(checkout.join("late-edit")).unwrap(),
        b"preserve this write"
    );
    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1, "{notices:?}");
    let notice = &notices[0];
    assert!(
        notice.contains("couldn't suspend automatically"),
        "{notice}"
    );
    assert!(notice.contains("changed after the final move"), "{notice}");
    AppState::sweep_workspaces(&state, &automatic(), due + HOUR_MS);
    assert_eq!(project_agent_notices(&state, &project), notices);
    AppState::sweep_workspaces(&state, &automatic(), due + DAY_MS);
    assert_eq!(project_agent_notices(&state, &project).len(), 2);
    let notices_on_the_task = timeline_kinds(&state, &task)
        .iter()
        .filter(|entry| entry["kind"] == "workspace_idle")
        .count();
    assert_eq!(notices_on_the_task, 1);
}

#[test]
fn workspace_reclaim_reports_unfinished_suspension_recovery_despite_new_activity() {
    let (_tmp, state, project, ws, _task) = linked_workspace();
    let checkout = workspace_row(&state, &ws).directories[0].path.clone();
    let due = quiet_day() + 9 * HOUR_MS;
    let ensured = call(
        &state,
        "workspace.ensure_conversation",
        json!({ "workspace_id": ws }),
    );
    let owner = ensured["result"]["run_id"].as_str().unwrap().to_owned();
    let obstruction = checkout.clone();
    crate::workspace::suspension::after_retained_move_for_test(move |discard| {
        std::fs::write(discard.join("late-edit"), b"preserve this write").unwrap();
        std::fs::create_dir(&obstruction).unwrap();
        std::fs::write(obstruction.join("obstruction"), b"leave this in place").unwrap();
    });
    let activity_state = state.clone();
    let activity_ws = ws.clone();
    crate::app::workspaces::before_idle_digest_for_test(move || {
        let row = workspace_row(&activity_state, &activity_ws);
        assert!(row.suspension.is_some(), "failed rollback leaves a journal");
        let mut app = activity_state.lock().unwrap();
        assert_eq!(
            app.workspace_conversation_owner(&row).as_deref(),
            Some(owner.as_str())
        );
        app.session_summaries
            .entry(owner)
            .or_default()
            .last_activity_ms = Some(due);
    });

    AppState::sweep_workspaces(&state, &automatic(), due);

    assert!(workspace_row(&state, &ws).suspension.is_some());
    assert_eq!(
        std::fs::read(checkout.join("obstruction")).unwrap(),
        b"leave this in place"
    );
    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1, "{notices:?}");
    assert!(
        notices[0].contains("Recovery needs attention"),
        "{notices:?}"
    );
}

#[test]
fn workspace_reclaim_auto_suspension_report_survives_restart_after_suspend_and_before_delivery() {
    let (tmp, state, project, ws, _task) = linked_workspace();
    let blocker = block_project_agent(&state, &project);
    let due = quiet_day() + 9 * HOUR_MS;
    AppState::sweep_workspaces(&state, &automatic(), due);
    assert!(workspace_row(&state, &ws).suspension.is_some());
    assert!(digest_days_stored(&state).is_empty());
    drop(state);

    std::fs::remove_file(blocker).unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let reopened = rooted(&state_root)
        .with_config(state_root.join("config.json"))
        .unwrap()
        .with_task_store(state_root.join("store"))
        .unwrap();
    let reopened = Arc::new(AppMutex::new(reopened));
    AppState::sweep_workspaces(&reopened, &automatic(), due + HOUR_MS);
    let notices = project_agent_notices(&reopened, &project);
    assert_eq!(notices.len(), 1);
    assert!(notices[0].contains("freed"), "{}", notices[0]);
    AppState::sweep_workspaces(&reopened, &automatic(), due + 2 * HOUR_MS);
    assert_eq!(project_agent_notices(&reopened, &project), notices);
}

#[test]
fn workspace_reclaim_auto_suspension_opt_out_is_reported_and_survives_manual_suspend_and_resume() {
    let (_tmp, state, project, ws, _task) = linked_workspace();
    let setting = call(
        &state,
        "workspace.set_auto_suspend",
        json!({ "workspace_id": ws, "enabled": false }),
    );
    assert_eq!(setting["result"]["auto_suspend"], false, "{setting}");
    AppState::sweep_workspaces(&state, &automatic(), quiet_day() + 9 * HOUR_MS);
    assert!(workspace_row(&state, &ws).suspension.is_none());
    let report = project_agent_notices(&state, &project);
    assert_eq!(report.len(), 1);
    assert!(report[0].contains("opted out"), "{}", report[0]);
    assert!(!report[0].contains("couldn't suspend"), "{}", report[0]);

    for method in ["workspace.suspend", "workspace.resume"] {
        let response = call(&state, method, json!({ "workspace_id": ws }));
        assert_eq!(response["ok"], true, "{response}");
        let workspace = call(&state, "workspace.get", json!({ "workspace_id": ws }));
        assert_eq!(workspace["result"]["auto_suspend"], false, "{workspace}");
    }
}

#[test]
fn workspace_reclaim_auto_suspension_rechecks_activity_after_claiming() {
    let (_tmp, state, project, ws, _task) = linked_workspace();
    let due = quiet_day() + 9 * HOUR_MS;
    let root = workspace_row(&state, &ws).root;
    let file = root.join("local-activity");
    let edited = file.clone();
    crate::app::workspaces::before_auto_suspend_inspection(move || {
        std::fs::write(&edited, b"new activity").unwrap();
        let at = std::time::UNIX_EPOCH + std::time::Duration::from_millis(due as u64);
        std::fs::File::open(edited)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(at))
            .unwrap();
    });

    AppState::sweep_workspaces(&state, &automatic(), due);
    assert!(workspace_row(&state, &ws).suspension.is_none());
    assert_eq!(std::fs::read(file).unwrap(), b"new activity");
    assert!(project_agent_notices(&state, &project).is_empty());
}

#[test]
fn workspace_reclaim_preserves_the_auto_suspension_report_after_manual_resume() {
    let (_tmp, state, project, ws, _task) = linked_workspace();
    let blocker = block_project_agent(&state, &project);
    let due = quiet_day() + 9 * HOUR_MS;
    AppState::sweep_workspaces(&state, &automatic(), due);
    assert!(workspace_row(&state, &ws).suspension.is_some());
    let resumed = call(&state, "workspace.resume", json!({ "workspace_id": ws }));
    assert_eq!(resumed["ok"], true, "{resumed}");
    let row = workspace_row(&state, &ws);
    let resumed_at = row.resumed_at_ms().expect("resume is recorded");
    let manifest: crate::workspace::Workspace = serde_json::from_slice(
        &std::fs::read(row.root.join(crate::workspace::MANIFEST_FILE)).unwrap(),
    )
    .unwrap();
    assert_eq!(manifest.resumed_at_ms(), Some(resumed_at));
    std::fs::remove_file(blocker).unwrap();

    AppState::sweep_workspaces(&state, &automatic(), due + HOUR_MS);
    assert!(workspace_row(&state, &ws).suspension.is_none());
    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("It has since resumed."),
        "{}",
        notices[0]
    );
}

#[test]
fn workspace_reclaim_report_does_not_say_resumed_after_manual_resuspension() {
    let (_tmp, state, project, ws, _task) = linked_workspace();
    let blocker = block_project_agent(&state, &project);
    let due = quiet_day() + 9 * HOUR_MS;
    AppState::sweep_workspaces(&state, &automatic(), due);
    assert!(workspace_row(&state, &ws).suspension.is_some());

    for method in ["workspace.resume", "workspace.suspend"] {
        let response = call(&state, method, json!({ "workspace_id": ws }));
        assert_eq!(response["ok"], true, "{response}");
    }
    assert!(workspace_row(&state, &ws).suspension.is_some());
    std::fs::remove_file(blocker).unwrap();

    AppState::sweep_workspaces(&state, &automatic(), due + HOUR_MS);
    let notices = project_agent_notices(&state, &project);
    assert_eq!(notices.len(), 1);
    assert!(
        notices[0].contains("Suspended automatically"),
        "{notices:?}"
    );
    assert!(!notices[0].contains("It has since resumed."), "{notices:?}");
}
