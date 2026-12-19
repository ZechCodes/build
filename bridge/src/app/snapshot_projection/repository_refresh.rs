//! Repository jobs carry environment evidence through their off-lock work.
use super::*;

/// Shared with settlement so even a partially failed filesystem mutation can
/// publish the evidence it collected. Neither phase retains the app mutex.
#[derive(Clone)]
pub(in crate::app) struct RepositoryRefresh {
    state: Arc<Mutex<RefreshState>>,
    clock: super::super::read_view::ReadViewSlot,
    #[cfg(test)]
    gate: Option<crate::app::OffLockGate>,
    #[cfg(test)]
    publication_gate: Option<crate::app::OffLockGate>,
}

enum RefreshState {
    Pending(ProjectSnapshotRefresh, Vec<PathBuf>),
    Observed(
        RenderedProjectSnapshotRefresh,
        Vec<PathBuf>,
        Option<RepositoryAliases>,
    ),
    Taken,
}

impl AppState {
    /// Capture identities only. Common Git directories are resolved by the job.
    pub(in crate::app) fn capture_repository_roots(&self) -> Vec<PathBuf> {
        self.worktree_roots()
            .into_values()
            .chain(
                self.projects
                    .registered_sources()
                    .into_iter()
                    .map(|s| s.path),
            )
            .chain(
                self.workspaces
                    .list(None)
                    .into_iter()
                    .flat_map(|workspace| workspace.directories.iter().map(|d| d.path.clone())),
            )
            .collect()
    }
    pub(in crate::app) fn capture_repository_refresh(&self) -> RepositoryRefresh {
        self.repository_refresh(self.capture_repository_roots())
    }

    pub(in crate::app) fn capture_source_sync_repository_refresh(&self) -> RepositoryRefresh {
        let roots = self
            .worktree_roots()
            .into_values()
            .chain(
                self.projects
                    .live_source_paths()
                    .map(std::path::Path::to_owned),
            )
            .chain(
                self.workspaces
                    .list(None)
                    .into_iter()
                    .flat_map(|workspace| {
                        workspace
                            .directories
                            .iter()
                            .map(|directory| directory.path.clone())
                    }),
            )
            .collect();
        self.repository_refresh(roots)
    }

    fn repository_refresh(&self, roots: Vec<PathBuf>) -> RepositoryRefresh {
        RepositoryRefresh {
            state: Arc::new(Mutex::new(RefreshState::Pending(
                self.capture_project_snapshot_refresh(),
                roots,
            ))),
            clock: self.read_view.clone(),
            #[cfg(test)]
            gate: self.off_lock_environment_probe_gate.clone(),
            #[cfg(test)]
            publication_gate: self.off_lock_repository_publication_gate.clone(),
        }
    }
}

impl RepositoryRefresh {
    /// Refresh immutable inputs after the repository work. Configuration can
    /// gain or change references while a queued Git job waits for its lock.
    /// Inline lifecycle drains use the admission snapshot because they already
    /// own AppState; shared drains briefly lock only to copy these inputs.
    pub(in crate::app) fn recapture(&self, app: &AppState) {
        if let RefreshState::Pending(refresh, roots) = &mut *self.state.lock().unwrap() {
            *refresh = app.capture_project_snapshot_refresh();
            *roots = app.capture_repository_roots();
        }
    }

    /// Called after Git work, while its repository locks are still held. Both
    /// common-directory discovery and source/availability probes run off-lock.
    pub(in crate::app) fn observe(&self, roots: &[PathBuf]) {
        self.observe_with(roots, |candidates| {
            (affected_repository_roots(candidates, roots), None)
        });
    }

    pub(in crate::app) fn observe_for_source_sync(&self, root: &std::path::Path) {
        let roots = [root.to_path_buf()];
        self.observe_with(&roots, |candidates| {
            let aliases =
                RepositoryAliases::observe(candidates.into_iter().chain(roots.iter().cloned()));
            (aliases.expand(&roots[0]).cloned().collect(), Some(aliases))
        });
    }

    fn observe_with(
        &self,
        roots: &[PathBuf],
        affected_roots: impl FnOnce(Vec<PathBuf>) -> (Vec<PathBuf>, Option<RepositoryAliases>),
    ) {
        let RefreshState::Pending(mut refresh, candidates) =
            std::mem::replace(&mut *self.state.lock().unwrap(), RefreshState::Taken)
        else {
            return;
        };
        #[cfg(test)]
        if let Some(gate) = &self.publication_gate {
            gate.arrive();
        }
        let (affected, aliases) = affected_roots(candidates);
        // Order observations when their read starts, rather than when a delayed
        // result settles. A prior read cannot overwrite a newer producer.
        refresh.version = self.clock.next_version();
        #[cfg(test)]
        if let Some(gate) = &self.gate {
            gate.arrive();
        }
        refresh.select_environment_edit("", roots);
        let observed = refresh.render();
        *self.state.lock().unwrap() = RefreshState::Observed(observed, affected, aliases);
    }

    /// Installation checks the current source inputs and the observation version
    /// before replacing any row; publication reads only these owned values.
    pub(in crate::app) fn install(&self, app: &mut AppState) {
        self.install_with_board_note(app, AppState::note_board_lists_changed);
    }

    pub(in crate::app) fn install_with_board_note(
        &self,
        app: &mut AppState,
        note_board: impl FnOnce(&AppState, crate::changes::BoardLists),
    ) {
        if let RefreshState::Observed(refresh, roots, _) =
            std::mem::replace(&mut *self.state.lock().unwrap(), RefreshState::Taken)
        {
            app.install_project_snapshot_refresh(refresh);
            app.invalidate_observed_repository_roots_with(&roots, note_board);
        }
    }

    /// Settlement batches root invalidation across all service refreshes.
    /// A stale source result may still have mutated the old repository on
    /// disk. Keep those alias fences without installing its observations.
    pub(in crate::app) fn install_for_source_sync(
        &self,
        app: &AppState,
        current: bool,
        git_changed: bool,
        changes: &mut SourceSyncRepositoryChanges,
    ) -> bool {
        let RefreshState::Observed(refresh, roots, Some(aliases)) =
            std::mem::replace(&mut *self.state.lock().unwrap(), RefreshState::Taken)
        else {
            return false;
        };
        if git_changed {
            changes.roots.extend(roots);
        }
        if !current {
            return false;
        }
        let mut changed_observations = BTreeSet::new();
        refresh.install_source_sync_observations(app, &mut changed_observations);
        for path in &changed_observations {
            changes.roots.extend(aliases.expand(path).cloned());
        }
        changes.aliases = Some(aliases);
        git_changed || !changed_observations.is_empty()
    }
}

#[derive(Default)]
pub(in crate::app) struct SourceSyncRepositoryChanges {
    roots: BTreeSet<PathBuf>,
    aliases: Option<RepositoryAliases>,
}

impl SourceSyncRepositoryChanges {
    pub(in crate::app) fn finish(mut self, app: &mut AppState) -> crate::changes::BoardLists {
        if let Some(aliases) = self.aliases {
            for path in app.unpublished_source_repositories() {
                self.roots.extend(aliases.expand(&path).cloned());
            }
        }
        app.invalidate_source_sync_repository_roots(self.roots)
    }
}

/// Each observed path resolves to exactly one common Git directory. The
/// observation may contain sibling repositories, so look up the path whose
/// values changed instead of reusing the roots of the triggering sync.
struct RepositoryAliases {
    identities: BTreeMap<PathBuf, PathBuf>,
    roots: BTreeMap<PathBuf, Vec<PathBuf>>,
}

impl RepositoryAliases {
    fn observe(candidates: impl Iterator<Item = PathBuf>) -> Self {
        let mut roots = BTreeMap::<_, Vec<_>>::new();
        let identities = candidates
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|path| {
                let identity = crate::source_sync::sync_lock_identity(&path);
                roots
                    .entry(identity.clone())
                    .or_default()
                    .push(path.clone());
                (path, identity)
            })
            .collect();
        Self { identities, roots }
    }

    fn expand<'a>(&'a self, path: &'a PathBuf) -> impl Iterator<Item = &'a PathBuf> + 'a {
        self.identities
            .get(path)
            .and_then(|identity| self.roots.get(identity))
            .map_or(std::slice::from_ref(path), Vec::as_slice)
            .iter()
    }
}

/// Resolve all common-directory aliases off-lock, keeping removed owners' roots
/// as fences for observations that were already in flight against those paths.
pub(in crate::app) fn affected_repository_roots(
    candidates: Vec<PathBuf>,
    changed: &[PathBuf],
) -> Vec<PathBuf> {
    if changed.is_empty() {
        return vec![];
    }
    let identities = changed
        .iter()
        .map(|p| crate::source_sync::sync_lock_identity(p))
        .collect::<BTreeSet<_>>();
    let mut roots = candidates
        .into_iter()
        .chain(changed.iter().cloned())
        .filter(|p| identities.contains(&crate::source_sync::sync_lock_identity(p)))
        .chain(changed.iter().cloned())
        .collect::<Vec<_>>();
    roots.sort();
    roots.dedup();
    roots
}
