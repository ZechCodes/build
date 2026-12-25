//! Reads whose answer no later commit can outdate: this machine's readings,
//! what is installed on it, what `gh` lists, and what a project's folders hold.
//! Preparation copies what each needs from the published state; `run` opens
//! files and may block.

use super::scopes::ScopeReadContext;
use super::ObservationService;
use crate::api::v1::device_metrics::MetricsHistoryParams;
use crate::api::v1::parse_params;
use crate::api::v1::rift_install::{self, RiftInstallAnswer};
use crate::api::v1::transcription::{self, TranscriptionJobParams};
use crate::api::ApiError;
use crate::app::project_details::to_value;
use crate::app::{device_metrics, project_details, project_library};
use crate::device_metrics::history::HistoryRange;
use crate::device_metrics::{DeviceMetricsService, StorageRoot};
use crate::github::GithubCli;
use crate::isolation::probe::validate_paths;
use crate::project_details::activity::Source;
use crate::project_details::wire::{ActivityCommitsParams, ActivityParams, DiskParams};
use crate::project_details::ProjectDetails;
use crate::project_library::wire::{AssetParams, LibraryParams, PageParams};
use crate::project_library::ProjectLibrary;
use crate::rift_install::RiftInstallService;
use crate::transcription::TranscriptionService;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;

pub(super) enum UnfencedJob {
    Github(GithubCli),
    Metrics(Arc<DeviceMetricsService>, Vec<StorageRoot>),
    MetricsHistory(Arc<DeviceMetricsService>, HistoryRange),
    Activity(Arc<ProjectDetails>, Vec<Source>, ActivityParams),
    ActivityCommits(Arc<ProjectDetails>, Vec<Source>, ActivityCommitsParams),
    Disk(Arc<ProjectDetails>, String),
    Library(Arc<ProjectLibrary>, String),
    Page(Arc<ProjectLibrary>, PageParams),
    Asset(Arc<ProjectLibrary>, AssetParams),
    TranscriptionSettings(Arc<TranscriptionService>),
    TranscriptionStatus(Arc<TranscriptionService>, TranscriptionJobParams),
    TranscriptionEngine(Arc<TranscriptionService>),
    /// Beside the project's folder and its checkouts' root, when there is one.
    RiftInstall(Arc<RiftInstallService>, Option<(PathBuf, PathBuf)>),
}

impl UnfencedJob {
    /// `None` when `method` is another family's.
    pub(super) fn prepare(
        service: &ObservationService,
        scopes: &ScopeReadContext,
        method: &str,
        params: &Value,
    ) -> Result<Option<Self>, ApiError> {
        let metrics = || service.device_metrics.clone();
        let details = || service.project_details.clone();
        let library = || service.project_library.clone();
        let transcriber = || transcription::offered(service.transcription.clone());
        Ok(Some(match method {
            "github.repos" => Self::Github(service.github.clone()),
            "device.metrics" => Self::Metrics(metrics(), scopes.storage_roots()),
            "device.metrics_history" => {
                let params: MetricsHistoryParams = parse_params(params)?;
                Self::MetricsHistory(metrics(), params.range)
            }
            "project.activity" => {
                let params: ActivityParams = parse_params(params)?;
                let sources = scopes.activity_sources(&params.project_id)?;
                Self::Activity(details(), sources, params)
            }
            "project.activity_commits" => {
                let params: ActivityCommitsParams = parse_params(params)?;
                let sources = scopes.activity_sources(&params.project_id)?;
                Self::ActivityCommits(details(), sources, params)
            }
            "project.disk" => {
                let params: DiskParams = parse_params(params)?;
                scopes.require_project(&params.project_id)?;
                Self::Disk(details(), params.project_id)
            }
            "project.library" => {
                let params: LibraryParams = parse_params(params)?;
                scopes.require_project(&params.project_id)?;
                Self::Library(library(), params.project_id)
            }
            "project.page" => {
                let params: PageParams = parse_params(params)?;
                scopes.require_project(&params.project_id)?;
                Self::Page(library(), params)
            }
            "project.asset_read" => {
                let params: AssetParams = parse_params(params)?;
                scopes.require_project(&params.project_id)?;
                Self::Asset(library(), params)
            }
            "transcription.settings" => Self::TranscriptionSettings(transcriber()?),
            "transcription.status" => {
                Self::TranscriptionStatus(transcriber()?, parse_params(params)?)
            }
            "transcription.engine_status" => Self::TranscriptionEngine(transcriber()?),
            "bridge.rift_install_status" => {
                let installer = rift_install::offered(service.rift_install.clone())?;
                Self::RiftInstall(installer, scopes.rift_layout())
            }
            _ => return Ok(None),
        }))
    }

    pub(super) fn run(self) -> Result<Value, ApiError> {
        match self {
            Self::Github(github) => github
                .list_repos()
                .map(|repos| json!({ "repos": repos }))
                .map_err(ApiError::classify),
            Self::Metrics(metrics, roots) => {
                device_metrics::answer(&metrics, &roots).map_err(ApiError::classify)
            }
            Self::MetricsHistory(metrics, range) => {
                device_metrics::history_answer(&metrics, range).map_err(ApiError::classify)
            }
            Self::Activity(details, sources, params) => {
                project_details::activity_answer(&details, &sources, &params)
            }
            Self::ActivityCommits(details, sources, params) => {
                project_details::activity_commits_answer(&details, &sources, &params)
            }
            Self::Disk(details, project_id) => project_details::disk_answer(&details, &project_id),
            Self::Library(library, project_id) => {
                project_library::library_answer(&library, &project_id)
            }
            Self::Page(library, params) => project_library::page_answer(&library, &params),
            Self::Asset(library, params) => project_library::asset_answer(&library, &params),
            Self::TranscriptionSettings(service) => to_value(service.settings()),
            Self::TranscriptionStatus(service, params) => {
                to_value(transcription::job_status(&service, params)?)
            }
            Self::TranscriptionEngine(service) => to_value(service.engine().status()),
            Self::RiftInstall(service, layout) => to_value(RiftInstallAnswer {
                status: service.status(),
                project_reason: layout
                    .and_then(|(project, root)| validate_paths(&project, &root).err()),
            }),
        }
    }
}
