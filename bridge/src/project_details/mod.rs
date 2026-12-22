//! What one project has been doing and what it occupies: commits by day and
//! measured disk usage (`project.activity`, `project.activity_commits`,
//! `project.disk`, `project.measure_disk`).
//!
//! Nothing here reads the app state. Callers capture the inputs under the app
//! mutex, and every repository or directory is opened with it released.

pub mod activity;
pub mod disk;
pub mod wire;

use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

/// What the bridge remembers between reads. Both parts lock themselves.
#[derive(Default)]
pub struct ProjectDetails {
    pub activity: activity::ActivityService,
    pub disk: Arc<disk::DiskService>,
}

/// Unix seconds as RFC 3339 UTC. `None` past the years the format can write.
fn rfc3339(seconds: i64) -> Option<String> {
    OffsetDateTime::from_unix_timestamp(seconds)
        .ok()?
        .format(&Rfc3339)
        .ok()
}
