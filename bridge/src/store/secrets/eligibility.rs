//! Shared committed grant scope, availability and Environment precedence.
use crate::secrets::clock::{ClockSnapshot, ClockState, Observation};
use crate::secrets::{Result, SecretCaller, SecretError, MAX_RETAINED_BLOBS};
use rusqlite::{params, Connection, OptionalExtension, Row, Rows, ToSql};
use std::{borrow::Cow, collections::BTreeSet};

/// The partial index bounds reads by the retained vault quota. Retired rows
/// and unbound stages do not participate, even when still present on disk.
pub(super) const LIVE: &str = "attached_at IS NOT NULL AND revoked_at IS NULL AND blob_present=1";

const MATERIAL: &str = "(r.active_blob_id IS NULL OR EXISTS(
    SELECT 1 FROM secret_blob_allocations a WHERE a.physical_id=r.active_blob_id
        AND a.device_id=r.device_id AND a.material_version>=1))";

const TASK_OWNER: &str = "
    secret_task_bindings b
    JOIN tracker_tasks t ON t.id=b.task_id
    JOIN device_project_ids p ON p.path=t.project_key AND p.project_id=b.project_id";
const TASK_BINDING: &str = "
    b.secret_id=r.id AND b.project_id=r.grant_project_id AND b.operation_id=r.message_operation_id";

fn scope_sql() -> String {
    format!("
    r.device_id=?1 AND CASE r.grant_scope
    WHEN 'project' THEN r.grant_project_id=?2 AND (r.stage_kind!='task' OR
        (?7 AND r.attached_at IS NOT NULL AND (r.revoked_at IS NOT NULL OR EXISTS(SELECT 1 FROM {TASK_OWNER} WHERE {TASK_BINDING}))))
    WHEN 'agent' THEN CASE
        WHEN r.stage_kind='thread' AND r.stage_draft_id IS NOT NULL THEN EXISTS(
            SELECT 1 FROM secret_final_bindings b WHERE b.secret_id=r.id AND
                b.operation_id=r.message_operation_id AND b.project_id=?2 AND b.owner_id=?3 AND
                b.agent_id=?4 AND b.conversation_id=?5 AND b.generation=?6)
        ELSE r.grant_agent_id=?4 AND r.grant_conversation_id=?5 AND r.grant_generation=?6 AND
            (r.stage_kind!='settings_move' OR (r.agent_project_id=?2 AND r.agent_owner_id=?3))
        END
    WHEN 'environment' THEN r.grant_environment_id=?8
    ELSE FALSE END")
}

pub(super) struct Audience<'a> {
    pub device: &'a str,
    pub project: &'a str,
    pub owner: &'a str,
    pub agent: &'a str,
    pub conversation: &'a str,
    pub generation: &'a str,
}

impl<'a> From<&'a SecretCaller> for Audience<'a> {
    fn from(caller: &'a SecretCaller) -> Self {
        Self {
            device: &caller.device_id,
            project: &caller.project_id,
            owner: &caller.owner_id,
            agent: &caller.agent_id,
            conversation: &caller.conversation_id,
            generation: &caller.generation,
        }
    }
}

pub(super) struct Scope<'a> {
    audience: Audience<'a>,
    environment: Option<String>,
    tasks: bool,
}

impl<'a> Scope<'a> {
    pub(super) fn resolve(
        connection: &Connection,
        audience: Audience<'a>,
        include_environment: bool,
        include_tasks: bool,
    ) -> Result<Self> {
        let environment = super::membership::current_environment(connection, audience.project)?;
        Ok(Self {
            tasks: include_tasks && environment.is_some(),
            environment: environment.filter(|_| include_environment),
            audience,
        })
    }

    fn params<'s>(&'s self, last: &'s dyn ToSql) -> [&'s dyn ToSql; 9] {
        let a = &self.audience;
        [
            &a.device,
            &a.project,
            &a.owner,
            &a.agent,
            &a.conversation,
            &a.generation,
            &self.tasks,
            &self.environment,
            last,
        ]
    }

    pub(super) fn allows(&self, connection: &Connection, id: &str) -> Result<bool> {
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM secret_records r WHERE r.id=?9 AND {})",
            scope_sql()
        );
        Ok(connection
            .prepare_cached(&sql)?
            .query_row(self.params(&id), |row| row.get(0))?)
    }

    pub(super) fn keys(
        &self,
        connection: &Connection,
        time: &ReadTime<'_>,
    ) -> Result<Vec<(String, i64)>> {
        let overrides = if self.environment.is_some() {
            overrides(
                connection,
                self.audience.device,
                OverrideScope::Project(self.audience.project),
                None,
                time,
            )?
        } else {
            BTreeSet::new()
        };
        let sql = format!(
            "SELECT r.id,r.name,r.attached_at,r.expires_at,r.revision,r.grant_scope='environment'
            FROM secret_records r INDEXED BY secret_effective_live
            WHERE {LIVE} AND {} AND {MATERIAL}
            ORDER BY r.id LIMIT ?9",
            scope_sql()
        );
        let mut statement = connection.prepare_cached(&sql)?;
        let rows = statement.query(self.params(&SCAN_LIMIT))?;
        let mut keys = Vec::new();
        scan(rows, |row| {
            let grant = LiveGrant::from_row(row)?;
            let inherited: bool = row.get(5)?;
            if grant.available(time) && !(inherited && overrides.contains(&grant.name)) {
                keys.push((grant.id, row.get(4)?));
            }
            Ok(())
        })?;
        Ok(keys)
    }
}

const SCAN_LIMIT: i64 = MAX_RETAINED_BLOBS as i64 + 1;

pub(super) enum OverrideScope<'a> {
    Project(&'a str),
    Environment(&'a str),
}

/// Private get asks for one name. The effective and Environment inventory
/// reads use one batched lookup over the same predicate.
pub(super) fn overrides(
    connection: &Connection,
    device: &str,
    scope: OverrideScope<'_>,
    name: Option<&str>,
    time: &ReadTime<'_>,
) -> Result<BTreeSet<String>> {
    let (selector, id) = match scope {
        OverrideScope::Project(project) => ("r.grant_project_id=?2", project),
        OverrideScope::Environment(environment) => ("m.environment_id=?2", environment),
    };
    let name_filter = if name.is_some() {
        "r.name=?3"
    } else {
        "?3 IS NULL"
    };
    let sql = format!(
        "SELECT r.id,r.name,r.attached_at,r.expires_at
         FROM secret_records r INDEXED BY secret_effective_projects
         CROSS JOIN secret_project_membership m ON m.project_id=r.grant_project_id
         WHERE r.device_id=?1 AND {LIVE} AND {MATERIAL} AND r.grant_scope='project'
            AND m.archived=0 AND {selector} AND {name_filter}
            AND (r.stage_kind!='task' OR EXISTS(SELECT 1 FROM {TASK_OWNER} WHERE {TASK_BINDING}))
         LIMIT ?4"
    );
    let mut statement = connection.prepare_cached(&sql)?;
    let rows = statement.query(params![device, id, name, SCAN_LIMIT])?;
    let mut names = BTreeSet::new();
    scan(rows, |row| {
        let grant = LiveGrant::from_row(row)?;
        if grant.available(time) {
            names.insert(grant.name);
        }
        Ok(())
    })?;
    Ok(names)
}

fn scan(mut rows: Rows<'_>, mut visit: impl FnMut(&Row<'_>) -> Result<()>) -> Result<()> {
    for _ in 0..MAX_RETAINED_BLOBS {
        let Some(row) = rows.next()? else {
            return Ok(());
        };
        visit(row)?;
    }
    // An overflow row means the committed metadata exceeds the vault quota.
    // Refuse before reporting coverage, even if filtering discarded every row.
    if rows.next()?.is_some() {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

struct LiveGrant {
    id: String,
    name: String,
    attached_at: i64,
    expires_at: Option<i64>,
}

impl LiveGrant {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            attached_at: row.get(2)?,
            expires_at: row.get(3)?,
        })
    }

    fn available(&self, time: &ReadTime<'_>) -> bool {
        self.expires_at.is_none_or(|expires| {
            !time.observation.rollback
                && expires > time.observation.effective_now
                && time.clock.as_deref().is_none_or(|clock| {
                    !clock.attached_expired(&self.id, self.attached_at, expires, &time.observation)
                })
        })
    }
}

/// Read the service's monotonic calibration without changing it or advancing
/// durable wall high-water. Private release still observes inside its writer.
pub(super) struct ReadTime<'a> {
    clock: Option<Cow<'a, ClockSnapshot>>,
    observation: Observation,
}

impl<'a> ReadTime<'a> {
    pub(super) fn inspect(
        connection: &Connection,
        clock: Option<&ClockState>,
        now: i64,
    ) -> Result<Self> {
        Self::with_clock(
            connection,
            clock.map(|clock| Cow::Owned(clock.snapshot())),
            now,
        )
    }

    pub(super) fn inspect_snapshot(
        connection: &Connection,
        clock: Option<&'a ClockSnapshot>,
        now: i64,
    ) -> Result<Self> {
        Self::with_clock(connection, clock.map(Cow::Borrowed), now)
    }

    fn with_clock(
        connection: &Connection,
        clock: Option<Cow<'a, ClockSnapshot>>,
        now: i64,
    ) -> Result<Self> {
        let highwater = super::records::highwater(connection)?;
        let observation = clock.as_deref().map_or_else(
            || Observation {
                now,
                effective_now: now.max(highwater),
                monotonic: 0,
                rollback: now < highwater,
            },
            |clock| clock.inspect(highwater),
        );
        if observation.now < 0 {
            return Err(SecretError::Unavailable);
        }
        Ok(Self { clock, observation })
    }

    pub(super) fn observed(clock: &ClockState, observation: Observation) -> Self {
        Self {
            clock: Some(Cow::Owned(clock.snapshot())),
            observation,
        }
    }

    pub(super) fn server_now(&self) -> i64 {
        self.observation.effective_now
    }
}

pub(super) fn task_owner(
    connection: &Connection,
    id: &str,
) -> Result<Option<(String, Option<String>)>> {
    Ok(connection
        .prepare_cached(&format!(
            "SELECT b.task_id,b.comment_id FROM secret_records r CROSS JOIN {TASK_OWNER}
             WHERE r.id=?1 AND {TASK_BINDING}"
        ))?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?)
}
