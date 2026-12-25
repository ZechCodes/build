//! An agent passes an alert it holds up towards the user. It stays the same
//! alert: only who holds it changes, and who passed it up is added to it.

use super::super::{Store, StoreError};
use super::{load, may_have_back, notices, save, venue, AlertRefusal, AlertRow, ResolvedAlert};
use crate::alert::{checked_surface_note, AlertHandover, AlertSurfacer, AlertSurfacing};
use crate::alert::{AlertSource, AttentionLevel};
use rusqlite::{Connection, Transaction};

impl Store {
    /// Pass an open alert up from the agent holding it. The settle before the
    /// commit chooses who has it next, from the levels and owners as they then
    /// are. Asked twice, or once the alert has ended, it changes nothing.
    pub(crate) fn surface_alert(
        &self,
        alert_id: &str,
        agent_id: &str,
        note: Option<&str>,
        now: &str,
    ) -> Result<ResolvedAlert, StoreError> {
        let applied = self.in_transaction(|tx| pass_up(tx, alert_id, agent_id, note, now))?;
        let alert = self.load_alert(alert_id)?.ok_or(AlertRefusal::Unknown)?;
        Ok(ResolvedAlert { alert, applied })
    }
}

fn pass_up(
    tx: &Transaction<'_>,
    alert_id: &str,
    agent_id: &str,
    note: Option<&str>,
    now: &str,
) -> Result<bool, StoreError> {
    let mut row = load(tx, alert_id)?.ok_or(AlertRefusal::Unknown)?;
    if !row.is_open() {
        may_have_back(&row.alert, Some(agent_id))?;
        return Ok(false);
    }
    if row.alert.was_passed_up_by(agent_id) {
        return Ok(false);
    }
    if !row.alert.is_held_by(agent_id) {
        return Err(AlertRefusal::NotYoursToSurface.into());
    }
    if row.alert.detached.is_some() {
        return Err(AlertRefusal::SourceGone.into());
    }
    row.alert.surfaced.push(AlertSurfacer {
        agent_id: agent_id.into(),
        name: venue::agent_name(tx, agent_id)?,
        note: checked_surface_note(note).map_err(AlertRefusal::Invalid)?,
        at: now.into(),
    });
    row.context.passed_up = true;
    notices::forget_handed(tx, alert_id, agent_id)?;
    save(tx, &mut row)?;
    Ok(true)
}

/// Who has an alert next after the last agent that passed it up, or `None` when
/// none did. An agent that is gone counts as muted, so its owner is asked
/// before the user.
pub(super) fn handover(
    conn: &Connection,
    row: &AlertRow,
    project: &venue::Project<'_>,
) -> Result<Option<AlertHandover>, StoreError> {
    let Some(last) = row.alert.surfaced.last() else {
        return Ok(None);
    };
    let mut above = Vec::new();
    for owner in project.owners(&last.agent_id)? {
        if venue::available(conn, &owner)? {
            above.push(owner);
        }
    }
    let surfacing = AlertSurfacing {
        level: venue::agent_level(conn, &last.agent_id)?.unwrap_or(AttentionLevel::Muted),
        above,
        passed: passed(row),
    };
    Ok(Some(surfacing.next()))
}

/// The agents it must not go back to.
fn passed(row: &AlertRow) -> Vec<String> {
    let source = match &row.alert.source {
        AlertSource::Agent { agent_id, .. } => Some(agent_id.as_str()),
        AlertSource::Task { .. } => None,
    };
    let came_from = row.alert.raised_by.agent_id().into_iter().chain(source);
    let passed_by = row.alert.surfaced.iter().map(|by| by.agent_id.as_str());
    came_from.chain(passed_by).map(str::to_owned).collect()
}
