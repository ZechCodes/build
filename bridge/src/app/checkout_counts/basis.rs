//! The commits a checkout's counts are measured between.
use git2::{BranchType, Oid, Repository};
use std::path::Path;

/// Read on every ask, because it costs a few ref reads and no walk. A moved
/// base, HEAD or upstream is therefore seen without depending on an event,
/// and a commit on a sibling's branch leaves every other checkout alone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Basis {
    branch: Option<String>,
    head: Oid,
    base: Option<Oid>,
    upstream: Option<(String, Oid)>,
    /// The base as the project's own repository has it, for a checkout whose
    /// copy is brought up to date only when it is described.
    project_base: Option<Oid>,
}

impl Basis {
    /// `None` when the checkout has no commit or cannot be read: an answer
    /// with no basis to compare later is never kept.
    pub(super) fn read(root: &Path, base: &str, project_base: Option<Oid>) -> Option<Self> {
        let repository = Repository::open(root).ok()?;
        let head = repository.head().ok()?;
        let branch = head
            .is_branch()
            .then(|| head.shorthand().map(str::to_string))
            .flatten();
        let tip = head.peel_to_commit().ok()?.id();
        Some(Self {
            head: tip,
            base: commit_named(&repository, base),
            upstream: branch
                .as_deref()
                .and_then(|branch| upstream(&repository, branch)),
            branch,
            project_base,
        })
    }

    pub(super) fn same_head(&self, other: &Self) -> bool {
        (self.head, &self.branch) == (other.head, &other.branch)
    }
}

fn upstream(repository: &Repository, branch: &str) -> Option<(String, Oid)> {
    let upstream = repository
        .find_branch(branch, BranchType::Local)
        .ok()?
        .upstream()
        .ok()?;
    Some((upstream.get().name()?.to_string(), upstream.get().target()?))
}

fn commit_named(repository: &Repository, name: &str) -> Option<Oid> {
    Some(
        repository
            .revparse_single(name)
            .ok()?
            .peel_to_commit()
            .ok()?
            .id(),
    )
}

/// Where `base` stands in the repository at `project`.
pub(super) fn project_base(project: &Path, base: &str) -> Option<Oid> {
    commit_named(&Repository::open(project).ok()?, base)
}
