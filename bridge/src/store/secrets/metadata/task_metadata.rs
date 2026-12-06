//! Task-origin metadata shares the canonical project between creators. Upload
//! recovery additionally requires the authenticated creator and the exact stage.
use super::{
    authorize, decode_cursor, encode_cursor, list_position, metadata_page, now, query_digest,
};
use crate::api::v1::secrets::{
    AuditEvent, AuditPage, AuditParams, AuditPosition, ListParams, MetadataPage, SecretMetadata,
    SecretScope, TaskAuditEvent,
};
use crate::secrets::{Result, SecretError};
use crate::store::secrets::{records, task};
use rusqlite::{named_params, params, Connection, OptionalExtension, ToSql};

pub(in crate::store::secrets) const TASK_PROJECT: &str =
    "r.stage_kind='task' AND r.grant_scope='project' AND r.grant_project_id=r.stage_project_id";
pub(in crate::store::secrets) const BROWSER_STAGE: &str =
    "r.origin='browser' AND r.creator_kind='device_user'";
pub(in crate::store::secrets) const USER_BROWSER_STAGE: &str =
    "({browser_stage}) AND r.creator='device_user'";
pub(in crate::store::secrets) const INVENTORY_VISIBLE: &str =
    "r.attached_at IS NOT NULL OR ({user_browser_stage})";

const TASK_SCOPE: &str = "device_id=:device AND stage_project_id=:project";

pub(in crate::store::secrets) fn task_in_scope(
    connection: &Connection,
    device: &str,
    scope: &SecretScope,
    id: &str,
) -> Result<task::TaskSecretRecord> {
    crate::secrets::validate_id(id)?;
    authorize(connection, scope)?;
    scope.require_grant_selector()?;
    let sql = format!(
        "SELECT {} FROM secret_records r WHERE {TASK_PROJECT} AND {TASK_SCOPE} AND id=:id",
        task::select_columns()
    );
    let record = connection
        .query_row(
            &sql,
            named_params! {":device":device, ":project":scope.project_id, ":id":id},
            task::from_row,
        )
        .optional()?
        .ok_or(SecretError::Unavailable)?;
    task::validate_loaded(record)
}

pub(super) fn list(
    connection: &Connection,
    device: &str,
    creator: &str,
    asked: &ListParams,
    (ids, requests): (String, String),
) -> Result<MetadataPage> {
    let recovery = asked
        .scope
        .task_stage
        .as_ref()
        .map(task::StageColumns::from);
    let by_request = !asked.request_ids.is_empty();
    if asked.include_environment || recovery.is_some() != by_request {
        return Err(SecretError::Invalid);
    }
    for id in &asked.request_ids {
        crate::secrets::validate_uuid(id)?;
    }
    let hash = query_digest((
        "task-list",
        device,
        creator,
        &asked.scope,
        &asked.secret_ids,
        &asked.request_ids,
    ))?;
    let after = list_position(asked.after.as_deref(), &hash)?;
    let mut sql = format!(
        "SELECT {} FROM secret_records r WHERE {TASK_PROJECT} AND {TASK_SCOPE} AND id>:after",
        task::select_columns()
    );
    let limit = asked.limit as i64 + 1;
    let mut bindings: Vec<(&str, &dyn ToSql)> = vec![
        (":device", &device),
        (":project", &asked.scope.project_id),
        (":after", &after),
        (":limit", &limit),
    ];
    if !asked.secret_ids.is_empty() {
        sql.push_str(" AND id IN (SELECT value FROM json_each(:ids))");
        bindings.push((":ids", &ids));
    }
    if let Some(stage) = &recovery {
        // The unique upload identity indexes the bounded request-ID lookup.
        sql.push_str(&format!(
            " AND id IN (
                SELECT id FROM secret_records r WHERE device_id=:device AND {BROWSER_STAGE}
                    AND creator=:creator AND upload_request_id IN (SELECT value FROM json_each(:requests))
            ) AND stage_target=:target AND stage_draft_id=:draft AND stage_task_id IS :task",
        ));
        bindings.extend_from_slice(&[
            (":creator", &creator),
            (":requests", &requests),
            (":target", &stage.target),
            (":draft", &stage.draft),
            (":task", &stage.task),
        ]);
    }
    sql.push_str(" ORDER BY id LIMIT :limit");
    let mut statement = connection.prepare(&sql)?;
    let rows = statement.query_map(bindings.as_slice(), task::from_row)?;
    let server_now = now().max(records::highwater(connection)?);
    let secrets = rows
        .map(|row| {
            let task = task::validate_loaded(row?)?;
            Ok(SecretMetadata::from_record(&task.record, server_now))
        })
        .collect::<Result<Vec<_>>>()?;
    metadata_page(secrets, server_now, asked.limit, hash)
}

pub(super) fn audit(
    connection: &Connection,
    device: &str,
    asked: &AuditParams,
) -> Result<AuditPage> {
    let hash = query_digest(("task-audit", device, &asked.scope, &asked.secret_id))?;
    let after: i64 = match &asked.after {
        AuditPosition::Legacy(0) => 0,
        AuditPosition::Scoped(after) => decode_cursor(after, &hash)?,
        AuditPosition::Legacy(_) => return Err(SecretError::Invalid),
    };
    if after < 0 {
        return Err(SecretError::Invalid);
    }
    task_in_scope(connection, device, &asked.scope, &asked.secret_id)?;
    let mut statement = connection.prepare(
        "SELECT sequence,secret_id,project_id,task_id,comment_id,actor_kind,actor_id,
            actor_generation,actor_incarnation,request_id,occurred_at,attempt_count,last_occurred_at,outcome
         FROM secret_audit WHERE secret_id=?1 AND sequence>?2 AND stage_kind='task' AND project_id=?3
         ORDER BY sequence LIMIT ?4",
    )?;
    let mut events = statement
        .query_map(
            params![
                asked.secret_id,
                after,
                asked.scope.project_id,
                asked.limit as i64 + 1
            ],
            task_audit_row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next = if events.len() > asked.limit {
        events.truncate(asked.limit);
        events
            .last()
            .map(|event| encode_cursor(hash, event.sequence).map(AuditPosition::Scoped))
            .transpose()?
    } else {
        None
    };
    Ok(AuditPage {
        events: events.into_iter().map(AuditEvent::Task).collect(),
        server_now: now(),
        next,
    })
}

fn task_audit_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskAuditEvent> {
    Ok(TaskAuditEvent {
        sequence: row.get(0)?,
        secret_id: row.get(1)?,
        project_id: row.get(2)?,
        task_id: row.get(3)?,
        comment_id: row.get(4)?,
        actor_kind: row.get(5)?,
        actor_id: row.get(6)?,
        actor_generation: row.get(7)?,
        actor_incarnation: row.get(8)?,
        request_id: row.get(9)?,
        occurred_at: row.get(10)?,
        attempt_count: row.get(11)?,
        last_occurred_at: row.get(12)?,
        outcome: row.get(13)?,
    })
}
