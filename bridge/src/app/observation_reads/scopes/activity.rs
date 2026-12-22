//! The sources `project.activity` reads: committed rows only, opened later.

use super::ScopeReadContext;
use crate::api::ApiError;
use crate::project_details::activity::Source;

impl ScopeReadContext {
    pub(in crate::app) fn require_project(&self, project_id: &str) -> Result<(), ApiError> {
        self.projects
            .get(project_id)
            .map(|_| ())
            .ok_or_else(|| crate::app::project_details::unknown_project(project_id))
    }

    pub(in crate::app) fn activity_sources(
        &self,
        project_id: &str,
    ) -> Result<Vec<Source>, ApiError> {
        let project = self
            .projects
            .get(project_id)
            .ok_or_else(|| crate::app::project_details::unknown_project(project_id))?;
        Ok(project
            .sources
            .iter()
            .map(|source| Source {
                id: source.id.clone(),
                name: source.name.clone(),
                path: source.path.clone(),
                is_git: source.is_git,
            })
            .collect())
    }
}
