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
