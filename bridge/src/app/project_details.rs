//! The application adapter for project activity and disk usage: what each
//! reads is copied here, and opened only once the app mutex is released.

use serde::Serialize;
use serde_json::Value;

use super::observation_reads::scopes::ScopeReadContext;
use super::{AppState, DeferredWork, VerbReply};
use crate::api::ApiError;
use crate::project_details::activity::Source;
use crate::project_details::disk::{DiskRequest, Place};
use crate::project_details::wire::{ActivityCommitsParams, ActivityParams, DiskKind, DiskProject};
use crate::project_details::ProjectDetails;

/// The reply body of `project.activity`. Walks history off the app mutex.
pub(in crate::app) fn activity_answer(
    details: &ProjectDetails,
    sources: &[Source],
    params: &ActivityParams,
) -> Result<Value, ApiError> {
    to_value(details.activity.activity(sources, params)?)
}

/// The reply body of `project.activity_commits`, off the app mutex too.
pub(in crate::app) fn activity_commits_answer(
    details: &ProjectDetails,
    sources: &[Source],
    params: &ActivityCommitsParams,
) -> Result<Value, ApiError> {
    to_value(details.activity.commits(sources, params)?)
}

/// The reply body of `project.disk`, which reads memory alone.
pub(in crate::app) fn disk_answer(
    details: &ProjectDetails,
    project_id: &str,
) -> Result<Value, ApiError> {
    to_value(details.disk.read(project_id))
}

pub(in crate::app) fn to_value(answer: impl Serialize) -> Result<Value, ApiError> {
    serde_json::to_value(answer).map_err(|error| ApiError::internal(error.to_string()))
}

impl AppState {
    pub(crate) fn defer_project_activity(
        &mut self,
        params: ActivityParams,
    ) -> Result<VerbReply, ApiError> {
        let sources = self.activity_sources(&params.project_id)?;
        let details = self.project_details.clone();
        Ok(off_lock(move || {
            activity_answer(&details, &sources, &params)
        }))
    }

    pub(crate) fn defer_project_activity_commits(
        &mut self,
        params: ActivityCommitsParams,
    ) -> Result<VerbReply, ApiError> {
        let sources = self.activity_sources(&params.project_id)?;
        let details = self.project_details.clone();
        Ok(off_lock(move || {
            activity_commits_answer(&details, &sources, &params)
        }))
    }

    pub(crate) fn project_disk(&self, project_id: &str) -> Result<Value, ApiError> {
        self.require_project(project_id)?;
        disk_answer(&self.project_details, project_id)
    }

    /// Queue a walk and answer at once. The only thing that starts one.
    pub(crate) fn measure_project_disk(&self, project_id: &str) -> Result<Value, ApiError> {
        self.require_project(project_id)?;
        let policy = self.reclaim_policy_now();
        let stop = self.reclaim_stop.clone();
        to_value(self.project_details.disk.request(DiskRequest {
            project_id: project_id.to_owned(),
            places: self.project_places(),
            receiver_root: self.state_root.join("review-receivers"),
            drive_unavailable: self.workspaces.verify_project_storage(project_id).is_err(),
            budget: Box::new(move || policy.budget(stop.clone())),
        })?)
    }

    fn activity_sources(&self, project_id: &str) -> Result<Vec<Source>, ApiError> {
        match &self.read_view.load().observations {
            Some(published) => published.scopes.activity_sources(project_id),
            None => ScopeReadContext::capture(self).activity_sources(project_id),
        }
    }

    pub(in crate::app) fn require_project(&self, project_id: &str) -> Result<(), ApiError> {
        self.projects
            .get(project_id)
            .map(|_| ())
            .ok_or_else(|| unknown_project(project_id))
    }

    /// Every folder a project keeps files in, for all projects. Sources come
    /// first, so a workspace that is the source folder reads as the source.
    fn project_places(&self) -> Vec<Place> {
        let mut places = Vec::new();
        for project in self.projects.iter() {
            let owner = DiskProject {
                id: project.id.clone(),
                name: project.name.clone(),
            };
            places.extend(project.sources.iter().map(|source| Place {
                project: owner.clone(),
                id: format!("source:{}", source.id),
                kind: DiskKind::Source,
                name: source.name.clone(),
                path: source.path.clone(),
                is_git: source.is_git,
                drive_away: self.workspaces.storage_away(&source.path),
                may_be_absent: false,
            }));
            places.extend(
                self.workspaces
                    .list(Some(&project.id))
                    .into_iter()
                    .map(|workspace| Place {
                        project: owner.clone(),
                        id: format!("workspace:{}", workspace.id),
                        kind: DiskKind::Workspace,
                        name: workspace.name.clone(),
                        path: workspace.root.clone(),
                        is_git: false,
                        drive_away: self.workspaces.storage_away(&workspace.root),
                        may_be_absent: workspace.archived_at.is_some(),
                    }),
            );
            places.push(Place {
                project: owner,
                id: "scratch".into(),
                kind: DiskKind::Scratch,
                name: "Agent files".into(),
                path: super::projects::scratch_dir_for_project(&self.state_root, project),
                is_git: false,
                drive_away: false,
                may_be_absent: true,
            });
        }
        places
    }
}

pub(in crate::app) fn unknown_project(project_id: &str) -> ApiError {
    ApiError::not_found(format!("unknown project: {project_id}"))
}

pub(in crate::app) fn off_lock(
    read: impl FnOnce() -> Result<Value, ApiError> + Send + 'static,
) -> VerbReply {
    VerbReply::deferred(DeferredWork::External(Box::new(move || {
        read().map_err(|error| error.message().to_owned())
    })))
}
