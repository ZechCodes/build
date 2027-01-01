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
    let suspended = app.handle(req("workspace.suspend", params.clone()));
    assert_eq!(suspended["ok"], true, "{suspended}");
    let result = &suspended["result"];
    assert!(result["before_bytes"].as_u64().unwrap() >= 8192, "{result}");
    assert!(result["freed_bytes"].as_u64().unwrap() >= 8192, "{result}");
    assert!(result["retained_bytes"].as_u64().unwrap() > 0, "{result}");
    assert!(!checkout.exists());
    assert!(ws.root.is_dir());
    let listed = app.handle(req("workspace.list", json!({ "project_id": project })));
    assert_eq!(
        listed["result"]["workspaces"][0]["status"], "suspended",
        "{listed}"
    );

    let resumed = app.handle(req("workspace.resume", params.clone()));
    assert_eq!(resumed["ok"], true, "{resumed}");
    assert_eq!(git_answer(checkout, &["branch", "--show-current"]), branch);
    assert_eq!(git_answer(checkout, &["rev-parse", "HEAD"]), head);
    assert_eq!(
        std::fs::read(checkout.join(".env")).unwrap(),
        b"fixture setting"
    );
    assert!(!checkout.join("node_modules").exists());
    assert_eq!(
        app.handle(req("workspace.ensure_conversation", params))["result"]["entity_id"],
        owner["result"]["entity_id"]
    );
}

#[test]
fn suspension_reports_dirty_checkout_and_stash_before_changing_files() {
    let tmp = tempfile::tempdir().unwrap();
    let (_source_home, source) = init_repo();
    let mut app = rooted(tmp.path());
    let project = added_project(&mut app, &source);
    let id = workspace(&mut app, &project, "blocked");
    let checkout = app.workspaces.get(&id).unwrap().directories[0].path.clone();
    std::fs::write(checkout.join("stashed"), "local work").unwrap();
    git_in(&checkout, &["stash", "--include-untracked"]);
    std::fs::write(checkout.join("untracked"), "more work").unwrap();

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
