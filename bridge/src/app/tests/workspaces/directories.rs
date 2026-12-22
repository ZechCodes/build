//! `workspace.add_directory` / `workspace.remove_directory`: a workspace's
//! directories after it was cut.
//!
//! A workspace is cut from the project's sources as they stood that day. These
//! two verbs are how it gains one afterwards and how it loses one, without
//! going back to the project.

use super::*;
use crate::workspace::{DirectoryStatus, WorkspaceRegistry};

/// The directories of one workspace, as `workspace.get` answers them.
fn directories(state: &mut AppState, workspace_id: &str) -> Vec<Value> {
    let read = state.handle(req("workspace.get", json!({"workspace_id": workspace_id})));
    assert_eq!(read["ok"], true, "{read:?}");
    read["result"]["directories"]
        .as_array()
        .unwrap_or_else(|| panic!("{read:?}"))
        .clone()
}

fn head_of(path: &Path) -> String {
    crate::git_process::run_git(path, &["rev-parse", "HEAD"])
        .unwrap()
        .trim()
        .to_string()
}

/// A Git source added to a live workspace lands the way the ones cut with it
/// did: its own checkout, on a branch of the workspace's own, standing where
/// the source's base branch stands.
#[test]
fn add_directory_cuts_a_git_source_onto_a_workspace_branch() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let extra = init_repo_named(tmp.path(), "docs");
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();
    let source = state.handle(req(
        "project.add_source",
        json!({"project_id": project_id, "path": extra, "name": "docs"}),
    ));
    assert_eq!(source["ok"], true, "{source:?}");
    let source_id = source["result"]["sources"][1]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let grown = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": workspace_id, "source_id": source_id}),
    ));

    assert_eq!(grown["ok"], true, "{grown:?}");
    let listed = grown["result"]["directories"].as_array().unwrap();
    assert_eq!(listed.len(), 2, "{grown:?}");
    let added = &listed[1];
    assert_eq!(added["source_id"], source_id);
    assert_eq!(added["status"], "ready", "{grown:?}");
    assert_eq!(added["is_git"], true);
    let branch = added["branch"].as_str().unwrap().to_string();
    assert_ne!(branch, "main", "the checkout gets a branch of its own");
    let path = PathBuf::from(added["path"].as_str().unwrap());
    assert_eq!(
        path.parent().unwrap(),
        Path::new(workspace["root"].as_str().unwrap()),
        "the directory lands inside the workspace root"
    );
    assert_eq!(
        head_of(&path),
        head_of(&extra),
        "the branch is cut where the source's base branch stands"
    );
    // The read every client makes agrees with what the verb answered.
    assert_eq!(directories(&mut state, &workspace_id).len(), 2);
}

#[test]
fn directory_add_validates_beside_unrelated_project() {
    use crate::app::git::deferred::assert_worker_passes_unrelated_project;

    let temp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(temp.path(), "code");
    let extra = init_repo_named(temp.path(), "docs");
    let mut app = app(temp.path());
    let project = app.add_project(repo, "main".into());
    let workspace = create_workspace(&mut app, &project, "work");
    let source = app.handle(req(
        "project.add_source",
        json!({"project_id": project, "path": extra, "name": "docs"}),
    ));
    assert_eq!(source["ok"], true, "{source}");
    let params = json!({
        "workspace_id": workspace["workspace_id"],
        "source_id": source["result"]["sources"][1]["id"],
    });
    let state = app.shared();
    let (accepted, deferred) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.add_directory", &params);
    assert!(accepted.is_ok(), "{accepted:?}");
    let (begin, phase) = crate::app::OffLockGate::new();
    let done = assert_worker_passes_unrelated_project(
        &state,
        "workspace.directory.validate_source",
        phase,
        || {
            begin.arrive();
            deferred.expect("directory add must defer").run()
        },
    );
    let result = state
        .lock()
        .unwrap()
        .apply_deferred("workspace.add_directory", &params, done)
        .unwrap();
    assert_eq!(result["directories"].as_array().unwrap().len(), 2);
}

#[test]
fn git_lock_released_before_app_admission_for_directory_add() {
    let temp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(temp.path(), "code");
    let extra = init_repo_named(temp.path(), "docs");
    let mut state = app(temp.path());
    let project = state.add_project(repo, "main".into());
    let workspace = create_workspace(&mut state, &project, "work");
    let source = state.handle(req(
        "project.add_source",
        json!({"project_id": project, "path": extra, "name": "docs"}),
    ));
    assert_eq!(source["ok"], true, "{source}");
    let params = json!({
        "workspace_id": workspace["workspace_id"],
        "source_id": source["result"]["sources"][1]["id"]
    });
    let state = state.shared();
    let (accepted, deferred) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.add_directory", &params);
    assert!(accepted.is_ok(), "{accepted:?}");
    let destination = Path::new(workspace["root"].as_str().unwrap()).join("docs");
    let done = crate::app::git::deferred::assert_git_free_at_app_wait(
        &state,
        &extra,
        || assert!(!destination.exists()),
        || deferred.expect("directory add must defer").run(),
    );
    let result = state
        .lock()
        .unwrap()
        .apply_deferred("workspace.add_directory", &params, done)
        .unwrap();
    assert_eq!(result["directories"].as_array().unwrap().len(), 2);
}

#[test]
fn directory_add_settle_rejects_a_source_repointed_away_and_back() {
    use crate::app::projects::{SourceRecord, MOVED_GIT_SOURCE};
    use crate::source_sync::SyncLock;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let home = init_repo_named(temp.path(), "code");
    let initial = init_repo_named(temp.path(), "docs").canonicalize().unwrap();
    let replacement = init_repo_named(temp.path(), "other-docs")
        .canonicalize()
        .unwrap();
    let mut state = app(temp.path());
    let project = state.add_project(home, "main".into());
    let workspace = create_workspace(&mut state, &project, "work");
    let added = state.handle(req(
        "project.add_source",
        json!({"project_id": project, "path": initial, "name": "docs"}),
    ));
    assert_eq!(added["ok"], true, "{added:?}");
    let source_id = added["result"]["sources"][1]["id"].as_str().unwrap();
    let workspace_id = workspace["workspace_id"].as_str().unwrap();
    let params = json!({"workspace_id": workspace_id, "source_id": source_id});
    let (answer, job) = state.dispatch_deferring("workspace.add_directory", &params);
    assert!(answer.is_ok(), "{answer:?}");
    let done = job.unwrap().run();
    let disk = WorkspaceRegistry::load(state.workspaces.root()).unwrap();
    assert_eq!(
        disk.get(workspace_id).unwrap().directories[1].status,
        DirectoryStatus::Ready
    );

    assert!(SyncLock::acquire(&initial, Duration::ZERO).is_some());
    for (from, path) in [
        (&initial, replacement.clone()),
        (&replacement, initial.clone()),
    ] {
        state
            .projects
            .update_source(
                &project,
                source_id,
                from,
                SourceRecord {
                    name: None,
                    path,
                    is_git: true,
                    base_branch: "main".into(),
                    sync_base: None,
                },
            )
            .unwrap();
    }
    let result = state.apply_deferred("workspace.add_directory", &params, done);
    assert_eq!(result.unwrap_err(), MOVED_GIT_SOURCE);
}

/// A folder that is nobody's project source is copied in under the name it was
/// given. Nothing about the project changes.
#[test]
fn add_directory_copies_a_folder_that_is_no_project_source() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let assets = tmp.path().join("assets");
    std::fs::create_dir(&assets).unwrap();
    std::fs::write(assets.join("logo.svg"), b"<svg/>").unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();

    let grown = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": workspace_id, "path": assets, "name": "assets"}),
    ));

    assert_eq!(grown["ok"], true, "{grown:?}");
    let listed = grown["result"]["directories"].as_array().unwrap();
    assert_eq!(listed.len(), 2, "{grown:?}");
    assert_eq!(listed[1]["name"], "assets");
    assert_eq!(listed[1]["is_git"], false);
    let path = PathBuf::from(listed[1]["path"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(path.join("logo.svg")).unwrap(),
        "<svg/>"
    );
    assert!(assets.is_dir(), "the folder it was copied from stays");
    let projects = state.handle(req("project.list", json!({})));
    assert_eq!(
        projects["result"]["projects"][0]["sources"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "a workspace directory is not a project source: {projects:?}"
    );
}

#[test]
fn directory_add_publishes_only_the_workspace_whose_job_settles() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let mut state = app(tmp.path());
    let project = state.add_project(repo, "main".into());
    let workspaces = ["first", "second"].map(|name| {
        create_workspace(&mut state, &project, name)["workspace_id"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    state.initialize_snapshot_projection();
    let jobs = workspaces.each_ref().map(|id| {
        let source = tmp.path().join(format!("{id}-assets"));
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("example.txt"), id.as_bytes()).unwrap();
        let params = json!({"workspace_id": id, "path": source});
        let (answer, job) = state.dispatch_deferring("workspace.add_directory", &params);
        assert!(answer.is_ok(), "{answer:?}");
        (params, job.unwrap())
    });
    state.publish_read_metadata();
    let previous = state.read_view.load();
    let published_second = previous.get_owned("workspace.get", &workspaces[1]).unwrap();
    assert_eq!(published_second["directories"][1]["status"], "pending");

    let [(first_params, first_done), (second_params, second_done)] =
        jobs.map(|(params, job)| (params, job.run()));
    let on_disk = WorkspaceRegistry::load(state.workspaces.root()).unwrap();
    for id in &workspaces {
        assert_eq!(
            on_disk.get(id).unwrap().directories[1].status,
            DirectoryStatus::Ready,
            "both disk writes must finish before either settlement"
        );
    }

    let first_reply = state.apply_deferred("workspace.add_directory", &first_params, first_done);
    let registered = workspaces.each_ref().map(|id| {
        state.workspaces.get(id).unwrap().directories[1]
            .status
            .clone()
    });
    let intermediate = state.read_view.load();
    let second_reply = state.apply_deferred("workspace.add_directory", &second_params, second_done);

    assert_eq!(
        registered,
        [DirectoryStatus::Ready, DirectoryStatus::Pending],
        "temporary registry status after only the first settle: {second_reply:?}"
    );
    let sibling = intermediate
        .get_owned("workspace.get", &workspaces[1])
        .unwrap();
    assert_eq!(
        sibling["directories"], published_second["directories"],
        "the first settle published the sibling's unfinished result: {second_reply:?}"
    );
    assert_eq!(
        intermediate
            .get_owned("workspace.get", &workspaces[0])
            .unwrap()["directories"][1]["status"],
        "ready"
    );
    for reply in [first_reply, second_reply] {
        assert_eq!(reply.unwrap()["directories"][1]["status"], "ready");
    }
    assert_eq!(
        state
            .read_view
            .load()
            .get_owned("workspace.get", &workspaces[1])
            .unwrap()["directories"][1]["status"],
        "ready"
    );
}

#[test]
fn add_directory_refuses_a_workspace_this_bridge_does_not_have() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let mut state = app(tmp.path());
    state.handle(req("project.create", open_folder(json!({"path": repo}))));

    let refused = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": "ws-nope", "path": tmp.path()}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(refused["error_code"], "not_found", "{refused:?}");
}

/// Removing a directory hands its checkout back: the worktree registration in
/// the source repository goes, so the same name can be cut again, and the
/// folder leaves the workspace while its neighbour stays.
#[test]
fn remove_directory_unregisters_the_worktree_and_takes_the_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let extra = init_repo_named(tmp.path(), "docs");
    let mut state = app(tmp.path());
    let project = state.handle(req(
        "project.create",
        open_folder(json!({
            "name": "mixed",
            "sources": [{"name": "code", "path": repo}, {"name": "docs", "path": extra}],
        })),
    ));
    assert_eq!(project["ok"], true, "{project:?}");
    let project_id = project["result"]["project_id"]
        .as_str()
        .unwrap()
        .to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();
    let listed = directories(&mut state, &workspace_id);
    let removed_path = PathBuf::from(listed[1]["path"].as_str().unwrap());
    let kept_path = PathBuf::from(listed[0]["path"].as_str().unwrap());
    let directory_id = listed[1]["id"].as_str().unwrap().to_string();
    let worktrees_before =
        crate::git_process::run_git(&extra, &["worktree", "list", "--porcelain"]).unwrap();
    assert!(worktrees_before.contains(removed_path.to_str().unwrap()));

    let shrunk = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": directory_id}),
    ));

    assert_eq!(shrunk["ok"], true, "{shrunk:?}");
    assert_eq!(
        shrunk["result"]["directories"].as_array().unwrap().len(),
        1,
        "{shrunk:?}"
    );
    assert!(!removed_path.exists(), "the directory is gone");
    assert!(kept_path.exists(), "its neighbour is untouched");
    assert!(extra.join(".git").is_dir(), "the source repository stays");
    assert!(
        !crate::git_process::run_git(&extra, &["worktree", "list", "--porcelain"])
            .unwrap()
            .contains(removed_path.to_str().unwrap()),
        "the worktree registration went with it"
    );
    assert_eq!(directories(&mut state, &workspace_id).len(), 1);
}

#[test]
fn remove_directory_refuses_a_directory_the_workspace_does_not_have() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();

    let refused = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": "nope"}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_eq!(refused["error_code"], "not_found", "{refused:?}");
    assert_eq!(directories(&mut state, &workspace_id).len(), 1);
}

/// A directory arriving or leaving changes what every open browser is showing,
/// so both verbs stale the feed the way creating and deleting a workspace do.
#[test]
fn a_directory_change_tells_the_browsers_standing_in_the_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let assets = tmp.path().join("assets");
    std::fs::create_dir(&assets).unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();

    let _browser = a_browser_watching_everything(&state);
    state.changes().flush();
    let grown = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": workspace_id, "path": assets}),
    ));
    assert_eq!(grown["ok"], true, "{grown:?}");
    assert!(state.changes().has_pending(), "the added directory is news");

    state.changes().flush();
    let shrunk = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": grown["result"]["directories"][1]["id"]}),
    ));
    assert_eq!(shrunk["ok"], true, "{shrunk:?}");
    assert!(state.changes().has_pending(), "and so is the removed one");
}

/// A remote has nothing on this device to cut a worktree from, so it is cloned
/// into the workspace and is its own repository from then on — and removing it
/// is the folder, with nothing to unregister.
#[test]
fn add_directory_clones_a_remote_into_the_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let origin = tmp.path().join("tokens.git");
    let tokens = init_repo_named(tmp.path(), "tokens");
    crate::git_fixture::git_in(
        tmp.path(),
        &[
            "clone",
            "--bare",
            tokens.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    );
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();

    let grown = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": workspace_id, "remote": origin, "name": "tokens"}),
    ));

    assert_eq!(grown["ok"], true, "{grown:?}");
    let cloned = &grown["result"]["directories"][1];
    assert_eq!(cloned["name"], "tokens");
    assert_eq!(cloned["is_git"], true, "{grown:?}");
    let path = PathBuf::from(cloned["path"].as_str().unwrap());
    assert!(path.join(".git").is_dir(), "a clone, not a worktree");
    assert_eq!(head_of(&path), head_of(&tokens));

    let shrunk = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": cloned["id"]}),
    ));
    assert_eq!(shrunk["ok"], true, "{shrunk:?}");
    assert!(!path.exists(), "the clone is gone");
    assert!(
        tokens.join(".git").is_dir(),
        "what it was cloned from stays"
    );
}

/// The workspace Build adopts for a legacy single-source project stands ON the
/// project's own repository: its one directory IS the source. Removing that
/// directory would walk the user's repository away, so the verb refuses what
/// Delete and Done refuse.
#[test]
fn remove_directory_refuses_an_adopted_workspace_standing_on_the_source() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();

    let refused = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": format!("legacy-{project_id}"), "directory_id": "source-1"}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        repo.join(".git").is_dir(),
        "the project's own repository is still there"
    );
    assert!(repo.join("README.md").exists() || repo.is_dir());
}

/// A directory holding a registered project source is not Build's to remove,
/// the way a workspace containing one is not Build's to delete.
#[test]
fn remove_directory_refuses_a_directory_holding_a_source_repository() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();
    let checkout = PathBuf::from(workspace["directories"][0]["path"].as_str().unwrap());
    // A second project opened over a folder inside the workspace's checkout:
    // its source repository now stands under the directory being removed.
    let nested = init_repo_named(&checkout, "vendor");
    let second = state.handle(req("project.create", open_folder(json!({"path": nested}))));
    assert_eq!(second["ok"], true, "{second:?}");

    let refused = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": "source-1"}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(nested.join(".git").is_dir(), "the source repository stays");
    assert_eq!(directories(&mut state, &workspace_id).len(), 1);
}

/// An agent working at the workspace root is working in every directory of it:
/// the session is keyed at the root, not at the folder. Removing a directory
/// under a live turn would take the files it is writing, so the verb refuses
/// the fact Delete and Done measure.
#[test]
fn remove_directory_refuses_while_an_agent_is_working_in_the_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let extra = init_repo_named(tmp.path(), "docs");
    let mut state = app(tmp.path());
    let project = state.handle(req(
        "project.create",
        open_folder(json!({
            "name": "mixed",
            "sources": [{"name": "code", "path": repo}, {"name": "docs", "path": extra}],
        })),
    ));
    let project_id = project["result"]["project_id"]
        .as_str()
        .unwrap()
        .to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();
    let root = PathBuf::from(workspace["root"].as_str().unwrap());
    let doomed = PathBuf::from(directory(&workspace, "source-2")["path"].as_str().unwrap());
    let ensured = state.handle(req(
        "workspace.ensure_conversation",
        json!({"workspace_id": workspace_id}),
    ));
    let run_id = ensured["result"]["run_id"].as_str().unwrap().to_string();
    let added = state.handle(req("agent.add", json!({"entity_id": run_id})));
    let agent_id = added["result"]["agent"]["id"].as_str().unwrap().to_string();
    insert_agent_tab(
        &mut state,
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Working),
    );

    let refused = state.handle(req(
        "workspace.remove_directory",
        json!({"workspace_id": workspace_id, "directory_id": "source-2"}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"].as_str().unwrap().contains("agent"),
        "{refused:?}"
    );
    assert!(doomed.is_dir(), "a refused removal takes nothing");
    assert_eq!(directories(&mut state, &workspace_id).len(), 2);
}

/// A workspace is cut in one project and has no claim on another's repository.
/// Naming one by path would cut a branch and register a worktree in a
/// repository this workspace was never cut from, which is the shape
/// `project.add_source` already refuses.
#[test]
fn add_directory_refuses_a_path_that_is_another_projects_source() {
    let tmp = tempfile::tempdir().unwrap();
    let mine = init_repo_named(tmp.path(), "mine");
    let theirs = init_repo_named(tmp.path(), "theirs");
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": mine}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let other = state.handle(req("project.create", open_folder(json!({"path": theirs}))));
    assert_eq!(other["ok"], true, "{other:?}");
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();

    let refused = state.handle(req(
        "workspace.add_directory",
        json!({"workspace_id": workspace_id, "path": theirs}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert!(
        refused["error"].as_str().unwrap().contains("overlaps"),
        "{refused:?}"
    );
    assert!(
        !crate::git_process::run_git(&theirs, &["worktree", "list", "--porcelain"])
            .unwrap()
            .contains(workspace["root"].as_str().unwrap()),
        "nothing was cut in the other project's repository"
    );
    assert_eq!(directories(&mut state, &workspace_id).len(), 1);
}

/// An add is decided under the app mutex and lands off it: the clone or the
/// copy runs while the bridge is answering other calls, and the record it
/// writes back was read before those calls. A rename landing in that window
/// would be overwritten by the finishing add — silently, in memory and on
/// disk — so the rename waits the way every other change to a workspace whose
/// filesystem is moving waits.
#[test]
fn a_rename_waits_while_a_directory_is_being_added() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = init_repo_named(tmp.path(), "code");
    let assets = tmp.path().join("assets");
    std::fs::create_dir(&assets).unwrap();
    let mut state = app(tmp.path());
    let added = state.handle(req("project.create", open_folder(json!({"path": repo}))));
    let project_id = added["result"]["project_id"].as_str().unwrap().to_string();
    let workspace = create_workspace(&mut state, &project_id, "work");
    let workspace_id = workspace["workspace_id"].as_str().unwrap().to_string();
    let params = json!({"workspace_id": workspace_id, "path": assets});
    let (dispatched, deferred) = state.dispatch_deferring("workspace.add_directory", &params);
    assert_eq!(dispatched.unwrap(), Value::Null);
    let deferred = deferred.expect("adding a directory defers its filesystem work");

    let refused = state.handle(req(
        "workspace.rename",
        json!({"workspace_id": workspace_id, "name": "renamed"}),
    ));

    assert_eq!(refused["ok"], false, "{refused:?}");
    let settled = state
        .apply_deferred("workspace.add_directory", &params, deferred.run())
        .unwrap();
    assert_eq!(settled["directories"].as_array().unwrap().len(), 2);

    let renamed = state.handle(req(
        "workspace.rename",
        json!({"workspace_id": workspace_id, "name": "renamed"}),
    ));
    assert_eq!(renamed["ok"], true, "{renamed:?}");
    state.workspaces.reload().unwrap();
    assert_eq!(
        state.workspaces.get(&workspace_id).unwrap().name,
        "renamed",
        "the rename is in the manifest the add left behind"
    );
    assert_eq!(directories(&mut state, &workspace_id).len(), 2);
}
