//! Terminal listing uses the published membership and the shared physical
//! scope probe. Only a selected, unpublished legacy alias needs an app commit.
use super::*;
use crate::app::runtime::terminals::{
    list_unregistered_workspace, shell_tab_rows, ScopeInputs, ScopeProject, ScopeUse, Selector,
    MOVED_TERMINAL_SOURCE,
};
use std::path::Path;

impl ScopeReadContext {
    pub(in crate::app::observation_reads) fn prepare_terminal_list(
        &self,
        params: &Value,
        service: &super::super::ObservationService,
    ) -> Result<ScopeReadJob, String> {
        let selector = Selector::parse(params)?;
        let mut fence = ScopeReadFence::new(MOVED_TERMINAL_SOURCE);
        if let Selector::Workspace(id) = &selector {
            if !self.workspaces.contains_key(id) && self.is_legacy_workspace(id) {
                let state = service.state.clone();
                let clock = Arc::clone(&service.clock);
                let id = id.clone();
                return Ok(ScopeReadJob::terminal(fence, params.clone(), move || {
                    let state = state
                        .upgrade()
                        .ok_or_else(|| format!("unknown workspace_id: {id}"))?;
                    list_unregistered_workspace(&state, &selector, &clock.frame("term.list"))
                }));
            }
        }
        let captured = selector.capture_registered(self)?;
        fence
            .bindings
            .push(Binding::Terminal(Box::new((selector, captured.clone()))));
        let tabs = self.terminals.clone();
        Ok(ScopeReadJob::terminal(fence, params.clone(), move || {
            let resolved = captured.probe(ScopeUse::Existing)?;
            Ok(serde_json::json!({"terminals": shell_tab_rows(&tabs, &resolved.terminal)}))
        }))
    }

    fn is_legacy_workspace(&self, id: &str) -> bool {
        id.strip_prefix("legacy-")
            .is_some_and(|project| self.projects.contains_key(project))
            || self.runs.contains_key(id)
            || crate::worktree::is_checkout_id(id)
    }
}

impl ScopeInputs for ScopeReadContext {
    fn terminal_workspace(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id).map(Arc::as_ref)
    }

    fn terminal_run(&self, id: &str) -> Option<(&str, &Path)> {
        let run = self.runs.get(id)?;
        Some((run.project_id.as_deref().unwrap_or_default(), &run.checkout))
    }

    fn terminal_project(&self, id: &str) -> Option<ScopeProject<'_>> {
        let project = self.projects.get(id)?;
        Some(ScopeProject {
            root: &project.path,
            is_git: project.is_git,
            sources: &project.sources,
            external: &project.external,
            scan_settled: project.scan_settled,
        })
    }
}
