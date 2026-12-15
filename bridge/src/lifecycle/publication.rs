use crate::lifecycle::BeforeRemoval;
use crate::run::StagePublication;
use crate::worktree::{bounded_git_fetch, configured_remote_for_branch, WorktreeManager};
use std::collections::HashMap;
use std::path::PathBuf;

pub struct StagePublicationQuery {
    pub run_id: String,
    pub worktrees: Option<WorktreeManager>,
    pub checkout: PathBuf,
    pub branch: String,
    pub base_branch: String,
    pub completions: Vec<(String, String)>,
}
#[derive(Default)]
pub struct StagePublications(HashMap<String, StagePublication>);
impl StagePublicationQuery {
    /// A vanished checkout is never a source of commits. Even if it comes
    /// back during the fetch, only consult the project and its upstream.
    pub(crate) fn classify_vanished(&self) -> Option<StagePublications> {
        if self.checkout.try_exists().ok()? {
            return None;
        }
        let Some(manager) = self
            .worktrees
            .as_ref()
            .filter(|_| !self.completions.is_empty())
        else {
            return Some(StagePublications::default());
        };
        let path = manager.repo_path();
        let Ok(repo) = git2::Repository::open(path) else {
            return Some(StagePublications::default());
        };
        refresh_upstream(&repo, path, &self.branch);
        let stages = self.completions.iter().map(|(stage, sha)| {
            let publication = git2::Oid::from_str(sha).map_or(StagePublication::Local, |oid| {
                publication_from_refs(&repo, &self.branch, &self.base_branch, oid)
            });
            (stage.clone(), publication)
        });
        Some(StagePublications(stages.collect()))
    }

    pub fn classify(&self) -> StagePublications {
        let Some(worktrees) = self.worktrees.as_ref() else {
            return StagePublications::default();
        };
        StagePublications(
            self.completions
                .iter()
                .map(|(stage_id, completion_sha)| {
                    (
                        stage_id.clone(),
                        classify_stage_publication(
                            worktrees,
                            &self.checkout,
                            &self.branch,
                            &self.base_branch,
                            completion_sha,
                        ),
                    )
                })
                .collect(),
        )
    }
}
impl BeforeRemoval for StagePublicationQuery {
    type Output = StagePublications;
    fn judge(self) -> Self::Output {
        self.classify()
    }
}
impl StagePublications {
    pub fn of(&self, stage_id: &str) -> StagePublication {
        self.0
            .get(stage_id)
            .copied()
            .unwrap_or(StagePublication::Local)
    }
}
pub(crate) fn classify_stage_publication(
    worktrees: &WorktreeManager,
    checkout: &std::path::Path,
    branch: &str,
    base_branch: &str,
    completion_sha: &str,
) -> StagePublication {
    if checkout.exists() {
        if let Err(error) = worktrees.publish(checkout, branch) {
            eprintln!(
                "classify_stage_publication {branch}: publishing {} failed: {error}",
                checkout.display()
            );
        }
    }
    let repo_path = worktrees.repo_path();
    let Ok(repo) = git2::Repository::open(repo_path) else {
        return StagePublication::Local;
    };
    let Ok(completion) = git2::Oid::from_str(completion_sha) else {
        return StagePublication::Local;
    };
    refresh_upstream(&repo, repo_path, branch);
    publication_from_refs(&repo, branch, base_branch, completion)
}

fn refresh_upstream(repo: &git2::Repository, repo_path: &std::path::Path, branch: &str) {
    if let Some(remote) = configured_remote_for_branch(repo, branch) {
        let refspec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
        let _ = bounded_git_fetch(repo_path, &remote, &refspec);
    }
}

fn publication_from_refs(
    repo: &git2::Repository,
    branch: &str,
    base_branch: &str,
    completion: git2::Oid,
) -> StagePublication {
    let reachable = |reference: &str| {
        repo.find_reference(reference)
            .ok()
            .and_then(|reference| reference.peel_to_commit().ok())
            .is_some_and(|tip| {
                tip.id() == completion
                    || repo
                        .graph_descendant_of(tip.id(), completion)
                        .unwrap_or(false)
            })
    };
    if reachable(&format!("refs/heads/{base_branch}")) {
        return StagePublication::Merged;
    }
    let upstream_ref = repo
        .find_branch(branch, git2::BranchType::Local)
        .ok()
        .and_then(|local| local.upstream().ok())
        .and_then(|upstream| upstream.get().name().map(str::to_string));
    if upstream_ref.as_deref().is_some_and(reachable) {
        StagePublication::Pushed
    } else {
        StagePublication::Local
    }
}
