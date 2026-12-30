use super::{
    audit, eligibility, material, records, task, writes, BlobOrigin, BlobStatus, TaskSecretRecord,
};
use crate::agent::{Agent, AgentLifecycle};
use crate::secrets::clock::{ClockState, Observation};
use crate::secrets::{
    GrantScope, Result, SecretCaller, SecretError, SecretRecord, SelectedVersion,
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
        time: &eligibility::ReadTime<'_>,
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
        let scope = eligibility::Scope::resolve(connection, caller.into(), true, true)?;
        if !scope.allows(connection, id)? {
            return Ok(None);
        }
        let grant = match origin {
            BlobOrigin::Thread => ReleaseGrant::Thread(records::required(connection, id)?),
            BlobOrigin::Task => {
                let task = task::required(connection, id)?;
                let Some(owner) = release_task_owner(connection, &task)? else {
                    return Ok(None);
                };
                ReleaseGrant::Task(task, owner)
            }
            BlobOrigin::SettingsMove => ReleaseGrant::SettingsMove,
        };
        let version = material::selected_version(connection, id)?;
        if is_overridden(connection, caller, &grant, version.as_ref(), time)? {
            return Ok(None);
        }
        Ok(Some(Self {
            grant,
            status,
            version,
        }))
    }
}

fn is_overridden(
    connection: &Connection,
    caller: &SecretCaller,
    grant: &ReleaseGrant,
    version: Option<&SelectedVersion>,
    time: &eligibility::ReadTime<'_>,
) -> Result<bool> {
    let (scope, name) = match grant {
        ReleaseGrant::Thread(record) => (&record.context.grant, &record.context.name),
        ReleaseGrant::SettingsMove => {
            let context = &version.ok_or(SecretError::Unavailable)?.context;
            (&context.grant, &context.name)
        }
        ReleaseGrant::Task(..) => return Ok(false),
    };
    Ok(matches!(scope, GrantScope::Environment { .. })
        && !eligibility::overrides(
            connection,
            &caller.device_id,
            eligibility::OverrideScope::Project(&caller.project_id),
            Some(name),
            time,
        )?
        .is_empty())
}

fn release_task_owner(
    connection: &Connection,
    task: &TaskSecretRecord,
) -> Result<Option<(String, Option<String>)>> {
    let id = &task.record.context.id;
    let owner = eligibility::task_owner(connection, id)?;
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
        clock: &ClockState,
    ) -> Result<Option<ReleaseRecord>> {
        self.with_read(|connection| {
            let observation = clock.inspect(records::highwater(connection)?);
            let time = eligibility::ReadTime::observed(clock, observation);
            ReleaseRecord::authorized(connection, caller, id, &time)
        })?
    }

    /// The writer/IMMEDIATE transaction is the shared linearization boundary
    /// with every revoke, reset, roster removal and project retirement.
    pub(crate) fn secrets_release<T>(
        &self,
        caller: &SecretCaller,
        id: &str,
        client_request_id: &str,
        clock: &mut ClockState,
        is_current: impl FnOnce() -> bool,
        read: impl FnOnce(&Transaction<'_>, &ReleaseRecord, &mut ClockState, &Observation) -> Result<T>,
    ) -> Result<T> {
        validate_request(caller, client_request_id)?;
        let result = writes::durable(self, |tx| {
            if !is_current() || !committed_member(tx, caller)? {
                return Err(SecretError::Unauthorized);
            }
            match super::membership::authorize_active_project(tx, &caller.project_id) {
                Err(error @ SecretError::ProjectArchived) => {
                    // Attribute this denial to the issued session using the fixed audit target.
                    clock.observe_in(tx)?;
                    audit::append_in(tx, caller, None, "secret_unavailable")?;
                    return Ok(Err(error));
                }
                active => active?,
            }
            let observation = clock.observe_in(tx)?;
            let time = eligibility::ReadTime::observed(clock, observation);
            let authorized = ReleaseRecord::authorized(tx, caller, id, &time)?;
            let result = match authorized.as_ref() {
                Some(record) => read(tx, record, clock, &observation),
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
    let member = committed_recipient(connection, &caller.project_id, &caller.agent_id)?;
    Ok(member.is_some_and(|member| {
        member.owner == caller.owner_id
            && member.canonical_owner == caller.canonical_owner_id
            && member.conversation == caller.conversation_id
            && member.generation == caller.thread_id
            && member.generation == caller.generation
            && member.generation_revision == caller.generation_revision
    }))
}

pub(super) struct CommittedRecipient {
    pub owner: String,
    pub canonical_owner: String,
    pub conversation: String,
    pub generation: String,
    pub generation_revision: u64,
}

/// Resolve both the selected rail identity and its canonical conversation
/// under the same committed project. An alias keeps its own recipient ID.
pub(super) fn committed_recipient(
    connection: &Connection,
    project: &str,
    id: &str,
) -> Result<Option<CommittedRecipient>> {
    let Some(agent) = saved_agent(connection, project, id)? else {
        return Ok(None);
    };
    let conversation = agent.conversation_id().to_owned();
    let canonical = if conversation == id {
        None
    } else {
        let Some(canonical) = saved_agent(connection, project, &conversation)? else {
            return Ok(None);
        };
        Some(canonical)
    };
    let canonical = canonical.as_ref().unwrap_or(&agent);
    if canonical.conversation_id() != conversation {
        return Ok(None);
    }
    Ok(Some(CommittedRecipient {
        owner: agent.owner_id.clone(),
        canonical_owner: canonical.owner_id.clone(),
        conversation,
        generation: canonical.thread.id.clone(),
        generation_revision: canonical.thread.generation_revision,
    }))
}

fn saved_agent(connection: &Connection, project: &str, id: &str) -> Result<Option<Agent>> {
    let row: Option<(String, String)> = connection
        .query_row(
            "SELECT a.owner_id,a.record FROM agents a
             JOIN device_owner_projects o ON o.owner_id=a.owner_id
             JOIN device_project_ids p ON p.path=o.project_path WHERE a.id=?1 AND p.project_id=?2",
            [id, project],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((owner, json)) = row else {
        return Ok(None);
    };
    let agent: Agent = serde_json::from_str(&json).map_err(|_| SecretError::Unavailable)?;
    Ok(
        (agent.id == id && agent.owner_id == owner && agent.state != AgentLifecycle::Ended)
            .then_some(agent),
    )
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
