//! The typed requests and replies of the project details methods, and the
//! handlers `api/v1` registers.

use crate::api::v1::{answer, Answer, Handler};
use crate::api::ApiError;
use crate::app::AppState;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

/// Commit counts between two instants, `from` included and `to` not.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ActivityParams {
    pub project_id: String,
    /// RFC 3339.
    pub from: String,
    /// RFC 3339, at most 400 days after `from`.
    pub to: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Activity {
    /// The device's clock when it answered.
    pub now: String,
    pub from: String,
    pub to: String,
    /// Changes whenever a source or any of its local branch tips does.
    pub revision: String,
    pub bucket_minutes: u32,
    /// Only the buckets holding a commit, oldest first.
    pub buckets: Vec<ActivityBucket>,
    /// Distinct commits in the range. Less than the sum over `sources` when
    /// two sources share history.
    pub total: u64,
    /// A Git source could not be read in full, so commits may be missing.
    pub partial: bool,
    pub sources: Vec<ActivitySource>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ActivityBucket {
    pub at: String,
    pub commits: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ActivitySource {
    pub id: String,
    pub name: String,
    /// What `git.show` needs back as `source_path`.
    pub path: String,
    pub status: ActivityStatus,
    pub branches: u64,
    pub commits: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityStatus {
    Ok,
    /// Some history could not be read or took too long.
    Partial,
    /// Not a Git folder.
    NotTracked,
    Unavailable,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ActivityCommitsParams {
    pub project_id: String,
    pub from: String,
    pub to: String,
    /// Clamped to 1..=200; 50 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    /// `next_cursor` of the page before. Refused with `conflict` once the
    /// history or the range is no longer the one it was issued for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ActivityCommits {
    pub revision: String,
    /// Newest author time first.
    pub commits: Vec<ActivityCommit>,
    pub next_cursor: Option<String>,
    pub partial: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ActivityCommit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub authored_at: String,
    pub source_id: String,
    pub source_path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DiskParams {
    pub project_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ProjectDisk {
    pub now: String,
    pub state: DiskState,
    /// The last walk since the bridge started, `null` before one.
    pub measurement: Option<DiskMeasurement>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiskState {
    Idle,
    /// Waiting for another project's walk.
    Queued,
    Measuring,
}

/// Allocated bytes, each file counted once. They may include blocks shared
/// with other files on a copy-on-write filesystem.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct DiskMeasurement {
    pub measured_at: String,
    /// Something is missing from the total, or an older size stands in it.
    pub partial: bool,
    /// Workspaces may exist on a drive that is not connected, unlisted.
    pub drive_unavailable: bool,
    /// The sum over `items`. `shared` is never part of it.
    pub total_bytes: u64,
    pub items: Vec<DiskItem>,
    pub shared: Vec<SharedDiskItem>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct DiskItem {
    /// Stable across measurements.
    pub id: String,
    pub kind: DiskKind,
    pub name: String,
    pub status: DiskStatus,
    /// `null` when it has never been measured.
    pub bytes: Option<u64>,
    /// When `bytes` was measured, older than the measurement if it was kept.
    pub measured_at: Option<String>,
    /// Folders and files in it that could not be read.
    pub unreadable: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SharedDiskItem {
    #[serde(flatten)]
    pub item: DiskItem,
    /// Every project using it, this one included.
    pub projects: Vec<DiskProject>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct DiskProject {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiskKind {
    Source,
    Workspace,
    /// Git history kept outside the source folder.
    GitData,
    /// Build's private copies of commits under review.
    Reviews,
    /// Files made by agents working outside any workspace.
    Scratch,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiskStatus {
    Ok,
    /// Measured, without the parts that could not be read.
    Partial,
    /// The walk stopped early. Any size is the last finished one.
    Unfinished,
    Unavailable,
    DriveUnavailable,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MeasureDisk {
    pub state: DiskState,
}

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
    use serde_json::Value;

    #[test]
    fn every_example_round_trips() {
        let examples = [
            include_str!("examples/project.activity.json"),
            include_str!("examples/project.activity_commits.json"),
            include_str!("examples/project.disk.json"),
            include_str!("examples/project.measure_disk.json"),
        ];
        assert_eq!(examples.len(), methods().len());
        for (example, (method, handler)) in examples.iter().zip(methods()) {
            let example: Value = serde_json::from_str(example).unwrap();
            assert_eq!(example["method"], *method);
            handler.parse_params(&example["params"]).unwrap();
            assert_eq!(
                handler.round_trip_result(&example["result"]).unwrap(),
                example["result"],
                "{method}"
            );
        }
    }
}
