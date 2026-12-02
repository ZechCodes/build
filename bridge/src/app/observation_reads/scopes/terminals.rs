//! Terminal lists take membership and scope inputs from the observation
//! publication. A legacy alias can be installed after its list has answered.
use super::*;
use crate::app::runtime::terminals::{
    adopt_listed_workspace, shell_tab_rows, CapturedScope, ScopeInputs, ScopeProject, ScopeRoots,
    ScopeRun, ScopeUse, Selector, MOVED_TERMINAL_SOURCE,
};
use std::collections::HashSet;
use std::path::Path;

impl ScopeReadContext {
    pub(in crate::app::observation_reads) fn prepare_terminal_list(
        &self,
        params: &Value,
        service: &super::super::ObservationService,
    ) -> Result<ScopeReadJob, String> {
        let selector = Selector::parse(params)?;
        let captured = selector.capture_existing(self)?;
        let mut fence = ScopeReadFence::new(MOVED_TERMINAL_SOURCE);
        if matches!(&selector, Selector::Workspace(id) if !self.workspaces.contains_key(id)) {
            return Ok(
                self.prepare_legacy_terminal_list(params, service, selector, captured, fence)
            );
        }
        fence
            .bindings
            .push(Binding::Terminal(Box::new((selector, captured.clone()))));
        let tabs = self.terminals.clone();
        let params = params.clone();
        Ok(ScopeReadJob::terminal(fence, move |_| {
            let resolved = captured
                .probe_root(ScopeUse::Existing)
                .map_err(|error| list_refusal(&params, error))?;
            Ok(serde_json::json!({"terminals": shell_tab_rows(&tabs, &resolved.terminal)}))
        }))
    }

    fn prepare_legacy_terminal_list(
        &self,
        params: &Value,
        service: &super::super::ObservationService,
        selector: Selector,
        captured: CapturedScope,
        fence: ScopeReadFence,
    ) -> ScopeReadJob {
        let service = service.clone();
        let tabs = self.terminals.clone();
        let params = params.clone();
        ScopeReadJob::terminal(fence, move |after_reply| {
            let state = service.state.upgrade().ok_or_else(|| {
                ApiError::unavailable("terminal workspace adoption is unavailable")
            })?;
            let resolved = captured
                .probe_root(ScopeUse::Existing)
                .map_err(|error| list_refusal(&params, error))?;
            let context = service.context()?;
            let current = selector
                .capture_existing(&context.scopes)
                .map_err(|error| list_refusal(&params, error))?;
            captured
                .validate_current(&current, &resolved, &context.scopes)
                .map_err(|error| list_refusal(&params, error))?;
            let rows = shell_tab_rows(&tabs, &resolved.terminal);
            let clock = service.clock.clone();
            after_reply
                .defer(move || adopt_listed_workspace(state, selector, captured, resolved, clock));
            Ok(serde_json::json!({"terminals": rows}))
        })
    }
}

fn list_refusal(params: &Value, error: String) -> ApiError {
    crate::app::rpc::scoped_session_refusal("term.list", params, error)
}

impl ScopeInputs for ScopeReadContext {
    fn terminal_workspace(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id).map(Arc::as_ref)
    }

    fn terminal_run(&self, id: &str) -> Option<ScopeRun<'_>> {
        let run = self.runs.get(id)?;
        Some(ScopeRun {
            project_id: run.project_id.as_deref().unwrap_or_default(),
            root: &run.checkout,
            name: &run.name,
            base_branch: &run.base_branch,
        })
    }

    fn terminal_project(&self, id: &str) -> Option<ScopeProject<'_>> {
        let project = self.projects.get(id)?;
        Some(ScopeProject {
            name: &project.name,
            root: &project.path,
            is_git: project.is_git,
            sources: &project.sources,
            external: &project.external,
            scan_settled: project.scan_settled,
        })
    }

    fn terminal_project_ids(&self) -> impl Iterator<Item = &str> {
        self.project_order.iter().map(String::as_str)
    }

    fn terminal_workspaces(&self) -> impl Iterator<Item = &Workspace> {
        self.workspaces.values().map(Arc::as_ref)
    }

    fn terminal_run_roots(&self) -> impl Iterator<Item = &Path> {
        self.runs.values().map(|run| run.checkout.as_path())
    }

    fn terminal_roots(&self) -> ScopeRoots<'_> {
        ScopeRoots {
            state: &self.state_root,
            registry: &self.registry_root,
            worktrees: &self.worktrees_root,
        }
    }

    fn terminal_scratch_root(&self, project_id: &str) -> Option<PathBuf> {
        self.projects
            .get(project_id)
            .map(|project| project.scratch_root.clone())
    }

    fn terminal_holds_root(&self, paths: &[PathBuf], root: &Path) -> bool {
        if paths.is_empty() {
            return false;
        }
        let paths: HashSet<&Path> = paths.iter().map(PathBuf::as_path).collect();
        paths.contains(root)
            || self.workspace_alias_at(root, &paths)
            || self
                .workspace_directory_aliases
                .values()
                .flat_map(|aliases| aliases.iter())
                .any(|(path, canonical)| canonical == root && paths.contains(path.as_path()))
            || self
                .runs
                .values()
                .any(|run| run.canonical_checkout == root && paths.contains(run.checkout.as_path()))
    }
}

impl ScopeReadContext {
    fn workspace_alias_at(&self, root: &Path, paths: &HashSet<&Path>) -> bool {
        self.workspace_roots.get(root).is_some_and(|ids| {
            ids.iter()
                .filter_map(|id| self.workspaces.get(id))
                .any(|workspace| paths.contains(workspace.root.as_path()))
        })
    }
}
