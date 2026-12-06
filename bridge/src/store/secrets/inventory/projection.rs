//! Derived inventory ownership and transactional page versions.
use super::super::metadata::task_metadata;
use crate::secrets::STAGED_LIFETIME_SECONDS;
use rusqlite::{Connection, TransactionBehavior};

pub(in crate::store) fn initialize(connection: &mut Connection) -> rusqlite::Result<()> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS secret_effective_live ON secret_records(device_id,id) WHERE {live};
         CREATE INDEX IF NOT EXISTS secret_effective_projects
            ON secret_records(device_id,grant_project_id,name,id) WHERE {live} AND grant_scope='project';",
        live = super::super::eligibility::LIVE,
    ))?;
    let installed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='secret_inventory_index')",
        [],
        |row| row.get(0),
    )?;
    if installed {
        return tx.commit();
    }
    let schema = include_str!("projection.sql")
        .replace("{task_project}", task_metadata::TASK_PROJECT)
        .replace("{task_visibility}", task_metadata::INVENTORY_VISIBLE)
        .replace("{user_browser_stage}", task_metadata::USER_BROWSER_STAGE)
        .replace("{browser_stage}", task_metadata::BROWSER_STAGE)
        .replace("{stage_lifetime}", &STAGED_LIFETIME_SECONDS.to_string());
    tx.execute_batch(&schema)?;
    tx.execute_batch(&insert_candidates("TRUE"))?;
    install_record_triggers(&tx)?;
    install_registry_triggers(&tx)?;
    tx.commit()
}

/// Legacy migrations can replace the tables referenced by the inventory view.
/// Discard the derived schema in that transaction and backfill it at startup.
pub(in crate::store::secrets) fn discard_for_migration(
    connection: &Connection,
) -> rusqlite::Result<()> {
    let drops = connection
        .prepare(
            r#"SELECT 'DROP TRIGGER "' || replace(name,'"','""') || '"'
               FROM sqlite_schema WHERE type='trigger' AND name GLOB 'secret_inventory_*'"#,
        )?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for drop in drops {
        connection.execute_batch(&drop)?;
    }
    connection.execute_batch(
        "DROP VIEW IF EXISTS secret_inventory_candidates;
         DROP TABLE IF EXISTS secret_inventory_index;
         DROP TABLE IF EXISTS secret_inventory_versions;
         DROP INDEX IF EXISTS secret_inventory_draft_owner;",
    )
}

fn insert_candidates(predicate: &str) -> String {
    format!(
        "INSERT INTO secret_inventory_index
         SELECT secret_id,device_id,lane,scope_id,transition_at FROM secret_inventory_candidates
         WHERE {predicate} AND scope_id IS NOT NULL;"
    )
}

fn refresh(predicate: &str) -> String {
    format!(
        "DELETE FROM secret_inventory_index WHERE {predicate}; {}",
        insert_candidates(predicate)
    )
}

fn trigger(
    connection: &Connection,
    name: &str,
    event: &str,
    table: &str,
    filter: &str,
    body: &str,
) -> rusqlite::Result<()> {
    connection.execute_batch(&format!(
        "CREATE TRIGGER secret_inventory_{name}_{event} AFTER {event} ON {table} {filter}
         BEGIN {body} END;"
    ))
}

fn install_record_triggers(connection: &Connection) -> rusqlite::Result<()> {
    for (event, row) in [("INSERT", "NEW"), ("DELETE", "OLD")] {
        trigger(connection, "version", event, "secret_inventory_index", "", &format!(
            "INSERT INTO secret_inventory_versions VALUES ({row}.device_id,{row}.lane,{row}.scope_id,1)
             ON CONFLICT(device_id,lane,scope_id) DO UPDATE SET revision=revision+1;"
        ))?;
    }
    for (table, name, key) in [
        ("secret_records", "record", "id"),
        ("secret_final_bindings", "final", "secret_id"),
        ("secret_task_bindings", "task", "secret_id"),
        ("secret_audit", "legacy", "secret_id"),
    ] {
        for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
            let filter = match table {
                "secret_audit" => {
                    if event == "UPDATE" {
                        continue;
                    }
                    format!("WHEN {row}.stage_kind='thread' AND {row}.outcome IN ('created','attached')
                            AND EXISTS(SELECT 1 FROM secret_records r WHERE r.id={row}.secret_id AND r.grant_scope='agent')")
                }
                _ => String::new(),
            };
            let body = refresh(&format!("secret_id={row}.{key}"));
            trigger(connection, name, event, table, &filter, &body)?;
        }
    }
    Ok(())
}

fn install_registry_triggers(connection: &Connection) -> rusqlite::Result<()> {
    for (event, row) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
        let key = format!("{row}.owner_id");
        trigger(
            connection,
            "owner",
            event,
            "device_owner_projects",
            "",
            &refresh_drafts(&key),
        )?;
        let owners = format!(
            "SELECT owner_id FROM device_owner_projects WHERE project_path={row}.path
             UNION ALL SELECT {row}.project_id"
        );
        trigger(
            connection,
            "registry",
            event,
            "device_project_ids",
            "",
            &format!(
                "{} {}",
                refresh_drafts(&owners),
                authority("project", &format!("{row}.project_id"))
            ),
        )?;
        trigger(
            connection,
            "membership",
            event,
            "secret_project_membership",
            "",
            &format!(
                "{} {}",
                authority("project", &format!("{row}.project_id")),
                authority("environment", &format!("{row}.environment_id"))
            ),
        )?;
        trigger(
            connection,
            "environment",
            event,
            "secret_environments",
            "",
            &authority("environment", &format!("{row}.environment_id")),
        )?;
    }
    Ok(())
}

fn refresh_drafts(owners: &str) -> String {
    refresh(&format!(
        "secret_id IN (SELECT id FROM secret_records INDEXED BY secret_inventory_draft_owner
         WHERE stage_kind='thread' AND grant_scope='agent' AND attached_at IS NULL
             AND stage_owner_id IN ({owners}))"
    ))
}

// Registry authority belongs to the device store. The empty device key
// bumps a scope's authority independently of the grant rows in that scope.
fn authority(lane: &str, scope: &str) -> String {
    format!(
        "INSERT INTO secret_inventory_versions VALUES ('','{lane}',{scope},1)
         ON CONFLICT(device_id,lane,scope_id) DO UPDATE SET revision=revision+1;"
    )
}
