//! A git, file or worktree-lifecycle verb hands back the work its answer
//! waits on, rather than parking it on [`AppState`] for the dispatcher to
//! find (#127).

use super::*;
use crate::app::VerbReply;

fn project_id_of(state: &mut AppState) -> String {
    let listed = state.handle(req("project.list", json!({})));
    listed["result"]["projects"][0]["project_id"]
        .as_str()
        .expect("a project row")
        .to_string()
}

/// The reply carries the work and the slot stays empty.
fn assert_returned(state: &AppState, verb: &str, reply: VerbReply) {
    assert!(
        state.deferred_work.is_none(),
        "{verb} parked its work instead of returning it"
    );
    assert!(reply.is_deferred(), "{verb} returned no work");
}

#[test]
fn a_git_verb_returns_its_git() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    let reply = state
        .git_status(&json!({ "project_id": project_id }))
        .expect("git.status resolves its checkout");
    assert_returned(&state, "git.status", reply.into());
}

#[test]
fn a_file_verb_returns_its_file_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let parent = tempfile::tempdir().unwrap();
    let reply = state
        .fs_mkdir(&json!({ "parent": parent.path(), "name": "made" }))
        .expect("fs.mkdir captures its host folder");
    assert_returned(&state, "fs.mkdir", reply.into());
}

#[test]
fn a_lifecycle_verb_returns_its_worktree_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    let reply = state
        .branch_dispatch(&json!({
            "project_id": project_id,
            "instruction": "returned work",
        }))
        .expect("branch.dispatch reserves its checkout");
    assert_returned(&state, "branch.dispatch", reply.into());
}
