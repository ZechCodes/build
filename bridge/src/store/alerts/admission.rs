//! In-memory ownership for the archive and deletion guards. The alert's
//! context carries the stable project key even after config removal.
use super::{AlertRefusal, Store, StoreError};
use crate::store::timing::{measure, TransactionTimings};
use rusqlite::{Connection, Transaction};
use std::collections::HashMap;
use std::sync::RwLock;

// Only the writer connection needs this set. Settlement can fill in a
// thread's project after insertion, or forget an alert without a new
// revision. Read each touched ID's final value once, after settlement.
const TRACK_CHANGES: &str = "
CREATE TEMP TABLE alert_project_touches(id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TEMP TRIGGER alert_added AFTER INSERT ON main.alerts BEGIN
    INSERT INTO alert_project_touches VALUES(new.id) ON CONFLICT DO NOTHING;
END;
CREATE TEMP TRIGGER alert_changed AFTER UPDATE OF context ON main.alerts
WHEN old.context IS NOT new.context BEGIN
    INSERT INTO alert_project_touches VALUES(new.id) ON CONFLICT DO NOTHING;
END;
CREATE TEMP TRIGGER alert_removed AFTER DELETE ON main.alerts BEGIN
    INSERT INTO alert_project_touches VALUES(old.id) ON CONFLICT DO NOTHING;
END;";

#[derive(serde::Deserialize)]
struct Owner {
    project_path: String,
}

// A malformed context is an explicit refusal. Only a missing row is absent.
fn owner(context: &str) -> Option<String> {
    serde_json::from_str::<Owner>(context)
        .ok()
        .map(|o| o.project_path)
}

#[derive(Default)]
pub(in crate::store) struct AlertProjects(RwLock<HashMap<String, Option<String>>>);

impl AlertProjects {
    pub(in crate::store) fn initialize(&self, conn: &Connection) -> Result<(), StoreError> {
        conn.execute_batch(TRACK_CHANGES)?;
        let mut query = conn.prepare("SELECT id, context FROM alerts")?;
        let mut rows = query.query([])?;
        let mut projects = self.0.write().expect("new alert index");
        while let Some(row) = rows.next()? {
            projects.insert(row.get(0)?, owner(&row.get::<_, String>(1)?));
        }
        Ok(())
    }

    pub(in crate::store) fn commit(
        &self,
        tx: Transaction<'_>,
        timings: &mut TransactionTimings,
    ) -> Result<(), StoreError> {
        let changes = measure(&mut timings.statement_work, || {
            let mut changes = Vec::new();
            let mut query = tx.prepare_cached(
                "SELECT t.id, a.context FROM temp.alert_project_touches t
                 LEFT JOIN alerts a ON a.id=t.id",
            )?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? {
                let context: Option<String> = row.get(1)?;
                changes.push((row.get::<_, String>(0)?, context.as_deref().map(owner)));
            }
            drop(rows);
            drop(query);
            if !changes.is_empty() {
                tx.prepare_cached("DELETE FROM temp.alert_project_touches")?
                    .execute([])?;
            }
            Ok::<_, StoreError>(changes)
        })?;
        if changes.is_empty() {
            return Ok(measure(&mut timings.commit, || tx.commit())?);
        }
        // Readers never wait for SQLite. An admission concurrent with this
        // commit must refuse rather than use a stale owner. Rollback leaves
        // both the prior index and the empty touch set intact.
        let mut projects =
            measure(&mut timings.alert_index_wait, || self.0.write()).map_err(|_| unavailable())?;
        measure(&mut timings.commit, || tx.commit())?;
        for (id, key) in changes {
            match key {
                Some(key) => {
                    projects.insert(id, key);
                }
                None => {
                    projects.remove(&id);
                }
            }
        }
        Ok(())
    }
}

fn unavailable() -> StoreError {
    AlertRefusal::Invalid("Cannot determine this alert's project. Try again.".into()).into()
}

impl Store {
    pub(crate) fn alert_project_key(&self, id: &str) -> Result<Option<String>, StoreError> {
        let projects = self
            .writer
            .alerts
            .projects
            .0
            .try_read()
            .map_err(|_| unavailable())?;
        projects
            .get(id)
            .map(|key| key.clone().ok_or_else(unavailable))
            .transpose()
    }
}
