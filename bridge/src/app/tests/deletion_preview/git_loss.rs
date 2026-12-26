//! Real repositories under disposable test roots. The only deletion in
//! these cases is the linked worktree we just created.
use super::*;
use git2::Repository;
use std::fs;

fn checkout(app: &mut AppState, id: &str, independent: bool) -> (PathBuf, PathBuf) {
    let ws = workspace(app, id, "Work");
    let d = &app.workspaces.get(&ws).unwrap().directories[0];
    let path = d.path.clone();
    let source = d.source_path.clone();
    if independent {
        let dest = path.to_str().unwrap();
        git_in(&source, &["worktree", "remove", dest]);
        git_in(
            &source,
            &["clone", "--no-local", source.to_str().unwrap(), dest],
        );
        crate::isolation::write_rift_marker(&path, &source).unwrap();
    }
    (path, source)
}

#[test]
fn independent_checkout_loses_a_second_branch_unless_saved_in_source() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, source) = checkout(&mut app, &id, true);
    git_in(&path, &["checkout", "-b", "side"]);
    git_in(&path, &["commit", "--allow-empty", "-m", "Side"]);
    git_in(&path, &["checkout", "main"]);
    let local = preview(&mut app, &id);
    assert_eq!(local["workspaces"][0]["unique_commits"], 1, "{local}");
    git_in(&path, &["branch", "also-side", "side"]);
    let changed = preview(&mut app, &id);
    assert_eq!(changed["workspaces"][0]["unique_commits"], 1);
    assert_ne!(changed["confirmation"], local["confirmation"]);
    git_in(&source, &["fetch", path.to_str().unwrap(), "side:rescued"]);
    git_in(&source, &["commit", "--allow-empty", "-m", "Newer source"]);
    let saved = preview(&mut app, &id);
    assert_eq!(saved["workspaces"][0]["unique_commits"], 0, "{saved}");
    assert_eq!(
        app.handle(req("project.delete", confirm(&changed)))["ok"],
        false
    );
    assert!(path.exists());
}

#[test]
fn independent_checkout_loses_stashes_including_older_entries() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, _) = checkout(&mut app, &id, true);
    let before = preview(&mut app, &id);
    for (i, contents) in ["first", "second"].iter().enumerate() {
        fs::write(path.join("README.md"), contents).unwrap();
        // Distinct index trees prevent Git from reusing an index commit
        // when both stashes land in the same second.
        git_in(&path, &["add", "README.md"]);
        git_in(&path, &["stash", "push", "-m", contents]);
        let snapshot = preview(&mut app, &id);
        assert_ne!(snapshot["confirmation"], before["confirmation"]);
        assert_eq!(
            snapshot["workspaces"][0]["includes_stashes"], true,
            "{snapshot}"
        );
        // Each stash here has a working tree and an index commit.
        assert_eq!(
            snapshot["workspaces"][0]["unique_commits"],
            2 * (i + 1),
            "{snapshot}"
        );
    }
}

#[test]
fn linked_branch_survives_confirmed_deletion() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, source) = checkout(&mut app, &id, false);
    git_in(&path, &["commit", "--allow-empty", "-m", "Saved"]);
    let repo = Repository::open(&path).unwrap();
    let branch = repo.head().unwrap().shorthand().unwrap().to_owned();
    let tip = repo.head().unwrap().target();
    let snapshot = preview(&mut app, &id);
    call(&mut app, "project.delete", confirm(&snapshot));
    assert!(!path.exists());
    let source_repo = Repository::open(&source).unwrap();
    assert_eq!(
        source_repo
            .find_reference(&format!("refs/heads/{branch}"))
            .unwrap()
            .target(),
        tip
    );
    assert_eq!(snapshot["workspaces"][0]["unique_commits"], 0, "{snapshot}");
    assert_eq!(
        snapshot["workspaces"][0]["kept_commits"],
        json!([{"branch":branch,"count":1}])
    );
}

#[test]
fn detached_head_loses_only_commits_unreachable_from_surviving_refs() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, source) = checkout(&mut app, &id, false);
    git_in(&path, &["checkout", "--detach"]);
    git_in(&path, &["commit", "--allow-empty", "-m", "Detached"]);
    let detached = preview(&mut app, &id);
    assert_eq!(detached["workspaces"][0]["unique_commits"], 1, "{detached}");
    git_in(&path, &["tag", "rescued"]);
    let tagged = preview(&mut app, &id);
    assert_eq!(tagged["workspaces"][0]["unique_commits"], 0, "{tagged}");
    git_in(&source, &["tag", "-d", "rescued"]);
    assert_eq!(
        app.handle(req("project.delete", confirm(&tagged)))["ok"],
        false
    );
    assert!(path.exists());
}

#[test]
fn ignored_files_are_flagged_without_counting_build_outputs() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, source) = checkout(&mut app, &id, false);
    fs::write(source.join(".git/info/exclude"), ".env\ntarget/\n").unwrap();
    fs::write(path.join(".env"), "ignored").unwrap();
    fs::create_dir(path.join("target")).unwrap();
    fs::write(path.join("target/generated"), "build").unwrap();
    let snapshot = preview(&mut app, &id);
    assert_eq!(snapshot["workspaces"][0]["unsaved_files"], 0);
    assert_eq!(
        snapshot["workspaces"][0]["ignored_files"], true,
        "{snapshot}"
    );
}

#[test]
fn independent_checkout_counts_detached_work_and_excludes_remote_history() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, _) = checkout(&mut app, &id, true);
    git_in(&path, &["checkout", "--detach"]);
    git_in(&path, &["commit", "--allow-empty", "-m", "Unpublished"]);
    let local = preview(&mut app, &id);
    assert_eq!(local["workspaces"][0]["unique_commits"], 1, "{local}");
    git_in(&path, &["update-ref", "refs/remotes/backup/topic", "HEAD"]);
    let published = preview(&mut app, &id);
    assert_eq!(
        published["workspaces"][0]["unique_commits"], 0,
        "{published}"
    );
    assert_ne!(local["confirmation"], published["confirmation"]);
}

#[test]
fn independent_checkout_uses_source_reachability_even_when_source_has_advanced() {
    let root = tempfile::tempdir().unwrap();
    let (_home, mut app, id) = tracked(root.path());
    let (path, source) = checkout(&mut app, &id, true);
    git_in(&path, &["commit", "--allow-empty", "-m", "Shared"]);
    git_in(&source, &["fetch", path.to_str().unwrap(), "main"]);
    git_in(&source, &["merge", "--ff-only", "FETCH_HEAD"]);
    git_in(
        &source,
        &["commit", "--allow-empty", "-m", "Only in source"],
    );
    let saved = preview(&mut app, &id);
    assert_eq!(saved["workspaces"][0]["unique_commits"], 0, "{saved}");
    // The commit object remains in the source but no surviving ref reaches it.
    git_in(&source, &["reset", "--hard", "HEAD~2"]);
    let local = preview(&mut app, &id);
    assert_eq!(local["workspaces"][0]["unique_commits"], 1, "{local}");
    assert_ne!(saved["confirmation"], local["confirmation"]);
}
