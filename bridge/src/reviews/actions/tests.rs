use super::*;
use crate::git_fixture::{git_in, init_repo};
use crate::reviews::model::{ReviewDirectory, ReviewDirectoryStatus, ReviewSnapshot};
use crate::store::{now_rfc3339, Store};
use crate::tracker::{Actor, Task};
use plan::prepare;
use std::path::{Path, PathBuf};

#[test]
fn unknown_push_outcome_is_interrupted_for_explicit_retry() {
    let fixture = Fixture::new();
    let mut sources = prepare(&fixture.review(), &fixture.request).unwrap();
    record_outcome(
        &mut sources[0],
        0,
        Err(git_actions::GitActionError::OutcomeUnknown(
            "check remote before retrying".into(),
        )),
    );
    assert_eq!(sources[0].action.steps[0].status, StepStatus::Interrupted);
    assert!(sources[0].action.steps[0]
        .error
        .as_deref()
        .unwrap()
        .contains("check remote"));
}

struct Fixture {
    _temp: tempfile::TempDir,
    repo: PathBuf,
    store: Store,
    request: ActionRequest,
}

fn oid(repo: &Path, name: &str) -> String {
    git2::Repository::open(repo)
        .unwrap()
        .revparse_single(name)
        .unwrap()
        .id()
        .to_string()
}

fn commit(repo: &Path, path: &str) {
    std::fs::write(repo.join(path), path).unwrap();
    git_in(repo, &["add", path]);
    git_in(repo, &["commit", "-m", path]);
}

impl Fixture {
    fn new() -> Self {
        let (temp, repo) = init_repo();
        let checkout = temp.path().join("workspace");
        git_in(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feature",
                checkout.to_str().unwrap(),
            ],
        );
        commit(&checkout, "feature.txt");
        let store = Store::new(temp.path().join("db")).unwrap();
        let task = store
            .create_tracker_task(
                Task::drafted(
                    repo.to_str().unwrap(),
                    "review actions",
                    Actor::User,
                    &now_rfc3339(),
                ),
                &[],
            )
            .unwrap();
        let directory = ReviewDirectory {
            id: "dir:api".into(),
            source_id: "api".into(),
            name: "API".into(),
            path: checkout.clone(),
            source_path: repo.clone(),
            is_git: true,
            status: ReviewDirectoryStatus::Git,
            reason: None,
            common_git_dir: Some(repo.join(".git")),
            branch: Some("feature".into()),
            base: None,
            head: Some(oid(&checkout, "HEAD")),
            uncommitted_files: Some(0),
        };
        store
            .save_review_snapshot(
                &task.id,
                "workspace",
                0,
                ReviewSnapshot {
                    publication: None,
                    id: "snapshot".into(),
                    number: 0,
                    created_at: now_rfc3339(),
                    author: Actor::User,
                    directories: vec![directory.clone()],
                },
            )
            .unwrap();
        let request = ActionRequest {
            params: ReviewActParams {
                task_id: task.id,
                snapshot_id: "snapshot".into(),
                expected_version: 1,
                sources: vec![SourceSelection {
                    directory_id: directory.id.clone(),
                    merge: Some(MergeSelection {
                        branch: "main".into(),
                    }),
                    push: None,
                }],
            },
            actor: Actor::User,
            sources: vec![ActionSource {
                directory,
                source_path: repo.clone(),
                error: None,
            }],
        };
        Self {
            _temp: temp,
            repo,
            store,
            request,
        }
    }

    fn review(&self) -> Review {
        self.store
            .load_review(&self.request.params.task_id)
            .unwrap()
            .unwrap()
    }
}

#[test]
fn destinations_cover_only_the_latest_snapshot_directories() {
    let fixture = Fixture::new();
    let mut review = fixture.review();
    let mut latest = review.snapshots[0].clone();
    latest.id = "latest".into();
    latest.number += 1;
    latest.directories[0].id = "new-directory".into();
    review.snapshots.push(latest.clone());
    let mut sources = fixture.request.sources.clone();
    sources.push(ActionSource {
        directory: latest.directories[0].clone(),
        source_path: fixture.repo.clone(),
        error: None,
    });

    let result = with_destinations(review, &sources);

    assert_eq!(
        result.snapshots.len(),
        2,
        "snapshot history stays available"
    );
    assert_eq!(result.destinations.len(), 1);
    let destination = &result.destinations[0];
    assert_eq!(destination.snapshot_id, "latest");
    assert_eq!(destination.directory_id, "new-directory");
    assert!(destination.branches.contains(&"main".to_string()));
    assert!(destination.error.is_none());
}
