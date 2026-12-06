//! Refused metadata reads retain only bounded scope hints, never request data.
use crate::api::v1::secrets::SecretScope;
use crate::secrets::{Result, MAX_RETAINED_BLOBS};
use rusqlite::Connection;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

type Wake = Arc<dyn Fn() + Send + Sync>;
#[derive(Default)]
pub(crate) struct SecretReadRetries {
    pending: Mutex<BTreeSet<Option<String>>>,
    wake: Mutex<Option<Wake>>,
}
impl SecretReadRetries {
    pub(crate) fn set_wake(&self, wake: Wake) {
        *self.wake.lock().unwrap() = Some(wake);
    }
    pub(super) fn record(&self, connection: &Connection, scope: &SecretScope) -> Result<()> {
        let key = if scope.environment_id.is_some() {
            None
        } else {
            let known: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM device_project_ids WHERE project_id=?1)",
                [&scope.project_id],
                |row| row.get(0),
            )?;
            known.then(|| scope.project_id.clone())
        };
        {
            let mut pending = self.pending.lock().unwrap();
            if !pending.contains(&None) && !pending.contains(&key) {
                if key.is_none() || pending.len() >= MAX_RETAINED_BLOBS {
                    pending.clear();
                    pending.insert(None);
                } else {
                    pending.insert(key);
                }
            }
        }
        // Wake even for an old snapshot that observes dirty after clear/drain.
        let wake = self.wake.lock().unwrap().clone();
        if let Some(wake) = wake {
            wake();
        }
        Ok(())
    }
    pub(crate) fn is_empty(&self) -> bool {
        self.pending.lock().unwrap().is_empty()
    }

    #[cfg(test)]
    pub(crate) fn pending_count(&self) -> usize {
        self.pending.lock().unwrap().len()
    }
    pub(crate) fn take(&self) -> BTreeSet<Option<String>> {
        std::mem::take(&mut *self.pending.lock().unwrap())
    }
}
