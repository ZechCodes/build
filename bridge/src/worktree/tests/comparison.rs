use super::command::commit_file;
use super::manager::manager;
use crate::git_fixture::{git_in, init_repo};
use std::collections::HashSet;

/// A tracked branch compares both directions with its upstream. Movement on
/// the local base is irrelevant until the branch stops tracking upstream.
#[test]
fn a_tracking_branch_compares_both_directions_with_its_upstream() {
    let (dir, repo) = init_repo();
    let remote = dir.path().join("origin.git");
    git_in(&repo, &["init", "--bare", remote.to_str().unwrap()]);
    git_in(
        &repo,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );

    let wt_path = dir.path().join("wt-tracked");
    git_in(
        &repo,
        &[
            "worktree",
            "add",
            wt_path.to_str().unwrap(),
            "-b",
            "tracked",
        ],
    );
    git_in(&wt_path, &["push", "-u", "origin", "tracked"]);
    let other = dir.path().join("other");
    git_in(
        dir.path(),
        &[
            "clone",
            "--branch",
            "tracked",
            remote.to_str().unwrap(),
            other.to_str().unwrap(),
        ],
    );
    git_in(&other, &["config", "user.email", "other@build.ing"]);
    git_in(&other, &["config", "user.name", "Other"]);

    // Two local commits past the shared tip, and one remote commit the local
    // branch does not have.
    commit_file(&wt_path, "a");
    commit_file(&wt_path, "b");
    commit_file(&other, "remote");
    git_in(&other, &["push", "origin", "tracked"]);
    git_in(&repo, &["fetch", "origin"]);
    // Main moves twice to prove it is not the selected comparison ref.
    commit_file(&repo, "on-main");
    commit_file(&repo, "on-main-again");

    let found = manager(&dir, &repo)
        .discover("main", &HashSet::new())
        .unwrap();

    let entry = &found[0];
    assert_eq!(entry.upstream.as_deref(), Some("origin/tracked"));
    assert_eq!(entry.comparison_ref.as_deref(), Some("origin/tracked"));
    assert_eq!(entry.ahead, Some(2), "two commits the remote lacks");
    assert_eq!(
        entry.behind,
        Some(1),
        "one remote commit is missing locally"
    );
}
/// A branch that tracks nothing has pushed nothing: every commit it carries
/// past the base is unpushed, and there is no upstream to name.
#[test]
fn an_untracked_branch_has_all_of_its_work_unpushed() {
    let (dir, repo) = init_repo();
    let wt_path = dir.path().join("wt-untracked");
    git_in(
        &repo,
        &["worktree", "add", wt_path.to_str().unwrap(), "-b", "solo"],
    );
    commit_file(&wt_path, "a");
    commit_file(&repo, "on-main");

    let found = manager(&dir, &repo)
        .discover("main", &HashSet::new())
        .unwrap();

    let entry = &found[0];
    assert_eq!(entry.upstream, None);
    assert_eq!(entry.comparison_ref.as_deref(), Some("main"));
    assert_eq!(entry.ahead, Some(1));
    assert_eq!(entry.behind, Some(1));
}
/// Nothing to report is reported as nothing — a level, pushed, clean
/// worktree has no counts rather than a row of zeroes.
#[test]
fn a_level_worktree_is_neither_stale_nor_unpushed() {
    let (dir, repo) = init_repo();
    let wt_path = dir.path().join("wt-level");
    git_in(
        &repo,
        &["worktree", "add", wt_path.to_str().unwrap(), "-b", "level"],
    );

    let found = manager(&dir, &repo)
        .discover("main", &HashSet::new())
        .unwrap();

    let entry = &found[0];
    assert_eq!(entry.comparison_ref.as_deref(), Some("main"));
    assert_eq!(entry.ahead, Some(0));
    assert_eq!(entry.behind, Some(0));
    assert_eq!(entry.uncommitted.insertions, 0);
}

/// A scan reuses a checkout's line counts while it stands still, and still
/// reads where its branch is.
#[test]
fn a_rescan_of_an_unchanged_worktree_counts_no_lines_but_follows_its_branch() {
    use crate::diff::spy::{let_the_clock_tick, line_counts_in, once_settled};

    let (dir, repo) = init_repo();
    let wt_path = dir.path().join("wt-still");
    git_in(
        &repo,
        &["worktree", "add", wt_path.to_str().unwrap(), "-b", "still"],
    );
    commit_file(&wt_path, "a");
    std::fs::write(wt_path.join("note.txt"), "one\n").unwrap();
    let scan = || {
        manager(&dir, &repo)
            .discover("main", &HashSet::new())
            .unwrap()
            .remove(0)
    };

    once_settled(|| {
        let first = scan();
        git_in(
            &wt_path,
            &["commit", "-q", "--allow-empty", "-m", "no files"],
        );
        let (second, counts) = line_counts_in(scan);
        assert_eq!(counts, 0, "an unchanged checkout was counted again");
        assert_eq!(second.diffstat, first.diffstat);
        assert_eq!(second.uncommitted, first.uncommitted);
        assert_eq!(second.ahead, Some(2));
        assert_eq!(second.head_subject, "no files");

        let_the_clock_tick();
        std::fs::write(wt_path.join("note.txt"), "one\ntwo\n").unwrap();
        let (third, counts) = line_counts_in(scan);
        assert_eq!(counts, 2, "both of the scan's counts follow the edit");
        assert_eq!(third.uncommitted.insertions, 2);
    });
}

/// Counts kept for a checkout go at the next scan after it leaves the disk,
/// whoever removed it.
#[test]
fn a_scan_drops_the_counts_of_a_removed_worktree() {
    let (dir, repo) = init_repo();
    let wt_path = dir.path().join("wt-gone");
    git_in(
        &repo,
        &["worktree", "add", wt_path.to_str().unwrap(), "-b", "gone"],
    );
    let wt_path = wt_path.canonicalize().unwrap();
    let scan = || {
        manager(&dir, &repo)
            .discover("main", &HashSet::new())
            .unwrap()
    };
    crate::diff::spy::once_settled(scan);
    assert!(crate::diff::holds_counts_of(&wt_path));

    git_in(
        &repo,
        &["worktree", "remove", "--force", wt_path.to_str().unwrap()],
    );
    assert!(scan().is_empty());
    assert!(!crate::diff::holds_counts_of(&wt_path));
}
