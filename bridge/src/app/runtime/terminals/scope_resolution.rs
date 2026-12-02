//! Capture registered identity while guarded; resolve only the requested
//! alias, its eligibility and its physical path outside the application lock.
use super::scope::{source_scope_requested, TermScope};
use super::{TerminalScope, MOVED_TERMINAL_SOURCE};
use crate::app::{device_lifecycle::AdoptionSync, projects::ProjectSource, AppState, TabKey};
use crate::changes::ProjectSourceScope;
use crate::timing::FrameTimer;
use crate::workspace::Workspace;
use crate::worktree::ExternalWorktree;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

mod legacy;
use legacy::{capture_external_discovery, capture_legacy_workspace, Adoption, Discovery};

#[derive(Clone)]
pub(in crate::app) enum Selector {
    Workspace(String),
    Legacy(TermScope),
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::app) struct CapturedScope {
    project_id: String,
    workspace_id: Option<String>,
    raw_root: PathBuf,
    source: Option<ProjectSourceScope>,
    source_is_git: bool,
    project_root: Option<(PathBuf, bool)>,
    kind: ProbeKind,
    denied_roots: Vec<PathBuf>,
    discovery: Option<Discovery>,
    adoption: Option<Adoption>,
}

pub(in crate::app) struct ResolvedScope {
    pub project_id: String,
    pub workspace_id: Option<String>,
    pub raw_root: PathBuf,
    pub terminal: TerminalScope,
    adoption: Option<Adoption>,
    prepared_workspace: Option<Workspace>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::app) enum ScopeUse {
    Create,
    Existing,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ProbeKind {
    Primary,
    Workspace,
    Run,
    Source,
    Checkout,
}

impl Selector {
    pub fn parse(params: &Value) -> Result<Self, String> {
        if !source_scope_requested(params) {
            if let Some(id) = params
                .get("workspace_id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
            {
                return Ok(Self::Workspace(id.into()));
            }
        }
        Ok(Self::Legacy(TermScope::parse(params)?))
    }

    pub fn capture(&self, app: &AppState, scope_use: ScopeUse) -> Result<CapturedScope, String> {
        match self {
            Self::Legacy(TermScope::ExternalWorktree {
                project_id,
                worktree_id,
            }) if scope_use == ScopeUse::Create => self
                .capture_registered(app)
                .or_else(|_| capture_external_discovery(app, project_id, worktree_id)),
            _ => self.capture_existing(app),
        }
    }

    pub fn capture_existing(&self, inputs: &impl ScopeInputs) -> Result<CapturedScope, String> {
        match self {
            Self::Workspace(id) if inputs.terminal_workspace(id).is_none() => {
                capture_legacy_workspace(inputs, id)
            }
            _ => self.capture_registered(inputs),
        }
    }

    pub(super) fn capture_for_tab(&self, app: &mut AppState) -> Result<CapturedScope, String> {
        self.capture(app, ScopeUse::Existing).inspect_err(|_| {
            if let Self::Legacy(TermScope::ExternalWorktree { project_id, .. }) = self {
                app.rescan_external_worktrees(project_id);
            }
        })
    }

    pub fn capture_registered(&self, inputs: &impl ScopeInputs) -> Result<CapturedScope, String> {
        match self {
            Self::Workspace(id) => {
                let workspace = inputs
                    .terminal_workspace(id)
                    .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
                Ok(CapturedScope::workspace(
                    &workspace.project_id,
                    &workspace.root,
                    id,
                ))
            }
            Self::Legacy(TermScope::Run { run_id }) => {
                let run = inputs.terminal_run(run_id).ok_or("unknown run_id")?;
                Ok(CapturedScope::new(run.project_id, run.root, ProbeKind::Run))
            }
            Self::Legacy(TermScope::Primary { project_id }) => {
                let project = inputs
                    .terminal_project(project_id)
                    .ok_or("unknown project_id")?;
                Ok(project.capture(project_id, project.root, ProbeKind::Primary))
            }
            Self::Legacy(TermScope::ProjectSource(source)) => {
                let project = inputs
                    .terminal_project(&source.project_id)
                    .ok_or_else(|| format!("unknown project_id: {}", source.project_id))?;
                let row = project
                    .sources
                    .iter()
                    .find(|row| row.id == source.source_id)
                    .ok_or_else(|| {
                        format!(
                            "unknown source_id {} in project {}",
                            source.source_id, source.project_id
                        )
                    })?;
                CapturedScope::source(source, row)
            }
            Self::Legacy(TermScope::ExternalWorktree {
                project_id,
                worktree_id,
            }) => capture_scanned_checkout(inputs, project_id, worktree_id),
        }
    }
}

/// The registered identities are available both live for terminal mutations
/// and in the immutable observation publication for ordinary terminal lists.
pub(in crate::app) trait ScopeInputs {
    fn terminal_workspace(&self, id: &str) -> Option<&Workspace>;
    fn terminal_run(&self, id: &str) -> Option<ScopeRun<'_>>;
    fn terminal_project(&self, id: &str) -> Option<ScopeProject<'_>>;
    fn terminal_project_ids(&self) -> impl Iterator<Item = &str>;
    fn terminal_workspaces(&self) -> impl Iterator<Item = &Workspace>;
    fn terminal_run_roots(&self) -> impl Iterator<Item = &Path>;
    fn terminal_roots(&self) -> ScopeRoots<'_>;
    fn terminal_scratch_root(&self, project_id: &str) -> Option<PathBuf>;
    fn terminal_holds_root(&self, paths: &[PathBuf], root: &Path) -> bool;
}

pub(in crate::app) struct ScopeRoots<'a> {
    pub state: &'a Path,
    pub registry: &'a Path,
    pub worktrees: &'a Path,
}

pub(in crate::app) struct ScopeRun<'a> {
    pub project_id: &'a str,
    pub root: &'a Path,
    pub name: &'a str,
    pub base_branch: &'a str,
}

pub(in crate::app) struct ScopeProject<'a> {
    pub name: &'a str,
    pub root: &'a Path,
    pub is_git: bool,
    pub sources: &'a [ProjectSource],
    pub external: &'a [ExternalWorktree],
    pub scan_settled: bool,
}

impl ScopeProject<'_> {
    fn capture(&self, id: &str, root: &Path, kind: ProbeKind) -> CapturedScope {
        let mut captured = CapturedScope::new(id, root, kind);
        captured.project_root = Some((self.root.to_owned(), self.is_git));
        captured
    }
}

impl ScopeInputs for AppState {
    fn terminal_workspace(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id)
    }

    fn terminal_run(&self, id: &str) -> Option<ScopeRun<'_>> {
        let run = self.runs.get(id)?;
        Some(ScopeRun {
            project_id: self.projects.project_id_of(id).unwrap_or_default(),
            root: &run.worktree.path,
            name: &run.worktree.name,
            base_branch: &run.worktree.base_branch,
        })
    }

    fn terminal_project(&self, id: &str) -> Option<ScopeProject<'_>> {
        let project = self.projects.get(id)?;
        let scan = self.board.diff().external_scan(id);
        Some(ScopeProject {
            name: &project.name,
            root: &project.repo_path,
            is_git: project.is_git,
            sources: &project.sources,
            external: scan.worktrees,
            scan_settled: scan.settled_at.is_some(),
        })
    }

    fn terminal_project_ids(&self) -> impl Iterator<Item = &str> {
        self.projects.iter().map(|project| project.id.as_str())
    }

    fn terminal_workspaces(&self) -> impl Iterator<Item = &Workspace> {
        self.workspaces.iter()
    }

    fn terminal_run_roots(&self) -> impl Iterator<Item = &Path> {
        self.runs.values().map(|run| run.worktree.path.as_path())
    }

    fn terminal_roots(&self) -> ScopeRoots<'_> {
        ScopeRoots {
            state: &self.state_root,
            registry: self.workspaces.root(),
            worktrees: &self.worktrees_root,
        }
    }

    fn terminal_scratch_root(&self, project_id: &str) -> Option<PathBuf> {
        self.projects
            .get(project_id)
            .map(|project| crate::app::projects::scratch_dir_for_project(&self.state_root, project))
    }

    fn terminal_holds_root(&self, paths: &[PathBuf], root: &Path) -> bool {
        paths
            .iter()
            .any(|path| self.cached_snapshot_root(path) == root)
    }
}

fn capture_scanned_checkout(
    inputs: &impl ScopeInputs,
    project_id: &str,
    id: &str,
) -> Result<CapturedScope, String> {
    let active = inputs.terminal_project(project_id);
    active
        .as_ref()
        .and_then(|project| {
            project
                .external
                .iter()
                .find(|row| row.id == id)
                .map(|row| project.capture(project_id, &row.path, ProbeKind::Checkout))
        })
        .ok_or_else(|| {
            let settled = active.is_some_and(|project| project.scan_settled);
            format!(
                "unknown worktree_id: {id} ({})",
                crate::app::board::cache::scan_may_yet_show_it(settled)
            )
        })
}

impl CapturedScope {
    fn new(project: &str, root: &Path, kind: ProbeKind) -> Self {
        Self {
            project_id: project.into(),
            workspace_id: None,
            raw_root: root.into(),
            source: None,
            source_is_git: false,
            project_root: None,
            kind,
            denied_roots: Vec::new(),
            discovery: None,
            adoption: None,
        }
    }

    pub fn known_root(&self) -> Option<&Path> {
        self.discovery.is_none().then_some(&self.raw_root)
    }

    fn workspace(project: &str, root: &Path, id: &str) -> Self {
        let mut scope = Self::new(project, root, ProbeKind::Workspace);
        scope.workspace_id = Some(id.into());
        scope
    }

    fn source(source: &ProjectSourceScope, row: &ProjectSource) -> Result<Self, String> {
        if row.path.display().to_string() != source.source_path {
            return Err(MOVED_TERMINAL_SOURCE.into());
        }
        let mut captured = Self::new(&source.project_id, &row.path, ProbeKind::Source);
        captured.source = Some(source.clone());
        captured.source_is_git = row.is_git;
        Ok(captured)
    }

    pub fn probe(&self, scope_use: ScopeUse) -> Result<ResolvedScope, String> {
        self.probe_root(scope_use)
            .map(ResolvedScope::prepare_adoption)
    }

    pub fn probe_root(&self, scope_use: ScopeUse) -> Result<ResolvedScope, String> {
        #[cfg(test)]
        let _phase = (scope_use == ScopeUse::Create)
            .then(|| crate::timing::phase_samples::phase("term.create.scope_probe"));
        let (project_id, raw_root, adoption) = self.probe_input(scope_use)?;
        if self
            .denied_roots
            .iter()
            .any(|root| crate::app::workspaces::same_path(root, &raw_root))
        {
            return Err(format!(
                "unknown workspace_id: {}",
                self.workspace_id.as_deref().unwrap_or_default()
            ));
        }
        let root = self.kind.probe(&raw_root, scope_use)?;
        Ok(ResolvedScope {
            project_id,
            workspace_id: self
                .workspace_id
                .clone()
                .or_else(|| adoption.as_ref().map(|row| row.id().to_owned())),
            raw_root,
            adoption,
            prepared_workspace: None,
            terminal: TerminalScope {
                root,
                source: self.source.clone(),
            },
        })
    }

    fn probe_input(
        &self,
        scope_use: ScopeUse,
    ) -> Result<(String, PathBuf, Option<Adoption>), String> {
        let Some(discovery) = &self.discovery else {
            return Ok((
                self.project_id.clone(),
                self.raw_root.clone(),
                self.adoption.clone(),
            ));
        };
        let (project, path, adoption) = discovery.prepare(scope_use)?;
        Ok((project, path, Some(adoption)))
    }

    pub fn validate(
        &self,
        selector: &Selector,
        resolved: &ResolvedScope,
        app: &AppState,
        scope_use: ScopeUse,
    ) -> Result<(), String> {
        let current = selector.capture(app, scope_use)?;
        self.validate_current(&current, resolved, app)?;
        if app.project_deletion_in_progress
            && resolved
                .adoption
                .as_ref()
                .is_some_and(|workspace| app.workspaces.get(workspace.id()).is_none())
        {
            return Err(crate::app::rpc::PROJECT_DELETION_IN_PROGRESS.into());
        }
        Ok(())
    }

    pub fn validate_current(
        &self,
        current: &Self,
        resolved: &ResolvedScope,
        inputs: &impl ScopeInputs,
    ) -> Result<(), String> {
        if !self.revalidates(current, resolved, inputs)
            || !resolved.adoption_matches_registry(inputs)
        {
            return Err(MOVED_TERMINAL_SOURCE.into());
        }
        Ok(())
    }

    fn adoption_revalidates(&self, current: &Self, inputs: &impl ScopeInputs) -> bool {
        match (&self.adoption, &current.adoption) {
            (Some(previous), Some(current)) => previous == current,
            (Some(previous), None) => previous.source_is_current(inputs, &current.project_id),
            // A previously registered workspace cannot disappear into a
            // legacy fallback while this request retains its old identity.
            (None, Some(_)) => false,
            (None, None) => true,
        }
    }

    fn revalidates(
        &self,
        current: &Self,
        resolved: &ResolvedScope,
        inputs: &impl ScopeInputs,
    ) -> bool {
        match (&self.discovery, &current.discovery) {
            (Some(old), Some(current)) => old.revalidates(current, resolved, inputs),
            (Some(discovery), None) => {
                current.project_id == resolved.project_id
                    && current.raw_root == resolved.raw_root
                    && current.source == self.source
                    && discovery.source_is_current(inputs, &current.project_id)
            }
            (None, None) => {
                self.project_id == current.project_id
                    && self.workspace_id == current.workspace_id
                    && self.raw_root == current.raw_root
                    && self.source == current.source
                    && self.source_is_git == current.source_is_git
                    && self.project_root == current.project_root
                    && self.kind == current.kind
                    && self.adoption_revalidates(current, inputs)
                    && !inputs.terminal_holds_root(&current.denied_roots, &resolved.terminal.root)
            }
            (None, Some(_)) => false,
        }
    }
}

impl ProbeKind {
    fn probe(self, path: &Path, scope_use: ScopeUse) -> Result<PathBuf, String> {
        #[cfg(test)]
        crate::test_support::off_lock::inside_terminal_probe(path);
        let canonical = std::fs::canonicalize(path);
        match (self, scope_use) {
            (Self::Primary, _) | (Self::Checkout, ScopeUse::Existing) => {
                Ok(canonical.unwrap_or_else(|_| path.to_owned()))
            }
            (Self::Workspace, _) => canonical
                .map_err(|error| format!("resolve workspace root {}: {error}", path.display())),
            (Self::Run, use_scope) => canonical.or_else(|_| {
                if use_scope == ScopeUse::Existing && path.exists() {
                    Ok(path.to_owned())
                } else {
                    Err("worktree no longer exists".into())
                }
            }),
            (Self::Source | Self::Checkout, _) => {
                canonical.map_err(|error| format!("cannot resolve scope root: {error}"))
            }
        }
    }
}

/// Persist the dirty marker, if needed, before the memory-only commit, then
/// return its owned job so the caller can reconcile after the reply.
pub(super) fn commit<T, E: From<String>>(
    state: &Arc<Mutex<AppState>>,
    timer: &FrameTimer,
    resolved: &ResolvedScope,
    apply: impl FnOnce(&mut AppState) -> Result<T, E>,
) -> Result<(T, Option<AdoptionSync>), E> {
    let sync = if resolved.prepared_workspace.is_some() {
        AdoptionSync::prepare(state, timer)?
    } else {
        None
    };
    let result = {
        let mut app = timer.lock(state);
        if let Some(sync) = &sync {
            sync.note_dirty(&app);
        }
        apply(&mut app)
    };
    Ok((result?, sync))
}

impl ResolvedScope {
    pub(super) fn prepare_adoption(mut self) -> Self {
        self.prepared_workspace = self
            .adoption
            .as_ref()
            .map(|adoption| adoption.prepare(&self.project_id, &self.raw_root));
        self
    }

    fn adoption_matches_registry(&self, inputs: &impl ScopeInputs) -> bool {
        let Some(adoption) = &self.adoption else {
            return true;
        };
        inputs
            .terminal_workspace(adoption.id())
            .is_none_or(|current| {
                current.project_id == self.project_id
                    && current.root == self.raw_root
                    && current
                        .directories
                        .first()
                        .map(|row| row.source_id.as_str())
                        == Some(adoption.source_id())
            })
    }

    pub fn install_adoption(&self, app: &mut AppState) -> bool {
        let Some(workspace) = &self.prepared_workspace else {
            return false;
        };
        if app.workspaces.get(&workspace.id).is_some() {
            return false;
        }
        app.workspaces
            .install_prepared_root_adoption(workspace.clone());
        app.record_snapshot_root_observation(&self.raw_root, &self.terminal.root);
        app.publish_terminal_workspace_observations(&workspace.id);
        true
    }
}

impl TerminalScope {
    pub(super) fn matches_tab(&self, app: &AppState, key: &TabKey) -> bool {
        self.root == key.root
            && !(self.source.is_some() && key.is_agent())
            && self.accepts(app.session_registry.shell_source(key))
    }
}
