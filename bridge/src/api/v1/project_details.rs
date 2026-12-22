//! What a project's history and folders hold: `project.activity`,
//! `project.activity_commits`, `project.disk` and `project.measure_disk`.

use super::{answer, Answer, Handler};
use crate::api::ApiError;
use crate::app::AppState;
use crate::project_details::wire::{
    Activity, ActivityCommits, ActivityCommitsParams, ActivityParams, DiskParams, MeasureDisk,
    ProjectDisk,
};
use crate::{v1_method, v1_methods};

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("project.activity", activity, ActivityParams, Activity),
        v1_method!(
            "project.activity_commits",
            activity_commits,
            ActivityCommitsParams,
            ActivityCommits
        ),
        v1_method!("project.disk", disk, DiskParams, ProjectDisk),
        v1_method!(
            "project.measure_disk",
            measure_disk,
            DiskParams,
            MeasureDisk
        ),
    ]
}

fn activity(app: &mut AppState, params: ActivityParams) -> Result<Answer<Activity>, ApiError> {
    answer(Ok(app.defer_project_activity(params)?))
}

fn activity_commits(
    app: &mut AppState,
    params: ActivityCommitsParams,
) -> Result<Answer<ActivityCommits>, ApiError> {
    answer(Ok(app.defer_project_activity_commits(params)?))
}

fn disk(app: &mut AppState, params: DiskParams) -> Result<Answer<ProjectDisk>, ApiError> {
    answer(Ok(app.project_disk(&params.project_id)?))
}

fn measure_disk(app: &mut AppState, params: DiskParams) -> Result<Answer<MeasureDisk>, ApiError> {
    answer(Ok(app.measure_project_disk(&params.project_id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_fixture_round_trips() {
        for (method, _) in methods() {
            crate::api::v1::testing::fixture_round_trips(methods(), method);
        }
    }
}
