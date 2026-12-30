//! Authoritative registry rows converge under the same dirty-generation fence.
use super::{Entity, SyncError};
use crate::store::{Store, StoreWriter};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;
use std::collections::BTreeMap;

const FAMILIES: [&str; 5] = [
    "project",
    "project_source",
    "workspace",
    "workspace_directory",
    "badge",
];
impl Store {
    /// Read the monotonic counter, which survives reconciliation clearing a
    /// dirty marker. A caller holding another resource must not wait on the writer.
    pub(crate) fn device_dirty_generation(&self) -> Result<i64, SyncError> {
        let mut source = self
            .read_pool()
            .try_acquire()
            .ok_or_else(|| SyncError::Unavailable("registry reader is busy".into()))?;
        Ok(source.read(|read| {
            read.connection().query_row(
                "SELECT CAST(value AS INTEGER) FROM meta WHERE key='device_dirty_generation'",
                [],
                |row| row.get(0),
            )
        })??)
    }
}

impl StoreWriter {
    pub fn device_registry_generation(&self) -> Result<Option<i64>, SyncError> {
        self.with_read(|snapshot| {
            Ok(snapshot
                .query_row(
                    "SELECT generation FROM sync_dirty WHERE kind='registry' AND key='lifecycle'",
                    [],
                    |row| row.get(0),
                )
                .optional()?)
        })?
    }
    pub fn device_registry_markers(&self) -> Result<Vec<(String, String, i64)>, SyncError> {
        self.with_read(|snapshot| {
            Ok(snapshot.prepare("SELECT kind,key,generation FROM sync_dirty WHERE kind IN ('registry','project','project_source','workspace','workspace_directory') ORDER BY kind,key")?
                .query_map([],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?.collect::<Result<Vec<_>,_>>()?)
        })?
    }
    pub fn reconcile_device_registry(
        &self,
        generation: i64,
        rows: &BTreeMap<Entity, Value>,
        projects: &BTreeMap<String, String>,
        markers: &[(String, String, i64)],
    ) -> Result<(), SyncError> {
        self.sync_transaction(|tx, batch| {
            let held: Option<i64> = tx
                .query_row(
                    "SELECT generation FROM sync_dirty WHERE kind='registry' AND key='lifecycle'",
                    [],
                    |row| row.get(0),
                )
                .optional()?;
            if held != Some(generation) {
                return Err(super::invalid("stale device registry generation"));
            }
            for family in FAMILIES {
                let previous = tx
                    .prepare("SELECT key FROM sync_projection WHERE kind=?1 AND deleted=0")?
                    .query_map([family], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                for key in previous {
                    let entity = Entity::new(family, &key);
                    if !rows.contains_key(&entity) {
                        super::stage_device(tx, batch, entity, None)?;
                    }
                }
            }
            for (entity, row) in rows {
                super::stage_device(tx, batch, entity.clone(), Some(row.clone()))?;
            }
            reconcile_project_ids(tx, projects)?;
            reconcile_workspace_roots(tx, rows)?;
            for (kind, key, expected) in markers {
                tx.execute(
                    "DELETE FROM sync_dirty WHERE kind=?1 AND key=?2 AND generation=?3",
                    params![kind, key, expected],
                )?;
            }
            Ok(())
        })?;
        Ok(())
    }
}
fn reconcile_project_ids(
    tx: &rusqlite::Transaction<'_>,
    projects: &BTreeMap<String, String>,
) -> Result<(), crate::store::StoreError> {
    let previous = tx
        .prepare("SELECT path,project_id FROM device_project_ids ORDER BY path")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    for (path, id) in projects {
        if previous.get(path) != Some(id) {
            tx.execute("INSERT INTO device_project_ids VALUES(?1,?2) ON CONFLICT(path) DO UPDATE SET project_id=?2",params![path,id])?;
            super::touch_device_project(tx, path)?;
        }
    }
    for path in previous.keys().filter(|path| !projects.contains_key(*path)) {
        tx.execute("DELETE FROM device_project_ids WHERE path=?1", [path])?;
        super::touch_device_project(tx, path)?;
    }
    Ok(())
}

fn reconcile_workspace_roots(
    tx: &rusqlite::Transaction<'_>,
    rows: &BTreeMap<Entity, Value>,
) -> Result<(), crate::store::StoreError> {
    let roots = rows
        .iter()
        .filter(|(entity, _)| entity.kind == "workspace")
        .filter_map(|(entity, row)| {
            row["root"]
                .as_str()
                .map(|root| (root.to_owned(), entity.key.clone()))
        })
        .collect::<BTreeMap<_, _>>();
    let previous = tx
        .prepare("SELECT root,workspace_id FROM device_workspace_roots")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<BTreeMap<_, _>, _>>()?;
    for (root, id) in &roots {
        if previous.get(root) != Some(id) {
            tx.execute("INSERT INTO device_workspace_roots VALUES(?1,?2) ON CONFLICT(root) DO UPDATE SET workspace_id=?2",params![root,id])?;
            touch_root(tx, root)?;
        }
    }
    for root in previous.keys().filter(|root| !roots.contains_key(*root)) {
        tx.execute("DELETE FROM device_workspace_roots WHERE root=?1", [root])?;
        touch_root(tx, root)?;
    }
    Ok(())
}
fn touch_root(tx: &rusqlite::Transaction<'_>, root: &str) -> Result<(), crate::store::StoreError> {
    let owners = tx
        .prepare("SELECT owner_id FROM device_owner_projects WHERE workspace_path=?1")?
        .query_map([root], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for owner in owners {
        super::touch_device_owner(tx, &owner)?;
        super::device_families::touch_retained(tx, "owner", &owner)?;
    }
    Ok(())
}
