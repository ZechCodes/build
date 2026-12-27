use super::*;
use crate::git_fixture::{git_in, init_repo};
use serde_json::json;
use std::fs;

fn fixture() -> (tempfile::TempDir, Workspace) {
    let (temp, source) = init_repo();
    let root = temp.path().join("workspace");
    let path = root.join("repo");
    git_in(
        &source,
        &[
            "worktree",
            "add",
            "-b",
            "build/work",
            path.to_str().unwrap(),
        ],
    );
    let workspace = serde_json::from_value(json!({
        "id":"w", "name":"Trial", "root":root, "project_id":"p", "status":"ready", "managed":true,
        "directories":[{"id":"d", "source_id":"s", "name":"repo", "path":path,
            "source_path":source, "base_branch":"main", "is_git":true,
            "status":"ready", "branch":"build/work"}]
    }))
    .unwrap();
    (temp, workspace)
}

fn read(workspace: &Workspace) -> (Loss, BTreeMap<PathBuf, String>) {
    let (mut losses, digest) = inspect(std::slice::from_ref(workspace));
    (losses.remove("w").unwrap(), digest)
}

#[test]
fn linked_branch_reports_retained_commits_separately() {
    let (_temp, workspace) = fixture();
    let path = &workspace.directories[0].path;
    let (clean, first) = read(&workspace);
    assert!(!clean.unchecked);
    assert_eq!(clean.unique_commits, 0);
    assert_eq!(clean.unsaved_files, 0);
    assert_eq!(read(&workspace).1, first);

    git_in(path, &["commit", "--allow-empty", "-m", "local"]);
    let (local, second) = read(&workspace);
    assert_eq!(local.unique_commits, 0);
    assert_eq!(local.kept_commits[0].count, 1);
    assert_ne!(first, second);
    git_in(
        path,
        &["commit", "--amend", "--allow-empty", "-m", "edited"],
    );
    let (amended, third) = read(&workspace);
    assert_eq!(amended.unique_commits, 0);
    assert_eq!(amended.kept_commits[0].count, 1);
    assert_ne!(second, third);
    git_in(path, &["branch", "saved"]);
    assert!(read(&workspace).0.kept_commits.is_empty());
    git_in(path, &["branch", "-D", "saved"]);
    git_in(path, &["update-ref", "refs/remotes/other/topic", "HEAD"]);
    assert!(read(&workspace).0.kept_commits.is_empty());
}

#[test]
fn dangling_remote_head_is_harmless_but_a_missing_git_object_is_not() {
    let (_temp, workspace) = fixture();
    let source = &workspace.directories[0].source_path;
    let remote = "refs/remotes/origin/HEAD";
    let target = "refs/remotes/origin/old-default";
    git_in(source, &["symbolic-ref", remote, target]);
    let (clean, _) = read(&workspace);
    assert!(!clean.unchecked);
    assert_eq!(clean.unique_commits, 0);

    // The name now resolves, but its history cannot be verified.
    fs::write(source.join(".git").join(target), "1".repeat(40) + "\n").unwrap();
    assert!(read(&workspace).0.unchecked);
}

#[test]
fn detects_staged_content_even_when_status_and_worktree_are_unchanged() {
    let (_temp, workspace) = fixture();
    let path = &workspace.directories[0].path;
    fs::create_dir(path.join("untracked")).unwrap();
    for file in ["untracked/a", "untracked/b"] {
        fs::write(path.join(file), "").unwrap();
    }
    let stage = |contents| {
        fs::write(path.join("README.md"), contents).unwrap();
        git_in(path, &["add", "README.md"]);
        fs::write(path.join("README.md"), "final").unwrap();
        read(&workspace)
    };
    let (before, first) = stage("one");
    let (after, second) = stage("two");
    assert_eq!(before.unsaved_files, 3);
    assert_eq!(after.unsaved_files, 3);
    assert_ne!(first, second);
}

#[test]
fn cannot_certify_plain_or_unreadable_managed_directories_as_clean() {
    let (_temp, mut workspace) = fixture();
    workspace.directories[0].path = workspace.root.join("missing");
    assert!(read(&workspace).0.unchecked);
    workspace.directories[0].is_git = false;
    assert!(read(&workspace).0.unchecked);
    workspace.managed = false;
    assert!(!read(&workspace).0.unchecked);
}

#[test]
fn notices_notes_left_beside_checkouts_and_ignores_generated_metadata() {
    let (_temp, workspace) = fixture();
    fs::write(workspace.root.join(crate::workspace::MANIFEST_FILE), "{}").unwrap();
    fs::create_dir(workspace.root.join(".build")).unwrap();
    fs::write(workspace.root.join(".build/mcp-agent-123.json"), "{}").unwrap();
    fs::write(workspace.root.join("notes"), "unfinished").unwrap();
    fs::write(workspace.root.join(".build/plan.md"), "draft").unwrap();
    assert_eq!(read(&workspace).0.unsaved_files, 2);
}

#[test]
fn linked_checkout_digest_observes_detached_head_without_writing_the_index() {
    let (_temp, workspace) = fixture();
    let path = &workspace.directories[0].path;
    let repo = git2::Repository::open(path).unwrap();
    let index = repo.path().join("index");
    git_in(path, &["checkout", "--detach"]);
    let bytes = fs::read(&index).unwrap();
    let first = checkout_digest(path, &workspace.directories[0].source_path).unwrap();
    assert_eq!(read(&workspace).0.unique_commits, 0);
    assert_eq!(fs::read(&index).unwrap(), bytes);
    git_in(path, &["commit", "--allow-empty", "-m", "detached"]);
    assert_eq!(read(&workspace).0.unique_commits, 1);
    assert_ne!(
        checkout_digest(path, &workspace.directories[0].source_path).unwrap(),
        first
    );
}

#[test]
fn partial_cleanup_changes_preview_but_preserves_checkout_identity_for_retry() {
    let (_temp, workspace) = fixture();
    let path = &workspace.directories[0].path;
    let (before, evidence) = read(&workspace);
    fs::remove_file(path.join("README.md")).unwrap();
    let (after, refreshed) = read(&workspace);
    assert_eq!(after.unsaved_files, 1);
    assert_ne!(before.status_evidence, after.status_evidence);
    assert_eq!(evidence, refreshed);
    assert_eq!(
        checkout_digest(path, &workspace.directories[0].source_path).as_ref(),
        evidence.get(path)
    );
    git_in(path, &["add", "-u"]);
    assert_ne!(
        checkout_digest(path, &workspace.directories[0].source_path).as_ref(),
        evidence.get(path)
    );
}

#[test]
fn same_count_at_different_paths_changes_status_evidence() {
    let (_temp, workspace) = fixture();
    let path = &workspace.directories[0].path;
    fs::write(path.join("a"), "draft").unwrap();
    let (before, _) = read(&workspace);
    fs::rename(path.join("a"), path.join("b")).unwrap();
    let (after, _) = read(&workspace);
    assert_eq!(before.unsaved_files, after.unsaved_files);
    assert_ne!(before.status_evidence, after.status_evidence);
}
