//! Maintenance captures only paths and worktree identities. Foreground writers
//! stamp even unchanged results so delayed disk reads cannot roll them back.
use super::*;
use crate::worktree::Worktree;

#[derive(Default)]
pub(in crate::app::snapshot_projection) struct PhysicalVersions {
    pub(super) paths: BTreeMap<PathBuf, u64>,
    branches: BTreeMap<String, u64>,
    // A pass can retire absent keys. Fence older results for those keys even
    // if the same name reappears, without keeping a tombstone per retired key.
    pruned_through: u64,
}

pub(super) struct PhysicalInputs {
    version: u64,
    paths: BTreeSet<PathBuf>,
    checkouts: Vec<(String, Worktree)>,
}

pub(super) struct PhysicalObservations {
    version: u64,
    paths: Vec<(PathBuf, PathBuf, bool)>,
    branches: Vec<(String, Worktree, String)>,
}

impl PhysicalInputs {
    pub(super) fn load(self) -> PhysicalObservations {
        let paths = self
            .paths
            .into_iter()
            .map(|path| {
                let canonical = AppState::canonical_root(&path);
                let exists = path.exists();
                (path, canonical, exists)
            })
            .collect();
        // Aliases share one HEAD read in this pass, but a detached or missing
        // checkout still falls back to each run's own recorded branch.
        let mut heads = HashMap::new();
        let branches = self
            .checkouts
            .into_iter()
            .map(|(owner, tree)| {
                let branch = heads
                    .entry(tree.path.clone())
                    .or_insert_with(|| crate::worktree::checked_out_branch(&tree.path))
                    .clone()
                    .unwrap_or_else(|| tree.recorded_branch.clone());
                (owner, tree, branch)
            })
            .collect();
        PhysicalObservations {
            version: self.version,
            paths,
            branches,
        }
    }
}

impl AppState {
    fn physical_paths(&self) -> BTreeSet<PathBuf> {
        let mut paths = self.snapshot_paths();
        paths.extend(
            paths
                .iter()
                .map(|path| path.join(".git"))
                .collect::<Vec<_>>(),
        );
        paths
    }

    pub(super) fn capture_physical_observations(&self) -> PhysicalInputs {
        PhysicalInputs {
            version: self.read_view.next_version(),
            paths: self.physical_paths(),
            checkouts: self
                .runs
                .iter()
                .map(|(id, run)| (id.clone(), run.worktree.clone()))
                .collect(),
        }
    }

    fn retire_physical_observations(&mut self, live: &BTreeSet<PathBuf>, version: u64) {
        if self.committed_entities.has_borrowed(self) {
            return;
        }
        let observations = &mut self.snapshot_observations;
        let versions = &mut observations.physical_versions;
        versions.paths.retain(|path, installed| {
            if *installed > version || live.contains(path) {
                return true;
            }
            observations.paths.remove(path);
            observations.existing_paths.remove(path);
            false
        });
        versions.branches.retain(|id, installed| {
            if *installed > version || self.runs.contains_key(id) {
                return true;
            }
            observations.branches.remove(id);
            false
        });
        versions.pruned_through = versions.pruned_through.max(version);
    }

    pub(super) fn store_snapshot_branch(&mut self, owner: &str, branch: String, version: u64) {
        let observations = &mut self.snapshot_observations;
        observations
            .physical_versions
            .branches
            .insert(owner.to_owned(), version);
        observations.branches.insert(owner.to_owned(), branch);
    }

    pub(super) fn install_physical_observations(&mut self, loaded: PhysicalObservations) {
        let live = self.physical_paths();
        let version = loaded.version;
        for (path, canonical, exists) in loaded.paths {
            if live.contains(&path) {
                self.snapshot_observations
                    .install_physical_path(path, canonical, exists, version);
            }
        }
        for (id, tree, branch) in loaded.branches {
            self.install_physical_branch(&id, &tree, branch, version);
        }
        self.retire_physical_observations(&live, version);
        self.refresh_physical_dependencies();
    }

    fn install_physical_branch(
        &mut self,
        owner: &str,
        tree: &Worktree,
        branch: String,
        version: u64,
    ) {
        let observations = &self.snapshot_observations;
        let versions = &observations.physical_versions;
        let latest = versions
            .branches
            .get(owner)
            .copied()
            .unwrap_or(versions.pruned_through);
        if latest >= version || self.runs.get(owner).is_none_or(|run| run.worktree != *tree) {
            return;
        }
        if observations.branches.get(owner) != Some(&branch) {
            self.mark_observation_owner_changed(owner);
        }
        self.store_snapshot_branch(owner, branch, version);
    }

    fn refresh_physical_dependencies(&mut self) {
        let previous = self.read_view.load();
        if let Some(context) = &previous.observations {
            for owner in self.runs.keys() {
                if context.scopes.physical_changed(self, owner) {
                    self.mark_observation_owner_changed(owner);
                }
            }
            for workspace in self.workspaces.list(None) {
                if context
                    .scopes
                    .workspace_physical_changed(self, &workspace.id)
                {
                    self.workspaces.observation_changes().mark(&workspace.id);
                }
            }
        }
        self.snapshot_observations
            .workspace_reviews
            .retain(|id, _| self.workspaces.get(id).is_some());
    }
}

impl SnapshotObservations {
    fn install_physical_path(
        &mut self,
        path: PathBuf,
        canonical: PathBuf,
        exists: bool,
        version: u64,
    ) {
        let versions = &mut self.physical_versions;
        let latest = versions
            .paths
            .get(&path)
            .copied()
            .unwrap_or(versions.pruned_through);
        if latest >= version {
            return;
        }
        versions.paths.insert(path.clone(), version);
        if exists {
            self.existing_paths.insert(path.clone());
        } else {
            self.existing_paths.remove(&path);
        }
        // Keep the immutable root version when only the probe timestamp changed.
        if self.paths.get(&path) != Some(&canonical) {
            self.paths.insert(path, canonical);
        }
    }
}
