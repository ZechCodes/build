use crate::app::AppMutex;
#[cfg(test)]
use crate::app::OffLockGate;
use serde_json::Value;

use super::super::AppState;
use super::GitScope;

/// One `git.*` verb: the checkout the app mutex resolved for it, the git call
/// to make there with the mutex released, and whether its answer invalidates
/// the summaries the board reads.
///
/// A `git status` walks the whole worktree and a `git fetch` waits on a
/// network; the review surfaces poll both. Neither may hold the daemon still.
pub(in crate::app) struct DeferredGit {
    pub(in crate::app) call: Box<dyn DeferredGitWork>,
    pub(in crate::app) params: Value,
    /// Whether a successful call made the scope's cached summaries stale.
    pub(in crate::app) invalidates: bool,
    /// This job can change durable project/workspace registry observations.
    pub(in crate::app) registry_change: bool,
    #[cfg(test)]
    pub(in crate::app) gate: Option<OffLockGate>,
}

impl GitCallScope for GitScope {
    fn changes_device_registry(&self) -> bool {
        true
    }
    fn mutation_path(&self) -> Option<&std::path::Path> {
        // Selector identity does not determine repository identity: adopted
        // workspace aliases can reach the original source, and linked worktrees
        // share refs. SyncLock canonicalizes the resolved common Git directory.
        Some(self.repo_path.as_path())
    }

    fn validate(&self, app: &AppState) -> Result<(), String> {
        if let Some(source) = &self.source {
            app.validate_source_location(source)?;
        } else if let Some(project_id) = &self.project_id {
            if self.run.is_none()
                && self.worktree.is_none()
                && !app
                    .projects
                    .get(project_id)
                    .is_some_and(|project| project.repo_path == self.repo_path)
            {
                return Err(super::super::projects::MOVED_GIT_SOURCE.to_string());
            }
        }
        Ok(())
    }

    fn invalidate(&self, app: &mut AppState) {
        // The completed write belongs to this checkout even if its original
        // owner moved, or a workspace selected it without a legacy owner.
        if app.git_scope_is_current(self) {
            app.invalidate_git_scope_caches(self);
        }
    }
}

impl<S: GitCallScope> DeferredGitWork for ScopedGitCall<S> {
    fn run(&self, params: &Value) -> Result<Value, String> {
        let _held = if self.serialized {
            self.scope
                .mutation_path()
                .map(|path| {
                    crate::source_sync::SyncLock::acquire(
                        path,
                        crate::source_sync::SERVICE_FETCH_DEADLINE,
                    )
                    .map(|(held, _)| held)
                    .ok_or_else(|| {
                        "Another source operation is still running; try again.".to_string()
                    })
                })
                .transpose()?
        } else {
            None
        };
        if let Some(state) = self.state.as_ref().and_then(std::sync::Weak::upgrade) {
            self.scope.validate(&state.lock().unwrap())?;
        }
        let result = (self.work)(&self.scope, params);
        if let (Some(refresh), Some(path)) = (&self.environments, self.scope.mutation_path()) {
            if let Some(state) = self.state.as_ref().and_then(std::sync::Weak::upgrade) {
                refresh.recapture(&state.lock().unwrap());
            }
            refresh.observe(&[path.to_path_buf()]);
        }
        result
    }

    fn invalidate(&self, app: &mut AppState) {
        if let Some(refresh) = &self.environments {
            refresh.install(app);
        }
        self.scope.invalidate(app);
    }

    fn invalidates_on_error(&self) -> bool {
        // A mutating Git command may have landed part of its work before
        // failing, or its status read may fail after the mutation succeeded.
        self.serialized
    }
}

impl DeferredGit {
    pub(in crate::app) fn run(&self) -> Result<Value, String> {
        self.call.run(&self.params)
    }
}

/// The git call a verb handed to the drain: what to run with the mutex
/// released, and which cached summaries to drop once it has changed the tree
/// underneath them.
pub(in crate::app) trait DeferredGitWork: Send {
    /// Narrowly fenced jobs need no device-wide filesystem exclusion.
    fn blocks_unrelated_filesystem(&self) -> bool {
        true
    }

    fn run(&self, params: &Value) -> Result<Value, String>;
    fn invalidate(&self, app: &mut AppState);

    fn settle(&self, _app: &mut AppState, result: Value) -> Result<Value, String> {
        Ok(result)
    }

    /// Provisioning can durably record partial progress before returning an
    /// error. Its in-memory view must still reconcile with that journal.
    fn invalidates_on_error(&self) -> bool {
        false
    }
}

/// A resolution the app mutex made for a git verb — which checkout, which
/// project, which cached summaries describe it — and what to drop from those
/// caches once a call against it has changed the tree.
pub(in crate::app) trait GitCallScope: Send {
    fn changes_device_registry(&self) -> bool {
        false
    }
    fn invalidate(&self, app: &mut AppState);
    fn mutation_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn validate(&self, _app: &AppState) -> Result<(), String> {
        Ok(())
    }
}

/// One resolved scope and the call to make against it.
///
/// The scope and the function are one value because they are one decision —
/// the verb that defers the work picks both at once, and no other pairing can
/// be spelled. The call itself is a plain function of the scope and the
/// request, so it holds no state. Only the scope preflight briefly rechecks app records
/// after its source lock acquisition.
pub(in crate::app) struct ScopedGitCall<S: GitCallScope> {
    pub(in crate::app) scope: S,
    pub(in crate::app) work: fn(&S, &Value) -> Result<Value, String>,
    pub(in crate::app) serialized: bool,
    pub(in crate::app) environments: Option<crate::app::snapshot_projection::RepositoryRefresh>,
    pub(in crate::app) state: Option<std::sync::Weak<AppMutex>>,
}
