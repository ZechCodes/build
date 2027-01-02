//! `project.ensure_conversation`: the owner a project mints so it can be
//! talked to like a workspace, and the bridge-owned scratch directory that
//! owner's agents work in.

use super::*;

/// A context rooted in the test's own directory, so the project scratch this
/// cuts lands under `tmp` and never in the developer's `~/.build`.
fn context(state_root: &Path) -> HarnessContext {
    HarnessContext::resolved(state_root.join("mcp.sock"), state_root.to_path_buf()).unwrap()
}

fn rooted(state_root: &Path) -> AppState {
    AppState::new_unrooted_configured(
        state_root.join("worktrees"),
        "main",
        true,
        context(state_root),
    )
}

fn ensure(state: &mut AppState, project_id: &str) -> Value {
    state.handle(req(
        "project.ensure_conversation",
        json!({ "project_id": project_id }),
    ))
}

fn added_project(state: &mut AppState, repo: &Path) -> String {
    let project = state.handle(req("project.create", open_folder(json!({ "path": repo }))));
    assert_eq!(project["ok"], true, "{project:?}");
    project["result"]["project_id"]
        .as_str()
        .unwrap()
        .to_string()
}

#[test]
fn default_app_fixtures_keep_project_scratch_out_of_home_state() {
    let dir = tempfile::tempdir().unwrap();
    let draft = dir.path().join("draft");
    std::fs::create_dir(&draft).unwrap();
    let worktrees = dir.path().join("worktrees");
    let rooted = AppState::new(&draft, &worktrees, "main", true, "unused.sock");
    let mut unrooted = AppState::new_unrooted(&worktrees, "main", true, "unused.sock");
    let home_state = std::env::home_dir().unwrap().join(".build");
    let home_state = home_state.canonicalize().unwrap_or(home_state);
    for state in [&rooted, &unrooted] {
        assert!(
            !state.state_root.starts_with(&home_state),
            "default fixture resolved live state at {}",
            state.state_root.display()
        );
    }
    assert_ne!(rooted.state_root, unrooted.state_root);

    let rooted_project = rooted.project_at(0).id.clone();
    let unrooted_project = added_project(&mut unrooted, &draft);
    for (mut state, project) in [(rooted, rooted_project), (unrooted, unrooted_project)] {
        let ensured = ensure(&mut state, &project);
        assert_eq!(ensured["ok"], true, "{ensured:?}");
        let run_id = ensured["result"]["run_id"].as_str().unwrap();
        let scratch = state.runs[run_id].worktree.path.clone();
        assert_eq!(
            scratch.parent(),
            Some(state.state_root.join("project-scratch").as_path())
        );
        assert!(scratch.is_dir(), "{}", scratch.display());
        drop(state);
        assert!(!scratch.exists(), "{}", scratch.display());
    }
}

#[test]
fn project_conversation_owns_a_bridge_scratch_root_and_is_idempotent() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);

    let first = ensure(&mut state, &project_id);
    let second = ensure(&mut state, &project_id);
    assert_eq!(first["ok"], true, "{first:?}");
    assert_eq!(second["result"], first["result"], "{second:?}");
    let run_id = first["result"]["run_id"].as_str().unwrap();
    assert_eq!(first["result"]["entity_id"], run_id, "{first:?}");
    assert_eq!(first["result"]["project_id"], project_id, "{first:?}");
    assert_eq!(state.runs.len(), 1);

    // The owner works in Build's own directory, not in the project's checkout:
    // the project IS the template workspaces are cut from, and an agent talking
    // about it must not be standing in it.
    let root = state.runs[run_id].worktree.path.clone();
    assert!(root.is_dir(), "{}", root.display());
    assert!(
        root.starts_with(state_root.join("project-scratch")),
        "{}",
        root.display()
    );
    assert_ne!(root, repo);
    assert!(!root.starts_with(&repo), "{}", root.display());

    let added = state.handle(req("agent.add", json!({ "entity_id": run_id })));
    assert_eq!(added["ok"], true, "{added:?}");
    assert_eq!(
        state.entity_agent_root(run_id).unwrap(),
        AppState::canonical_root(&root)
    );
}

#[test]
fn project_conversation_survives_a_restart_that_re_mints_the_project_id() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let config = state_root.join("config.json");
    let store = state_root.join("store");
    let worktrees = state_root.join("worktrees");
    let boot = || {
        AppState::new_unrooted_configured(&worktrees, "main", true, context(&state_root))
            .with_config(&config)
            .unwrap()
            .with_task_store(&store)
            .unwrap()
    };

    let (run_id, scratch) = {
        let mut state = boot();
        let project_id = added_project(&mut state, &repo);
        assert_eq!(project_id, "proj-1");
        let ensured = ensure(&mut state, &project_id);
        assert_eq!(ensured["ok"], true, "{ensured:?}");
        let run_id = ensured["result"]["run_id"].as_str().unwrap().to_string();
        let scratch = state.runs[&run_id].worktree.path.clone();
        (run_id, scratch)
    };

    // `proj-N` is not durable — a restore can hand the same repository another
    // one. The owner is keyed by the project's canonical path, so it survives.
    let mut stored: Value =
        serde_json::from_str(&std::fs::read_to_string(&config).unwrap()).unwrap();
    stored["projects"][0]["id"] = json!("proj-7");
    std::fs::write(&config, serde_json::to_string(&stored).unwrap()).unwrap();

    let mut restarted = boot();
    assert!(restarted.projects.get("proj-7").is_some(), "the id moved");
    let ensured = ensure(&mut restarted, "proj-7");
    assert_eq!(ensured["result"]["run_id"], run_id, "{ensured:?}");
    assert_eq!(restarted.runs.len(), 1);
    assert!(scratch.is_dir(), "a project's scratch is never wiped");
}

#[test]
fn project_conversation_persistence_failure_leaves_no_owner_and_can_retry() {
    let (_repo_home, repo) = init_repo();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root)
        .with_task_store(state_root.join("store"))
        .unwrap();
    let project_id = added_project(&mut state, &repo);
    state.store.as_ref().unwrap().fail_next_write();

    let failed = ensure(&mut state, &project_id);
    assert_eq!(failed["ok"], false, "{failed:?}");
    assert!(failed["error"]
        .as_str()
        .unwrap()
        .contains("injected store failure"));
    assert!(state.runs.is_empty());

    let retried = ensure(&mut state, &project_id);
    assert_eq!(retried["ok"], true, "{retried:?}");
    assert_eq!(state.runs.len(), 1);
}

#[test]
fn project_conversation_refuses_a_project_this_bridge_does_not_know() {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);

    let refused = ensure(&mut state, "proj-9");
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(refused["error_code"], "not_found", "{refused:?}");
    assert!(refused["error"]
        .as_str()
        .unwrap()
        .contains("unknown project_id: proj-9"));
    assert!(state.runs.is_empty());
}

/// The owner decides which kind of agent is minted, so a project agent wears
/// the prefix that says so — and the same verbs on a workspace owner keep
/// minting coding agents.
#[test]
fn a_project_owners_agents_are_project_agents_and_a_workspaces_are_not() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);
    let owner = ensure(&mut state, &project_id)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();

    let added = state.handle(req("agent.add", json!({ "entity_id": owner })));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap();
    assert!(
        crate::agent::is_project_agent(agent_id),
        "{added:?} is on the project surface"
    );

    // The path that MUST be heard mints the same kind: a message to a project
    // conversation nobody is on is still the project's agent.
    let (_other_home, other_repo) = init_repo();
    let other = added_project(&mut state, &std::fs::canonicalize(&other_repo).unwrap());
    let other_owner = ensure(&mut state, &other)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": other_owner, "body": "what is in here?" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let minted = state
        .entity_agents(&other_owner)
        .unwrap()
        .primary()
        .unwrap();
    assert!(crate::agent::is_project_agent(&minted.id), "{}", minted.id);

    // A workspace of the same project is an ordinary checkout, and its agents
    // are ordinary coding agents.
    let workspace = state.handle(req(
        "workspace.create",
        json!({ "project_id": project_id, "name": "work", "isolation": "worktree" }),
    ));
    assert_eq!(workspace["ok"], true, "{workspace:?}");
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace["result"]["workspace_id"] }),
    ));
    let workspace_owner = ensured["result"]["run_id"].as_str().unwrap();
    let workspace_agent = state.handle(req("agent.add", json!({ "entity_id": workspace_owner })));
    let workspace_agent = workspace_agent["result"]["agent"]["id"].as_str().unwrap();
    assert!(
        workspace_agent.starts_with(crate::agent::AGENT_ID_PREFIX),
        "{workspace_agent}"
    );
}

/// A project's conversation owner holds the project's pinned agent, which
/// only deleting the project retires: abandoning the owner is refused, and
/// the owner, its scratch and what was written there all stay.
#[test]
fn abandoning_a_project_conversation_owner_is_refused_and_keeps_its_scratch() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root)
        .with_task_store(state_root.join("store"))
        .unwrap();
    let project_id = added_project(&mut state, &repo);
    let ensured = ensure(&mut state, &project_id);
    let run_id = ensured["result"]["run_id"].as_str().unwrap().to_string();
    let scratch = state.runs[&run_id].worktree.path.clone();
    // What the project agent left behind: the scaffold it works out of.
    std::fs::write(scratch.join("NOTES.md"), "what the project agent wrote").unwrap();

    let abandoned = state.handle(req("run.abandon", json!({ "run_id": run_id })));

    assert_eq!(abandoned["ok"], false, "{abandoned:?}");
    assert_eq!(abandoned["error_code"], "conflict", "{abandoned:?}");
    assert!(scratch.is_dir(), "{}", scratch.display());
    assert_eq!(
        std::fs::read_to_string(scratch.join("NOTES.md")).unwrap(),
        "what the project agent wrote",
    );
    let again = ensure(&mut state, &project_id);
    assert_eq!(again["result"]["run_id"], json!(run_id), "{again:?}");
}

/// Nothing may read a project's conversation owner by minting one: a rail that
/// wants to show the project's agent beside a workspace's asks the list, and
/// the list answers `null` for a project nobody has talked to yet. Minting on a
/// read would give every workspace page a scratch directory and a run the
/// reader never asked for.
#[test]
fn project_list_names_the_conversation_owner_and_mints_none_to_find_it() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);

    let untouched = state.handle(req("project.list", json!({})));
    assert_eq!(untouched["ok"], true, "{untouched:?}");
    let row = &untouched["result"]["projects"][0];
    assert_eq!(row["project_id"], project_id, "{row:?}");
    assert_eq!(row["entity_id"], Value::Null, "{row:?}");
    assert_eq!(row["run_id"], Value::Null, "{row:?}");
    assert!(state.runs.is_empty(), "the list minted an owner");

    let owner = ensure(&mut state, &project_id)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let listed = state.handle(req("project.list", json!({})));
    let row = &listed["result"]["projects"][0];
    assert_eq!(row["entity_id"], owner, "{row:?}");
    assert_eq!(row["run_id"], owner, "{row:?}");
    assert_eq!(state.runs.len(), 1, "the list minted a second owner");
}

/// What a project's agent starts on is the device's answer, not the client's.
///
/// Every mint on a project's conversation owner reads the same setting: the one
/// `project.ensure_conversation` makes, and the one a message to a project
/// nobody is on forces. The setting is read AT the mint, so moving it moves
/// what the next agent starts on without touching the one already there.
#[test]
fn every_mint_on_a_project_owner_spends_the_device_project_agent_choice() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);

    let set = state.handle(req(
        "settings.set",
        json!({ "project_agent": {
            "provider": "codex", "model": "gpt-5.6-sol", "effort": "high"
        } }),
    ));
    assert_eq!(set["ok"], true, "{set:?}");

    let owner = ensure(&mut state, &project_id)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let added = state.handle(req("agent.add", json!({ "entity_id": owner })));
    assert_eq!(added["ok"], true, "{added:?}");
    assert_eq!(
        added["result"]["agent"]["provider"], "codex_app_server",
        "{added:?}"
    );
    assert_eq!(
        state.runs[&owner].model_choice.provider,
        crate::models::AgentProvider::CodexAppServer
    );
    assert_eq!(
        state.handle(req("settings.get", json!({})))["result"]["project_agent"]["provider"],
        "codex"
    );
    assert_eq!(
        added["result"]["agent"]["model"], "gpt-5.6-sol",
        "{added:?}"
    );
    assert_eq!(added["result"]["agent"]["effort"], "high", "{added:?}");

    // Moved after the owner was minted, the setting is what the NEXT agent
    // starts on — including the one a post to an empty roster mints.
    let moved = state.handle(req(
        "settings.set",
        json!({ "project_agent": { "provider": "claude_adk", "model": null, "effort": null } }),
    ));
    assert_eq!(moved["ok"], true, "{moved:?}");
    let (_other_home, other_repo) = init_repo();
    let other = added_project(&mut state, &std::fs::canonicalize(&other_repo).unwrap());
    let other_owner = ensure(&mut state, &other)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let posted = state.handle(req(
        "thread.post",
        json!({ "entity_id": other_owner, "body": "what is in here?" }),
    ));
    assert_eq!(posted["ok"], true, "{posted:?}");
    let minted = state
        .entity_agents(&other_owner)
        .unwrap()
        .primary()
        .unwrap()
        .choice
        .clone();
    assert_eq!(minted.provider, crate::models::AgentProvider::ClaudeAdk);
    assert_eq!(minted.model, None);

    // A workspace of the same project is not a project conversation, so its
    // agents keep starting on the device's ordinary default harness.
    let workspace = state.handle(req(
        "workspace.create",
        json!({ "project_id": project_id, "name": "work", "isolation": "worktree" }),
    ));
    assert_eq!(workspace["ok"], true, "{workspace:?}");
    let workspace_owner = state.handle(req(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace["result"]["workspace_id"] }),
    ))["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();
    let coding = state.handle(req("agent.add", json!({ "entity_id": workspace_owner })));
    assert_eq!(coding["result"]["agent"]["provider"], "claude_adk");
    assert_eq!(coding["result"]["agent"]["model"], "", "{coding:?}");
}

/// The client's own words still win where it says any: the flattened
/// provider/model/effort of `project.ensure_conversation` is the API it always
/// had, and an explicit one is what the owner is minted on.
#[test]
fn an_explicit_choice_on_ensure_conversation_beats_the_device_setting() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);
    let set = state.handle(req(
        "settings.set",
        json!({ "project_agent": { "provider": "codex", "model": "gpt-5.6-sol" } }),
    ));
    assert_eq!(set["ok"], true, "{set:?}");

    let ensured = state.handle(req(
        "project.ensure_conversation",
        json!({ "project_id": project_id, "provider": "claude_adk" }),
    ));
    assert_eq!(ensured["ok"], true, "{ensured:?}");
    let owner = ensured["result"]["run_id"].as_str().unwrap().to_string();
    assert_eq!(
        state.runs[&owner].model_choice.provider,
        crate::models::AgentProvider::ClaudeAdk
    );
}

#[test]
fn unavailable_saved_pi_refuses_direct_and_detached_project_creation() {
    let (_home, repo) = init_repo();
    let root = tempfile::tempdir().unwrap();
    let mut state =
        rooted(root.path()).with_cli_readings(crate::harness::installed::Readings::inert());
    let project_id = added_project(&mut state, &repo);
    state.project_agent.provider = Some(crate::models::AgentProvider::Pi);
    let error = state
        .project_conversation_job(state.project_for(&project_id).unwrap())
        .err()
        .expect("Pi is disabled");
    assert!(error.contains("unavailable"), "{error}");
    let refused = ensure(&mut state, &project_id);
    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(refused["error"].as_str().unwrap().contains("unavailable"));
    assert!(state.runs.is_empty());
}

/// A device that has chosen nothing for its project agents leaves the default
/// harness standing — the one answer this bridge always had.
#[test]
fn an_unchosen_project_agent_leaves_the_default_harness_standing() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);
    let set = state.handle(req("settings.set", json!({ "default_harness": "codex" })));
    assert_eq!(set["ok"], true, "{set:?}");

    let owner = ensure(&mut state, &project_id)["result"]["run_id"]
        .as_str()
        .unwrap()
        .to_string();

    assert_eq!(
        state.runs[&owner].model_choice.provider,
        crate::models::AgentProvider::CodexAppServer
    );
    assert_eq!(state.runs[&owner].model_choice.model, None);
}

/// The board lists a project's conversation owner like any other row — kind,
/// entity id and agent digests included.
///
/// Load-bearing for the client: a cache-first client reads every conversation
/// it syncs off the board's rows (`spa/src/core/cacheSync.js`), so a project
/// whose owner were missing here would be a project page whose chat never
/// filled until somebody spoke into it.
#[test]
fn the_board_lists_a_projects_conversation_owner() {
    let (_repo_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let mut state = rooted(&state_root);
    let project_id = added_project(&mut state, &repo);
    let owner = ensure(&mut state, &project_id);
    let run_id = owner["result"]["run_id"].as_str().unwrap().to_string();

    let board = state.handle(req("board.list", json!({})));
    let items = board["result"]["items"].as_array().unwrap();
    let row = items
        .iter()
        .find(|row| row["run_id"] == json!(run_id))
        .unwrap_or_else(|| panic!("no row for the project's conversation: {items:?}"));
    assert_eq!(row["project_id"], json!(project_id), "{row:?}");
    assert!(row["agents"].is_array(), "{row:?}");

    // And the project list names the same owner, which is how a client knows
    // which of the board's rows is the project's own conversation.
    let projects = state.handle(req("project.list", json!({})));
    let listed = &projects["result"]["projects"][0];
    assert_eq!(listed["entity_id"], json!(run_id), "{listed:?}");
}
