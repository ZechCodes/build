//! The scopes a creation's sections hold (#157 S8).
//!
//! A section whose saved project key names a live project holds that project
//! exclusively, so requests on other projects run beside it and a request on
//! the same project queues behind it. Exclusive Device stays the fallback for
//! a key that names no live project (project and environment creation before
//! publication, or a parked project), and for the sections that publish
//! projects and sources, which keep their Device locks.
//!
//! A project being deleted stays in `projects` until its fence clears, so it
//! still gets the Project claim. That is safe: deletion takes exclusive
//! Device, which waits for the claim, and every section re-checks the
//! deletion and archive fences under its guard.
//!
//! Each section reserves on its own. A reservation never spans the Git work
//! between sections.

use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
use crate::app::{AppGuard, AppMutex, AppState};
use crate::timing::LoggedAppLock;
use serde_json::Value;

/// Lock for one section of the creation whose saved evidence is `evidence`.
pub(super) fn lock<'a>(
    state: &'a AppMutex,
    callsite: &'static str,
    evidence: &Value,
) -> AppGuard<'a> {
    lock_for_key(state, callsite, evidence["project_key"].as_str())
}

pub(super) fn lock_for_key<'a>(
    state: &'a AppMutex,
    callsite: &'static str,
    project_key: Option<&str>,
) -> AppGuard<'a> {
    LoggedAppLock::lock_planned(state, callsite, |app| {
        project_key.and_then(|key| project_claims(app, key))
    })
}

fn project_claims(app: &AppState, key: &str) -> Option<ScopeSet> {
    let project = app.project_by_key(key)?;
    Some(
        ScopeSet::builder()
            .exclusive(&OwnerChain::project(&project.id), ScopeLevel::Project)
            .build(),
    )
}
