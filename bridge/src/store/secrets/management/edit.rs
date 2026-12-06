//! Exact source, archive and recipient predicates shared across both edit phases.
pub(crate) mod move_grant;
pub(crate) mod settlement;

use super::super::{membership, records};
use super::{authorize, ManagementTarget};
use crate::secrets::upload::{EditContext, EditDestination, EditSelector};
use crate::secrets::{Result, SecretError};
use crate::store::{secrets::inventory::InventorySource, StoreWriter};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

impl StoreWriter {
    pub(crate) fn inspect_secret_edit<T>(
        &self,
        check: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        let conn = self.connection();
        let tx = conn.unchecked_transaction()?;
        let evidence = check(&tx)?;
        tx.commit()?;
        Ok(evidence)
    }
}

pub(crate) fn edit_source(
    conn: &Connection,
    device: &str,
    actor: &str,
    source: &EditSelector,
    secret_id: &str,
    now: i64,
) -> Result<ManagementTarget> {
    let target = authorize(
        conn,
        None,
        device,
        actor,
        &inventory_source(source),
        secret_id,
        now,
    )?;
    if let EditSelector::Agent {
        owner_id,
        agent_id,
        conversation_id,
        generation,
        ..
    } = source
    {
        let recipient = target
            .row
            .recipient
            .as_ref()
            .ok_or(SecretError::Unavailable)?;
        if (
            &recipient.owner_id,
            &recipient.agent_id,
            &recipient.conversation_id,
            &recipient.generation,
        ) != (owner_id, agent_id, conversation_id, generation)
        {
            return Err(SecretError::Unavailable);
        }
    }
    Ok(target)
}

pub(crate) fn edit_highwater(conn: &Connection) -> Result<i64> {
    records::highwater(conn)
}

pub(crate) fn require_edit_source_active(conn: &Connection, source: &EditSelector) -> Result<()> {
    if let Some(project) = project_of(source) {
        membership::authorize_active_project(conn, project)?;
        if !membership::current_project(conn, project)? {
            return Err(SecretError::Unavailable);
        }
    }
    if !membership::clean(conn)? {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

pub(crate) fn authorize_edit_recipients(conn: &Connection, context: &EditContext) -> Result<()> {
    require_live_agent(conn, &context.source)?;
    let EditDestination::Set { grant } = &context.destination else {
        return Ok(());
    };
    require_edit_source_active(conn, grant)?;
    require_related_grant(conn, &context.source, grant)?;
    require_live_agent(conn, grant)
}

fn require_live_agent(conn: &Connection, selector: &EditSelector) -> Result<()> {
    if let EditSelector::Agent {
        project_id,
        owner_id,
        agent_id,
        conversation_id,
        generation,
    } = selector
    {
        require_current_recipient(
            conn,
            project_id,
            owner_id,
            agent_id,
            conversation_id,
            generation,
        )?;
    }
    Ok(())
}

pub(crate) fn same_grant(source: &EditSelector, destination: &EditDestination) -> bool {
    let EditDestination::Set { grant } = destination else {
        return true;
    };
    source == grant
        || matches!(
            (source, grant),
            (EditSelector::TaskAttachments { project_id: source }, EditSelector::Project { project_id: destination })
                if source == destination
        )
}

fn require_related_grant(
    conn: &Connection,
    source: &EditSelector,
    grant: &EditSelector,
) -> Result<()> {
    let related = match (source, grant) {
        (EditSelector::Environment { environment_id }, _) => project_of(grant)
            .map(|project| membership::environment_allows(conn, project, environment_id))
            .transpose()?
            .unwrap_or(false),
        (_, EditSelector::Environment { environment_id }) => project_of(source)
            .map(|project| membership::environment_allows(conn, project, environment_id))
            .transpose()?
            .unwrap_or(false),
        _ => project_of(source) == project_of(grant),
    };
    if related {
        Ok(())
    } else {
        Err(SecretError::Unavailable)
    }
}

fn project_of(source: &EditSelector) -> Option<&str> {
    match source {
        EditSelector::Project { project_id }
        | EditSelector::TaskAttachments { project_id }
        | EditSelector::Agent { project_id, .. } => Some(project_id),
        EditSelector::Environment { .. } => None,
    }
}

fn inventory_source(source: &EditSelector) -> InventorySource {
    match source {
        EditSelector::Project { project_id } => InventorySource::Project {
            project_id: project_id.clone(),
        },
        EditSelector::TaskAttachments { project_id } => InventorySource::Task {
            project_id: project_id.clone(),
        },
        EditSelector::Agent { project_id, .. } => InventorySource::Agent {
            project_id: project_id.clone(),
        },
        EditSelector::Environment { environment_id } => InventorySource::Environment {
            environment_id: environment_id.clone(),
        },
    }
}

fn require_current_recipient(
    conn: &Connection,
    project: &str,
    owner: &str,
    id: &str,
    conversation: &str,
    generation: &str,
) -> Result<()> {
    let agent = current_agent(conn, project, id)?;
    if agent.0 != owner || agent.1.conversation_id() != conversation {
        return Err(SecretError::Unavailable);
    }
    let canonical = if id == conversation {
        agent
    } else {
        current_agent(conn, project, conversation)?
    };
    if canonical.1.conversation_id() != conversation || canonical.1.thread.id != generation {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

fn current_agent(
    conn: &Connection,
    project: &str,
    id: &str,
) -> Result<(String, crate::agent::Agent)> {
    let (owner, record): (String, String) = conn
        .query_row(
            "SELECT a.owner_id, a.record FROM agents a
         JOIN device_owner_projects o ON o.owner_id=a.owner_id
         JOIN device_project_ids p ON p.path=o.project_path
         WHERE a.id=?1 AND p.project_id=?2",
            params![id, project],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or(SecretError::Unavailable)?;
    let agent: crate::agent::Agent =
        serde_json::from_str(&record).map_err(|_| SecretError::Unavailable)?;
    if agent.id != id || agent.state == crate::agent::AgentLifecycle::Ended {
        return Err(SecretError::Unavailable);
    }
    Ok((owner, agent))
}
