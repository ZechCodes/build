use super::{append_metadata_in, records, task, TaskSecretRecord};
use crate::secrets::{Result, SecretError, SecretRecord};
use rusqlite::{params, Transaction};

pub(in crate::store) fn retire_conversation_in(
    tx: &Transaction<'_>,
    conversation: &str,
) -> Result<Vec<SecretRecord>> {
    retire(
        tx,
        "grant_scope='agent' AND (grant_conversation_id=?1
            OR id IN (SELECT secret_id FROM secret_final_bindings WHERE conversation_id=?1))",
        conversation,
    )
}

pub(in crate::store) fn retire_agent_in(
    tx: &Transaction<'_>,
    agent: &str,
) -> Result<Vec<SecretRecord>> {
    retire(
        tx,
        "grant_scope='agent' AND (grant_agent_id=?1 OR grant_conversation_id=?1
            OR id IN (SELECT secret_id FROM secret_final_bindings WHERE agent_id=?1 OR conversation_id=?1))",
        agent,
    )
}

pub(in crate::store) fn retire_owner_in(
    tx: &Transaction<'_>,
    owner: &str,
) -> Result<Vec<SecretRecord>> {
    retire(
        tx,
        "grant_scope='agent' AND ((stage_kind='settings_move' AND agent_owner_id=?1)
        OR grant_agent_id IN (SELECT id FROM agents WHERE owner_id=?1)
        OR grant_conversation_id IN (SELECT id FROM agents WHERE owner_id=?1)
        OR id IN (SELECT secret_id FROM secret_final_bindings WHERE owner_id=?1
            OR agent_id IN (SELECT id FROM agents WHERE owner_id=?1)
            OR conversation_id IN (SELECT id FROM agents WHERE owner_id=?1)))",
        owner,
    )
}

pub(crate) enum ProjectTaskRetirement {
    All,
    UnboundOnly,
}

pub(in crate::store) fn retire_project_in(
    tx: &Transaction<'_>,
    project: &str,
    task_retirement: ProjectTaskRetirement,
) -> Result<(Vec<SecretRecord>, Vec<TaskSecretRecord>)> {
    let mut threads = retire(tx, "grant_scope='project' AND grant_project_id=?1", project)?;
    threads.extend(retire(
        tx,
        "grant_scope='agent' AND agent_project_id=?1 AND stage_kind='settings_move'",
        project,
    )?);
    threads.extend(retire_owner_in(tx, project)?);
    // Bound grants retire with their history when that history is being deleted.
    let task_ids = ids(
        tx,
        "SELECT id FROM secret_records WHERE stage_kind='task' AND stage_project_id=?1
         AND revoked_at IS NULL AND (?2=0 OR NOT EXISTS (
             SELECT 1 FROM secret_task_bindings WHERE secret_id=secret_records.id
         ))",
        params![
            project,
            matches!(task_retirement, ProjectTaskRetirement::UnboundOnly)
        ],
    )?;
    Ok((threads, retire_tasks(tx, task_ids)?))
}

pub(in crate::store) fn retire_project_task_bindings_in(
    tx: &Transaction<'_>,
    project_key: &str,
) -> Result<Vec<TaskSecretRecord>> {
    let task_ids = ids(
        tx,
        "SELECT DISTINCT t.id FROM tracker_tasks t JOIN secret_task_bindings b ON b.task_id=t.id
         WHERE t.project_key=?1",
        [project_key],
    )?;
    let mut retired = Vec::new();
    for task_id in task_ids {
        retired.extend(retire_task_bindings_in(tx, &task_id, None)?);
    }
    Ok(retired)
}

fn retire_task_bindings_in(
    tx: &Transaction<'_>,
    task_id: &str,
    comment_id: Option<&str>,
) -> Result<Vec<TaskSecretRecord>> {
    super::attach::require_full(tx)?;
    let retired = retire_tasks(tx, ids(tx,
        "SELECT b.secret_id FROM secret_task_bindings b JOIN secret_records r ON r.id=b.secret_id
         WHERE b.task_id=?1 AND (?2 IS NULL OR b.comment_id=?2) AND r.revoked_at IS NULL",
        params![task_id, comment_id])?)?;
    tx.execute(
        "DELETE FROM secret_task_bindings WHERE task_id=?1 AND (?2 IS NULL OR comment_id=?2)",
        params![task_id, comment_id],
    )?;
    Ok(retired)
}

fn retire_tasks(tx: &Transaction<'_>, ids: Vec<String>) -> Result<Vec<TaskSecretRecord>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let now = wall_now(tx)?;
    ids.into_iter()
        .map(|id| {
            task::retire_task_secret_as_system_in(tx, task::required(tx, &id)?, now, "revoked")
        })
        .collect()
}

fn ids(tx: &Transaction<'_>, sql: &str, values: impl rusqlite::Params) -> Result<Vec<String>> {
    let mut query = tx.prepare(sql)?;
    let ids = query
        .query_map(values, |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(ids)
}

/// Entity retirement is local to the store and uses canonical effective
/// grants. Carry the selected device with each ID through the write and audit.
/// Only legacy thread records have a representation in the existing change observer.
fn retire(tx: &Transaction<'_>, predicate: &str, entity: &str) -> Result<Vec<SecretRecord>> {
    let sql = format!(
        "SELECT id,device_id,stage_kind='settings_move' FROM secret_records
         WHERE ({predicate}) AND stage_kind!='task' AND revoked_at IS NULL"
    );
    let mut query = tx.prepare(&sql)?;
    let targets = query
        .query_map([entity], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, bool>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let now = wall_now(tx)?;
    let mut retired = Vec::new();
    for (id, device, successor) in targets {
        let changed = tx.execute(
            "UPDATE secret_records SET
                revoked_at=CASE WHEN stage_kind='settings_move' THEN MAX(?2,attached_at) ELSE ?2 END,
                revocation_reason='revoked',revision=revision+1
             WHERE id=?1 AND device_id=?3 AND revoked_at IS NULL",
            params![id, now, device],
        )?;
        if changed != 1 {
            return Err(SecretError::Unavailable);
        }
        if successor {
            super::audit_metadata::append_successor_retirement_in(tx, &id, &device, "revoked")?;
        } else {
            let record = records::required(tx, &id)?;
            append_metadata_in(tx, &record, "revoked", now)?;
            retired.push(record);
        }
    }
    Ok(retired)
}

pub(super) fn retire_environment_in(
    tx: &Transaction<'_>,
    environment: &str,
) -> Result<Vec<SecretRecord>> {
    retire(
        tx,
        "grant_scope='environment' AND grant_environment_id=?1",
        environment,
    )
}

fn wall_now(tx: &Transaction<'_>) -> Result<i64> {
    Ok(
        tx.query_row("SELECT CAST(strftime('%s','now') AS INTEGER)", [], |row| {
            row.get(0)
        })?,
    )
}

#[cfg(test)]
#[path = "retirement_tests.rs"]
mod tests;
