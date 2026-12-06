use super::{
    incarnation, metadata, position, rows, InventoryAudience, InventoryCoverage, InventoryRow,
};
use crate::secrets::{Result, SecretError};
use crate::store::secrets::{
    eligibility::{Audience, ReadTime, Scope},
    release,
};
use rusqlite::Connection;

pub(super) fn page(
    connection: &Connection,
    device: &str,
    coverage: &InventoryCoverage,
    cursor: Option<&str>,
    limit: usize,
    time: &ReadTime<'_>,
) -> Result<(String, Vec<InventoryRow>)> {
    let InventoryAudience::Agent {
        project_id,
        recipient,
        include_environment,
        include_task_attachments,
    } = &coverage.audience
    else {
        return Err(SecretError::Invalid);
    };
    let member = release::committed_recipient(connection, project_id, &recipient.agent_id)?
        .filter(|member| {
            member.owner == recipient.owner_id
                && member.conversation == recipient.conversation_id
                && member.generation == recipient.generation
        })
        .ok_or(SecretError::Unavailable)?;
    let audience = Audience {
        device,
        project: project_id,
        owner: &member.owner,
        agent: &recipient.agent_id,
        conversation: &member.conversation,
        generation: &member.generation,
    };
    let scope = Scope::resolve(
        connection,
        audience,
        *include_environment,
        *include_task_attachments,
    )?;
    let mut keys = scope.keys(connection, time)?;
    if let Some(filter) = &coverage.secret_ids {
        keys.retain(|(id, _)| filter.binary_search(id).is_ok());
    }

    // This basis covers the eligible IDs before slicing, so both a disappearing
    // grant and a newly unshadowed row invalidate a cursor at either clock's deadline.
    let basis = metadata::query_digest((
        "settings-effective/id-asc/v2",
        incarnation(connection)?,
        device,
        coverage,
        &member.canonical_owner,
        member.generation_revision,
        // Registry and membership changes affect the selected project, even
        // when the eligible IDs happen to be identical.
        project_authority_revision(connection, project_id)?,
        &keys,
    ))?;
    let after = position(cursor, &basis, time.server_now())?;
    let ids = keys
        .iter()
        .map(|(id, _)| id.as_str())
        .filter(|id| *id > after.as_str())
        .take(limit + 1)
        .collect::<Vec<_>>();
    let rows = rows::selected(connection, project_id, recipient, &ids, time.server_now())?;
    Ok((basis, rows))
}

fn project_authority_revision(connection: &Connection, project_id: &str) -> Result<i64> {
    Ok(connection.query_row(
        "SELECT COALESCE((SELECT revision FROM secret_inventory_versions
            WHERE device_id='' AND lane='project' AND scope_id=?1),0)",
        [project_id],
        |row| row.get(0),
    )?)
}
