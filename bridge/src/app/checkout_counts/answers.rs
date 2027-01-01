//! The counts the board's refreshes ask for, served from [`CheckoutCounts`]
//! while they stand.
use super::basis::project_base;
use super::{CheckoutCounts, CountDemand, Reuse};
use crate::app::board::cache::run_diffstat;
use crate::gitgui::WorkSummary;
use crate::isolation::WorktreeError;
use crate::worktree::{ExternalWorktree, WorktreeManager};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

/// How one refresh gets its counts: from what is kept, if the caller allows
/// it, or from the checkout.
#[derive(Clone, Default)]
pub(in crate::app) struct Answers(Option<(Arc<CheckoutCounts>, Reuse)>);

/// A described checkout, and when: its commit's age is told as of then.
type Described = (ExternalWorktree, Instant);

impl Answers {
    /// Always count, and keep nothing.
    pub(in crate::app) fn counted() -> Self {
        Self::default()
    }

    pub(in crate::app) fn kept(counts: Arc<CheckoutCounts>, reuse: Reuse) -> Self {
        Self(Some((counts, reuse)))
    }

    fn answer<T: Clone + Send + Sync + 'static, E>(
        &self,
        root: &Path,
        base: &str,
        project_base: Option<git2::Oid>,
        demand: CountDemand,
        count: impl FnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        match &self.0 {
            Some((counts, reuse)) => counts.answer(root, base, project_base, *reuse, demand, count),
            None => count(),
        }
    }

    pub(in crate::app) fn run_stat(&self, worktree: &Path, base: &str) -> Value {
        self.answer(worktree, base, None, CountDemand::Run, || {
            let stat = run_diffstat(worktree, base);
            // Without its uncommitted half it is shown, but not kept.
            if stat["uncommitted"].is_null() {
                Err(stat)
            } else {
                Ok(stat)
            }
        })
        .unwrap_or_else(|partial| partial)
    }

    pub(in crate::app) fn work_summary(
        &self,
        repositories: &[PathBuf],
    ) -> Result<WorkSummary, String> {
        // No base: a work summary is measured from what has been pushed.
        crate::gitgui::aggregate_work_summary_with(repositories, |path| {
            self.answer(path, "", None, CountDemand::Board, || {
                crate::gitgui::work_summary(path)
            })
        })
    }

    pub(in crate::app) fn discover(
        &self,
        worktrees: &WorktreeManager,
        base: &str,
        excluded: &HashSet<PathBuf>,
    ) -> Result<Vec<ExternalWorktree>, WorktreeError> {
        let project_base = project_base(worktrees.repo_path(), base);
        worktrees.discover_with(base, excluded, |path, describe| {
            let (mut checkout, described): Described =
                self.answer(path, base, project_base, CountDemand::Board, || {
                    describe().map(|checkout| (checkout, Instant::now()))
                })?;
            checkout.head_age_seconds += described.elapsed().as_secs();
            Ok(checkout)
        })
    }
}
