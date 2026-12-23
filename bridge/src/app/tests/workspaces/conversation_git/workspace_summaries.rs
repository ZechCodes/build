use super::*;
use crate::app::snapshot_projection::summary_counts;

#[test]
fn workspace_summaries_observe_agent_statuses_once_for_all_roots() {
    for size in [8, 32] {
        let (_tmp, mut state, _) = ownership_fixture(size, false);
        for number in 0..size {
            let owner = format!("run-{number:02}");
            let agent = format!("agent-{number:02}");
            let root = state.runs[&owner].worktree.path.clone();
            let key = crate::app::TabKey::agent(&root, &agent);
            let status = if number.is_multiple_of(2) {
                crate::harness::AgentStatus::Working
            } else {
                crate::harness::AgentStatus::Waiting
            };
            state.session_registry.test_insert_tab(
                key,
                dictated_agent_tab(&root, &owner, &agent, DictatedSession::reporting(status)),
            );
        }
        state.initialize_snapshot_projection();
        let (board, count) = summary_counts::measure(|| state.board_snapshot());
        for summary in board["workspace_summaries"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| {
                row["workspace_id"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("workspace-"))
            })
        {
            let id = summary["workspace_id"].as_str().unwrap();
            let number: usize = id.strip_prefix("workspace-").unwrap().parse().unwrap();
            let blockers = summary["finish_blockers"].as_array().unwrap();
            assert_eq!(
                blockers.contains(&json!(crate::workspace::FINISH_BLOCKER_AGENT_WORKING)),
                number.is_multiple_of(2),
                "{summary}"
            );
        }
        eprintln!("{size} workspaces / {size} sessions: {count:?}");
        assert!(
            count.statuses <= 3 * size,
            "repeated status observations: {count:?}"
        );
    }
}

#[test]
fn workspace_summaries_keep_working_aliases_delivery_and_fresh_statuses() {
    let (tmp, mut state, _) = ownership_fixture(4, false);
    let root = state.runs["run-00"].worktree.path.clone();
    #[cfg(unix)]
    let alias = {
        let alias = tmp.path().join("root-alias");
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        alias
    };
    #[cfg(not(unix))]
    let alias = root.clone();
    for (number, path, status, live) in [
        (0, root.clone(), crate::harness::AgentStatus::Waiting, true),
        (1, alias, crate::harness::AgentStatus::Working, true),
        (
            2,
            state.runs["run-02"].worktree.path.clone(),
            crate::harness::AgentStatus::Working,
            false,
        ),
    ] {
        let agent = format!("agent-{number}");
        let mut tab =
            dictated_agent_tab(&path, "run-00", &agent, DictatedSession::reporting(status));
        tab.live = live;
        state
            .session_registry
            .test_insert_tab(crate::app::TabKey::agent(&path, &agent), tab);
    }
    let turn = crate::app::PendingAgentTurn {
        operation_id: None,
        root: state.runs["run-01"].worktree.path.clone(),
        owner: "run-01".into(),
        agent_id: "delivery-agent".into(),
        conversation_id: "delivery-agent".into(),
        model_choice: Default::default(),
        choice_revision: 0,
        interrupt: false,
        say: Some(crate::app::TurnText {
            attachments: Default::default(),
            kind: None,
            cold: "hello".into(),
            warm: "hello".into(),
        }),
        phase: "task_notice",
        wants_catch_up: false,
        survives_refusal: false,
    };
    let ticket = state.delivery_queue.start(&turn);
    state.initialize_snapshot_projection();
    assert_working_blockers(&state, &[true, true, false, false]);
    state.delivery_queue.settle(ticket);
    let alias_key = state
        .session_registry
        .agent_working_roots()
        .into_iter()
        .find(|(_, working)| *working)
        .unwrap()
        .0;
    state
        .session_registry
        .test_tab_mut(&crate::app::TabKey::agent(&alias_key, "agent-1"))
        .unwrap()
        .live = false;
    assert_working_blockers(&state, &[false, false, false, false]);
}

fn assert_working_blockers(state: &AppState, expected: &[bool]) {
    let board = state.board_snapshot();
    let summaries = board["workspace_summaries"].as_array().unwrap();
    assert_eq!(
        summaries
            .iter()
            .filter(|row| row["workspace_id"]
                .as_str()
                .is_some_and(|id| id.starts_with("workspace-")))
            .count(),
        expected.len()
    );
    for (number, working) in expected.iter().enumerate() {
        let id = format!("workspace-{number:02}");
        let row = summaries
            .iter()
            .find(|row| row["workspace_id"] == id)
            .unwrap();
        assert_eq!(
            row["finish_blockers"]
                .as_array()
                .unwrap()
                .contains(&json!(crate::workspace::FINISH_BLOCKER_AGENT_WORKING)),
            *working,
            "{row}"
        );
    }
}

#[test]
fn physical_capture_and_install_collect_tab_paths_without_polling_agent_status() {
    let (tmp, mut state, _) = ownership_fixture(4, false);
    state.initialize_snapshot_projection();
    let root = tmp.path().join("tab-only-root");
    std::fs::create_dir(&root).unwrap();
    state.session_registry.test_insert_tab(
        crate::app::TabKey::agent(&root, "agent-00"),
        dictated_agent_tab(
            &root,
            "run-00",
            "agent-00",
            DictatedSession::reporting(crate::harness::AgentStatus::Working),
        ),
    );
    let (capture, before) = summary_counts::measure(|| state.capture_snapshot_observations());
    let observed = capture.load();
    let (_, after) = summary_counts::measure(|| state.install_snapshot_observations(observed));
    assert!(state.snapshot_path_exists(&root));
    assert_eq!((before.statuses, after.statuses), (0, 0));
}

fn periodic_publish(app: &AppState) {
    let candidate = {
        let _ownership = app.begin_snapshot_ownership();
        app.capture_periodic_projection().unwrap()
    };
    app.publish_prepared_snapshot_projection(candidate.assemble());
}

fn published_summaries(app: &AppState) -> Value {
    app.read_view.load().get_owned("board.list", "").unwrap()["workspace_summaries"].clone()
}

fn check_summary_work(app: &AppState, visits: usize, publish: impl FnOnce()) -> Value {
    let (_, work) = summary_counts::measure(publish);
    let published = published_summaries(app);
    assert_eq!(published, app.board_snapshot()["workspace_summaries"]);
    assert_eq!((work.inputs, work.renders), (visits, visits), "{work:?}");
    published
}

fn summary_row<'a>(summaries: &'a Value, id: &str) -> &'a Value {
    summaries
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["workspace_id"] == id)
        .unwrap()
}

#[test]
fn summary_cache_changes_visit_only_the_changed_workspace() {
    let (_tmp, mut app, _) = ownership_fixture(16, false);
    app.initialize_snapshot_projection();
    let workspace = "workspace-03";
    let memberships = app.workspace_summary_memberships();
    let repositories = memberships
        .iter()
        .find(|(id, _)| id == workspace)
        .unwrap()
        .1
        .clone();
    let summary = json!({"pushes": 7, "dirty": false});
    let entry = || crate::app::board_index::DiffCacheEntry::WorkspaceSummary {
        workspace_id: workspace.into(),
        repositories: repositories.clone(),
        summary: summary.clone(),
    };

    check_summary_work(&app, 0, || app.publish_owner_snapshot_projection("run-00"));
    let previous = app.read_view.load();
    app.install_diff_entry(entry());
    let installed = check_summary_work(&app, 1, || periodic_publish(&app));
    assert_eq!(summary_row(&installed, workspace)["work_summary"], summary);
    let retained = previous.get_owned("board.list", "").unwrap();
    assert_ne!(
        summary_row(&retained["workspace_summaries"], workspace)["work_summary"],
        summary,
    );

    // Timing a cache entry again does not alter its published input.
    app.install_diff_entry(entry());
    check_summary_work(&app, 0, || app.publish_owner_snapshot_projection("run-00"));
    let keep = memberships
        .into_iter()
        .filter(|(id, _)| id != workspace)
        .collect::<Vec<_>>();
    app.sync_workspace_summaries(&keep);
    let evicted = check_summary_work(&app, 1, || app.publish_owner_snapshot_projection("run-00"));
    assert!(summary_row(&evicted, workspace)["work_summary"].is_null());
}

fn has_working_blocker(summaries: &Value, workspace: &str) -> bool {
    summary_row(summaries, workspace)["finish_blockers"]
        .as_array()
        .unwrap()
        .contains(&json!(crate::workspace::FINISH_BLOCKER_AGENT_WORKING))
}

#[test]
fn summary_working_roots_track_shared_workspaces_and_layout_fallback() {
    use crate::harness::{AgentStatus, SessionStatusSnapshot};

    let (_tmp, mut app, _) = ownership_fixture(8, false);
    let root = app.runs["run-00"].worktree.path.clone();
    let project = app.projects.project_id_of("run-00").unwrap().to_owned();
    let (sender, receiver) =
        tokio::sync::watch::channel(SessionStatusSnapshot::new(AgentStatus::Waiting));
    app.session_registry.test_insert_tab(
        crate::app::TabKey::agent(&root, "shared-root-agent"),
        dictated_agent_tab(
            &root,
            "run-00",
            "shared-root-agent",
            DictatedSession::reporting(AgentStatus::Waiting).watching_status(receiver),
        ),
    );
    app.initialize_snapshot_projection();
    let alias = "summary-root-alias";
    app.workspaces.adopt_root(
        &project,
        alias.into(),
        alias.into(),
        root,
        "source-1".into(),
        false,
    );
    let count = app.workspaces.iter().len();
    check_summary_work(&app, count, || {
        app.publish_owner_snapshot_projection("run-07")
    });
    sender.send_replace(SessionStatusSnapshot::new(AgentStatus::Working));

    let working = check_summary_work(&app, 2, || app.publish_owner_snapshot_projection("run-07"));
    assert!(has_working_blocker(&working, "workspace-00"));
    assert!(has_working_blocker(&working, alias));
    assert!(!has_working_blocker(&working, "workspace-01"));
    let mut moved = app.workspaces.get(alias).unwrap().clone();
    moved.root = app.runs["run-01"].worktree.path.clone();
    moved.directories[0].path = moved.root.clone();
    app.workspaces.forget(alias);
    app.workspaces.install_prepared_root_adoption(moved);
    let moved = check_summary_work(&app, count, || periodic_publish(&app));
    assert!(has_working_blocker(&moved, "workspace-00"));
    assert!(!has_working_blocker(&moved, alias));

    sender.send_replace(SessionStatusSnapshot::new(AgentStatus::Waiting));
    let waiting = check_summary_work(&app, 1, || periodic_publish(&app));
    assert!(!has_working_blocker(&waiting, "workspace-00"));
    app.workspaces.forget(alias);
    let removed = check_summary_work(&app, count - 1, || periodic_publish(&app));
    assert!(removed
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["workspace_id"] != alias));
}
