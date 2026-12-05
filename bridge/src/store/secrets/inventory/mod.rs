//! Internal device-user inventory over a committed metadata snapshot.
pub(in crate::store) mod projection;
mod rows;

use super::{metadata, records};
use crate::api::v1::secrets::{default_limit, SecretScope};
use crate::secrets::{Result, SecretError};
use crate::store::{ReadTransaction, StoreWriter};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

pub use rows::{
    InventoryGrant, InventoryOrigin, InventoryRecipient, InventoryRow, InventorySource,
};

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum InventoryQuery {
    Project {
        project_id: String,
        #[serde(default)]
        include_task_attachments: bool,
        #[serde(default)]
        secret_ids: Option<Vec<String>>,
        #[serde(default = "default_limit")]
        limit: usize,
        #[serde(default)]
        after: Option<String>,
    },
    Environment {
        environment_id: String,
        #[serde(default)]
        secret_ids: Option<Vec<String>>,
        #[serde(default = "default_limit")]
        limit: usize,
        #[serde(default)]
        after: Option<String>,
    },
}

#[derive(Serialize)]
pub struct InventoryCoverage {
    #[serde(flatten)]
    audience: InventoryAudience,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret_ids: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum InventoryAudience {
    Project {
        project_id: String,
        include_task_attachments: bool,
    },
    Environment {
        environment_id: String,
    },
}

#[derive(Serialize)]
pub struct InventoryPage {
    pub secrets: Vec<InventoryRow>,
    pub coverage: InventoryCoverage,
    pub basis: String,
    pub server_now: i64,
    pub next: Option<String>,
}

impl InventoryQuery {
    fn parts(&self) -> Result<(InventoryCoverage, usize, Option<&str>)> {
        let (audience, secret_ids, limit, after) = match self {
            Self::Project {
                project_id,
                include_task_attachments,
                secret_ids,
                limit,
                after,
            } => (
                InventoryAudience::Project {
                    project_id: scope_id(project_id)?,
                    include_task_attachments: *include_task_attachments,
                },
                secret_ids,
                *limit,
                after.as_deref(),
            ),
            Self::Environment {
                environment_id,
                secret_ids,
                limit,
                after,
            } => (
                InventoryAudience::Environment {
                    environment_id: scope_id(environment_id)?,
                },
                secret_ids,
                *limit,
                after.as_deref(),
            ),
        };
        if !(1..=100).contains(&limit) {
            return Err(SecretError::Invalid);
        }
        Ok((
            InventoryCoverage {
                audience,
                secret_ids: secret_ids.as_deref().map(bounded_ids).transpose()?,
            },
            limit,
            after,
        ))
    }
}

fn scope_id(id: &str) -> Result<String> {
    crate::secrets::validate_text(id)?;
    Ok(id.to_owned())
}

fn bounded_ids(ids: &[String]) -> Result<Vec<String>> {
    if ids.len() > 100 {
        return Err(SecretError::Invalid);
    }
    for id in ids {
        crate::secrets::validate_id(id)?;
    }
    let mut ids = ids.to_vec();
    ids.sort_unstable();
    ids.dedup();
    Ok(ids)
}

impl InventoryCoverage {
    fn lane(&self) -> (&str, &str) {
        match &self.audience {
            InventoryAudience::Project { project_id, .. } => ("project", project_id),
            InventoryAudience::Environment { environment_id } => ("environment", environment_id),
        }
    }

    fn task_lane(&self) -> Option<&str> {
        match &self.audience {
            InventoryAudience::Project {
                include_task_attachments: true,
                ..
            } => Some("task"),
            _ => None,
        }
    }

    fn authority(&self) -> SecretScope {
        match &self.audience {
            InventoryAudience::Project { project_id, .. } => SecretScope {
                project_id: project_id.clone(),
                environment_id: None,
                stage: None,
                task_attachments: false,
                task_stage: None,
            },
            InventoryAudience::Environment { environment_id } => SecretScope {
                project_id: String::new(),
                environment_id: Some(environment_id.clone()),
                stage: None,
                task_attachments: false,
                task_stage: None,
            },
        }
    }
}

impl ReadTransaction<'_> {
    pub fn secret_inventory_page(
        &self,
        device: &str,
        query: &InventoryQuery,
    ) -> Result<InventoryPage> {
        read(self.connection(), self.secret_retries, device, query)
    }
}

impl StoreWriter {
    pub fn secret_inventory_page(
        &self,
        device: &str,
        query: &InventoryQuery,
    ) -> Result<InventoryPage> {
        let connection = self.connection();
        let transaction = connection.unchecked_transaction()?;
        let page = read(&transaction, Some(&self.secret_read_retries), device, query)?;
        transaction.commit()?;
        Ok(page)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    after: String,
    observed_at: i64,
}

fn read(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    query: &InventoryQuery,
) -> Result<InventoryPage> {
    read_at(connection, retries, device, query, metadata::now())
}

fn read_at(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    query: &InventoryQuery,
    now: i64,
) -> Result<InventoryPage> {
    let (coverage, limit, cursor) = query.parts()?;
    crate::secrets::validate_text(device)?;
    authorize_coverage(connection, retries, &coverage)?;
    let server_now = now.max(records::highwater(connection)?);
    let basis = basis(connection, device, &coverage, server_now)?;
    let after = position(cursor, &basis, server_now)?;
    let mut secrets = rows::page(connection, device, &coverage, &after, limit + 1, server_now)?;
    let has_more = secrets.len() > limit;
    secrets.truncate(limit);
    let next = secrets
        .last()
        .filter(|_| has_more)
        .map(|row| {
            metadata::encode_cursor(
                basis.clone(),
                Position {
                    after: row.secret_id.clone(),
                    observed_at: server_now,
                },
            )
        })
        .transpose()?;
    Ok(InventoryPage {
        secrets,
        coverage,
        basis,
        server_now,
        next,
    })
}

pub(super) fn source_row(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    source: &InventorySource,
    secret_id: &str,
    now: i64,
) -> Result<InventoryRow> {
    crate::secrets::validate_text(device)?;
    crate::secrets::validate_id(secret_id)?;
    let audience = match source {
        InventorySource::Project { project_id }
        | InventorySource::Agent { project_id }
        | InventorySource::Task { project_id } => InventoryAudience::Project {
            project_id: project_id.clone(),
            include_task_attachments: matches!(source, InventorySource::Task { .. }),
        },
        InventorySource::Environment { environment_id } => InventoryAudience::Environment {
            environment_id: environment_id.clone(),
        },
    };
    let coverage = InventoryCoverage {
        audience,
        secret_ids: Some(vec![secret_id.to_owned()]),
    };
    authorize_coverage(connection, retries, &coverage)?;
    rows::page(connection, device, &coverage, "", 1, now)?
        .into_iter()
        .find(|row| &row.source == source)
        .ok_or(SecretError::Unavailable)
}

fn authorize_coverage(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    coverage: &InventoryCoverage,
) -> Result<()> {
    let authority = coverage.authority();
    metadata::remember_refusal(
        connection,
        retries,
        &authority,
        authority.environment_id.is_some(),
        metadata::authorize(connection, &authority),
    )
}

fn position(cursor: Option<&str>, basis: &str, server_now: i64) -> Result<String> {
    let Some(cursor) = cursor else {
        return Ok(String::new());
    };
    let position: Position = metadata::decode_cursor(cursor, basis)?;
    crate::secrets::validate_id(&position.after)?;
    if !(0..=server_now).contains(&position.observed_at) {
        return Err(SecretError::Invalid);
    }
    Ok(position.after)
}

fn basis(
    connection: &Connection,
    device: &str,
    coverage: &InventoryCoverage,
    now: i64,
) -> Result<String> {
    let (lane, scope) = coverage.lane();
    let primary = lane_basis(connection, device, lane, scope, now)?;
    let tasks = coverage
        .task_lane()
        .map(|lane| lane_basis(connection, device, lane, scope, now))
        .transpose()?;
    let incarnation = connection.query_row(
        "SELECT value FROM meta WHERE key='sync_incarnation'",
        [],
        |row| row.get::<_, String>(0),
    )?;
    metadata::query_digest((
        "settings-inventory/id-asc/v1",
        incarnation,
        device,
        coverage,
        primary,
        tasks,
    ))
}

fn lane_basis(
    connection: &Connection,
    device: &str,
    lane: &str,
    scope: &str,
    now: i64,
) -> Result<(i64, i64, Option<i64>)> {
    Ok(connection.query_row(
        "SELECT
            COALESCE((SELECT revision FROM secret_inventory_versions WHERE device_id=?1 AND lane=?2 AND scope_id=?3),0),
            COALESCE((SELECT revision FROM secret_inventory_versions WHERE device_id='' AND lane=?2 AND scope_id=?3),0),
            (SELECT transition_at FROM secret_inventory_index INDEXED BY secret_inventory_transition
                WHERE device_id=?1 AND lane=?2 AND scope_id=?3 AND transition_at>?4
                ORDER BY transition_at LIMIT 1)",
        params![device, lane, scope, now],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?)
}

#[cfg(test)]
mod tests;
