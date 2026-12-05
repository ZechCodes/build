use super::{records, writes, TaskSecretRecord};
use crate::secrets::{
    validate_id, AgentCreator, GrantScope, Result, SecretError, SelectedVersion, StageContext,
    TaskBinding, ThreadBinding, VersionContext, VersionOrigin,
};
use crate::store::StoreWriter;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};

impl StoreWriter {
    /// Resolve the immutable origin and effective recipient for a trusted
    /// settings writer preparing a new version of a live grant.
    pub fn secret_version_context(&self, id: &str) -> Result<VersionContext> {
        validate_id(id)?;
        context(&self.connection(), id)
    }

    #[cfg(test)]
    pub(crate) fn secret_selected_version(&self, id: &str) -> Result<Option<SelectedVersion>> {
        selected_version(&self.connection(), id)
    }

    pub(crate) fn secret_version_source(&self, id: &str) -> Result<VersionSource> {
        validate_id(id)?;
        VersionSource::load(&self.connection(), id)
    }

    pub(crate) fn publish_secret_version<T>(
        &self,
        prepared: &SelectedVersion,
        source: &VersionSource,
        check_expiry: impl FnOnce(&Transaction<'_>) -> Result<Option<i64>>,
        publish: impl FnOnce(&Transaction<'_>, &str) -> Result<T>,
    ) -> Result<VersionPublication<T>> {
        writes::durable(self, |tx| {
            let current = VersionSource::load(tx, &source.status.id)?;
            if &current != source {
                return Err(SecretError::Conflict);
            }
            if let Some(now) = check_expiry(tx)? {
                let retired = retire_in(tx, &source.status, source.origin, now, "expired")?;
                return Ok(VersionPublication::Expired(retired));
            }
            let result = publish(tx, &prepared.physical_id)?;
            let committed = selected_version(tx, &prepared.context.id)?;
            if committed.as_ref() != Some(prepared) || !is_live(tx, &prepared.context.id)? {
                return Err(SecretError::Conflict);
            }
            if source.status.id != prepared.context.id && is_live(tx, &source.status.id)? {
                return Err(SecretError::Conflict);
            }
            Ok(VersionPublication::Published(result))
        })
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct VersionSource {
    pub status: BlobStatus,
    pub origin: BlobOrigin,
    pub version: Option<SelectedVersion>,
}

impl VersionSource {
    fn load(connection: &Connection, id: &str) -> Result<Self> {
        let (status, origin) = status(connection, id)?.ok_or(SecretError::Conflict)?;
        if status.revoked_at.is_some() || status.attached_at.is_none() || !status.blob_present {
            return Err(SecretError::Conflict);
        }
        validate_selected(connection, &status, origin)?;
        Ok(Self {
            status,
            origin,
            version: selected_version(connection, id)?,
        })
    }
}

pub(crate) enum VersionPublication<T> {
    Published(T),
    Expired(ExpiredBlob),
}

fn is_live(connection: &Connection, id: &str) -> Result<bool> {
    Ok(connection.query_row(
        "SELECT blob_present=1 AND revoked_at IS NULL FROM secret_records WHERE id=?1",
        [id],
        |row| row.get(0),
    )?)
}

pub(super) fn selected_version(
    connection: &Connection,
    id: &str,
) -> Result<Option<SelectedVersion>> {
    let selected = connection.query_row(
        "SELECT r.active_blob_id,a.material_version FROM secret_records r
         LEFT JOIN secret_blob_allocations a ON a.physical_id=r.active_blob_id AND a.device_id=r.device_id
         WHERE r.id=?1 AND r.active_blob_id IS NOT NULL",
        [id], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional()?;
    selected
        .map(|(physical_id, material_version)| {
            Ok(SelectedVersion {
                physical_id,
                material_version,
                context: context(connection, id)?,
            })
        })
        .transpose()
}

fn context(connection: &Connection, id: &str) -> Result<VersionContext> {
    let mut row = connection.query_row(
        "SELECT device_id,creator,name,created_at,attached_at,expires_at,grant_scope,
                grant_agent_id,grant_conversation_id,grant_generation,grant_project_id,grant_environment_id,
                creator_agent_id,creator_generation,creator_incarnation,stage_kind
         FROM secret_records WHERE id=?1 AND attached_at IS NOT NULL",
        [id], read_context,
    ).optional()?.ok_or(SecretError::Unavailable)?;
    let origin = origin(connection, id, &row.kind)?;
    if let (
        GrantScope::Agent { .. },
        VersionOrigin::Thread {
            binding: Some(binding),
            ..
        },
    ) = (&row.grant, &origin)
    {
        row.grant = GrantScope::Agent {
            agent_id: binding.agent_id.clone(),
            conversation_id: binding.conversation_id.clone(),
            generation: binding.generation.clone(),
        };
    }
    let context = VersionContext {
        id: id.into(),
        device_id: row.device,
        creator: row.creator,
        name: row.name,
        created_at: row.created_at,
        attached_at: row.attached_at,
        expires_at: row.expires_at,
        grant: row.grant,
        origin,
        agent_creator: row.agent_creator,
    };
    context.validate()?;
    Ok(context)
}

struct ContextRow {
    device: String,
    creator: String,
    name: String,
    created_at: i64,
    attached_at: i64,
    expires_at: Option<i64>,
    grant: GrantScope,
    agent_creator: Option<AgentCreator>,
    kind: String,
}

fn read_context(row: &Row<'_>) -> rusqlite::Result<ContextRow> {
    let grant = match row.get::<_, String>(6)?.as_str() {
        "agent" => GrantScope::Agent {
            agent_id: row.get(7)?,
            conversation_id: row.get(8)?,
            generation: row.get(9)?,
        },
        "project" => GrantScope::Project {
            project_id: row.get(10)?,
        },
        "environment" => GrantScope::Environment {
            environment_id: row.get(11)?,
        },
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    let agent_creator = row
        .get::<_, Option<String>>(12)?
        .map(|id| {
            Ok::<_, rusqlite::Error>(AgentCreator {
                id,
                generation: row.get(13)?,
                incarnation: row.get(14)?,
            })
        })
        .transpose()?;
    Ok(ContextRow {
        device: row.get(0)?,
        creator: row.get(1)?,
        name: row.get(2)?,
        created_at: row.get(3)?,
        attached_at: row.get(4)?,
        expires_at: row.get(5)?,
        grant,
        agent_creator,
        kind: row.get(15)?,
    })
}

fn origin(connection: &Connection, id: &str, kind: &str) -> Result<VersionOrigin> {
    match kind {
        "thread" => thread_origin(connection, id),
        "task" => task_origin(connection, id),
        "settings_move" => Ok(connection.query_row(
            "SELECT predecessor_id,activation_operation_id,activation_actor_id,agent_project_id,agent_owner_id
             FROM secret_records WHERE id=?1", [id], |row| Ok(VersionOrigin::SettingsMove {
                predecessor_id: row.get(0)?, operation_id: row.get(1)?, actor_id: row.get(2)?,
                agent_project_id: row.get(3)?, agent_owner_id: row.get(4)?,
             }),
        )?),
        _ => Err(SecretError::Unavailable),
    }
}

fn thread_origin(connection: &Connection, id: &str) -> Result<VersionOrigin> {
    let binding = connection
        .query_row(
            "SELECT project_id,owner_id,agent_id,conversation_id,generation,environment_id
         FROM secret_final_bindings WHERE secret_id=?1",
            [id],
            |row| {
                Ok(ThreadBinding {
                    project_id: row.get(0)?,
                    owner_id: row.get(1)?,
                    agent_id: row.get(2)?,
                    conversation_id: row.get(3)?,
                    generation: row.get(4)?,
                    environment_id: row.get(5)?,
                })
            },
        )
        .optional()?;
    Ok(connection.query_row(
        "SELECT stage_owner_id,stage_conversation_id,stage_generation,stage_draft_id,
                message_operation_id,upload_request_id,
                CASE WHEN active_blob_id IS NULL THEN ttl_seconds ELSE original_ttl_seconds END
         FROM secret_records WHERE id=?1",
        [id],
        |row| {
            Ok(VersionOrigin::Thread {
                stage: StageContext {
                    owner_id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    generation: row.get(2)?,
                    draft_id: row.get(3)?,
                },
                operation_id: row.get(4)?,
                upload_request_id: row.get(5)?,
                original_ttl: row.get(6)?,
                binding: binding.clone(),
            })
        },
    )?)
}

fn task_origin(connection: &Connection, id: &str) -> Result<VersionOrigin> {
    let binding = connection
        .query_row(
            "SELECT task_id,comment_id,operation_id FROM secret_task_bindings WHERE secret_id=?1",
            [id],
            |row| {
                Ok(TaskBinding {
                    task_id: row.get(0)?,
                    comment_id: row.get(1)?,
                    operation_id: row.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(connection.query_row(
        "SELECT stage_project_id,stage_target,stage_task_id,stage_draft_id,message_operation_id,
                upload_request_id,CASE WHEN active_blob_id IS NULL THEN ttl_seconds ELSE original_ttl_seconds END
         FROM secret_records WHERE id=?1", [id], |row| Ok(VersionOrigin::Task {
            project_id: row.get(0)?, target: row.get(1)?, task_id: row.get(2)?, draft_id: row.get(3)?,
            operation_id: row.get(4)?, upload_request_id: row.get(5)?, original_ttl: row.get(6)?,
            binding: binding.clone(),
        }),
    )?)
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct BlobStatus {
    pub id: String,
    pub device_id: String,
    pub created_at: i64,
    pub attached_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub revocation_reason: Option<String>,
    pub revision: i64,
    pub blob_present: bool,
    pub active_blob_id: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlobOrigin {
    Thread,
    Task,
    SettingsMove,
}

pub(crate) enum ExpiredBlob {
    Thread(Box<crate::secrets::SecretRecord>),
    Task(Box<TaskSecretRecord>),
    SettingsMove,
}

impl StoreWriter {
    pub(crate) fn selected_blob_statuses(&self) -> Result<Vec<BlobStatus>> {
        let connection = self.connection();
        let mut statement = connection.prepare(
            "SELECT id,device_id,created_at,attached_at,expires_at,revoked_at,revocation_reason,revision,
                    blob_present,stage_kind,active_blob_id FROM secret_records WHERE blob_present=1",
        )?;
        let statuses = statement
            .query_map([], |row| Ok((status_from_row(row)?, origin_from_row(row)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (status, origin) in &statuses {
            validate_selected(&connection, status, *origin)?;
        }
        Ok(statuses.into_iter().map(|(status, _)| status).collect())
    }

    pub(crate) fn retire_blob_if_unchanged(
        &self,
        before: &BlobStatus,
        now: i64,
        reason: &'static str,
    ) -> Result<Option<ExpiredBlob>> {
        writes::durable(self, |tx| {
            let (current, origin) = status(tx, &before.id)?.ok_or(SecretError::Unavailable)?;
            if current != *before {
                return Ok(None);
            }
            retire_in(tx, &current, origin, now, reason).map(Some)
        })
    }
}

fn validate_selected(
    connection: &Connection,
    status: &BlobStatus,
    origin: BlobOrigin,
) -> Result<()> {
    match origin {
        BlobOrigin::Thread => {
            records::required(connection, &status.id)?;
        }
        BlobOrigin::Task => {
            super::task::required(connection, &status.id)?;
        }
        BlobOrigin::SettingsMove => {
            context(connection, &status.id)?;
        }
    }
    Ok(())
}

pub(super) fn status(
    connection: &Connection,
    id: &str,
) -> Result<Option<(BlobStatus, BlobOrigin)>> {
    Ok(connection.query_row(
        "SELECT id,device_id,created_at,attached_at,expires_at,revoked_at,revocation_reason,revision,
                blob_present,stage_kind,active_blob_id FROM secret_records WHERE id=?1",
        [id], |row| Ok((status_from_row(row)?, origin_from_row(row)?)),
    ).optional()?)
}

fn status_from_row(row: &Row<'_>) -> rusqlite::Result<BlobStatus> {
    Ok(BlobStatus {
        id: row.get(0)?,
        device_id: row.get(1)?,
        created_at: row.get(2)?,
        attached_at: row.get(3)?,
        expires_at: row.get(4)?,
        revoked_at: row.get(5)?,
        revocation_reason: row.get(6)?,
        revision: row.get(7)?,
        blob_present: row.get(8)?,
        active_blob_id: row.get(10)?,
    })
}

fn origin_from_row(row: &Row<'_>) -> rusqlite::Result<BlobOrigin> {
    match row.get::<_, String>(9)?.as_str() {
        "thread" => Ok(BlobOrigin::Thread),
        "task" => Ok(BlobOrigin::Task),
        "settings_move" => Ok(BlobOrigin::SettingsMove),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

pub(crate) fn retire_in(
    tx: &Transaction<'_>,
    current: &BlobStatus,
    origin: BlobOrigin,
    now: i64,
    reason: &'static str,
) -> Result<ExpiredBlob> {
    match origin {
        BlobOrigin::Thread => Ok(ExpiredBlob::Thread(Box::new(writes::tombstone_in(
            tx,
            &current.id,
            now,
            reason,
        )?))),
        BlobOrigin::Task => {
            let task = super::task::required(tx, &current.id)?;
            let retired = super::task::retire_task_secret_as_system_in(tx, task, now, reason)?;
            Ok(ExpiredBlob::Task(Box::new(retired)))
        }
        BlobOrigin::SettingsMove => {
            let changed = tx.execute(
                "UPDATE secret_records SET revoked_at=MAX(?2,attached_at),revocation_reason=?3,revision=revision+1
                 WHERE id=?1 AND revoked_at IS NULL",
                params![current.id, now, reason],
            )?;
            if changed != 1 {
                return Err(SecretError::Unavailable);
            }
            super::audit_metadata::append_successor_retirement_in(
                tx,
                &current.id,
                &current.device_id,
                reason,
            )?;
            Ok(ExpiredBlob::SettingsMove)
        }
    }
}
