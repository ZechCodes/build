//! Scope admission uses published record identities, including borrowed owners.

use super::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::observation_reads::{indexed_workspace_aliases, PublishedScopeRoots};
use crate::app::AppState;
use crate::workspace::{StorageRoots, Workspace, WorkspaceRows};
use imbl::{OrdMap, OrdSet};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OwnerResolveError {
    Uninitialized,
    InvalidRecord,
    UnknownRecord,
    UnknownAgent,
    AmbiguousAgent,
    UnknownProject,
    AmbiguousProject,
    UnknownConversation,
    AmbiguousConversation,
    ConflictingProject,
    UncertainRoot,
}

#[derive(Clone)]
pub(in crate::app) struct ScopeOwners {
    records: OrdMap<ScopeKey, Arc<Record>>,
    by_agent: OrdMap<String, OrdSet<ScopeKey>>,
    project_revisions: (u64, u64),
    parked_projects: Arc<ParkedProjects>,
    observations: Option<PublishedScopeRoots>,
    workspaces: Arc<WorkspaceIndex>,
    registry_settled: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct Record {
    project: Result<String, OwnerResolveError>,
    scratch: Option<PathBuf>,
    checkout: Option<PathBuf>,
    agents: OrdMap<String, String>,
}

// The two persistent maps version both sides of the alias join. A physical
// observation can change without any registry edit, including during a borrow.
struct WorkspaceIndex {
    warmed: bool,
    rows: WorkspaceRows,
    by_root: OrdMap<PathBuf, OrdSet<String>>,
    canonical: OrdMap<String, PathBuf>,
    paths: OrdMap<PathBuf, PathBuf>,
    unobserved_projects: BTreeSet<String>,
    storage: Arc<StorageRoots>,
}

pub(in crate::app) fn record_id(record: &ScopeKey) -> Result<&str, OwnerResolveError> {
    match record {
        ScopeKey::Plan(id) | ScopeKey::Run(id) => Ok(id),
        _ => Err(OwnerResolveError::InvalidRecord),
    }
}

fn project_revisions(app: &AppState) -> (u64, u64) {
    (
        app.projects.observation_project_changes().revision(),
        app.projects.observation_binding_changes().revision(),
    )
}

type ParkedProjects = BTreeMap<String, BTreeSet<String>>;

fn parked_projects(app: &AppState) -> ParkedProjects {
    let mut projects = ParkedProjects::new();
    for entry in app.projects.parked() {
        if let (Some(key), Some(id)) = (
            crate::app::projects::configured_project_key(entry),
            entry["id"].as_str(),
        ) {
            projects
                .entry(key.to_owned())
                .or_default()
                .insert(id.to_owned());
        }
    }
    projects
}

fn project_for(
    app: &AppState,
    parked: &ParkedProjects,
    id: &str,
) -> Result<String, OwnerResolveError> {
    if let Some(project) = app.projects.project_id_of(id) {
        return app
            .projects
            .get(project)
            .map(|project| project.id.clone())
            .ok_or(OwnerResolveError::UnknownProject);
    }
    let key = app.projects.project_key_for(id);
    if key.is_empty() {
        return Err(OwnerResolveError::UnknownProject);
    }
    let registered = app
        .projects
        .iter()
        .filter(|project| project.project_key == key)
        .map(|project| project.id.as_str());
    let parked = parked.get(&key).into_iter().flatten().map(String::as_str);
    let ids = registered.chain(parked).collect::<BTreeSet<_>>();
    match ids.len() {
        0 => Err(OwnerResolveError::UnknownProject),
        1 => Ok(ids.into_iter().next().expect("one project").to_owned()),
        _ => Err(OwnerResolveError::AmbiguousProject),
    }
}

impl Record {
    fn capture(
        app: &AppState,
        parked: &ParkedProjects,
        id: &str,
        checkout: Option<&Path>,
        roster: &crate::agent::AgentRoster,
    ) -> Self {
        Self {
            project: project_for(app, parked, id),
            scratch: app.project_snapshot_scratch_path(id),
            checkout: checkout.map(Path::to_owned),
            agents: roster
                .iter()
                .map(|agent| (agent.id.clone(), agent.conversation_id().to_owned()))
                .collect(),
        }
    }
}

impl WorkspaceIndex {
    fn capture(app: &AppState) -> Self {
        let paths = app.snapshot_ownership_paths().clone();
        let rows = app.workspaces.snapshot_rows();
        let warmed = app.snapshot_projection_initialized();
        let mut unobserved_projects = BTreeSet::new();
        let mut by_root = OrdMap::<PathBuf, OrdSet<String>>::new();
        let mut canonical = OrdMap::new();
        for (id, workspace) in &rows {
            if warmed && !paths.contains_key(&workspace.root) {
                // Until this path is observed it could alias any checkout in
                // this project. Never canonicalize under the state mutex.
                unobserved_projects.insert(workspace.project_id.clone());
                continue;
            }
            let root = app.cached_snapshot_root(&workspace.root);
            by_root.entry(root.clone()).or_default().insert(id.clone());
            canonical.insert(id.clone(), root);
        }
        Self {
            rows,
            paths,
            warmed,
            by_root,
            canonical,
            unobserved_projects,
            storage: app.workspaces.storage_roots(),
        }
    }

    fn current(&self, app: &AppState) -> bool {
        self.warmed == app.snapshot_projection_initialized()
            && self.rows.ptr_eq(&app.workspaces.snapshot_rows())
            && self.paths.ptr_eq(app.snapshot_ownership_paths())
    }

    fn root<'a>(&'a self, path: &'a Path) -> Result<&'a Path, OwnerResolveError> {
        match self.paths.get(path) {
            Some(observed) => Ok(observed),
            None if !self.warmed => Ok(path),
            None => Err(OwnerResolveError::UncertainRoot),
        }
    }

    fn aliases(&self, project: &str, direct: Option<&str>, root: &Path) -> BTreeSet<String> {
        indexed_workspace_aliases(direct, root, &self.by_root, &self.canonical, |id| {
            self.rows
                .get(id)
                .is_some_and(|workspace| workspace.project_id == project)
        })
    }

    fn reclaim_root(&self, id: &str) -> Option<PathBuf> {
        let workspace = self.rows.get(id)?;
        if !workspace.managed {
            return None;
        }
        let anchor = self.storage.anchor_for(&workspace.root);
        let expected = anchor.expected_workspace_root(&workspace.root)?;
        (self.canonical.get(id)? == &expected).then_some(expected)
    }

    fn overlaps_reclaim(&self, workspace: &Workspace, root: &Path) -> Option<bool> {
        let mut overlaps = false;
        for path in std::iter::once(workspace.root.as_path()).chain(
            workspace
                .directories
                .iter()
                .map(|entry| entry.path.as_path()),
        ) {
            let observed = self.root(path).ok()?;
            overlaps |= observed.starts_with(root) || root.starts_with(observed);
        }
        Some(overlaps)
    }
}

impl ScopeOwners {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 3] {
        [
            ("scope_records", self.records.len()),
            ("scope_agents", self.by_agent.len()),
            ("scope_checkout_roots", self.workspaces.by_root.len()),
        ]
    }

    pub(in crate::app) fn capture(app: &AppState) -> Self {
        let mut owners = Self {
            records: OrdMap::new(),
            by_agent: OrdMap::new(),
            project_revisions: project_revisions(app),
            parked_projects: Arc::new(parked_projects(app)),
            observations: None,
            workspaces: Arc::new(WorkspaceIndex::capture(app)),
            registry_settled: false,
        };
        for id in app.plans.keys().chain(app.runs.keys()) {
            owners.update_owner(app, id, true);
        }
        owners.refresh_workspaces(app);
        owners
    }

    pub(in crate::app) fn publish_owner(&mut self, app: &AppState, id: &str, saved: bool) {
        self.update_owner(app, id, saved);
        self.refresh_metadata(app);
    }

    pub(in crate::app) fn update_owner(&mut self, app: &AppState, id: &str, saved: bool) {
        if let Some(plan) = app.plans.get(id) {
            let checkout = plan
                .workspace
                .as_ref()
                .map(|workspace| workspace.checkout.as_path());
            self.update_record(
                app,
                ScopeKey::Plan(id.into()),
                id,
                checkout,
                &plan.agents,
                saved,
            );
        }
        if let Some(run) = app.runs.get(id) {
            self.update_record(
                app,
                ScopeKey::Run(id.into()),
                id,
                Some(&run.worktree.path),
                &run.agents,
                saved,
            );
        }
        // Missing live rows can be borrowed by another owner mutation.
        // Explicit retirement is the only publication that drops a record.
    }

    fn update_record(
        &mut self,
        app: &AppState,
        key: ScopeKey,
        id: &str,
        checkout: Option<&Path>,
        roster: &crate::agent::AgentRoster,
        saved: bool,
    ) {
        let next = if saved {
            Record::capture(app, &self.parked_projects, id, checkout, roster)
        } else {
            let Some(previous) = self.records.get(&key) else {
                return;
            };
            let mut retained = previous.as_ref().clone();
            retained.agents = retained
                .agents
                .into_iter()
                .filter(|(agent, _)| roster.by_id(agent).is_some())
                .collect();
            retained
        };
        self.install_record(key, next);
    }

    fn install_record(&mut self, key: ScopeKey, next: Record) {
        let previous = self.records.get(&key);
        if previous.map(Arc::as_ref) == Some(&next) {
            return;
        }
        let previous = previous.cloned();
        if let Some(previous) = &previous {
            for id in previous
                .agents
                .keys()
                .filter(|id| !next.agents.contains_key(*id))
            {
                self.remove_membership(id, &key);
            }
        }
        for id in next.agents.keys().filter(|id| {
            previous
                .as_ref()
                .is_none_or(|record| !record.agents.contains_key(*id))
        }) {
            self.by_agent
                .entry(id.clone())
                .or_default()
                .insert(key.clone());
        }
        self.records.insert(key, Arc::new(next));
    }

    fn remove_membership(&mut self, id: &str, record: &ScopeKey) {
        if let Some(records) = self.by_agent.get_mut(id) {
            records.remove(record);
            if records.is_empty() {
                self.by_agent.remove(id);
            }
        }
    }

    pub(in crate::app) fn contains(&self, key: &ScopeKey) -> bool {
        self.records.contains_key(key)
    }

    pub(in crate::app) fn forget_owner(&mut self, app: &AppState, key: &ScopeKey) {
        // A same-ID sibling missing from the live maps may just be borrowed.
        if let Some(record) = self.records.remove(key) {
            for agent in record.agents.keys() {
                self.remove_membership(agent, key);
            }
        }
        self.refresh_metadata(app);
    }

    pub(in crate::app) fn refresh_metadata(&mut self, app: &AppState) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::stage("read_context.scope_owners");
        self.refresh_workspaces(app);
        let revisions = project_revisions(app);
        let parked = parked_projects(app);
        if self.project_revisions == revisions && *self.parked_projects == parked {
            return;
        }
        self.project_revisions = revisions;
        self.parked_projects = Arc::new(parked);
        // Project topology changes are rare. Use retained identities here so
        // this publication can rebind a borrowed owner without recapturing its roster.
        for (key, record) in self.records.clone() {
            let id = record_id(&key).expect("the index stores records only");
            let mut next = record.as_ref().clone();
            next.project = project_for(app, &self.parked_projects, id);
            next.scratch = app.project_snapshot_scratch_path(id);
            if &next != record.as_ref() {
                self.records.insert(key, Arc::new(next));
            }
        }
    }

    pub(in crate::app) fn observations_current(&self, app: &AppState) -> bool {
        if !self.workspaces.current(app)
            || self.registry_settled != app.workspaces.observation_changes().is_empty()
        {
            return false;
        }
        match (&self.observations, &app.read_view.load().observations) {
            (Some(index), Some(accepted)) => index.matches(&accepted.scopes),
            (None, None) => true,
            _ => false,
        }
    }

    fn refresh_workspaces(&mut self, app: &AppState) {
        if !self.workspaces.current(app) {
            self.workspaces = Arc::new(WorkspaceIndex::capture(app));
        }
        // Dirty registry changes are committed independently, even while
        // publication of the board is waiting on a borrowed record.
        self.registry_settled = app.workspaces.observation_changes().is_empty();
        self.observations = app
            .read_view
            .load()
            .observations
            .as_ref()
            .map(|view| view.scopes.published_scope_roots());
    }

    /// A registered workspace under its project, while the registry is settled.
    pub(in crate::app) fn workspace_owner(&self, id: &str) -> Option<OwnerChain> {
        if !self.registry_settled {
            return None;
        }
        let workspace = self.workspaces.rows.get(id)?;
        Some(OwnerChain {
            workspaces: vec![id.to_owned()],
            ..OwnerChain::project(&workspace.project_id)
        })
    }

    /// Probe admission claims roots and checkouts observed to overlap the
    /// managed boundary, including aliases owned by other projects, and the
    /// records written when the agents working there end.
    pub(in crate::app) fn reclaim_probe_claims(&self, id: &str) -> Option<ScopeSet> {
        let index = &self.workspaces;
        if !self.registry_settled || !index.warmed || !index.unobserved_projects.is_empty() {
            return None;
        }
        let root = index.reclaim_root(id)?;
        let mut claims = ScopeSet::builder();
        for (id, workspace) in &index.rows {
            if index.overlaps_reclaim(workspace, &root)? {
                let owner = OwnerChain {
                    workspaces: vec![id.clone()],
                    ..OwnerChain::project(&workspace.project_id)
                };
                claims = claims.exclusive(&owner, ScopeLevel::Workspace);
            }
        }
        for record in self.records_within(&root)? {
            let owner = self.resolve(Some(record), None).ok()?;
            claims = claims.exclusive(&owner, ScopeLevel::Record);
        }
        Some(claims.build())
    }

    /// Records whose agents work inside `root`, and the records that keep
    /// those agents' conversations: ending a session writes them. None while
    /// a checkout has no observed location.
    fn records_within(&self, root: &Path) -> Option<BTreeSet<&ScopeKey>> {
        let mut within = BTreeSet::new();
        for (key, record) in &self.records {
            let Some(checkout) = record.checkout.as_deref() else {
                continue;
            };
            if !self.workspaces.root(checkout).ok()?.starts_with(root) {
                continue;
            }
            within.insert(key);
            within.extend(
                record
                    .agents
                    .values()
                    .filter_map(|conversation| self.by_agent.get(conversation))
                    .flatten(),
            );
        }
        Some(within)
    }

    pub(in crate::app) fn resolve(
        &self,
        record: Option<&ScopeKey>,
        agent: Option<&str>,
    ) -> Result<OwnerChain, OwnerResolveError> {
        let key = match (record, agent) {
            (Some(key), _) => {
                record_id(key)?;
                key
            }
            (None, Some(agent)) => self.unique_agent_record(agent)?,
            (None, None) => return Err(OwnerResolveError::InvalidRecord),
        };
        let record = self
            .records
            .get(key)
            .ok_or(OwnerResolveError::UnknownRecord)?;
        let project = record.project.as_ref().map_err(|error| *error)?;
        let mut workspaces = self.workspaces_for(project, key, record)?;
        let conversation = match agent {
            Some(agent) => {
                let binding = record
                    .agents
                    .get(agent)
                    .ok_or(OwnerResolveError::UnknownAgent)?;
                self.extend_conversation_workspaces(binding, project, key, &mut workspaces)?;
                Some(binding.clone())
            }
            None => None,
        };
        Ok(OwnerChain {
            project: Some(project.clone()),
            workspaces: workspaces.into_iter().collect(),
            record: Some(key.clone()),
            conversation,
            agent: agent.map(str::to_owned),
            ..OwnerChain::default()
        })
    }

    fn unique_agent_record(&self, agent: &str) -> Result<&ScopeKey, OwnerResolveError> {
        let records = self
            .by_agent
            .get(agent)
            .ok_or(OwnerResolveError::UnknownAgent)?;
        if records.len() != 1 {
            return Err(OwnerResolveError::AmbiguousAgent);
        }
        Ok(records.iter().next().expect("one agent record"))
    }

    fn extend_conversation_workspaces(
        &self,
        conversation: &str,
        project: &str,
        addressed: &ScopeKey,
        workspaces: &mut BTreeSet<String>,
    ) -> Result<(), OwnerResolveError> {
        let records = self
            .by_agent
            .get(conversation)
            .ok_or(OwnerResolveError::UnknownConversation)?;
        // Legacy canonical binding can select any duplicate agent ID. An
        // explicit address still resolves its own record, but account for any
        // same-project workspace whose canonical agent could handle it.
        if records.len() > 1 && !records.contains(addressed) {
            return Err(OwnerResolveError::AmbiguousConversation);
        }
        for key in records.iter().filter(|key| *key != addressed) {
            let canonical = &self.records[key];
            if canonical.project.as_deref() != Ok(project) {
                return Err(OwnerResolveError::ConflictingProject);
            }
            workspaces.extend(self.workspaces_for(project, key, canonical)?);
        }
        Ok(())
    }

    fn workspaces_for(
        &self,
        project: &str,
        key: &ScopeKey,
        record: &Record,
    ) -> Result<BTreeSet<String>, OwnerResolveError> {
        let Some(raw) = record.checkout.as_deref() else {
            return Ok(BTreeSet::new());
        };
        let root = self.workspaces.root(raw)?;
        let run_id = match key {
            ScopeKey::Run(id) => Some(id.as_str()),
            _ => None,
        };
        // A maintenance install can precede acceptance of its off-lock
        // projection. Never admit a run against the previous checkout.
        let accepted = self.observations.as_ref();
        if accepted
            .zip(run_id)
            .is_some_and(|(scope, id)| scope.published_scope_checkout(id, raw) != Some(root))
        {
            return Err(OwnerResolveError::UncertainRoot);
        }
        if run_id.is_some()
            && record
                .scratch
                .as_deref()
                .and_then(|path| self.workspaces.root(path).ok())
                == Some(root)
        {
            return Ok(BTreeSet::new());
        }
        if self.workspaces.unobserved_projects.contains(project) {
            return Err(OwnerResolveError::UncertainRoot);
        }
        let aliases = self.workspaces.aliases(project, run_id, root);
        if let Some(scope) = accepted {
            let published = scope.scope_workspace_aliases(project, run_id, root);
            if !self.aliases_consistent(scope, &published, &aliases) {
                return Err(OwnerResolveError::UncertainRoot);
            }
        }
        Ok(aliases)
    }

    fn aliases_consistent(
        &self,
        scope: &PublishedScopeRoots,
        published: &BTreeSet<String>,
        current: &BTreeSet<String>,
    ) -> bool {
        // Registry additions and removals can commit during a borrow. A
        // retargeted physical root on an unchanged row must wait for the
        // matching publication, even when the workspace is marked dirty.
        published.symmetric_difference(current).all(|id| {
            !self.registry_settled
                && self
                    .workspaces
                    .rows
                    .get(id)
                    .is_none_or(|row| !scope.has_workspace_root(id, &row.root))
        })
    }
}

#[cfg(test)]
mod tests;
