//! The metadata needed to invalidate a grant's audience after commit.
use crate::secrets::Result;
use rusqlite::{Connection, Transaction};

#[derive(Clone, Eq, PartialEq, Ord, PartialOrd)]
pub(crate) enum SecretAudience {
    Project {
        project_id: String,
        override_environment: Option<String>,
    },
    Environment {
        environment_id: String,
    },
    Agent {
        project_id: Option<String>,
        owner_id: String,
        conversation_id: String,
        generation: String,
    },
}

#[derive(Clone)]
pub(crate) struct SecretChange {
    pub audience: SecretAudience,
    pub secret_id: String,
    pub revision: i64,
}

impl SecretChange {
    /// Capture each affected ID separately inside the committing transaction.
    /// For a retirement, capture before changing the row or its ownership.
    pub(crate) fn capture(tx: &Transaction<'_>, id: &str) -> Result<Self> {
        capture(tx, id)
    }

    pub(super) fn retired(mut self) -> Result<Self> {
        self.revision = self
            .revision
            .checked_add(1)
            .ok_or(crate::secrets::SecretError::Invalid)?;
        Ok(self)
    }
}

fn capture(connection: &Connection, id: &str) -> Result<SecretChange> {
    Ok(connection.prepare_cached(
        "SELECT r.grant_scope, r.grant_project_id, r.grant_environment_id, i.scope_id,
             COALESCE(f.owner_id,r.agent_owner_id,r.stage_owner_id),
             COALESCE(f.conversation_id,r.grant_conversation_id),
             COALESCE(f.generation,r.grant_generation), m.environment_id, r.revision
         FROM secret_records r
         LEFT JOIN secret_inventory_index i ON i.secret_id=r.id
         LEFT JOIN secret_final_bindings f ON f.secret_id=r.id AND f.operation_id=r.message_operation_id
         LEFT JOIN secret_project_membership m ON m.project_id=r.grant_project_id
             AND m.archived=0 AND r.attached_at IS NOT NULL
         WHERE r.id=?1",
    )?.query_row([id], |row| {
        let audience = match row.get::<_, String>(0)?.as_str() {
            "project" => SecretAudience::Project {
                project_id: row.get(1)?,
                override_environment: row.get(7)?,
            },
            "environment" => SecretAudience::Environment { environment_id: row.get(2)? },
            "agent" => SecretAudience::Agent {
                project_id: row.get(3)?,
                owner_id: row.get(4)?,
                conversation_id: row.get(5)?,
                generation: row.get(6)?,
            },
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        Ok(SecretChange { audience, secret_id: id.into(), revision: row.get(8)? })
    })?)
}
