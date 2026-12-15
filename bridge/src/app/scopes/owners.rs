//! Scope admission uses published record identities, including borrowed owners.

use super::{OwnerChain, ScopeKey};
use crate::app::observation_reads::{indexed_workspace_aliases, PublishedScopeRoots};
use crate::app::AppState;
use crate::workspace::WorkspaceRows;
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
}

#[derive(Clone)]
pub(in crate::app) struct ScopeOwners {
    records: OrdMap<ScopeKey, Arc<Record>>,
    by_agent: OrdMap<String, OrdSet<ScopeKey>>,
    project_revisions: (u64, u64),
    parked_projects: Arc<ParkedProjects>,
    observations: Option<PublishedScopeRoots>,
    cold_workspaces: Option<Arc<ColdWorkspaces>>,
}

#[derive(Clone, PartialEq, Eq)]
struct Record {
    project: Result<String, OwnerResolveError>,
    scratch: Option<PathBuf>,
    checkout: Option<PathBuf>,
    cached_checkout: Option<PathBuf>,
    agents: OrdMap<String, String>,
}

struct ColdWorkspaces {
    revision: u64,
    warmed: bool,
    rows: WorkspaceRows,
    by_root: OrdMap<PathBuf, OrdSet<String>>,
    canonical: OrdMap<String, PathBuf>,
    checkout_roots: OrdMap<PathBuf, PathBuf>,
}

fn record_id(record: &ScopeKey) -> Result<&str, OwnerResolveError> {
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
            scratch: app
                .project_snapshot_scratch_path(id)
                .map(|path| app.cached_snapshot_root(&path)),
            checkout: checkout.map(Path::to_owned),
            cached_checkout: checkout.map(|path| app.cached_snapshot_root(path)),
            agents: roster
                .iter()
                .map(|agent| (agent.id.clone(), agent.conversation_id().to_owned()))
                .collect(),
        }
    }
}

impl ColdWorkspaces {
    fn capture<'a>(
        app: &AppState,
        rows: WorkspaceRows,
        revision: u64,
        checkouts: impl Iterator<Item = &'a Path>,
    ) -> Self {
        let mut by_root = OrdMap::<PathBuf, OrdSet<String>>::new();
        let mut canonical = OrdMap::new();
        for (id, workspace) in &rows {
            let root = app.cached_snapshot_root(&workspace.root);
            by_root.entry(root.clone()).or_default().insert(id.clone());
            canonical.insert(id.clone(), root);
        }
        let checkout_roots = checkouts
            .map(|path| (path.to_owned(), app.cached_snapshot_root(path)))
            .collect();
        Self {
            revision,
            warmed: app.snapshot_projection_initialized(),
            rows,
            by_root,
            canonical,
            checkout_roots,
        }
    }

    fn aliases(&self, project: &str, direct: Option<&str>, root: &Path) -> BTreeSet<String> {
        indexed_workspace_aliases(direct, root, &self.by_root, &self.canonical, |id| {
            self.rows
                .get(id)
                .is_some_and(|workspace| workspace.project_id == project)
        })
    }
}

impl ScopeOwners {
    pub(in crate::app) fn capture(app: &AppState) -> Self {
        let mut owners = Self {
            records: OrdMap::new(),
            by_agent: OrdMap::new(),
            project_revisions: project_revisions(app),
            parked_projects: Arc::new(parked_projects(app)),
            observations: None,
            cold_workspaces: None,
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

    pub(in crate::app) fn forget_owner(&mut self, app: &AppState, id: &str) {
        for key in [ScopeKey::Run(id.into()), ScopeKey::Plan(id.into())] {
            let retired = match key {
                ScopeKey::Run(_) => !app.runs.contains_key(id),
                ScopeKey::Plan(_) => !app.plans.contains_key(id),
                _ => unreachable!(),
            };
            if retired {
                if let Some(record) = self.records.remove(&key) {
                    for agent in record.agents.keys() {
                        self.remove_membership(agent, &key);
                    }
                }
            }
        }
        self.refresh_metadata(app);
    }

    pub(in crate::app) fn refresh_metadata(&mut self, app: &AppState) {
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
            next.scratch = app
                .project_snapshot_scratch_path(id)
                .map(|path| app.cached_snapshot_root(&path));
            if &next != record.as_ref() {
                self.records.insert(key, Arc::new(next));
            }
        }
    }

    fn refresh_workspaces(&mut self, app: &AppState) {
        let changes = app.workspaces.observation_changes();
        // Acknowledgment follows publication. Check the dirty keys before
        // loading the root so a concurrent acknowledgment cannot bless an old root.
        let settled = changes.is_empty();
        self.observations = app
            .read_view
            .load()
            .observations
            .as_ref()
            .map(|view| view.scopes.published_scope_roots());
        if self.observations.is_some() && settled {
            self.cold_workspaces = None;
            return;
        }

        // A committed registry change can reach read admission while board
        // publication is waiting for a borrowed owner. Capture that topology
        // now, using only already-observed canonical paths.
        let rows = app.workspaces.snapshot_rows();
        let revision = changes.revision();
        if self.cold_workspaces.as_ref().is_some_and(|cached| {
            cached.revision == revision
                && cached.warmed == app.snapshot_projection_initialized()
                && cached.rows.ptr_eq(&rows)
        }) {
            return;
        }
        let checkouts = self
            .records
            .values()
            .filter_map(|record| record.checkout.as_deref());
        self.cold_workspaces = Some(Arc::new(ColdWorkspaces::capture(
            app, rows, revision, checkouts,
        )));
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
        let mut workspaces = self.workspaces_for(project, key, record);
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
            workspaces.extend(self.workspaces_for(project, key, canonical));
        }
        Ok(())
    }

    fn workspaces_for(&self, project: &str, key: &ScopeKey, record: &Record) -> BTreeSet<String> {
        let Some(raw) = record.checkout.as_deref() else {
            return BTreeSet::new();
        };
        let scope = self.observations.as_ref();
        let run_id = match key {
            ScopeKey::Run(id) => Some(id.as_str()),
            _ => None,
        };
        let root = self
            .cold_workspaces
            .as_ref()
            .and_then(|workspaces| workspaces.checkout_roots.get(raw).map(PathBuf::as_path))
            .or_else(|| scope.and_then(|scope| scope.published_scope_checkout(run_id?, raw)))
            .or(record.cached_checkout.as_deref())
            .unwrap_or(raw);
        if run_id.is_some() && record.scratch.as_deref() == Some(root) {
            return BTreeSet::new();
        }
        if let Some(workspaces) = &self.cold_workspaces {
            return workspaces.aliases(project, run_id, root);
        }
        scope
            .map(|scope| scope.scope_workspace_aliases(project, run_id, root))
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests;
