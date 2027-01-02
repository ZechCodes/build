use super::project_agent::{added_project, rooted, workspace};
use super::*;

fn git_answer(path: &Path, args: &[&str]) -> String {
    crate::git_process::run_git(path, args)
        .unwrap()
        .trim()
        .to_owned()
}

#[test]
fn suspension_round_trip_keeps_path_conversation_and_unknown_ignored_files() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    git_in(&source, &["config", "user.name", "Build Test"]);
    git_in(&source, &["config", "user.email", "build@example.test"]);
    std::fs::write(source.join(".gitignore"), ".env\nnode_modules/\n").unwrap();
    git_in(&source, &["add", ".gitignore"]);
    git_in(&source, &["commit", "-m", "Ignore local files"]);
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "recoverable");
    let ws = app.workspaces.get(&id).unwrap().clone();
    let checkout = &ws.directories[0].path;
    let branch = git_answer(checkout, &["branch", "--show-current"]);
    let head = git_answer(checkout, &["rev-parse", "HEAD"]);
    std::fs::write(checkout.join(".env"), "fixture setting").unwrap();
    std::fs::create_dir(checkout.join("node_modules")).unwrap();
    std::fs::write(checkout.join("node_modules/dependency"), vec![0; 8192]).unwrap();

    let params = json!({ "workspace_id": id });
    let owner = app.handle(req("workspace.ensure_conversation", params.clone()));
    assert_eq!(owner["ok"], true, "{owner}");
    assert!(app.worktree_roots().values().any(|root| root == checkout));
    let repositories = vec![checkout.clone()];
    let cached_summary = seed_workspace_summary(&mut app, &id, &repositories);
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_suspension_space(&suspended);
    assert!(!checkout.exists());
    assert!(ws.root.is_dir());
    assert!(!app
        .worktree_roots()
        .values()
        .any(|root| root.starts_with(&ws.root)));
    let listed = app.handle(req("workspace.list", json!({ "project_id": project })));
    assert_eq!(
        listed["result"]["workspaces"][0]["status"], "suspended",
        "{listed}"
    );
    assert_eq!(
        app.handle(req("workspace.ensure_conversation", params.clone()))["result"]["run_id"],
        owner["result"]["run_id"]
    );

    assert_workspace_summary_paused(&mut app, &id, &repositories, &cached_summary);

    let deletion = app.handle(req("workspace.delete", params.clone()));
    assert_eq!(deletion["error_code"], "locked", "{deletion}");
    assert_eq!(
        deletion["error"],
        "Resume the workspace before deleting it."
    );

    let resumed = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_restored_checkout(&app, checkout, &branch, &head);
    assert_eq!(
        app.handle(req("workspace.ensure_conversation", params))["result"]["run_id"],
        owner["result"]["run_id"]
    );
}

fn assert_suspension_space(suspended: &Value) {
    assert_eq!(suspended["ok"], true, "{suspended}");
    let result = &suspended["result"];
    assert!(result["before_bytes"].as_u64().unwrap() >= 8192, "{result}");
    assert!(result["freed_bytes"].as_u64().unwrap() >= 8192, "{result}");
    assert!(result["retained_bytes"].as_u64().unwrap() > 0, "{result}");
}

#[test]
fn suspension_preserves_the_users_lock_and_keeps_removal_blocked() {
    for locked in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let (_source_home, source) = init_repo();
        let mut app = rooted(tmp.path());
        let store = crate::store::Store::new(tmp.path().join("device-store")).unwrap();
        app.store = Some(store.clone());
        let project = added_project(&mut app, &source);
        let id = workspace(&mut app, &project, "lock-round-trip");
        let changed = app.handle(req(
            "workspace.set_locked",
            json!({ "workspace_id": id, "locked": locked }),
        ));
        assert_eq!(changed["ok"], true, "{changed}");
        let params = json!({ "workspace_id": id });
        let suspended = app.handle(req("workspace.suspend", params.clone()));
        assert_eq!(suspended["ok"], true, "{suspended}");
        let listed = app.handle(req("workspace.list", json!({ "project_id": project })));
        assert_eq!(listed["result"]["workspaces"][0]["locked"], locked);
        app.reconcile_device_lifecycle().unwrap();
        assert_eq!(synced_workspace(&store, &id)["locked"], locked);
        for method in ["workspace.delete", "workspace.reclaim"] {
            let refused = app.handle(req(method, params.clone()));
            assert_ne!(refused["ok"], true, "{refused}");
        }
        let resumed = app.handle(req("workspace.resume", params));
        assert_eq!(resumed["ok"], true, "{resumed}");
        assert_eq!(app.workspaces.get(&id).unwrap().locked, locked);
    }
}

fn assert_restored_checkout(app: &AppState, checkout: &Path, branch: &str, head: &str) {
    assert!(app.worktree_roots().values().any(|root| root == checkout));
    assert_eq!(git_answer(checkout, &["branch", "--show-current"]), branch);
    assert_eq!(git_answer(checkout, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        std::fs::read(checkout.join(".env")).unwrap(),
        b"fixture setting"
    );
    assert!(!checkout.join("node_modules").exists());
}

#[test]
fn suspension_skips_queued_size_walks_during_transitions_and_while_suspended() {
    use super::workspace_reclaim::{call, lifecycle, linked_workspace, now_ms};
    use crate::app::workspaces::suspension::Action;

    let (_tmp, state, _project, id, _task) = linked_workspace();
    let request = json!({ "workspace_ids": [id] });
    let params = json!({ "workspace_id": id });

    // Queue before the suspension is admitted, while the full tree still exists.
    let asked = call(&state, "workspace.measure_sizes", request.clone());
    assert_eq!(asked["result"]["queued"], json!([id]), "{asked}");
    let hold = state
        .lock()
        .unwrap()
        .workspace_suspension(&id, Action::Suspend)
        .unwrap();
    assert!(AppState::measure_next_workspace_size(&state, now_ms()));
    assert!(lifecycle(&state, &id)["size_measured_at_ms"].is_null());
    drop(hold);
    state
        .lock()
        .unwrap()
        .release_workspace_reservation_for_test(&id);

    let asked = call(&state, "workspace.measure_sizes", request.clone());
    assert_eq!(asked["result"]["queued"], json!([id]), "{asked}");
    let suspended = call(&state, "workspace.suspend", params.clone());
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert!(AppState::measure_next_workspace_size(&state, now_ms()));
    assert!(lifecycle(&state, &id)["size_measured_at_ms"].is_null());

    let resumed = call(&state, "workspace.resume", params);
    assert_eq!(resumed["ok"], true, "{resumed}");
    let asked = call(&state, "workspace.measure_sizes", request);
    assert_eq!(asked["result"]["queued"], json!([id]), "{asked}");
    assert!(AppState::measure_next_workspace_size(&state, now_ms()));
    assert!(lifecycle(&state, &id)["size_measured_at_ms"].is_number());
}

fn seed_workspace_summary(app: &mut AppState, id: &str, repositories: &[PathBuf]) -> Value {
    use crate::app::board::cache::DiffCacheEntry;

    app.sync_workspace_summaries(&app.workspace_summary_memberships());
    let summary = json!({ "clean": true });
    app.store_diff_entry(DiffCacheEntry::WorkspaceSummary {
        workspace_id: id.to_string(),
        repositories: repositories.to_vec(),
        summary: summary.clone(),
    });
    assert_eq!(
        app.workspace_summary_of(id, repositories).unwrap().1,
        &summary
    );
    summary
}

fn assert_workspace_summary_paused(
    app: &mut AppState,
    id: &str,
    repositories: &[PathBuf],
    cached: &Value,
) {
    use crate::app::board::cache::DiffCacheRefresh;
    use crate::app::checkout_counts::Reuse;

    let refresh = app.workspace_summary_refresh(id, repositories.to_vec());
    assert!(app.claim_diff_refresh(refresh, Reuse::Never).is_none());
    app.capture_snapshot_board_warmup();
    assert_eq!(
        app.workspace_summary_of(id, repositories).unwrap().1,
        cached
    );
    // An empty cache on a fresh bridge must skip the same suspended checkout.
    app.sync_workspace_summaries(&[]);
    assert!(app.capture_snapshot_board_warmup().iter().all(|job| {
        !matches!(job, DiffCacheRefresh::WorkspaceSummary { workspace_id, .. } if workspace_id == id)
    }));
}

#[test]
fn suspension_reports_dirty_checkout_and_stash_before_changing_files() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "blocked");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    let branch = git_answer(&checkout, &["branch", "--show-current"]);
    git_in(&source, &["worktree", "remove", checkout.to_str().unwrap()]);
    git_in(
        &source,
        &[
            "clone",
            "--branch",
            &branch,
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    std::fs::write(checkout.join("stashed"), "local work").unwrap();
    git_in(&checkout, &["stash", "--include-untracked"]);
    std::fs::write(checkout.join("untracked"), "more work").unwrap();

    let locked = app.handle(req(
        "workspace.set_locked",
        json!({ "workspace_id": id, "locked": true }),
    ));
    assert_eq!(locked["ok"], true, "{locked}");
    let refused = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));
    assert_eq!(refused["ok"], false, "{refused}");
    let error = refused.to_string();
    for reason in ["untracked", "stash"] {
        assert!(error.contains(reason), "{reason} is missing from {refused}");
    }
    assert_eq!(
        std::fs::read(checkout.join("untracked")).unwrap(),
        b"more work"
    );
    assert!(git_answer(&checkout, &["stash", "list"]).contains("WIP"));
}

#[tokio::test]
async fn suspension_refuses_a_working_agent_then_stops_the_workspace_terminal() {
    use super::support::{agent_pid, call, insert_agent_tab, qa_state, DictatedSession};
    use crate::harness::{AgentStatus, SessionStatusSnapshot};

    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = qa_state(&source, tmp.path());
    app.term_shell = "/bin/sh".into();
    let project = app.project_at(0).id.clone();
    let id = workspace(&mut app, &project, "working");
    let ws = app.workspaces.get(&id).unwrap().clone();
    let checkout = &ws.directories[0];
    let params = json!({ "workspace_id": id });
    let owner = app.handle(req("workspace.ensure_conversation", params.clone()));
    let owner = owner["result"]["entity_id"].as_str().unwrap();
    let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
    let agent = added["result"]["agent"]["id"].as_str().unwrap();
    let (status, observed) =
        tokio::sync::watch::channel(SessionStatusSnapshot::new(AgentStatus::Working));
    let agent_tab = insert_agent_tab(
        &mut app,
        &ws.root,
        owner,
        agent,
        DictatedSession::reporting(AgentStatus::Working).watching_status(observed),
    );
    let state = app.shared();
    let handler = AppState::handler(Arc::clone(&state));
    let term = call(
        &handler,
        "term.create",
        json!({ "workspace_id": id, "source_id": checkout.source_id }),
    );
    assert_eq!(term["ok"], true, "{term}");
    let term_id = term["result"]["term_id"].as_str().unwrap();
    let (term_tab, pid) = {
        let app = state.lock().unwrap();
        let key = app.tab_key_of_wire_id(term_id).unwrap();
        let pid = agent_pid(app.session_registry.test_tab(&key).unwrap()).unwrap();
        (key, pid)
    };
    let manifest = ws.root.join(crate::workspace::MANIFEST_FILE);
    let before = std::fs::read(&manifest).unwrap();
    let tracked = checkout.path.join("README.md");
    let contents = std::fs::read(&tracked).unwrap();
    let registrations = git_answer(&source, &["worktree", "list", "--porcelain"]);

    for preview in [true, false] {
        let refused = call(
            &handler,
            "workspace.suspend",
            json!({ "workspace_id": id, "preview": preview }),
        );
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(
            refused["error"]
                .as_str()
                .unwrap()
                .contains("An agent is working"),
            "{refused}"
        );
    }
    assert_eq!(std::fs::read(&tracked).unwrap(), contents);
    assert_eq!(std::fs::read(&manifest).unwrap(), before);
    assert_eq!(
        git_answer(&source, &["worktree", "list", "--porcelain"]),
        registrations
    );
    {
        let app = state.lock().unwrap();
        assert!(app.session_registry.test_tab(&agent_tab).unwrap().live);
        assert_eq!(
            agent_pid(app.session_registry.test_tab(&term_tab).unwrap()),
            Some(pid)
        );
    }

    status.send_replace(SessionStatusSnapshot::new(AgentStatus::Waiting));
    let suspended = call(&handler, "workspace.suspend", params);
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert!(!checkout.path.exists());
    assert!(state.lock().unwrap().tab_key_of_wire_id(term_id).is_err());
    assert!(super::runtime::terminals::process_reaped(pid));
}

#[test]
fn suspension_reports_blockers_across_sources_without_changing_the_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let paths =
        ["clean", "dirty", "detached", "unborn"].map(|name| init_repo_named(tmp.path(), name));
    let mut app = rooted(tmp.path());
    let id = multi_source_workspace(&mut app, &paths);
    let ws = app.workspaces.get(&id).unwrap().clone();
    let [clean, dirty, detached, unborn] = paths.each_ref().map(|source| {
        ws.directories
            .iter()
            .find(|directory| &directory.source_path == source)
            .expect("registered source has a checkout")
    });

    let dirty_file = dirty.path.join("README.md");
    std::fs::write(&dirty_file, "staged\n").unwrap();
    git_in(&dirty.path, &["add", "README.md"]);
    std::fs::write(&dirty_file, "unstaged\n").unwrap();
    let dirty_git = git2::Repository::open(&dirty.path).unwrap();
    let merge_head = dirty_git.path().join("MERGE_HEAD");
    let merge_tip = format!("{}\n", git_answer(&dirty.path, &["rev-parse", "HEAD"]));
    std::fs::write(&merge_head, &merge_tip).unwrap();
    assert_eq!(dirty_git.state(), git2::RepositoryState::Merge);

    git_in(&detached.path, &["checkout", "--detach"]);
    let detached_tip = git_answer(&detached.path, &["rev-parse", "HEAD"]);
    let nested = init_repo_named(&detached.path, "nested");
    let nested_tip = git_answer(&nested, &["rev-parse", "HEAD"]);
    git_in(
        &unborn.path,
        &["symbolic-ref", "HEAD", "refs/heads/unborn-fixture"],
    );
    let clean_file = clean.path.join("README.md");
    let clean_contents = std::fs::read(&clean_file).unwrap();
    let unborn_file = unborn.path.join("README.md");
    let unborn_contents = std::fs::read(&unborn_file).unwrap();

    let manifest = ws.root.join(crate::workspace::MANIFEST_FILE);
    let before = std::fs::read(&manifest).unwrap();
    let entries_at_root = || {
        std::fs::read_dir(&ws.root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<std::collections::BTreeSet<_>>()
    };
    let before_entries = entries_at_root();
    let branch_and_checkout_state = |source: &Path| {
        [
            git_answer(
                source,
                &[
                    "for-each-ref",
                    "--format=%(refname) %(objectname)",
                    "refs/heads",
                ],
            ),
            git_answer(source, &["worktree", "list", "--porcelain"]),
        ]
    };
    let before_git = paths
        .each_ref()
        .map(|source| branch_and_checkout_state(source));

    for preview in [true, false] {
        let refused = app.handle(req(
            "workspace.suspend",
            json!({ "workspace_id": id, "preview": preview }),
        ));
        assert_source_blockers(&refused, clean, dirty, detached, unborn);
    }
    assert_eq!(std::fs::read(&manifest).unwrap(), before);
    assert_eq!(entries_at_root(), before_entries);
    assert_eq!(
        paths
            .each_ref()
            .map(|source| branch_and_checkout_state(source)),
        before_git
    );
    assert_checkouts_kept_unprotected(&ws);
    assert_eq!(std::fs::read(&clean_file).unwrap(), clean_contents);
    assert_eq!(std::fs::read(&dirty_file).unwrap(), b"unstaged\n");
    assert_eq!(git_answer(&dirty.path, &["show", ":README.md"]), "staged");
    assert_eq!(std::fs::read_to_string(&merge_head).unwrap(), merge_tip);
    assert_eq!(
        git_answer(&detached.path, &["rev-parse", "HEAD"]),
        detached_tip
    );
    assert_eq!(git_answer(&nested, &["rev-parse", "HEAD"]), nested_tip);
    assert_eq!(
        git_answer(&unborn.path, &["symbolic-ref", "HEAD"]),
        "refs/heads/unborn-fixture"
    );
    assert_eq!(std::fs::read(&unborn_file).unwrap(), unborn_contents);
}

fn multi_source_workspace(app: &mut AppState, sources: &[PathBuf]) -> String {
    let project = app.handle(req(
        "project.create",
        open_folder(json!({
            "name": "multiple blockers",
            "sources": sources.iter().map(|path| json!({ "path": path })).collect::<Vec<_>>(),
        })),
    ));
    assert_eq!(project["ok"], true, "{project}");
    let id = workspace(
        app,
        project["result"]["project_id"].as_str().unwrap(),
        "blocked",
    );
    assert_eq!(
        app.workspaces.get(&id).unwrap().directories.len(),
        sources.len()
    );
    id
}

fn assert_checkouts_kept_unprotected(workspace: &crate::workspace::Workspace) {
    for directory in &workspace.directories {
        assert!(directory.path.is_dir());
        assert!(!crate::workspace::suspension::branch_protected(
            &directory.source_path,
            directory.branch.as_deref().unwrap(),
        ));
    }
}

fn assert_source_blockers(
    refused: &Value,
    clean: &crate::workspace::WorkspaceDirectory,
    dirty: &crate::workspace::WorkspaceDirectory,
    detached: &crate::workspace::WorkspaceDirectory,
    unborn: &crate::workspace::WorkspaceDirectory,
) {
    assert_eq!(refused["ok"], false, "{refused}");
    let blockers = refused["details"]["blockers"].as_array().unwrap();
    for (directory, reason) in [
        (dirty, "There are staged changes."),
        (dirty, "There are unstaged changes."),
        (dirty, "Git operation is in progress."),
        (detached, "HEAD is detached"),
        (detached, "belongs to a nested repository."),
        (unborn, "HEAD is unborn"),
    ] {
        assert!(
            blockers
                .iter()
                .any(|entry| entry["directory"] == directory.name
                    && entry["reason"].as_str().unwrap().contains(reason)),
            "{} missing {reason} in {refused}",
            directory.name,
        );
    }
    assert!(
        blockers
            .iter()
            .all(|entry| entry["directory"] != clean.name),
        "{refused}"
    );
}

#[test]
fn suspension_tools_return_space_and_list_the_project_agents_suspended_workspace() {
    use crate::mcp::BridgeAction;

    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "project-tool");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    let (owner, agent) = super::project_agent::project_agent(&mut app, &project);
    let opted_out = app
        .on_agent_mcp_action(
            &owner,
            &agent,
            BridgeAction::SetWorkspaceAutoSuspend {
                workspace_id: id.clone(),
                enabled: false,
            },
        )
        .unwrap();
    assert_eq!(opted_out["auto_suspend"], false);

    let suspended = app
        .on_agent_mcp_action(
            &owner,
            &agent,
            BridgeAction::SuspendWorkspace {
                workspace_id: id.clone(),
            },
        )
        .unwrap();
    assert_eq!(suspended["status"], "suspended");
    assert!(suspended["before_bytes"].as_u64().unwrap() > 0);
    assert!(suspended["freed_bytes"].as_u64().unwrap() > 0);
    assert!(suspended["retained_bytes"].is_number());
    assert!(suspended["upper_limit"].is_boolean());
    assert_eq!(
        suspended["before_bytes"].as_u64().unwrap(),
        suspended["freed_bytes"].as_u64().unwrap() + suspended["retained_bytes"].as_u64().unwrap(),
    );
    assert!(!checkout.exists());
    let list = app
        .on_agent_mcp_action(&owner, &agent, BridgeAction::ListWorkspaces)
        .unwrap();
    assert_eq!(list["workspaces"][0]["workspace_id"], id);
    assert_eq!(list["workspaces"][0]["status"], "suspended");

    let resumed = app
        .on_agent_mcp_action(
            &owner,
            &agent,
            BridgeAction::ResumeWorkspace { workspace_id: id },
        )
        .unwrap();
    assert_eq!(resumed["status"], "ready");
    assert!(checkout.join("README.md").is_file());
}

#[test]
fn suspension_holds_notice_until_direct_post_resumes_the_same_agent_after_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let reopen = || {
        rooted(tmp.path())
            .with_config(tmp.path().join("config.json"))
            .unwrap()
            .with_task_store(tmp.path().join("store"))
            .unwrap()
    };
    let mut app = reopen();
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "restart");
    let ws = app.workspaces.get(&id).unwrap().clone();
    let params = json!({ "workspace_id": id });
    let ensured = app.handle(req("workspace.ensure_conversation", params.clone()));
    let owner = ensured["result"]["run_id"].as_str().unwrap();
    let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
    assert_eq!(added["ok"], true, "{added}");
    let agent = added["result"]["agent"]["id"].as_str().unwrap().to_owned();
    let address = app
        .resolve_conversation_address(owner, Some(&agent))
        .unwrap();
    let conversation = address.conversation_id;
    assert!(!conversation.is_empty());
    let root = app.runs[owner].worktree.path.clone();

    let suspended = app.handle(req("workspace.suspend", params));
    assert_eq!(suspended["ok"], true, "{suspended}");
    app.post_from_build_and_wake(owner, &agent, "task_notice", |thread, now| {
        thread.post_user_from_build("Queued suspension notice", now);
    })
    .unwrap();
    assert!(app.take_pending_turns().is_empty());
    drop(app);

    let mut app = reopen();
    assert!(!ws.directories[0].path.exists());
    assert!(app.take_pending_turns().is_empty());
    assert_eq!(
        app.resolve_conversation_address(owner, Some(&agent))
            .unwrap()
            .conversation_id,
        conversation
    );
    assert_eq!(app.runs[owner].worktree.path, root);
    let direct = json!({
        "entity_id": owner, "agent_id": agent, "operation_id": "suspension-direct",
        "body": "Resume for this instruction"
    });
    let posted = app.handle(req("thread.post", direct.clone()));
    assert_eq!(posted["ok"], true, "{posted}");
    assert!(ws.directories[0].path.is_dir());

    assert_resumed_delivery(&mut app, owner, &agent, &conversation, &root);
    let replay = app.handle(req("thread.post", direct));
    assert_eq!(
        replay["result"]["posted_sequence"],
        posted["result"]["posted_sequence"]
    );
    assert!(app.take_pending_turns().is_empty());
    let items = super::project_agent::items(&mut app, owner, &agent);
    for body in ["Queued suspension notice", "Resume for this instruction"] {
        assert_eq!(
            items
                .iter()
                .filter(|item| item["data"]["body"] == body)
                .count(),
            1
        );
    }
}

fn assert_resumed_delivery(
    app: &mut AppState,
    owner: &str,
    agent: &str,
    conversation: &str,
    root: &Path,
) {
    let mut delivery = app.take_pending_turns();
    let (turn, marker) = delivery.next_turn().expect("admitted direct delivery");
    assert_eq!(turn.owner, owner);
    assert_eq!(turn.agent_id, agent);
    assert_eq!(turn.conversation_id, conversation);
    assert_eq!(turn.root, root);
    assert!(
        turn.said().cold.contains("Queued suspension notice"),
        "{:?}",
        turn.said().cold
    );
    assert!(
        turn.said().cold.contains("Resume for this instruction"),
        "{:?}",
        turn.said().cold
    );
    marker.settle(app);
    assert!(delivery.next_turn().is_none());
}

#[test]
fn suspension_keeps_added_plain_directory_and_resume_refuses_path_collision() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let added = tmp.path().join("local-assets");
    std::fs::create_dir(&added).unwrap();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "added");
    let add = app.handle(req(
        "workspace.add_directory",
        json!({ "workspace_id": id, "path": added }),
    ));
    assert_eq!(add["ok"], true, "{add}");
    let ws = app.workspaces.get(&id).unwrap().clone();
    let checkout = &ws.directories[0].path;
    let retained = &ws.directories[1].path;
    std::fs::write(retained.join("local-data"), "keep").unwrap();
    let params = json!({ "workspace_id": id });
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert_eq!(std::fs::read(retained.join("local-data")).unwrap(), b"keep");

    std::fs::create_dir(checkout).unwrap();
    std::fs::write(checkout.join("collision"), "another process owns this").unwrap();
    let refused = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused.to_string().contains("already exists"), "{refused}");
    assert_eq!(
        std::fs::read(checkout.join("collision")).unwrap(),
        b"another process owns this"
    );
    std::fs::remove_file(checkout.join("collision")).unwrap();
    std::fs::remove_dir(checkout).unwrap();
    let resumed = app.handle(req("workspace.resume", params));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(std::fs::read(retained.join("local-data")).unwrap(), b"keep");
}

#[test]
fn suspension_round_trips_all_project_workspaces_with_simulated_low_space() {
    let tmp = tempfile::tempdir().unwrap();
    let first = init_repo_named(tmp.path(), "first");
    let second = init_repo_named(tmp.path(), "second");
    let mut app = rooted(tmp.path());
    let project = app.handle(req(
        "project.create",
        open_folder(json!({
            "name": "two sources", "sources": [{"path": first}, {"path": second}],
        })),
    ));
    assert_eq!(project["ok"], true, "{project}");
    let project = project["result"]["project_id"].as_str().unwrap();
    let ids = [
        workspace(&mut app, project, "first-workspace"),
        workspace(&mut app, project, "second-workspace"),
    ];
    let mut checkouts = Vec::new();
    for id in &ids {
        let row = app.workspaces.get(id).unwrap();
        for directory in &row.directories {
            checkouts.push((
                directory.path.clone(),
                git_answer(&directory.path, &["rev-parse", "HEAD"]),
            ));
        }
        let suspended = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));
        assert_eq!(suspended["ok"], true, "{suspended}");
    }
    assert_eq!(checkouts.len(), 4);
    assert!(checkouts.iter().all(|(path, _)| !path.exists()));
    for id in &ids {
        let row = app.workspaces.get(id).unwrap();
        let anchor = app.workspaces.storage_anchor_for(&row.root);
        let boundary = crate::workspace::suspension::boundary(row, anchor).unwrap();
        let refused =
            crate::workspace::suspension::resume(row, &boundary, app.reclaim_stop.clone(), Some(0))
                .unwrap_err();
        assert!(refused.contains("Not enough disk space"), "{refused}");
    }
    assert!(checkouts.iter().all(|(path, _)| !path.exists()));
    for id in &ids {
        let row = app.workspaces.get(id).unwrap();
        let anchor = app.workspaces.storage_anchor_for(&row.root);
        let boundary = crate::workspace::suspension::boundary(row, anchor).unwrap();
        let ready = crate::workspace::suspension::resume(
            row,
            &boundary,
            app.reclaim_stop.clone(),
            Some(9 * 1024 * 1024),
        )
        .unwrap();
        assert_eq!(ready.status, crate::workspace::WorkspaceStatus::Ready);
    }
    for (path, head) in checkouts {
        assert_eq!(git_answer(&path, &["rev-parse", "HEAD"]), head);
    }
}

#[test]
fn suspending_a_clone_with_many_branches_keeps_devices_syncing() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let head = git_answer(&source, &["rev-parse", "HEAD"]);
    let packed: String = (0..900)
        .map(|index| format!("{head} refs/heads/inherited-branch-{index}\n"))
        .collect();
    std::fs::write(source.join(".git/packed-refs"), packed).unwrap();
    let mut app = rooted(tmp.path());
    let store = crate::store::Store::new(tmp.path().join("device-store")).unwrap();
    app.store = Some(store.clone());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "many-branches");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    git_in(&source, &["worktree", "remove", checkout.to_str().unwrap()]);
    git_in(
        &source,
        &[
            "clone",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    git_in(&checkout, &["checkout", "-b", "private-topic"]);
    let inherited = "refs/heads/inherited-*:refs/heads/inherited-*";
    git_in(&checkout, &["fetch", "origin", inherited]);

    let suspended = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));

    assert_eq!(suspended["ok"], true, "{suspended}");
    let saved = serde_json::to_string(app.workspaces.get(&id).unwrap()).unwrap();
    assert!(saved.len() > 65_536, "the journal must exceed a sync row");
    app.reconcile_device_lifecycle().unwrap();
    let row = synced_workspace(&store, &id);
    assert_eq!(row["name"], "many-branches");
    assert_eq!(row["status"], "suspended");
    let public_row = crate::app::workspaces::workspace_json(app.workspaces.get(&id).unwrap());
    assert_eq!(row["suspension_size"], public_row["suspension_size"]);
    assert!(row["suspension_size"]["freed_bytes"].is_number());
    assert!(row.get("suspension").is_none(), "{row}");
    assert_device_sync_settled(&store);

    let resumed = app.handle(req("workspace.resume", json!({ "workspace_id": id })));
    assert_eq!(resumed["ok"], true, "{resumed}");
    app.reconcile_device_lifecycle().unwrap();
    let row = synced_workspace(&store, &id);
    assert_eq!(row["status"], "ready");
    assert!(row.get("suspension_size").is_none(), "{row}");
    assert!(row.get("suspension").is_none(), "{row}");
    assert_device_sync_settled(&store);
}

pub(super) fn synced_workspace(store: &crate::store::Store, id: &str) -> Value {
    let writer = store.writer_for_test();
    let row: String = writer
        .query_row(
            "SELECT record FROM sync_projection WHERE kind='workspace' AND key=?1 AND deleted=0",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    serde_json::from_str(&row).unwrap()
}

fn assert_device_sync_settled(store: &crate::store::Store) {
    let unsettled: i64 = store
        .writer_for_test()
        .query_row("SELECT COUNT(*) FROM sync_dirty", [], |row| row.get(0))
        .unwrap();
    assert_eq!(unsettled, 0, "devices can sync again");
}

#[test]
fn suspension_saves_unique_private_branches_and_preserves_clone_config() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    for index in 0..30 {
        git_in(&source, &["branch", &format!("inherited-{index}")]);
    }
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "private");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    git_in(&source, &["worktree", "remove", checkout.to_str().unwrap()]);
    git_in(
        &source,
        &[
            "clone",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    git_in(
        &checkout,
        &[
            "remote",
            "set-url",
            "origin",
            "https://example.invalid/fixture",
        ],
    );
    git_in(&checkout, &["checkout", "-b", "private-topic"]);
    std::fs::write(checkout.join("private.txt"), "workspace commit").unwrap();
    git_in(&checkout, &["add", "private.txt"]);
    git_in(&checkout, &["commit", "-m", "Private work"]);
    let head = git_answer(&checkout, &["rev-parse", "HEAD"]);
    git_in(&checkout, &["branch", "private-side"]);
    let params = json!({ "workspace_id": id });
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert_eq!(
        git_answer(&source, &["rev-parse", "refs/heads/private-topic"]),
        head
    );
    assert_eq!(
        git_answer(&source, &["rev-parse", "refs/heads/private-side"]),
        head
    );
    assert!(!checkout.exists());
    assert!(crate::workspace::suspension::branch_protected(
        &source,
        "private-side"
    ));

    let resumed = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(git_answer(&checkout, &["rev-parse", "HEAD"]), head);
    assert_eq!(git_answer(&checkout, &["rev-parse", "private-side"]), head);
    assert_eq!(
        git_answer(&checkout, &["remote", "get-url", "origin"]),
        "https://example.invalid/fixture"
    );
    assert!(!crate::workspace::suspension::branch_protected(
        &source,
        "private-side"
    ));
    let again = app.handle(req("workspace.suspend", params));
    assert_eq!(again["ok"], true, "{again}");
}

#[test]
fn suspension_assignment_resumes_the_existing_recipient_before_handoff() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path())
        .with_task_store(tmp.path().join("store"))
        .unwrap();
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "assignment");
    let row = app.workspaces.get(&id).unwrap().clone();
    let addressed = app.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": id }),
    ));
    let owner = addressed["result"]["run_id"].as_str().unwrap();
    let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
    assert_eq!(added["ok"], true, "{added}");
    let agent = added["result"]["agent"]["id"].as_str().unwrap();
    let address = app
        .resolve_conversation_address(owner, Some(agent))
        .unwrap();
    let task = super::tracker::filed(&mut app, &project, "Ship suspension");
    let suspended = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));
    assert_eq!(suspended["ok"], true, "{suspended}");
    let assigned = app.handle(req(
        "tasks.assign",
        json!({
            "task_id": task["id"],
            "assignee": { "kind": "agent", "agent_id": agent },
        }),
    ));
    assert_eq!(assigned["ok"], true, "{assigned}");
    assert!(row.directories[0].path.is_dir());
    let mut delivery = app.take_pending_turns();
    let (turn, marker) = delivery.next_turn().expect("assignment delivery");
    assert_eq!(turn.conversation_id, address.conversation_id);
    assert_eq!(turn.root, row.root);
    assert_eq!(turn.agent_id, agent);
    assert!(turn.said().cold.contains("Ship suspension"));
    marker.settle(&mut app);
}

#[test]
fn suspension_refuses_hidden_tracked_changes_and_keeps_legacy_additions() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let local = tmp.path().join("local-assets");
    std::fs::create_dir(&local).unwrap();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "legacy");
    let added = app.handle(req(
        "workspace.add_directory",
        json!({ "workspace_id": id, "path": local }),
    ));
    assert_eq!(added["ok"], true, "{added}");
    let mut row = app.workspaces.get(&id).unwrap().clone();
    row.directories[1].added = None;
    crate::workspace::persist_review_workspace(&row).unwrap();
    app.workspaces
        .install_shared_workspace(std::sync::Arc::new(row.clone()));
    let checkout = &row.directories[0].path;
    let kept = &row.directories[1].path;
    std::fs::write(kept.join("asset"), "keep this plain addition").unwrap();
    git_in(
        checkout,
        &["update-index", "--assume-unchanged", "README.md"],
    );
    std::fs::write(checkout.join("README.md"), "hidden local edit").unwrap();
    let params = json!({ "workspace_id": id });
    let refused = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused.to_string().contains("assume-unchanged"),
        "{refused}"
    );
    assert_eq!(
        std::fs::read(checkout.join("README.md")).unwrap(),
        b"hidden local edit"
    );

    git_in(
        checkout,
        &["update-index", "--no-assume-unchanged", "README.md"],
    );
    git_in(checkout, &["restore", "README.md"]);
    let suspended = app.handle(req("workspace.suspend", params));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert_eq!(
        std::fs::read(kept.join("asset")).unwrap(),
        b"keep this plain addition"
    );
}

#[test]
fn suspension_resume_refuses_a_moved_missing_or_occupied_branch() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "branch-check");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    let branch = git_answer(&checkout, &["symbolic-ref", "HEAD"]);
    let lock = git2::Repository::open(&checkout)
        .unwrap()
        .path()
        .join("locked");
    let original = git_answer(&checkout, &["rev-parse", "HEAD"]);
    git_in(
        &checkout,
        &["commit", "--allow-empty", "-m", "Local checkout tip"],
    );
    let head = git_answer(&checkout, &["rev-parse", "HEAD"]);
    let params = json!({ "workspace_id": id });
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");

    let reason = std::fs::read_to_string(&lock).unwrap();
    let changed_reason = format!(" {reason}");
    std::fs::write(&lock, &changed_reason).unwrap();
    let changed = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(changed["ok"], false, "{changed}");
    assert!(changed.to_string().contains("registration was changed"));
    assert_eq!(std::fs::read_to_string(&lock).unwrap(), changed_reason);
    std::fs::write(&lock, reason).unwrap();

    git_in(&source, &["update-ref", &branch, &original, &head]);
    let moved = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(moved["ok"], false, "{moved}");
    assert!(moved.to_string().contains("moved"), "{moved}");
    git_in(&source, &["update-ref", "-d", &branch, &original]);
    let missing = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(missing["ok"], false, "{missing}");
    assert!(missing.to_string().contains("missing"), "{missing}");

    git_in(&source, &["update-ref", &branch, &head]);
    let alias = tmp.path().join("occupies-branch");
    git_in(
        &source,
        &[
            "worktree",
            "add",
            "--detach",
            alias.to_str().unwrap(),
            &head,
        ],
    );
    git_in(&alias, &["symbolic-ref", "HEAD", &branch]);
    let used = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(used["ok"], false, "{used}");
    assert!(used.to_string().contains("checked out"), "{used}");
    assert!(!checkout.exists());
    git_in(&source, &["worktree", "remove", alias.to_str().unwrap()]);
    let resumed = app.handle(req("workspace.resume", params));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(git_answer(&checkout, &["rev-parse", "HEAD"]), head);
}

#[test]
fn suspension_never_moves_a_git_addition_shared_with_another_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let added_source = init_repo_named(tmp.path(), "additional-source");
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "keeps-shared");
    let added = app.handle(req(
        "workspace.add_directory",
        json!({
            "workspace_id": id, "path": added_source
        }),
    ));
    assert_eq!(added["ok"], true, "{added}");
    let row = app.workspaces.get(&id).unwrap().clone();
    let original = &row.directories[0].path;
    let shared = &row.directories[1];
    let alias_id = workspace(&mut app, &project, "another-owner");
    let mut alias = app.workspaces.get(&alias_id).unwrap().clone();
    alias.directories.push(shared.clone());
    app.workspaces
        .install_shared_workspace(std::sync::Arc::new(alias));
    let head = git_answer(&shared.path, &["rev-parse", "HEAD"]);

    let params = json!({ "workspace_id": id });
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert!(!original.exists());
    assert_eq!(git_answer(&shared.path, &["rev-parse", "HEAD"]), head);
    let resumed = app.handle(req("workspace.resume", params));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(git_answer(&shared.path, &["rev-parse", "HEAD"]), head);
}

#[test]
fn suspension_restores_clean_git_additions_and_keeps_dirty_ones_in_place() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let clean_source = init_repo_named(tmp.path(), "clean-addition");
    let dirty_source = init_repo_named(tmp.path(), "dirty-addition");
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "added-git");
    for path in [&clean_source, &dirty_source] {
        let added = app.handle(req(
            "workspace.add_directory",
            json!({ "workspace_id": id, "path": path }),
        ));
        assert_eq!(added["ok"], true, "{added}");
    }
    let row = app.workspaces.get(&id).unwrap().clone();
    let clean = &row.directories[1].path;
    let dirty = row.directories[2].path.join("README.md");
    let head = git_answer(clean, &["rev-parse", "HEAD"]);
    std::fs::write(&dirty, "uncommitted addition contents").unwrap();

    let params = json!({ "workspace_id": id });
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    assert!(!clean.exists());
    assert_eq!(
        std::fs::read(&dirty).unwrap(),
        b"uncommitted addition contents"
    );

    let resumed = app.handle(req("workspace.resume", params));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(git_answer(clean, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        std::fs::read(&dirty).unwrap(),
        b"uncommitted addition contents"
    );
}

#[test]
fn suspension_refuses_diverged_private_branch_without_saving_its_siblings() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "diverged-private");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    git_in(&source, &["worktree", "remove", checkout.to_str().unwrap()]);
    git_in(
        &source,
        &[
            "clone",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    git_in(&checkout, &["checkout", "-b", "conflict"]);
    git_in(
        &checkout,
        &["commit", "--allow-empty", "-m", "Workspace change"],
    );
    git_in(&checkout, &["branch", "another-local-branch"]);
    git_in(&source, &["checkout", "-b", "conflict"]);
    git_in(&source, &["commit", "--allow-empty", "-m", "Source change"]);
    let head = git_answer(&source, &["rev-parse", "HEAD"]);
    git_in(&source, &["checkout", "main"]);
    let refused = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(refused.to_string().contains("diverged"), "{refused}");
    assert_eq!(
        git_answer(&source, &["rev-parse", "refs/heads/conflict"]),
        head
    );
    assert!(git_answer(&source, &["branch", "--list", "another-local-branch"]).is_empty());
    assert!(!crate::workspace::suspension::branch_protected(
        &source,
        "another-local-branch"
    ));
    assert!(checkout.exists());
}

struct CommentResumeFixture {
    app: AppState,
    _tmp: tempfile::TempDir,
    _source_home: tempfile::TempDir,
    owner: String,
    agent: String,
    workspace: crate::workspace::Workspace,
    task: String,
}

impl CommentResumeFixture {
    fn new(holds_task: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let (_source_home, source) = init_repo();
        let mut app = rooted(tmp.path())
            .with_task_store(tmp.path().join("store"))
            .unwrap();
        let project = added_project(&mut app, &source);
        let id = workspace(&mut app, &project, "comment-resume");
        let workspace = app.workspaces.get(&id).unwrap().clone();
        let ensured = app.handle(req(
            "workspace.ensure_conversation",
            json!({ "workspace_id": id }),
        ));
        let owner = ensured["result"]["run_id"].as_str().unwrap().to_owned();
        let added = app.handle(req("agent.add", json!({ "entity_id": owner })));
        let agent = added["result"]["agent"]["id"].as_str().unwrap().to_owned();
        let task = super::tracker::filed(&mut app, &project, "Task comment resume");
        let task = task["id"].as_str().unwrap().to_owned();
        if holds_task {
            let assigned = app.handle(req(
                "tasks.assign",
                json!({
                    "task_id": task, "assignee": { "kind": "agent", "agent_id": agent },
                }),
            ));
            assert_eq!(assigned["ok"], true, "{assigned}");
        } else {
            let (_, record) = app.tracker_task(&task).unwrap();
            app.set_tracking(
                &project,
                record,
                &agent,
                true,
                crate::tracker::Actor::User,
                None,
            )
            .unwrap();
        }
        app.delivery_queue
            .set_notice_settle_window_for_test(std::time::Duration::ZERO);
        let mut assignment = app.take_pending_turns();
        while let Some((_, mark)) = assignment.next_turn() {
            mark.settle(&mut app);
        }
        let result = app.handle(req("workspace.suspend", json!({ "workspace_id": id })));
        assert_eq!(result["ok"], true, "{result}");
        Self {
            app,
            _tmp: tmp,
            _source_home,
            owner,
            agent,
            workspace,
            task,
        }
    }

    fn comment(&mut self, body: &str) -> String {
        let posted = self.app.handle(req(
            "tasks.comment",
            json!({ "task_id": self.task, "body": body }),
        ));
        assert_eq!(posted["ok"], true, "{posted}");
        assert!(
            !self.workspace.directories[0].path.exists(),
            "the sender doesn't wait for resume"
        );
        let details = self
            .app
            .handle(req("tasks.get", json!({ "task_id": self.task })));
        details["result"]["timeline"]
            .as_array()
            .expect("task timeline")
            .iter()
            .find(|entry| entry["type"] == "comment" && entry["body"] == body)
            .and_then(|entry| entry["id"].as_str())
            .expect("stored comment id")
            .to_owned()
    }

    fn deliver_resume(&mut self) {
        let resumes = self.app.take_comment_workspace_resumes();
        assert_eq!(resumes.len(), 1);
        crate::app::transactions::AgentWrite::inline(&mut self.app)
            .resume_workspace_for_comment(&resumes[0]);
    }
}

#[test]
fn suspension_held_task_comment_resumes_the_same_agent_and_delivers_once() {
    let mut f = CommentResumeFixture::new(true);
    let conversation = f
        .app
        .resolve_conversation_address(&f.owner, Some(&f.agent))
        .unwrap()
        .conversation_id;
    let comment = f.comment("Please answer my task comment");
    assert!(f
        .app
        .store
        .as_ref()
        .unwrap()
        .waiting_notices()
        .unwrap()
        .iter()
        .any(|notice| {
            notice.wake.resume_workspace
                && notice
                    .message
                    .task_notice
                    .as_ref()
                    .and_then(|notice| notice.comment_id.as_deref())
                    == Some(&comment)
        }));
    f.deliver_resume();
    assert!(f.workspace.directories[0].path.is_dir());
    f.app.delivery_queue.lapse_settle_windows();
    let mut turns = f.app.take_pending_turns();
    let (turn, marker) = turns.next_turn().expect("comment delivery");
    assert_eq!(turn.agent_id, f.agent);
    assert_eq!(turn.conversation_id, conversation);
    assert_eq!(turn.root, f.workspace.root);
    assert!(turn.said().cold.contains(&comment));
    marker.settle(&mut f.app);
    assert!(turns.next_turn().is_none());
    assert!(f.app.take_pending_turns().is_empty());
}

#[test]
fn suspension_tracker_only_comment_and_plain_mention_do_not_resume() {
    let mut f = CommentResumeFixture::new(false);
    let ordinary = "An update for task trackers.".to_owned();
    let mention = format!("Ask @agent:{} where this was discussed.", f.agent);
    for body in [ordinary, mention] {
        f.comment(&body);
        assert!(f.app.take_comment_workspace_resumes().is_empty(), "{body}");
        assert!(f.app.take_pending_turns().is_empty(), "{body}");
        assert!(!f.workspace.directories[0].path.exists());
    }
}

#[test]
fn suspension_failed_task_comment_resume_keeps_the_durable_notice() {
    let mut f = CommentResumeFixture::new(true);
    let directory = &f.workspace.directories[0];
    let branch = format!("refs/heads/{}", directory.branch.as_deref().unwrap());
    git_in(&directory.source_path, &["update-ref", "-d", &branch]);
    let comment = f.comment("Resume if the saved branch is available");
    f.deliver_resume();

    assert!(!f.workspace.directories[0].path.exists());
    assert!(f.app.take_pending_turns().is_empty());
    assert!(f.app.take_comment_workspace_resumes().is_empty());
    assert!(f
        .app
        .store
        .as_ref()
        .unwrap()
        .waiting_notices()
        .unwrap()
        .iter()
        .any(|notice| {
            notice
                .message
                .task_notice
                .as_ref()
                .and_then(|notice| notice.comment_id.as_deref())
                == Some(&comment)
        }));
    assert!(f.app.runs[&f.owner]
        .last_error
        .as_deref()
        .unwrap()
        .contains("is missing"));
}
