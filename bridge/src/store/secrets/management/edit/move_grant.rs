//! Cut over a live grant to a fresh, independently scoped identity.
use super::ManagementTarget;
use crate::secrets::upload::{EditContext, EditSelector};
use crate::secrets::{
    GrantScope, Result, SecretError, SelectedVersion, VersionContext, VersionOrigin,
};
use crate::store::secrets::change::SecretChange;
use rusqlite::{named_params, params, OptionalExtension, Transaction};

pub(crate) fn successor_context(
    mut source: VersionContext,
    edit: &EditContext,
    destination: &EditSelector,
    now: i64,
) -> Result<VersionContext> {
    if source.expires_at.is_some_and(|deadline| deadline <= now) {
        return Err(SecretError::Expired);
    }
    let (grant, agent_project_id, agent_owner_id) = match destination {
        EditSelector::Agent {
            project_id,
            owner_id,
            agent_id,
            conversation_id,
            generation,
        } => (
            GrantScope::Agent {
                agent_id: agent_id.clone(),
                conversation_id: conversation_id.clone(),
                generation: generation.clone(),
            },
            Some(project_id.clone()),
            Some(owner_id.clone()),
        ),
        EditSelector::Project { project_id } => (
            GrantScope::Project {
                project_id: project_id.clone(),
            },
            None,
            None,
        ),
        EditSelector::Environment { environment_id } => (
            GrantScope::Environment {
                environment_id: environment_id.clone(),
            },
            None,
            None,
        ),
        EditSelector::TaskAttachments { .. } => return Err(SecretError::Invalid),
    };
    let id = format!("sec_{}", uuid::Uuid::new_v4());
    source.origin = VersionOrigin::SettingsMove {
        predecessor_id: std::mem::replace(&mut source.id, id),
        operation_id: edit.operation_id.clone(),
        actor_id: edit.actor.clone(),
        agent_project_id,
        agent_owner_id,
    };
    source.grant = grant;
    source.created_at = now;
    source.attached_at = now;
    Ok(source)
}

pub(super) fn cut_over(
    tx: &Transaction<'_>,
    source: &ManagementTarget,
    prepared: &SelectedVersion,
    now: i64,
) -> Result<Vec<SecretChange>> {
    let current = &source.current;
    let activation = prepared.context.attached_at;
    if activation > now || current.attached_at.is_none_or(|at| at > activation) {
        return Err(SecretError::ClockRollback);
    }
    let old = SecretChange::capture(tx, &current.id)?.retired()?;
    let changed = tx.execute(
        "UPDATE secret_records SET revoked_at=?1,revocation_reason='revoked',revision=?2
         WHERE id=?3 AND device_id=?4 AND revision=?5
            AND revoked_at IS NULL AND attached_at IS NOT NULL AND blob_present=1",
        params![
            activation,
            old.revision,
            current.id,
            current.device_id,
            current.revision
        ],
    )?;
    if changed != 1 {
        return Err(SecretError::Conflict);
    }
    activate(tx, prepared)?;
    let new = SecretChange::capture(tx, &prepared.context.id)?;
    Ok(vec![old, new])
}

fn activate(tx: &Transaction<'_>, prepared: &SelectedVersion) -> Result<()> {
    let context = &prepared.context;
    let VersionOrigin::SettingsMove {
        predecessor_id,
        operation_id,
        actor_id,
        agent_project_id,
        agent_owner_id,
    } = &context.origin
    else {
        return Err(SecretError::Invalid);
    };
    let (scope, project, environment, agent, conversation, generation) = match &context.grant {
        GrantScope::Agent {
            agent_id,
            conversation_id,
            generation,
        } => (
            "agent",
            None,
            None,
            Some(agent_id),
            Some(conversation_id),
            Some(generation),
        ),
        GrantScope::Project { project_id } => ("project", Some(project_id), None, None, None, None),
        GrantScope::Environment { environment_id } => {
            ("environment", None, Some(environment_id), None, None, None)
        }
    };
    let inserted = tx.execute(
        "INSERT INTO secret_records (
            id,device_id,creator,name,creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            stage_kind,origin,grant_scope,grant_project_id,grant_environment_id,grant_agent_id,
            grant_conversation_id,grant_generation,agent_project_id,agent_owner_id,created_at,
            attached_at,expires_at,ttl_seconds,revision,blob_present,active_blob_id,
            predecessor_id,activation_operation_id,activation_actor_id)
         SELECT :id,device_id,creator,name,creator_kind,creator_agent_id,creator_generation,creator_incarnation,
            'settings_move',NULL,:scope,:project,:environment,:agent,:conversation,:generation,
            :agent_project,:agent_owner,:activation,:activation,:expiry,:expiry-:activation,
            1,1,:physical,id,:operation,:actor
         FROM secret_records WHERE id=:predecessor AND device_id=:device",
        named_params! {
            ":id": context.id, ":device": context.device_id, ":scope": scope,
            ":project": project, ":environment": environment, ":agent": agent,
            ":conversation": conversation, ":generation": generation,
            ":agent_project": agent_project_id, ":agent_owner": agent_owner_id,
            ":activation": context.attached_at, ":expiry": context.expires_at,
            ":physical": prepared.physical_id, ":predecessor": predecessor_id,
            ":operation": operation_id, ":actor": actor_id,
        },
    )?;
    if inserted != 1 {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

pub(super) fn stored_destination(
    tx: &Transaction<'_>,
    successor: &str,
    predecessor: &str,
    operation: &str,
    device: &str,
    actor: &str,
) -> Result<Option<EditSelector>> {
    Ok(tx.query_row(
        "SELECT grant_scope,grant_project_id,grant_environment_id,agent_project_id,agent_owner_id,
                grant_agent_id,grant_conversation_id,grant_generation
         FROM secret_records WHERE id=?1 AND predecessor_id=?2 AND activation_operation_id=?3
             AND device_id=?4 AND activation_actor_id=?5 AND stage_kind='settings_move'",
        params![successor, predecessor, operation, device, actor],
        |row| match row.get::<_, String>(0)?.as_str() {
            "project" => Ok(EditSelector::Project { project_id: row.get(1)? }),
            "environment" => Ok(EditSelector::Environment { environment_id: row.get(2)? }),
            "agent" => Ok(EditSelector::Agent {
                project_id: row.get(3)?,
                owner_id: row.get(4)?,
                agent_id: row.get(5)?,
                conversation_id: row.get(6)?,
                generation: row.get(7)?,
            }),
            _ => Err(rusqlite::Error::InvalidQuery),
        },
    ).optional()?)
}
