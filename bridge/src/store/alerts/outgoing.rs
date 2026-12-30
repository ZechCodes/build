//! What a commit leaves for the alert service to send on: changed alerts for
//! the apps, and new ones for the phone.

use super::super::{Store, StoreError};
use super::{current_revision, read_row, AlertPush, AlertRow, COLUMNS};
use crate::alert::Alert;
use rusqlite::params;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Notify;

/// What the writer keeps between commits to settle alerts and say they changed.
pub(in crate::store) struct CommitSignals {
    /// Whether owners are given the alerts a level keeps from the user.
    rerouting: AtomicBool,
    pub(in crate::store) projects: super::admission::AlertProjects,
    changed: Arc<Notify>,
    /// The alert revision the last commit left, so one that changed no alert
    /// wakes nobody.
    revision: AtomicU64,
}

impl Default for CommitSignals {
    fn default() -> Self {
        Self {
            rerouting: crate::api::v1::alerts::ALERTS_ENABLED.into(),
            changed: Arc::default(),
            projects: Default::default(),
            revision: AtomicU64::default(),
        }
    }
}

impl CommitSignals {
    pub(in crate::store) fn rerouting(&self) -> bool {
        self.rerouting.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(in crate::store) fn reroute(&self, rerouting: bool) {
        self.rerouting.store(rerouting, Ordering::SeqCst);
    }

    pub(in crate::store) fn committed(&self, revision: u64) {
        if self.revision.swap(revision, Ordering::SeqCst) != revision {
            self.changed.notify_one();
        }
    }
}

/// An alert the phone has not heard of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UnsentAlert {
    pub alert: Alert,
    pub push: AlertPush,
}

impl Store {
    /// Signalled by every commit that changed an alert.
    pub(crate) fn alert_wakeup(&self) -> Arc<Notify> {
        self.writer.alerts.changed.clone()
    }

    pub(crate) fn alert_revision(&self) -> Result<u64, StoreError> {
        self.with_read(|read| current_revision(read.connection()))?
    }

    /// The open alerts the phone is due, at most a page of them.
    pub(crate) fn alerts_unsent(&self) -> Result<Vec<UnsentAlert>, StoreError> {
        self.with_read(|read| {
            let connection = read.connection();
            let rows = connection
                .prepare_cached(&format!(
                    "SELECT {COLUMNS} FROM alerts WHERE push IS NOT NULL ORDER BY revision LIMIT 128"
                ))?
                .query_map([], AlertRow::decode)?
                .collect::<Result<Vec<_>, _>>()?;
            let mut unsent = Vec::with_capacity(rows.len());
            for row in rows {
                let row = read_row(row)?;
                unsent.extend(row.push.map(|push| UnsentAlert {
                    alert: row.alert,
                    push,
                }));
            }
            Ok(unsent)
        })?
    }

    /// Claim these before sending them, so a crash loses a sound at worst and
    /// never repeats one. Returns the ones still due: an alert that ended
    /// since it was read has nothing to say.
    pub(crate) fn claim_alert_pushes(
        &self,
        unsent: Vec<UnsentAlert>,
    ) -> Result<Vec<UnsentAlert>, StoreError> {
        self.in_transaction(|tx| {
            let mut claimed = Vec::with_capacity(unsent.len());
            for due in unsent {
                let took = tx
                    .prepare_cached("UPDATE alerts SET push=NULL WHERE id=?1 AND push=?2")?
                    .execute(params![due.alert.id, due.push.as_str()])?;
                if took != 0 {
                    claimed.push(due);
                }
            }
            Ok(claimed)
        })
    }
}
