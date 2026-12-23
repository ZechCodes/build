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

/// The reply carries the work.
fn assert_returned(verb: &str, reply: VerbReply) {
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
    assert_returned("git.status", reply);
}

#[test]
fn a_file_verb_returns_its_file_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let parent = tempfile::tempdir().unwrap();
    let reply = state
        .fs_mkdir(&json!({ "parent": parent.path(), "name": "made" }))
        .expect("fs.mkdir captures its host folder");
    assert_returned("fs.mkdir", reply);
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
    assert_returned("branch.dispatch", reply);
}

/// What `route` hands the dispatcher for `method`: the work and an empty slot.
fn assert_routed(
    state: &mut AppState,
    method: &str,
    params: Value,
    context: Option<&crate::execution::CallContext>,
) {
    let reply = state
        .route(method, &params, context)
        .unwrap_or_else(|error| panic!("{method} was refused: {error:?}"));
    assert_returned(method, reply);
}

#[test]
fn github_repos_returns_its_gh_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    assert_routed(&mut state, "github.repos", json!({}), None);
}

#[test]
fn device_metrics_returns_its_drive_reads() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    assert_routed(&mut state, "device.metrics", json!({}), None);
    let range = json!({ "range": "24h" });
    assert_routed(&mut state, "device.metrics_history", range, None);
}

#[test]
fn a_diff_read_returns_its_read_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    std::fs::write(repo.join("dirty.txt"), "one line\n").unwrap();
    assert_routed(
        &mut state,
        "git.changeset_diff",
        json!({ "project_id": project_id, "paths": ["dirty.txt"] }),
        None,
    );
}

#[test]
fn a_subscription_change_returns_its_watch_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let session = crate::execution::CallContext::legacy(
        "returned-watch",
        crate::execution::session::Opening::new(),
        std::sync::Arc::new(|_| true),
    );
    assert_routed(
        &mut state,
        "changes.unsubscribe",
        json!({ "subscription_id": "never-made" }),
        Some(&session),
    );
}

#[test]
fn a_hook_verb_returns_its_settings_work() {
    const ISSUER: &str = "https://build.example";
    const DEVICE: &str = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    let mut identity = crate::identity::generate("returned work test");
    identity.device_id = DEVICE.into();
    identity.approved = true;
    identity.approved_by = Some(ISSUER.into());
    let (_tmp, root) = super::project_coordinator::a_state_root();
    let (mut state, _runner) = super::project_coordinator::booted(&root).with_device_webhooks(
        Some(&identity),
        ISSUER,
        &root,
    );
    state.set_webhooks_for_test(true);
    let caller = crate::execution::CallContext::detached("returned-hooks")
        .with_verified_relay_device(Some(DEVICE.into()));
    assert_routed(&mut state, "webhooks.list", json!({}), Some(&caller));
}

/// A workspace made through the full dispatcher, so its job has run.
fn made_workspace(state: &mut AppState, project_id: &str) -> String {
    let created = state.handle(req(
        "workspace.create",
        json!({ "project_id": project_id, "name": "returned", "isolation": "worktree" }),
    ));
    assert_eq!(created["ok"], true, "{created}");
    created["result"]["workspace_id"]
        .as_str()
        .expect("a workspace id")
        .to_string()
}

#[test]
fn a_project_listing_returns_its_row_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    // `route("project.list")` is answered from the read view once the
    // snapshot is up, so call the lister api/v1 falls back to directly.
    let reply = state.defer_project_list();
    assert_returned("project.list", reply);
}

#[test]
fn a_workspace_creation_returns_its_filesystem_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    assert_routed(
        &mut state,
        "workspace.create",
        json!({ "project_id": project_id, "name": "returned", "isolation": "worktree" }),
        None,
    );
}

#[test]
fn a_workspace_deletion_returns_its_removal_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    let workspace = made_workspace(&mut state, &project_id);
    assert_routed(
        &mut state,
        "workspace.delete",
        json!({ "workspace_id": workspace }),
        None,
    );
}

#[test]
fn a_workspace_reclaim_returns_its_probe_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    let workspace = made_workspace(&mut state, &project_id);
    assert_routed(
        &mut state,
        "workspace.reclaim",
        json!({ "workspace_id": workspace }),
        None,
    );
}

#[test]
fn a_project_deletion_returns_its_cleanup_work() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let project_id = project_id_of(&mut state);
    assert_routed(
        &mut state,
        "project.delete",
        json!({ "project_id": project_id, "confirm": true }),
        None,
    );
}
