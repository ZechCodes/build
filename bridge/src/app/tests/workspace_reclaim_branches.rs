//! `workspace.reclaim` takes the workspace's local branch with it (#167),
//! under the rules Done's branch deletion keeps (#87): measured once the
//! checkout is gone, at the commit the checks passed, never a default branch,
//! never a branch checked out somewhere, never one whose default a remote
//! cannot confirm. Once Git revalidation authorizes removal, a branch that
//! cannot be deleted can still outlive its checkout. The answer and each
//! linked task record what became of each branch and why.

use super::workspace_reclaim::{
    call, finish, linked_workspace, next_reclaim_work, root_and_checkout,
};
use super::*;
use crate::app::AppMutex;
use crate::app::{DeferredJob, DeferredNext};
use crate::git_fixture::git_in;
use std::path::Path;
use std::sync::Arc;

/// The source repository the workspace's one checkout was cut from, and the
/// branch that checkout carries.
fn source_and_branch(state: &Arc<AppMutex>, ws: &str) -> (PathBuf, String) {
    let app = state.lock().unwrap();
    let directory = &app.workspaces.get(ws).unwrap().directories[0];
    (
        directory.source_path.clone(),
        directory.branch.clone().expect("a branch"),
    )
}

fn has_branch(repo: &Path, branch: &str) -> bool {
    std::process::Command::new("git")
        .args([
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .current_dir(repo)
        .status()
        .unwrap()
        .success()
}

/// The `branch_*` entries on the task's timeline.
fn branch_entries(state: &Arc<AppMutex>, task: &str) -> Vec<Value> {
    call(state, "tasks.get", json!({ "task_id": task }))["result"]["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| {
            entry["kind"]
                .as_str()
                .is_some_and(|kind| kind.starts_with("branch_"))
        })
        .cloned()
        .collect()
}

/// Reclaim, and answer what the reclaim said of its branches.
fn reclaim(state: &Arc<AppMutex>, ws: &str) -> Vec<Value> {
    let reclaimed = call(state, "workspace.reclaim", json!({ "workspace_id": ws }));
    assert_eq!(reclaimed["ok"], true, "{reclaimed:?}");
    assert_eq!(reclaimed["result"]["workspace_id"], ws);
    assert_eq!(
        reclaimed["result"]["deleted"], true,
        "the workspace goes whatever became of the branch"
    );
    reclaimed["result"]["branches"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| panic!("no branches in {reclaimed:?}"))
}

/// The id of the workspace's first source, as the answer names it.
fn source_id(state: &Arc<AppMutex>, ws: &str) -> String {
    state
        .lock()
        .unwrap()
        .workspaces
        .get(ws)
        .unwrap()
        .directories[0]
        .source_id
        .clone()
}

/// The origin the fixture's source repository pushes to.
fn origin_of(source: &Path) -> PathBuf {
    PathBuf::from(
        crate::git_process::run_git(source, &["remote", "get-url", "origin"])
            .unwrap()
            .trim(),
    )
}

#[test]
fn reclaim_deletes_the_workspace_branch_and_says_so_on_the_task() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    assert!(has_branch(&source, &branch));
    let source_id = source_id(&state, &ws);

    let branches = reclaim(&state, &ws);

    assert!(
        !has_branch(&source, &branch),
        "{branch} is still in {source:?}"
    );
    assert_eq!(
        branches,
        vec![json!({
            "source_id": source_id,
            "repository": source.display().to_string(),
            "branch": branch,
            "outcome": "deleted",
        })]
    );
    let entries = branch_entries(&state, &task);
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0]["kind"], "branch_deleted");
    assert_eq!(entries[0]["payload"]["outcome"], "deleted");
    assert_eq!(
        entries[0]["payload"]["repository"],
        source.display().to_string()
    );
    assert_eq!(entries[0]["actor"], json!({ "kind": "user" }));
    assert_eq!(entries[0]["payload"]["branch"], branch.as_str());
    assert_eq!(entries[0]["payload"]["workspace_id"], ws.as_str());
    assert_eq!(entries[0]["payload"]["reclaimed"], true);
    assert!(entries[0]["payload"].get("reason").is_none(), "{entries:?}");
}

/// The source's own checkout stood on the branch: the workspace goes, the
/// branch stays, and the task says where it is checked out.
#[test]
fn reclaim_keeps_a_branch_checked_out_in_the_source_and_says_why() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (root, _) = root_and_checkout(&state, &ws);
    let (source, branch) = source_and_branch(&state, &ws);
    // Same commit as main, so the source's tree stays clean.
    git_in(
        &source,
        &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
    );

    let branches = reclaim(&state, &ws);

    assert_eq!(branches.len(), 1, "{branches:?}");
    assert_eq!(branches[0]["outcome"], "kept");
    assert!(
        branches[0]["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("it is checked out at ")),
        "{branches:?}"
    );
    assert!(!root.exists(), "the workspace goes either way");
    assert!(has_branch(&source, &branch));
    let entries = branch_entries(&state, &task);
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0]["kind"], "branch_kept");
    assert_eq!(entries[0]["payload"]["branch"], branch.as_str());
    let reason = entries[0]["payload"]["reason"].as_str().unwrap();
    assert!(
        reason.starts_with(&format!(
            "Build cannot delete the branch {branch}: it is checked out at "
        )),
        "{reason}"
    );
}

/// The remote calls the workspace's branch its default: it stays.
#[test]
fn reclaim_keeps_the_branch_a_remote_calls_its_default() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    let origin = origin_of(&source);
    git_in(&source, &["push", "-q", "origin", &branch]);
    git_in(
        &origin,
        &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
    );

    reclaim(&state, &ws);

    assert!(has_branch(&source, &branch));
    let entries = branch_entries(&state, &task);
    assert_eq!(entries[0]["kind"], "branch_kept", "{entries:?}");
    assert_eq!(
        entries[0]["payload"]["reason"],
        format!("Build cannot delete the branch {branch}: it is a default branch.")
    );
}

/// A remote that cannot be asked which branch its `HEAD` names leaves the
/// branch: nothing can say it is not that remote's default.
#[test]
fn reclaim_keeps_the_branch_when_the_remote_default_cannot_be_confirmed() {
    let (tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    let gone = tmp.path().join("no-such-origin.git");
    git_in(
        &source,
        &["remote", "set-url", "origin", gone.to_str().unwrap()],
    );

    reclaim(&state, &ws);

    assert!(has_branch(&source, &branch));
    let entries = branch_entries(&state, &task);
    assert_eq!(entries[0]["kind"], "branch_kept", "{entries:?}");
    assert_eq!(
        entries[0]["payload"]["reason"],
        format!(
            "Build cannot delete the branch {branch}: Build could not confirm it is not the remote's default branch."
        )
    );
}

/// Both Git probes and the revalidated removal decision.
fn decided(state: &Arc<AppMutex>, ws: &str) -> (Value, DeferredJob) {
    let params = json!({ "workspace_id": ws });
    let (answered, deferred) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.reclaim", &params);
    assert!(answered.is_ok(), "{answered:?}");
    let final_probe = next_reclaim_work(state, &params, deferred.unwrap());
    let removing = next_reclaim_work(state, &params, final_probe);
    (params, removing)
}

fn settle(state: &Arc<AppMutex>, params: &Value, removing: DeferredJob) -> Result<Value, String> {
    let removed = removing.run();
    let next = state
        .lock()
        .unwrap()
        .apply_deferred_stage("workspace.reclaim", params, removed);
    let DeferredNext::Answered(answer) = next else {
        panic!("reclaim deferred more work after removing the workspace");
    };
    answer
}

/// Nothing is measured or deleted under the lock: the decision leaves the
/// branch where it is, and the removal, off the lock, takes it once the
/// checkout is gone.
#[test]
fn the_branch_goes_in_the_removal_off_the_lock() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);

    let (params, removing) = decided(&state, &ws);
    assert!(has_branch(&source, &branch), "decided under the lock only");
    settle(&state, &params, removing).unwrap();

    assert!(!has_branch(&source, &branch));
}

/// A commit no remote has can land after the removal worker is admitted.
#[test]
fn a_commit_landing_after_the_decision_keeps_the_checkout_and_branch() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    let (root, checkout) = root_and_checkout(&state, &ws);

    let (params, removing) = decided(&state, &ws);
    let tip = crate::git_process::run_git(&source, &["rev-parse", &branch])
        .unwrap()
        .trim()
        .to_string();
    let local_only = crate::git_process::run_git(
        &source,
        &[
            "commit-tree",
            &format!("{tip}^{{tree}}"),
            "-p",
            &tip,
            "-m",
            "only here",
        ],
    )
    .unwrap()
    .trim()
    .to_string();
    git_in(
        &source,
        &[
            "update-ref",
            &format!("refs/heads/{branch}"),
            &local_only,
            &tip,
        ],
    );
    let error = settle(&state, &params, removing).unwrap_err();
    assert_eq!(
        error,
        "Build cannot reclaim quiet yet: it has commits no remote has."
    );
    assert!(root.is_dir() && checkout.join("README.md").is_file());
    let kept = crate::git_process::run_git(&source, &["rev-parse", &branch]).unwrap();
    assert_eq!(kept.trim(), local_only);
    assert!(branch_entries(&state, &task).is_empty());
}

/// A branch somebody deleted after the decision on a checkout with a known
/// published HEAD leaves no branch event.
#[test]
fn a_branch_already_gone_is_not_reported() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    let (root, checkout) = root_and_checkout(&state, &ws);
    git_in(&checkout, &["checkout", "--detach", "HEAD"]);

    let (params, removing) = decided(&state, &ws);
    git_in(
        &source,
        &["update-ref", "-d", &format!("refs/heads/{branch}")],
    );
    settle(&state, &params, removing).unwrap();

    assert!(!root.exists());
    assert!(!has_branch(&source, &branch));
    assert_eq!(branch_entries(&state, &task), Vec::<Value>::new());
}

#[test]
fn a_branch_deleted_under_the_checkout_head_refuses_removal() {
    let (_tmp, state, _project, ws, task) = linked_workspace();
    finish(&state, &task);
    let (source, branch) = source_and_branch(&state, &ws);
    let (root, checkout) = root_and_checkout(&state, &ws);

    let (params, removing) = decided(&state, &ws);
    git_in(
        &source,
        &["update-ref", "-d", &format!("refs/heads/{branch}")],
    );
    let error = settle(&state, &params, removing).unwrap_err();
    assert!(error.starts_with(crate::reclaim::REFUSAL), "{error}");

    assert!(root.is_dir() && checkout.join("README.md").is_file());
    assert!(!has_branch(&source, &branch));
    assert!(branch_entries(&state, &task).is_empty());
}

/// Two sources carrying the same branch name, deleted in one repository and
/// kept in the other: the answer and the task say which is which.
#[test]
fn a_branch_deleted_in_one_source_and_kept_in_another_is_told_apart() {
    let (tmp, state, project, task) = two_source_project();
    let ws = super::project_agent::workspace(&mut state.lock().unwrap(), &project, "pair");
    let linked = link_task(
        &mut state.lock().unwrap(),
        json!({ "task_id": task, "workspace_id": ws }),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    finish(&state, &task);
    let directories = state
        .lock()
        .unwrap()
        .workspaces
        .get(&ws)
        .unwrap()
        .directories
        .clone();
    assert_eq!(directories.len(), 2, "{directories:?}");
    let branch = directories[0].branch.clone().unwrap();
    assert_eq!(directories[1].branch.as_deref(), Some(branch.as_str()));
    let (kept, deleted) = (&directories[1], &directories[0]);
    git_in(
        &kept.source_path,
        &["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")],
    );

    let mut branches = reclaim(&state, &ws);

    branches.sort_by_key(|entry| entry["outcome"].as_str().unwrap().to_string());
    assert_eq!(branches.len(), 2, "{branches:?}");
    assert_eq!(branches[0]["outcome"], "deleted");
    assert_eq!(branches[0]["source_id"], deleted.source_id.as_str());
    assert_eq!(
        branches[0]["repository"],
        deleted.source_path.display().to_string()
    );
    assert_eq!(branches[1]["outcome"], "kept");
    assert_eq!(branches[1]["source_id"], kept.source_id.as_str());
    assert!(!has_branch(&deleted.source_path, &branch));
    assert!(has_branch(&kept.source_path, &branch));
    let entries = branch_entries(&state, &task);
    let by_repository = |repo: &Path| {
        entries
            .iter()
            .find(|entry| entry["payload"]["repository"] == repo.display().to_string())
            .unwrap_or_else(|| panic!("no entry for {repo:?} in {entries:?}"))
    };
    assert_eq!(
        by_repository(&deleted.source_path)["kind"],
        "branch_deleted"
    );
    assert_eq!(by_repository(&kept.source_path)["kind"], "branch_kept");
    drop(tmp);
}

#[test]
fn reclaim_restores_both_checkouts_when_the_second_is_dirty() {
    let (_tmp, state, project, task) = two_source_project();
    let ws = super::project_agent::workspace(&mut state.lock().unwrap(), &project, "pair");
    let linked = link_task(
        &mut state.lock().unwrap(),
        json!({ "task_id": task, "workspace_id": ws }),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    finish(&state, &task);
    let (root, paths) = {
        let app = state.lock().unwrap();
        let workspace = app.workspaces.get(&ws).unwrap();
        let paths: Vec<_> = workspace
            .directories
            .iter()
            .map(|dir| dir.path.clone())
            .collect();
        (workspace.root.clone(), paths)
    };
    let (params, removing) = decided(&state, &ws);
    let [first, second] = paths.as_slice() else {
        panic!("expected two checkouts: {paths:?}");
    };
    let edited = second.join("README.md");
    std::fs::write(&edited, b"late edit to the second checkout").unwrap();

    let error = settle(&state, &params, removing).unwrap_err();
    assert!(error.contains("uncommitted changes"), "{error}");
    assert!(first.join("README.md").is_file());
    assert_eq!(
        std::fs::read(&edited).unwrap(),
        b"late edit to the second checkout"
    );
    assert!(branch_entries(&state, &task).is_empty());
    let app = state.lock().unwrap();
    assert_eq!(app.workspaces.get(&ws).unwrap().root, root);
    assert!(!app
        .workspaces
        .storage_anchor_for(&root)
        .checkout_cleanup_started(&root)
        .unwrap());
}

fn staged_reclaim_root(root: &Path) -> PathBuf {
    std::fs::read_dir(root.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(".build-workspace-removing-")
        })
        .expect("reclaim created its cleanup marker")
        .join("checkout")
}

fn prepared_two_source_reclaim() -> (
    tempfile::TempDir,
    Arc<AppMutex>,
    String,
    PathBuf,
    Vec<PathBuf>,
    Value,
    DeferredJob,
) {
    let (tmp, state, project, task) = two_source_project();
    let ws = super::project_agent::workspace(&mut state.lock().unwrap(), &project, "pair");
    let linked = link_task(
        &mut state.lock().unwrap(),
        json!({ "task_id": task, "workspace_id": ws }),
    );
    assert_eq!(linked["ok"], true, "{linked:?}");
    finish(&state, &task);
    let (root, paths) = {
        let app = state.lock().unwrap();
        let workspace = app.workspaces.get(&ws).unwrap();
        (
            workspace.root.clone(),
            workspace
                .directories
                .iter()
                .map(|directory| directory.path.clone())
                .collect(),
        )
    };
    let (params, removing) = decided(&state, &ws);
    (tmp, state, ws, root, paths, params, removing)
}

#[test]
fn reclaim_revalidates_both_checkouts_before_unlink_and_retry() {
    let (tmp, state, ws, root, paths, params, removing) = prepared_two_source_reclaim();
    let [first, second] = paths.as_slice() else {
        panic!("expected two checkouts: {paths:?}");
    };
    let second_name = second.file_name().unwrap().to_owned();
    let parked = tmp.path().join("parked-second-checkout");
    let root_for_hook = root.clone();
    let parked_for_hook = parked.clone();
    crate::app::workspaces::before_reclaim_unlink_for_test(move || {
        let staged_second = staged_reclaim_root(&root_for_hook).join(second_name);
        std::fs::rename(&staged_second, &parked_for_hook).unwrap();
        std::fs::create_dir(&staged_second).unwrap();
        std::fs::write(staged_second.join("replacement.txt"), b"replacement\n").unwrap();
    });

    let refusal = settle(&state, &params, removing).unwrap_err();
    assert!(refusal.contains("cleanup failed"), "{refusal}");
    assert!(first.join("README.md").is_file());
    assert!(parked.join("README.md").is_file());
    assert_eq!(
        std::fs::read(second.join("replacement.txt")).unwrap(),
        b"replacement\n"
    );

    std::fs::remove_dir_all(second).unwrap();
    std::fs::rename(&parked, second).unwrap();
    let branches = reclaim(&state, &ws);
    assert_eq!(branches.len(), 2, "{branches:?}");
    assert!(!root.exists());
}

#[test]
fn reclaim_refuses_a_moved_away_checkout_before_unlinking_its_sibling() {
    let (tmp, state, _ws, root, paths, params, removing) = prepared_two_source_reclaim();
    let [first, second] = paths.as_slice() else {
        panic!("expected two checkouts: {paths:?}");
    };
    let second_name = second.file_name().unwrap().to_owned();
    let parked = tmp.path().join("moved-away-second-checkout");
    let root_for_hook = root.clone();
    let parked_for_hook = parked.clone();
    crate::reclaim::containment::after_reclaim_preflight_for_test(move || {
        let staged_second = staged_reclaim_root(&root_for_hook).join(second_name);
        std::fs::rename(staged_second, parked_for_hook).unwrap();
    });

    let refusal = settle(&state, &params, removing).unwrap_err();
    assert!(refusal.contains("cleanup failed"), "{refusal}");
    assert!(first.join("README.md").is_file());
    assert!(parked.join("README.md").is_file());
    assert!(!second.exists());
}

/// A project over two repositories with origins, and a task:
/// `(tempdir, state, project, task)`.
pub(super) fn two_source_project() -> (tempfile::TempDir, Arc<AppMutex>, String, String) {
    let tmp = tempfile::tempdir().unwrap();
    let state_root = std::fs::canonicalize(tmp.path()).unwrap();
    let (mut state, project_id) = super::tracker::tracked_with_origin(&state_root);
    let second = crate::git_fixture::init_repo_named(&state_root, "second");
    let origin = state_root.join("second.git");
    git_in(
        &state_root,
        &[
            "clone",
            "--bare",
            second.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    );
    git_in(
        &second,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    git_in(&second, &["fetch", "origin"]);
    let added = state.handle(req(
        "project.add_source",
        json!({ "project_id": project_id, "path": second, "name": "second" }),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let task = super::tracker::filed(&mut state, &project_id, "Two sources")["id"]
        .as_str()
        .unwrap()
        .to_string();
    (tmp, state.shared(), project_id, task)
}
