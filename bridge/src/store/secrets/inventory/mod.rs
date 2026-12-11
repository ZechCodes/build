//! Internal device-user inventory over a committed metadata snapshot.
mod effective;
pub(in crate::store) mod projection;
mod rows;

use super::{
    eligibility::{self, OverrideScope, ReadTime},
    metadata,
};
use crate::api::v1::secrets::{default_limit, SecretScope};
use crate::secrets::clock::{ClockReadSource, ClockState};
use crate::secrets::{Result, SecretError};
use crate::store::{ReadTransaction, StoreWriter};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

pub use rows::{
    InventoryGrant, InventoryOrigin, InventoryRecipient, InventoryRow, InventorySource,
};

#[derive(Deserialize, Serialize)]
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
    Agent {
        project_id: String,
        owner_id: String,
        agent_id: String,
        conversation_id: String,
        generation: String,
        #[serde(default)]
        include_task_attachments: bool,
        #[serde(default)]
        include_environment: bool,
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

#[derive(Deserialize, Serialize)]
pub struct InventoryCoverage {
    #[serde(flatten)]
    audience: InventoryAudience,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret_ids: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
enum InventoryAudience {
    Project {
        project_id: String,
        include_task_attachments: bool,
    },
    Agent {
        project_id: String,
        #[serde(flatten)]
        recipient: InventoryRecipient,
        include_task_attachments: bool,
        include_environment: bool,
    },
    Environment {
        environment_id: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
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
            Self::Agent {
                project_id,
                owner_id,
                agent_id,
                conversation_id,
                generation,
                include_task_attachments,
                include_environment,
                secret_ids,
                limit,
                after,
            } => (
                InventoryAudience::Agent {
                    project_id: scope_id(project_id)?,
                    recipient: InventoryRecipient {
                        owner_id: scope_id(owner_id)?,
                        agent_id: scope_id(agent_id)?,
                        conversation_id: scope_id(conversation_id)?,
                        generation: scope_id(generation)?,
                    },
                    include_task_attachments: *include_task_attachments,
                    include_environment: *include_environment,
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
            InventoryAudience::Agent { project_id, .. } => ("agent", project_id),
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

    fn depends_on_membership(&self) -> bool {
        match self.audience {
            InventoryAudience::Project { .. } => false,
            InventoryAudience::Environment { .. } => true,
            InventoryAudience::Agent {
                include_task_attachments,
                include_environment,
                ..
            } => include_task_attachments || include_environment,
        }
    }

    fn authority(&self) -> SecretScope {
        match &self.audience {
            InventoryAudience::Project { project_id, .. }
            | InventoryAudience::Agent { project_id, .. } => SecretScope {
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
        read(self.connection(), self.secret_retries, device, query, None)
    }

    pub(crate) fn secret_inventory_with_clock(
        &self,
        device: &str,
        query: &InventoryQuery,
        clock: &ClockReadSource,
    ) -> Result<InventoryPage> {
        read(
            self.connection(),
            self.secret_retries,
            device,
            query,
            Some(clock),
        )
    }
}

impl StoreWriter {
    pub fn secret_inventory_page(
        &self,
        device: &str,
        query: &InventoryQuery,
    ) -> Result<InventoryPage> {
        self.inventory_snapshot(device, query, None)
    }

    pub(crate) fn secret_inventory_with_clock(
        &self,
        device: &str,
        query: &InventoryQuery,
        clock: &ClockState,
    ) -> Result<InventoryPage> {
        self.inventory_snapshot(device, query, Some(&clock.read_source()))
    }

    fn inventory_snapshot(
        &self,
        device: &str,
        query: &InventoryQuery,
        clock: Option<&ClockReadSource>,
    ) -> Result<InventoryPage> {
        let connection = self.connection();
        let transaction = connection.unchecked_transaction()?;
        let page = read(
            &transaction,
            Some(&self.secret_read_retries),
            device,
            query,
            clock,
        )?;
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
    clock: Option<&ClockReadSource>,
) -> Result<InventoryPage> {
    read_snapshot(connection, retries, device, query, clock, metadata::now())
}

#[cfg(test)]
fn read_at(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    query: &InventoryQuery,
    now: i64,
) -> Result<InventoryPage> {
    read_snapshot(connection, retries, device, query, None, now)
}

fn read_snapshot(
    connection: &Connection,
    retries: Option<&super::SecretReadRetries>,
    device: &str,
    query: &InventoryQuery,
    clock: Option<&ClockReadSource>,
    now: i64,
) -> Result<InventoryPage> {
    let (coverage, limit, cursor) = query.parts()?;
    crate::secrets::validate_text(device)?;
    authorize_coverage(connection, retries, &coverage)?;
    // Authorization pins the SQLite view before we copy its clock calibration.
    let calibration = clock.map(ClockReadSource::snapshot);
    let time = ReadTime::inspect_snapshot(connection, calibration.as_ref(), now)?;
    let server_now = time.server_now();
    let (basis, secrets) = match &coverage.audience {
        InventoryAudience::Agent { .. } => {
            clock.ok_or(SecretError::Unavailable)?;
            effective::page(connection, device, &coverage, cursor, limit, &time)?
        }
        _ => management_page(connection, device, &coverage, cursor, limit, &time)?,
    };
    finish_page(coverage, limit, basis, server_now, secrets)
}

fn authorize(
    connection: &Connection,
    coverage: &InventoryCoverage,
    scope: &SecretScope,
) -> Result<()> {
    metadata::authorize(connection, scope)?;
    if matches!(coverage.audience, InventoryAudience::Agent { .. }) {
        super::membership::authorize_active_project(connection, &scope.project_id)
            .map_err(|_| SecretError::Unavailable)?;
        if coverage.depends_on_membership() && !super::membership::clean(connection)? {
            return Err(SecretError::Unavailable);
        }
    }
    Ok(())
}

fn management_page(
    connection: &Connection,
    device: &str,
    coverage: &InventoryCoverage,
    cursor: Option<&str>,
    limit: usize,
    time: &ReadTime<'_>,
) -> Result<(String, Vec<InventoryRow>)> {
    let now = time.server_now();
    let mut basis = basis(connection, device, coverage, now)?;
    let overrides = match &coverage.audience {
        InventoryAudience::Environment { environment_id } => {
            let names = eligibility::overrides(
                connection,
                device,
                OverrideScope::Environment(environment_id),
                None,
                time,
            )?;
            basis = metadata::query_digest((&basis, &names))?;
            Some(names)
        }
        _ => None,
    };
    let after = position(cursor, &basis, now)?;
    let mut secrets = rows::page(connection, device, coverage, &after, limit + 1, now)?;
    if let Some(names) = overrides {
        for row in &mut secrets {
            row.overridden = Some(names.contains(&row.name));
        }
    }
    Ok((basis, secrets))
}

fn finish_page(
    coverage: InventoryCoverage,
    limit: usize,
    basis: String,
    server_now: i64,
    mut secrets: Vec<InventoryRow>,
) -> Result<InventoryPage> {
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
        coverage.depends_on_membership(),
        authorize(connection, coverage, &authority),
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
    let incarnation = incarnation(connection)?;
    metadata::query_digest((
        "settings-inventory/id-asc/v2",
        incarnation,
        device,
        coverage,
        primary,
        tasks,
    ))
}

fn incarnation(connection: &Connection) -> Result<String> {
    Ok(connection.query_row(
        "SELECT value FROM meta WHERE key='sync_incarnation'",
        [],
        |row| row.get(0),
    )?)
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
