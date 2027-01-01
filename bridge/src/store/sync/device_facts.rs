//! Compact directory facts, captured from owned records without their history.
use crate::{agent::Agent, alert::AttentionLevel, models::ModelChoice, store::StoreError};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

const FACTS_DIRTY: &str = "device_agent_facts";
pub(super) fn mark_unavailable(conn: &Connection, id: &str) -> Result<(), StoreError> {
    super::device::mark_dirty(conn, FACTS_DIRTY, id, super::now_ms())?;
    Ok(())
}
fn clear_marker(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let generation: Option<i64> = conn
        .prepare_cached("SELECT generation FROM sync_dirty WHERE kind=?1 AND key=?2")?
        .query_row(params![FACTS_DIRTY, id], |row| row.get(0))
        .optional()?;
    if let Some(generation) = generation {
        conn.prepare_cached("DELETE FROM sync_dirty WHERE kind=?1 AND key=?2 AND generation=?3")?
            .execute(params![FACTS_DIRTY, id, generation])?;
    }
    Ok(())
}

/// Recover only dirty directory facts, with a bounded publication transaction.
/// Completed upgrade backfills need not be restarted or revisit transcripts.
pub(super) fn repair_missing(conn: &mut Connection) -> Result<(), StoreError> {
    loop {
        let tx = conn.transaction()?;
        let markers = tx
            .prepare_cached(
                "SELECT key,generation FROM sync_dirty WHERE kind=?1 ORDER BY key LIMIT 128",
            )?
            .query_map([FACTS_DIRTY], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        if markers.is_empty() {
            return Ok(());
        }
        for (id, generation) in markers {
            if repair_marker(&tx, &id, generation)? {
                super::device_producers::touch_agent(&tx, &id)?;
            }
        }
        let mut batch = super::PublicationBatch::default();
        super::device_producers::collect(&tx, &mut batch)?;
        batch.publish(&tx, super::now_ms())?;
        tx.commit()?;
    }
}

pub(super) fn repair_marker(
    tx: &Transaction<'_>,
    id: &str,
    generation: i64,
) -> Result<bool, StoreError> {
    let current: Option<i64> = tx
        .prepare_cached("SELECT generation FROM sync_dirty WHERE kind=?1 AND key=?2")?
        .query_row(params![FACTS_DIRTY, id], |row| row.get(0))
        .optional()?;
    if current != Some(generation) {
        return Ok(false);
    }
    let exists: bool = tx
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?1)")?
        .query_row([id], |row| row.get(0))?;
    if exists {
        backfill(tx, id)?;
    } else {
        tx.prepare_cached("DELETE FROM device_agent_facts WHERE agent_id=?1")?
            .execute([id])?;
    }
    tx.prepare_cached("DELETE FROM sync_dirty WHERE kind=?1 AND key=?2 AND generation=?3")?
        .execute(params![FACTS_DIRTY, id, generation])?;
    Ok(true)
}

#[derive(Deserialize, Serialize)]
pub(super) struct AgentFacts {
    pub id: String,
    pub owner_id: String,
    pub conversation_id: String,
    pub choice: ModelChoice,
    pub choice_revision: u64,
    pub ordinal: u32,
    pub created_at: String,
    pub topic: Option<String>,
    pub name: Option<String>,
    pub created_by: Option<String>,
    pub watched: bool,
    /// Absent on facts written before levels: `watched` says it all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    level: Option<AttentionLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze: Option<crate::snooze::Snooze>,
    /// The user's Inbox placement, independent of the notification level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox_pinned_at: Option<String>,
    pub watch_started_after: u64,
    pub thread_id: String,
    pub thread_generation_revision: String,
}
impl AgentFacts {
    pub fn conversation_id(&self) -> &str {
        &self.conversation_id
    }
    pub fn level(&self) -> AttentionLevel {
        self.level
            .filter(|level| level.watches_agent() == self.watched)
            .unwrap_or_else(|| AttentionLevel::from_watch(self.watched))
    }
}
fn display(text: &Option<String>) -> Option<String> {
    text.as_ref().map(|text| text.chars().take(256).collect())
}
pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS device_agent_facts(agent_id TEXT PRIMARY KEY,record TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS device_owner_pins(owner_id TEXT PRIMARY KEY,pinned_agent_id TEXT) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS device_owner_projects(owner_id TEXT PRIMARY KEY,project_path TEXT NOT NULL,workspace_path TEXT) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS device_owners_project ON device_owner_projects(project_path,owner_id);
        CREATE INDEX IF NOT EXISTS device_owners_workspace ON device_owner_projects(workspace_path,owner_id);
        CREATE TABLE IF NOT EXISTS device_workspace_roots(root TEXT PRIMARY KEY,workspace_id TEXT NOT NULL) WITHOUT ROWID;")?;
    Ok(())
}

/// The recorded pin is owner authority, independent of roster order and role
/// hints. A save publishes this beside both changed identity rows atomically.
pub(in crate::store) fn seed_pin(
    conn: &Connection,
    owner: &str,
    pin: Option<&str>,
) -> Result<(), StoreError> {
    if !pins_installed(conn)? {
        return Ok(());
    }
    let changed = conn.prepare_cached("INSERT INTO device_owner_pins VALUES(?1,?2) ON CONFLICT(owner_id) DO UPDATE SET pinned_agent_id=?2 WHERE pinned_agent_id IS NOT excluded.pinned_agent_id")?
        .execute(params![owner,pin])?;
    if changed > 0 {
        super::device_families::touch_retained(conn, "owner", owner)?;
        super::device_producers::touch_owner(conn, owner)?;
    }
    Ok(())
}

fn pins_installed(conn: &Connection) -> Result<bool, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='device_owner_pins')",
        )?
        .query_row([], |row| row.get(0))?)
}

fn backfill_pin(conn: &Connection, owner: &str) -> Result<(), StoreError> {
    let pin: Option<Option<String>> = conn
        .prepare_cached(
            "SELECT json_extract(record,'$.pinned_agent_id') FROM implementations WHERE id=?1",
        )?
        .query_row([owner], |row| row.get(0))
        .optional()?;
    seed_pin(conn, owner, pin.flatten().as_deref())
}
fn installed(conn: &Connection) -> Result<bool, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='device_agent_facts')",
        )?
        .query_row([], |row| row.get(0))?)
}
pub(in crate::store) fn seed_agent(
    conn: &Connection,
    owner: &str,
    agent: &Agent,
) -> Result<(), StoreError> {
    if !installed(conn)? {
        return Ok(());
    }
    let facts = AgentFacts {
        id: agent.id.clone(),
        owner_id: owner.to_owned(),
        conversation_id: agent.conversation_id().to_owned(),
        choice: agent.choice.clone(),
        choice_revision: agent.choice_revision,
        ordinal: agent.ordinal,
        created_at: agent.created_at.clone(),
        topic: display(&agent.topic),
        name: display(&agent.name),
        created_by: agent.created_by.clone(),
        watched: agent.watched,
        level: Some(agent.level()),
        inbox_pinned_at: agent.inbox_pinned_at.clone(),
        snooze: agent.snooze.clone(),
        watch_started_after: agent.watch_started_after,
        thread_id: agent.thread.id.clone(),
        thread_generation_revision: agent.thread.generation_revision.to_string(),
    };
    conn.prepare_cached("INSERT INTO device_agent_facts VALUES(?1,?2) ON CONFLICT(agent_id) DO UPDATE SET record=?2 WHERE record IS NOT excluded.record")?.execute(params![agent.id,serde_json::to_string(&facts).expect("device facts")])?;
    clear_marker(conn, &agent.id)
}
pub(in crate::store) fn seed_owner(
    conn: &Connection,
    id: &str,
    project: &str,
    workspace: Option<&str>,
) -> Result<(), StoreError> {
    if installed(conn)? {
        let changed = conn.prepare_cached("INSERT INTO device_owner_projects VALUES(?1,?2,?3) ON CONFLICT(owner_id) DO UPDATE SET project_path=?2,workspace_path=?3 WHERE project_path IS NOT excluded.project_path OR workspace_path IS NOT excluded.workspace_path")?.execute(params![id,project,workspace])?;
        if changed > 0 {
            super::device_producers::touch_owner(conn, id)?;
        }
    }
    Ok(())
}
pub(super) fn backfill(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let (owner,raw):(String,String)=conn.prepare_cached("SELECT owner_id,json_object(
        'id',id,'owner_id',owner_id,'conversation_id',COALESCE(json_extract(record,'$.conversation_id'),id),
        'choice',json(COALESCE(json_extract(record,'$.choice'),'{}')),'choice_revision',COALESCE(json_extract(record,'$.choice_revision'),0),
        'ordinal',ordinal,'created_at',json_extract(record,'$.created_at'),'topic',json_extract(record,'$.topic'),'name',json_extract(record,'$.name'),
        'created_by',json_extract(record,'$.created_by'),'watched',json(CASE COALESCE(json_extract(record,'$.watched'),1) WHEN 0 THEN 'false' ELSE 'true' END),
        'level',json_extract(record,'$.level'),
        'inbox_pinned_at',json_extract(record,'$.inbox_pinned_at'),
        'snooze',json(json_extract(record,'$.snooze')),
        'watch_started_after',COALESCE(json_extract(record,'$.watch_started_after'),0),'thread_id',COALESCE(json_extract(record,'$.thread.id'),'thread:'||id),
        'thread_generation_revision',''||COALESCE(record -> '$.thread.generation_revision','0')) FROM agents WHERE id=?1")?.query_row([id],|row|Ok((row.get(0)?,row.get(1)?)))?;
    let mut facts: AgentFacts =
        serde_json::from_str(&raw).map_err(|source| StoreError::Corrupt {
            path: format!("agents/{id}").into(),
            source,
        })?;
    facts.topic = display(&facts.topic);
    facts.name = display(&facts.name);
    conn.prepare_cached("INSERT INTO device_agent_facts VALUES(?1,?2) ON CONFLICT(agent_id) DO UPDATE SET record=?2")?.execute(params![id,serde_json::to_string(&facts).expect("device facts")])?;
    backfill_owner(conn, &owner)
}

pub(super) fn backfill_owner(conn: &Connection, id: &str) -> Result<(), StoreError> {
    let exists: bool = conn
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM device_owner_projects WHERE owner_id=?1)")?
        .query_row([id], |row| row.get(0))?;
    if !exists {
        let links:Option<(String,Option<String>)>=conn.prepare_cached("SELECT json_extract(record,'$.project_path'),json_extract(record,'$.worktree_path') FROM implementations WHERE id=?1 UNION ALL SELECT json_extract(record,'$.project_path'),NULL FROM tasks WHERE id=?1 LIMIT 1")?.query_row([id],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
        if let Some((project, workspace)) = links {
            seed_owner(conn, id, &project, workspace.as_deref())?;
        }
    }
    backfill_pin(conn, id)
}
pub(in crate::store) fn forget_agent(conn: &Connection, id: &str) -> Result<(), StoreError> {
    if installed(conn)? {
        conn.prepare_cached("DELETE FROM device_agent_facts WHERE agent_id=?1")?
            .execute([id])?;
        clear_marker(conn, id)?;
    }
    Ok(())
}
pub(in crate::store) fn forget_owner(conn: &Connection, id: &str) -> Result<(), StoreError> {
    if installed(conn)? {
        conn.prepare_cached("DELETE FROM device_owner_projects WHERE owner_id=?1")?
            .execute([id])?;
        if pins_installed(conn)? {
            conn.prepare_cached("DELETE FROM device_owner_pins WHERE owner_id=?1")?
                .execute([id])?;
        }
    }
    Ok(())
}

#[derive(Default, Deserialize, Serialize)]
struct PinUpgradePosition {
    key: String,
    done: bool,
}

/// Upgrade 3.33 owners without restarting transcript backfill. Each committed
/// chunk reads at most 128 compact owner skeletons, including empty rosters.
pub(super) fn upgrade_pins(conn: &mut Connection) -> Result<(), StoreError> {
    loop {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key='device_owner_facts_334_position'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let mut position: PinUpgradePosition = raw
            .map(|raw| {
                serde_json::from_str(&raw).map_err(|source| StoreError::Corrupt {
                    path: "device_owner_facts_334_position".into(),
                    source,
                })
            })
            .transpose()?
            .unwrap_or_default();
        if position.done {
            return Ok(());
        }
        let tx = conn.transaction()?;
        let owners = tx
            .prepare_cached("SELECT id FROM implementations WHERE id>?1 ORDER BY id LIMIT 128")?
            .query_map([&position.key], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for owner in &owners {
            backfill_owner(&tx, owner)?;
        }
        let mut batch = super::PublicationBatch::default();
        super::device_producers::collect(&tx, &mut batch)?;
        batch.publish(&tx, super::now_ms())?;
        if let Some(owner) = owners.last() {
            position.key = owner.clone();
        } else {
            position.done = true;
        }
        tx.execute("INSERT INTO meta(key,value) VALUES('device_owner_facts_334_position',?1) ON CONFLICT(key) DO UPDATE SET value=?1",
            [serde_json::to_string(&position).expect("pin upgrade position")])?;
        tx.commit()?;
    }
}
