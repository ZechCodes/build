use super::*;
use crate::git_fixture::{git_command, git_in, init_repo_named};
use std::path::Path;

const FROM: &str = "2026-03-01T00:00:00Z";
const TO: &str = "2026-04-01T00:00:00Z";

/// A repository whose only commits in March 2026 are the test's own.
fn repo(parent: &Path, name: &str) -> PathBuf {
    let path = init_repo_named(parent, name);
    commit_as(&path, &["--amend"], "initial", "2020-01-01T00:00:00Z");
    path
}

fn commit(repo: &Path, message: &str, authored: &str) {
    commit_as(repo, &["--allow-empty"], message, authored);
}

fn commit_as(repo: &Path, extra: &[&str], message: &str, authored: &str) {
    let mut args = vec!["commit", "--date", authored, "-m", message];
    args.extend(extra);
    assert!(git_command(repo, &args).output().unwrap().status.success());
}

fn source(path: &Path) -> Source {
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    Source {
        id: name.clone(),
        name,
        path: path.to_owned(),
        is_git: true,
    }
}

fn march() -> ActivityParams {
    ActivityParams {
        project_id: "p".into(),
        from: FROM.into(),
        to: TO.into(),
    }
}

fn page(limit: u64, cursor: Option<String>) -> ActivityCommitsParams {
    ActivityCommitsParams {
        project_id: "p".into(),
        from: FROM.into(),
        to: TO.into(),
        limit: Some(limit),
        cursor,
    }
}

fn read(sources: &[Source]) -> Activity {
    ActivityService::default()
        .activity(sources, &march())
        .unwrap()
}

fn subjects(page: &ActivityCommits) -> Vec<&str> {
    page.commits
        .iter()
        .map(|commit| commit.subject.as_str())
        .collect()
}

#[test]
fn commits_fall_into_sparse_quarter_hours_by_author_time() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    commit(&repo, "one", "2026-03-08T01:59:59-05:00");
    commit(&repo, "two", "2026-03-08T03:00:00-04:00");
    commit(&repo, "three", "2026-03-08T07:14:59Z");
    let activity = read(&[source(&repo)]);
    let buckets: Vec<_> = activity
        .buckets
        .iter()
        .map(|bucket| (bucket.at.as_str(), bucket.commits))
        .collect();
    assert_eq!(
        buckets,
        [("2026-03-08T06:45:00Z", 1), ("2026-03-08T07:00:00Z", 2)]
    );
    assert_eq!((activity.total, activity.partial), (3, false));
}

#[test]
fn a_range_includes_its_start_and_not_its_end() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    commit(&repo, "first", FROM);
    commit(&repo, "after", TO);
    assert_eq!(read(&[source(&repo)]).total, 1);
}

#[test]
fn a_commit_on_two_branches_counts_once_and_a_merge_not_at_all() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    git_in(&repo, &["checkout", "-q", "-b", "side"]);
    commit(&repo, "side", "2026-03-02T10:00:00Z");
    git_in(&repo, &["checkout", "-q", "main"]);
    commit(&repo, "main", "2026-03-03T10:00:00Z");
    git_in(&repo, &["merge", "-q", "--no-ff", "-m", "merge", "side"]);
    let activity = read(&[source(&repo)]);
    assert_eq!(activity.total, 2);
    assert_eq!(activity.sources[0].branches, 2);
}

#[test]
fn a_rebased_commit_counts_again_while_a_branch_holds_the_old_copy() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    git_in(&repo, &["checkout", "-q", "-b", "work"]);
    std::fs::write(repo.join("work"), "work").unwrap();
    git_in(&repo, &["add", "work"]);
    commit_as(&repo, &[], "work", "2026-03-02T10:00:00Z");
    git_in(&repo, &["branch", "before-rebase"]);
    git_in(&repo, &["checkout", "-q", "main"]);
    commit(&repo, "base", "2026-03-03T10:00:00Z");
    git_in(&repo, &["checkout", "-q", "work"]);
    git_in(&repo, &["rebase", "-q", "main"]);
    let service = ActivityService::default();
    let both = service.activity(&[source(&repo)], &march()).unwrap();
    assert_eq!(both.total, 3);

    git_in(&repo, &["branch", "-q", "-D", "before-rebase"]);
    let one = service.activity(&[source(&repo)], &march()).unwrap();
    assert_eq!(one.total, 2);
    assert_ne!(one.revision, both.revision);
}

#[test]
fn remote_and_review_refs_do_not_count() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    git_in(&repo, &["checkout", "-q", "-b", "gone"]);
    commit(&repo, "elsewhere", "2026-03-02T10:00:00Z");
    git_in(&repo, &["update-ref", "refs/remotes/origin/gone", "HEAD"]);
    git_in(&repo, &["update-ref", "refs/build/reviews/1", "HEAD"]);
    git_in(&repo, &["checkout", "-q", "main"]);
    git_in(&repo, &["branch", "-q", "-D", "gone"]);
    assert_eq!(read(&[source(&repo)]).total, 0);
}

#[test]
fn sources_sharing_history_count_it_once_in_the_total() {
    let dir = tempfile::tempdir().unwrap();
    let first = repo(dir.path(), "first");
    commit(&first, "shared", "2026-03-02T10:00:00Z");
    let second = dir.path().join("second");
    git_in(
        dir.path(),
        &["clone", "-q", first.to_str().unwrap(), "second"],
    );
    commit(&second, "own", "2026-03-04T10:00:00Z");
    let activity = read(&[source(&first), source(&second)]);
    assert_eq!(activity.total, 2);
    let counts: Vec<_> = activity.sources.iter().map(|row| row.commits).collect();
    assert_eq!(counts, [1, 2]);
}

#[test]
fn folders_and_missing_repositories_are_told_apart() {
    let dir = tempfile::tempdir().unwrap();
    let mut notes = source(dir.path());
    notes.is_git = false;
    let folder = read(&[notes.clone()]);
    assert_eq!(folder.sources[0].status, ActivityStatus::NotTracked);
    assert!(!folder.partial);

    let missing = read(&[notes, source(&dir.path().join("gone"))]);
    assert_eq!(missing.sources[1].status, ActivityStatus::Unavailable);
    assert!(missing.partial);
}

#[test]
fn an_empty_repository_has_no_activity_and_is_complete() {
    let dir = tempfile::tempdir().unwrap();
    git_in(dir.path(), &["init", "-q", "empty"]);
    let activity = read(&[source(&dir.path().join("empty"))]);
    assert_eq!(activity.sources[0].status, ActivityStatus::Ok);
    assert_eq!((activity.total, activity.buckets.len()), (0, 0));
}

#[test]
fn a_walk_out_of_time_is_partial_and_not_remembered() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    commit(&repo, "one", "2026-03-02T10:00:00Z");
    let mut service = ActivityService {
        walk_time: Duration::ZERO,
        ..ActivityService::default()
    };
    let cut = service.activity(&[source(&repo)], &march()).unwrap();
    assert_eq!(cut.sources[0].status, ActivityStatus::Partial);
    assert!(cut.partial);
    service.walk_time = WALK_TIME;
    let whole = service.activity(&[source(&repo)], &march()).unwrap();
    assert_eq!((whole.total, whole.partial), (1, false));
}

#[test]
fn pages_follow_each_other_without_gaps_across_equal_times() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    for name in ["a", "b", "c"] {
        commit(&repo, name, "2026-03-02T10:00:00Z");
    }
    commit(&repo, "newest", "2026-03-05T10:00:00Z");
    let service = ActivityService::default();
    let sources = [source(&repo)];
    let first = service.commits(&sources, &page(2, None)).unwrap();
    assert_eq!(subjects(&first)[0], "newest");
    assert_eq!(first.commits[0].source_path, repo.to_str().unwrap());
    let second = service
        .commits(&sources, &page(2, first.next_cursor.clone()))
        .unwrap();
    assert_eq!(second.next_cursor, None);
    let mut all = [subjects(&first), subjects(&second)].concat();
    all.sort_unstable();
    assert_eq!(all, ["a", "b", "c", "newest"]);
}

#[test]
fn a_cursor_is_refused_once_a_branch_moves_or_the_range_changes() {
    let dir = tempfile::tempdir().unwrap();
    let repo = repo(dir.path(), "app");
    commit(&repo, "one", "2026-03-02T10:00:00Z");
    commit(&repo, "two", "2026-03-03T10:00:00Z");
    let service = ActivityService::default();
    let sources = [source(&repo)];
    let cursor = service
        .commits(&sources, &page(1, None))
        .unwrap()
        .next_cursor;
    assert!(cursor.is_some());

    let mut other_range = page(1, cursor.clone());
    other_range.to = "2026-03-20T00:00:00Z".into();
    let refused = service.commits(&sources, &other_range).unwrap_err();
    assert_eq!(refused.code(), "conflict");

    git_in(&repo, &["branch", "another"]);
    let refused = service.commits(&sources, &page(1, cursor)).unwrap_err();
    assert_eq!(refused.code(), "conflict");
    let refused = service
        .commits(&sources, &page(1, Some("nonsense".into())))
        .unwrap_err();
    assert_eq!(refused.code(), "invalid_params");
}

#[test]
fn unusable_ranges_are_refused() {
    for (from, to) in [
        ("yesterday", TO),
        (TO, FROM),
        (FROM, FROM),
        ("2024-01-01T00:00:00Z", TO),
    ] {
        let params = ActivityParams {
            project_id: "p".into(),
            from: from.into(),
            to: to.into(),
        };
        let refused = ActivityService::default()
            .activity(&[], &params)
            .unwrap_err();
        assert_eq!(refused.code(), "invalid_params", "{from} {to}");
    }
}
