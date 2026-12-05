use super::{
    audit, material, membership, records, task, writes, BlobOrigin, BlobStatus, TaskSecretRecord,
};
use crate::secrets::{
    GrantScope, Result, SecretCaller, SecretError, SecretRecord, SelectedVersion, VersionContext,
    VersionOrigin,
};
use crate::store::StoreWriter;
use rusqlite::{Connection, OptionalExtension, Transaction};

pub(crate) struct ReleaseRecord {
    pub grant: ReleaseGrant,
    pub status: BlobStatus,
    pub version: Option<SelectedVersion>,
}

pub(crate) enum ReleaseGrant {
    Thread(SecretRecord),
    Task(TaskSecretRecord, (String, Option<String>)),
    SettingsMove,
}

impl ReleaseRecord {
    fn authorized(
        connection: &Connection,
        caller: &SecretCaller,
        id: &str,
        now: i64,
    ) -> Result<Option<Self>> {
        if crate::secrets::validate_id(id).is_err() {
            return Ok(None);
        }
        let Some((status, origin)) = material::status(connection, id)? else {
            return Ok(None);
        };
        if status.device_id != caller.device_id {
            return Ok(None);
        }
        let grant = match origin {
            BlobOrigin::Thread => authorize_thread(connection, caller, id, now)?,
            BlobOrigin::Task => authorize_task(connection, caller, id)?,
            BlobOrigin::SettingsMove => Some(ReleaseGrant::SettingsMove),
        };
        let Some(grant) = grant else {
            return Ok(None);
        };
        let version = material::selected_version(connection, id)?;
        if matches!(grant, ReleaseGrant::SettingsMove)
            && !allows_successor(
                connection,
                caller,
                &version.as_ref().ok_or(SecretError::Unavailable)?.context,
                now,
            )?
        {
            return Ok(None);
        }
        Ok(Some(Self {
            grant,
            status,
            version,
        }))
    }
}

fn authorize_thread(
    connection: &Connection,
    caller: &SecretCaller,
    id: &str,
    now: i64,
) -> Result<Option<ReleaseGrant>> {
    let record = records::required(connection, id)?;
    Ok(
        super::post::final_scope_allows(connection, caller, &record, now)?
            .then_some(ReleaseGrant::Thread(record)),
    )
}

fn authorize_task(
    connection: &Connection,
    caller: &SecretCaller,
    id: &str,
) -> Result<Option<ReleaseGrant>> {
    let task = task::required(connection, id)?;
    if !scope_allows(caller, &task.record)
        || task.record.attached_at.is_none()
        || !membership::clean(connection)?
        || !membership::current_project(connection, &caller.project_id)?
    {
        return Ok(None);
    }
    let owner = release_task_owner(connection, &task)?;
    Ok(owner.map(|owner| ReleaseGrant::Task(task, owner)))
}

fn allows_successor(
    connection: &Connection,
    caller: &SecretCaller,
    context: &VersionContext,
    now: i64,
) -> Result<bool> {
    let VersionOrigin::SettingsMove {
        agent_project_id,
        agent_owner_id,
        ..
    } = &context.origin
    else {
        return Err(SecretError::Unavailable);
    };
    match &context.grant {
        GrantScope::Agent {
            agent_id,
            conversation_id,
            generation,
        } => Ok(agent_project_id.as_ref() == Some(&caller.project_id)
            && agent_owner_id.as_ref() == Some(&caller.owner_id)
            && agent_id == &caller.agent_id
            && conversation_id == &caller.conversation_id
            && generation == &caller.generation),
        GrantScope::Project { project_id } => Ok(project_id == &caller.project_id),
        GrantScope::Environment { environment_id } => Ok(membership::environment_allows(
            connection,
            &caller.project_id,
            environment_id,
        )? && !membership::overridden_name(
            connection,
            &caller.project_id,
            &context.device_id,
            &context.name,
            now,
        )?),
    }
}

fn release_task_owner(
    connection: &Connection,
    task: &TaskSecretRecord,
) -> Result<Option<(String, Option<String>)>> {
    let id = &task.record.context.id;
    let owner = connection
        .query_row(
            "SELECT b.task_id,b.comment_id FROM secret_task_bindings b
         JOIN tracker_tasks t ON t.id=b.task_id
         JOIN device_project_ids p ON p.path=t.project_key AND p.project_id=b.project_id
         WHERE b.secret_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if owner.is_some() || task.record.revoked_at.is_none() {
        return Ok(owner);
    }
    // A hard-deleted owner loses its binding. Its original audit preserves the
    // target of later, same-project denials without reopening the grant.
    Ok(connection
        .query_row(
            "SELECT task_id,comment_id FROM secret_audit
         WHERE secret_id=?1 AND stage_kind='task' AND outcome='attached' LIMIT 1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

impl StoreWriter {
    pub(crate) fn secret_release_candidate(
        &self,
        caller: &SecretCaller,
        id: &str,
        observed_at: i64,
    ) -> Result<Option<ReleaseRecord>> {
        let connection = self.connection();
        let now = observed_at.max(records::highwater(&connection)?);
        ReleaseRecord::authorized(&connection, caller, id, now)
    }

    /// The writer/IMMEDIATE transaction is the shared linearization boundary
    /// with every revoke, reset, roster removal and project retirement.
    pub(crate) fn secrets_release<T>(
        &self,
        caller: &SecretCaller,
        id: &str,
        client_request_id: &str,
        wall_now: impl FnOnce() -> i64,
        is_current: impl FnOnce() -> bool,
        read: impl FnOnce(&Transaction<'_>, &ReleaseRecord) -> Result<T>,
    ) -> Result<T> {
        validate_request(caller, client_request_id)?;
        let result = writes::durable(self, |tx| {
            if !is_current() || !committed_member(tx, caller)? {
                return Err(SecretError::Unauthorized);
            }
            super::membership::authorize_active_project(tx, &caller.project_id)?;
            let (_, now) = clock_observe_in(tx, wall_now())?;
            let authorized = ReleaseRecord::authorized(tx, caller, id, now)?;
            let result = match authorized.as_ref() {
                Some(record) => read(tx, record),
                None => Err(SecretError::Unavailable),
            };
            let outcome = outcome(&result);
            append_release_audit(tx, caller, authorized.as_ref(), outcome)?;
            Ok(result)
        })?;
        result
    }
}

fn validate_request(caller: &SecretCaller, request: &str) -> Result<()> {
    let fields = [
        &caller.device_id,
        &caller.channel,
        &caller.project_id,
        &caller.owner_id,
        &caller.canonical_owner_id,
        &caller.agent_id,
        &caller.conversation_id,
        &caller.thread_id,
        &caller.generation,
        &caller.session_incarnation,
        request,
    ];
    if fields
        .iter()
        .any(|field| field.is_empty() || field.len() > 128 || field.contains('\0'))
    {
        return Err(SecretError::Unauthorized);
    }
    Ok(())
}

pub(in crate::store) fn committed_member(
    connection: &Connection,
    caller: &SecretCaller,
) -> Result<bool> {
    for owner in [&caller.owner_id, &caller.canonical_owner_id] {
        let project: Option<String> = connection.query_row(
            "SELECT p.project_id FROM device_owner_projects o JOIN device_project_ids p ON p.path=o.project_path WHERE o.owner_id=?1",
            [owner], |row| row.get(0)).optional()?;
        if project.as_deref() != Some(caller.project_id.as_str()) {
            return Ok(false);
        }
    }
    let agent = saved_agent(connection, &caller.agent_id)?;
    let canonical = saved_agent(connection, &caller.conversation_id)?;
    Ok(match (agent, canonical) {
        (Some((owner, agent)), Some((canonical_owner, canonical))) => {
            owner == caller.owner_id
                && agent.id == caller.agent_id
                && agent.owner_id == owner
                && agent.state != crate::agent::AgentLifecycle::Ended
                && agent.conversation_id() == caller.conversation_id
                && canonical_owner == caller.canonical_owner_id
                && canonical.id == caller.conversation_id
                && canonical.owner_id == canonical_owner
                && canonical.state != crate::agent::AgentLifecycle::Ended
                && canonical.conversation_id() == caller.conversation_id
                && canonical.thread.id == caller.thread_id
                && canonical.thread.generation_revision == caller.generation_revision
                && caller.generation == caller.thread_id
        }
        _ => false,
    })
}

fn saved_agent(connection: &Connection, id: &str) -> Result<Option<(String, crate::agent::Agent)>> {
    let row: Option<(String, String)> = connection
        .query_row(
            "SELECT owner_id,record FROM agents WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    row.map(|(owner, json)| {
        serde_json::from_str(&json)
            .map(|agent| (owner, agent))
            .map_err(|_| SecretError::Unavailable)
    })
    .transpose()
}

pub(crate) fn scope_allows<S, D>(caller: &SecretCaller, record: &SecretRecord<S, D>) -> bool {
    if caller.device_id != record.context.device_id {
        return false;
    }
    match &record.context.grant {
        GrantScope::Agent {
            agent_id,
            conversation_id,
            generation,
        } => {
            agent_id == &caller.agent_id
                && conversation_id == &caller.conversation_id
                && generation == &caller.generation
        }
        GrantScope::Project { project_id } => project_id == &caller.project_id,
        // Environment authority requires the current SQL membership, never a launch snapshot.
        GrantScope::Environment { .. } => false,
    }
}

fn outcome<T>(result: &Result<T>) -> &'static str {
    match result {
        Ok(_) => "released",
        Err(SecretError::Expired) => "secret_expired",
        Err(SecretError::Revoked) => "secret_revoked",
        Err(_) => "secret_unavailable",
    }
}

pub(crate) fn clock_observe_in(tx: &Transaction<'_>, now: i64) -> Result<(bool, i64)> {
    if now < 0 {
        return Err(SecretError::Unavailable);
    }
    let highwater = records::highwater(tx)?;
    writes::observe_in(tx, now)?;
    Ok((now >= highwater, now.max(highwater)))
}

fn append_release_audit(
    tx: &Transaction<'_>,
    caller: &SecretCaller,
    authorized: Option<&ReleaseRecord>,
    outcome: &str,
) -> Result<()> {
    let Some(record) = authorized else {
        return audit::append_in(tx, caller, None, outcome);
    };
    match &record.grant {
        ReleaseGrant::Thread(thread) => audit::append_in(tx, caller, Some(thread), outcome),
        ReleaseGrant::Task(task, owner) => {
            audit::append_task_release_in(tx, caller, task, owner, outcome)
        }
        ReleaseGrant::SettingsMove => {
            let context = &record
                .version
                .as_ref()
                .ok_or(SecretError::Unavailable)?
                .context;
            audit::append_successor_release_in(tx, caller, context, outcome)
        }
    }
}
