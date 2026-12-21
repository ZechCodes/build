//! A lifecycle verb hands back the worktree work its answer waits on, and a
//! lifecycle stage that settles into another stage hands that stage back
//! too, rather than parking either on [`AppState`] for the drain to find
//! (#127).

use super::*;
use crate::app::VerbReply;
use crate::git_fixture::init_repo_named;

/// The reply carries the work and the slot stays empty.
fn assert_returned(state: &AppState, verb: &str, reply: VerbReply) {
    assert!(
        state.deferred_work.is_none(),
        "{verb} parked its work instead of returning it"
    );
    assert!(reply.is_deferred(), "{verb} returned no work");
}

fn routed(state: &mut AppState, method: &str, params: Value) -> VerbReply {
    state
        .route(method, &params, None)
        .unwrap_or_else(|error| panic!("{method} was refused: {error:?}"))
}

fn environment_of(state: &AppState, project_id: &str) -> String {
    state
        .project_for(project_id)
        .expect("the fixture project resolves")
        .environment_id
        .clone()
}

#[test]
fn an_environment_isolation_change_returns_its_configuration_probe() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.default_project().expect("the fixture has a project");
    let environment_id = environment_of(&state, &project_id);
    let reply = routed(
        &mut state,
        "environment.set_isolation",
        json!({ "environment_id": environment_id, "isolation": "worktree" }),
    );
    assert_returned(&state, "environment.set_isolation", reply);
}

/// Tasks are retired: a post to one is refused before anything is reserved,
/// so the drafting stage that used to park its job is never reached.
#[test]
fn a_post_to_a_retired_task_is_refused_without_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let plan_id = file_legacy_task(&mut state, "retired drafting");
    let refused = state
        .route(
            "thread.post",
            &json!({ "entity_id": plan_id, "body": "start drafting" }),
            None,
        )
        .expect_err("a retired task takes no posts");
    assert!(
        format!("{refused:?}").contains(crate::app::tasks::TASKS_RETIRED_ERROR),
        "{refused:?}"
    );
    assert!(state.deferred_work.is_none(), "the refusal parked work");
}

#[test]
fn an_environment_source_add_returns_its_source_opening() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.default_project().expect("the fixture has a project");
    let environment_id = environment_of(&state, &project_id);
    let docs = init_repo_named(dir.path(), "docs");
    let reply = routed(
        &mut state,
        "environment.add_source",
        json!({ "environment_id": environment_id, "path": docs }),
    );
    assert_returned(&state, "environment.add_source", reply);
}

/// Opening the source settles into the configuration probe, a second
/// lifecycle stage: it comes back from the settle, not through the slot.
#[test]
fn an_environment_source_add_settles_into_its_configuration_probe() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.default_project().expect("the fixture has a project");
    let environment_id = environment_of(&state, &project_id);
    let docs = init_repo_named(dir.path(), "docs");
    let reply = routed(
        &mut state,
        "environment.add_source",
        json!({ "environment_id": environment_id, "path": docs }),
    );
    // However the first stage travels, run it the way a drain does.
    let opening = if reply.is_deferred() {
        state.claim_returned(reply)
    } else {
        state.take_deferred().expect("the add deferred its opening")
    };
    let next = state
        .settle_stage(opening)
        .expect("the source opening settles");
    assert_returned(&state, "environment.add_source's opening", next);
}

/// With the app shared, a source edit leaves the app lock to reserve its
/// projects: that hand-off is returned work too.
#[test]
fn a_shared_source_edit_returns_its_scoped_edit() {
    let (dir, repo) = init_repo();
    let state = qa_state(&repo, dir.path());
    let project_id = state.default_project().expect("the fixture has a project");
    let environment_id = environment_of(&state, &project_id);
    let source_id = state.projects.environment(&environment_id).unwrap().sources[0]
        .id
        .clone();
    let shared = state.shared();
    let mut app = shared.lock().unwrap();
    let reply = routed(
        &mut app,
        "environment.update_source",
        json!({ "environment_id": environment_id, "source_id": source_id, "name": "Renamed" }),
    );
    assert_returned(&app, "environment.update_source", reply);
}

/// A `project.*` verb built on `defer_project` hands its git back through the
/// production dispatch: the verb's reply carries the work and the dispatch
/// claims that, with nothing parked on the app for a drain to find.
#[test]
fn a_project_git_init_returns_its_work_through_the_dispatch() {
    let (dir, repo) = init_repo();
    let plain = dir.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    let mut state = AppState::new(
        repo,
        dir.path().join("wt"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let added = state.handle(req("project.create", open_folder(json!({ "path": plain }))));
    assert_eq!(added["ok"], true, "{added:?}");
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();

    let (answered, job) =
        state.dispatch_deferring("project.init_git", &json!({ "project_id": project_id }));
    answered.expect("project.init_git is admitted");
    assert!(
        state.deferred_work.is_none(),
        "project.init_git parked its work"
    );
    let job = job.expect("the dispatch claimed the init's returned work");
    state
        .apply_deferred("project.init_git", &Value::Null, job.run())
        .expect("the init settles");
    assert!(plain.join(".git").exists(), "the claimed work ran the init");
}

#[test]
fn a_project_source_add_returns_its_opening() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = state.default_project().expect("the fixture has a project");
    let docs = init_repo_named(dir.path(), "docs");
    let reply = routed(
        &mut state,
        "project.add_source",
        json!({ "project_id": project_id, "path": docs, "name": "docs" }),
    );
    assert_returned(&state, "project.add_source", reply);
}

/// A project agent's folder tool is the same `defer_project` git: the MCP
/// dispatch claims what the tool returned and parks nothing.
#[test]
fn a_project_agent_source_add_returns_its_work_through_the_mcp_dispatch() {
    use crate::mcp::BridgeAction;
    let (_home, repo) = init_repo();
    let repo = std::fs::canonicalize(&repo).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let assets = state_root.join("assets");
    std::fs::create_dir(&assets).unwrap();
    let mut state = super::project_agent::rooted(&state_root);
    let project_id = super::project_agent::added_project(&mut state, &repo);
    let (owner, agent_id) = super::project_agent::project_agent(&mut state, &project_id);

    let (answered, job) = state.agent_action_deferring(
        &owner,
        &agent_id,
        BridgeAction::AddProjectSource {
            path: Some(assets.display().to_string()),
            remote: None,
            name: Some("assets".to_string()),
            base_branch: None,
        },
    );
    answered.expect("a project agent adds a folder to its own project");
    assert!(
        state.deferred_work.is_none(),
        "the source tool parked its work"
    );
    assert!(job.is_some(), "the MCP dispatch claimed the tool's work");
}

/// The slot is gone (#127): every verb, tool and stage returns its work. A
/// reappearing name for the slot or its accessors fails here.
#[test]
fn no_source_names_the_retired_deferral_slot() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    // Spelled in pieces so this file does not match itself.
    let forbidden = [
        concat!("deferred", "_work"),
        concat!("take", "_deferred"),
        concat!("park", "_reply"),
        concat!("expect", "_deferred_result"),
    ];
    let mut files = 0;
    let mut found = Vec::new();
    let mut pending = vec![root.clone()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
                continue;
            }
            if path.extension().is_none_or(|extension| extension != "rs") {
                continue;
            }
            files += 1;
            let source = std::fs::read_to_string(&path).unwrap();
            for name in forbidden {
                for (at, _) in source.match_indices(name) {
                    let is_ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
                    let before = source[..at].chars().next_back();
                    let after = source[at + name.len()..].chars().next();
                    if before.is_some_and(is_ident) || after.is_some_and(is_ident) {
                        continue;
                    }
                    let line = source[..at].matches('\n').count() + 1;
                    found.push(format!(
                        "{}:{line}: {name}",
                        path.strip_prefix(&root).unwrap().display()
                    ));
                }
            }
        }
    }
    assert!(files > 100, "the scan walked the source tree: {files}");
    assert!(
        found.is_empty(),
        "the retired slot is named again:\n{}",
        found.join("\n")
    );
}
