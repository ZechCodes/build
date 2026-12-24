//! One bounded page of alerts at a time, newest first.

use super::super::{ReadTransaction, StoreError};
use super::{current_revision, read_row, state_name, AlertRow, COLUMNS};
use crate::alert::{Alert, AlertState};
use rusqlite::params;

/// Which alerts a list names. The filters combine.
#[derive(Debug, Clone, Default)]
pub(crate) struct AlertFilter {
    pub project_id: Option<String>,
    /// Raised in this agent's thread, or counted there.
    pub agent_id: Option<String>,
    pub task_id: Option<String>,
    /// Only the alerts one agent has to do with.
    pub party: Option<AlertParty>,
    pub states: Vec<AlertState>,
}

/// The agent whose alerts are asked for: those it holds, and with `raised`
/// those it raised too.
#[derive(Debug, Clone)]
pub(crate) struct AlertParty {
    pub agent_id: String,
    pub raised: bool,
}

/// How much one page may hold; it stops short of `rows` to stay in `bytes`.
#[derive(Debug, Clone, Copy)]
pub(crate) struct AlertPageBounds {
    pub rows: usize,
    pub bytes: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AlertPage {
    pub alerts: Vec<Alert>,
    pub next_cursor: Option<String>,
    /// As it was when the first page was read.
    pub revision: u64,
}

/// The last alert of the page before, and the revision its list began at.
struct Cursor {
    revision: u64,
    created_at: String,
    id: String,
}

impl Cursor {
    fn parse(cursor: &str) -> Option<Self> {
        let (revision, last) = cursor.split_once('|')?;
        let (created_at, id) = last.split_once('|')?;
        Some(Self {
            revision: revision.parse().ok()?,
            created_at: created_at.into(),
            id: id.into(),
        })
    }

    fn after(alert: &Alert, revision: u64) -> String {
        format!("{revision}|{}|{}", alert.created_at, alert.id)
    }
}

impl ReadTransaction<'_> {
    /// `None` when the cursor is not one this list gave out.
    pub(crate) fn alert_page(
        &self,
        filter: &AlertFilter,
        cursor: Option<&str>,
        bounds: AlertPageBounds,
    ) -> Result<Option<AlertPage>, StoreError> {
        let cursor = match cursor.map(Cursor::parse) {
            Some(None) => return Ok(None),
            Some(cursor) => cursor,
            None => None,
        };
        let revision = match &cursor {
            Some(cursor) => cursor.revision,
            None => current_revision(self.connection())?,
        };
        // Each state is read along its own index, so history costs nothing
        // when only open alerts are asked for.
        let mut found = Vec::new();
        for state in &filter.states {
            found.extend(self.alerts_in(*state, filter, cursor.as_ref(), bounds.rows + 1)?);
        }
        found.sort_by(|a, b| (&b.created_at, &b.id).cmp(&(&a.created_at, &a.id)));
        let kept = fitting(&found, bounds);
        let next_cursor = (kept < found.len()).then(|| Cursor::after(&found[kept - 1], revision));
        found.truncate(kept);
        Ok(Some(AlertPage {
            alerts: found,
            next_cursor,
            revision,
        }))
    }

    fn alerts_in(
        &self,
        state: AlertState,
        filter: &AlertFilter,
        cursor: Option<&Cursor>,
        limit: usize,
    ) -> Result<Vec<Alert>, StoreError> {
        let party = filter.party.as_ref();
        let rows = self
            .connection()
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM alerts WHERE state=?1
                 AND (?2 IS NULL OR project_id=?2)
                 AND (?3 IS NULL OR source_id=?3 OR place_agent=?3)
                 AND (?4 IS NULL OR source_id=?4)
                 AND (?5 IS NULL OR (created_at,id)<(?5,?6))
                 AND (?8 IS NULL OR holder_agent=?8
                      OR (?9 AND json_extract(record,'$.raised_by.agent_id')=?8))
                 ORDER BY created_at DESC, id DESC LIMIT ?7"
            ))?
            .query_map(
                params![
                    state_name(state),
                    filter.project_id,
                    filter.agent_id,
                    filter.task_id,
                    cursor.map(|cursor| &cursor.created_at),
                    cursor.map(|cursor| &cursor.id),
                    limit as i64,
                    party.map(|party| &party.agent_id),
                    party.is_some_and(|party| party.raised),
                ],
                AlertRow::decode,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|row| Ok(read_row(row)?.alert))
            .collect()
    }

    /// The alerts changed after `revision`, oldest change first.
    pub(crate) fn alerts_changed_since(
        &self,
        revision: u64,
        limit: usize,
    ) -> Result<Vec<Alert>, StoreError> {
        let rows = self
            .connection()
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM alerts WHERE revision>?1 ORDER BY revision LIMIT ?2"
            ))?
            .query_map(params![revision as i64, limit as i64], AlertRow::decode)?
            .collect::<Result<Vec<_>, _>>()?;
        rows.into_iter()
            .map(|row| Ok(read_row(row)?.alert))
            .collect()
    }
}

/// How many of these fit one page. The first always does, or a list could
/// never get past it.
fn fitting(alerts: &[Alert], bounds: AlertPageBounds) -> usize {
    let mut bytes = 0;
    let fits = alerts.iter().take(bounds.rows).take_while(|alert| {
        bytes += serde_json::to_string(alert).map_or(0, |json| json.len());
        bytes <= bounds.bytes
    });
    fits.count().max(1).min(alerts.len())
}
