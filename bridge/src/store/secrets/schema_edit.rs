//! Schema 30 adds edit metadata while keeping attachment and audit identities.
use super::{
    copy_audit_and_preserve_sequence, ensure_lifecycle_retention, task, AUDIT_COLUMNS, SCHEMA,
};
use crate::store::secrets::records;
use rusqlite::Connection;

const EDIT_SCHEMA: &str = r#"
CREATE UNIQUE INDEX IF NOT EXISTS secrets_active_blob ON secret_records(active_blob_id)
    WHERE active_blob_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS secrets_move_operation
    ON secret_records(device_id,activation_actor_id,activation_operation_id)
    WHERE stage_kind='settings_move';
CREATE UNIQUE INDEX IF NOT EXISTS secrets_move_predecessor ON secret_records(predecessor_id)
    WHERE stage_kind='settings_move';
CREATE INDEX IF NOT EXISTS secrets_grants_project
    ON secret_records(device_id,grant_project_id,id) WHERE grant_scope='project';
CREATE INDEX IF NOT EXISTS secrets_grants_environment
    ON secret_records(device_id,grant_environment_id,id) WHERE grant_scope='environment';
CREATE INDEX IF NOT EXISTS secrets_move_agent_project
    ON secret_records(device_id,agent_project_id,id) WHERE grant_scope='agent' AND stage_kind='settings_move';
CREATE INDEX IF NOT EXISTS secrets_move_agent_project_retirement
    ON secret_records(agent_project_id,device_id,id)
    WHERE grant_scope='agent' AND stage_kind='settings_move' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS secrets_move_agent_owner
    ON secret_records(agent_owner_id,id) WHERE grant_scope='agent' AND stage_kind='settings_move' AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS secrets_project_override
    ON secret_records(device_id,grant_project_id,name,expires_at)
    WHERE grant_scope='project' AND stage_kind!='task' AND attached_at IS NOT NULL AND revoked_at IS NULL AND blob_present=1;

-- The source is retired first in the move transaction. A lineage ID does not
-- confer access or keep either row alive for garbage collection.
CREATE TRIGGER IF NOT EXISTS secret_move_predecessor
BEFORE INSERT ON secret_records WHEN NEW.stage_kind='settings_move' AND (
    NEW.revision!=1 OR NEW.blob_present!=1 OR NEW.revoked_at IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM secret_records source WHERE source.id=NEW.predecessor_id
        AND source.device_id=NEW.device_id AND source.name=NEW.name
        AND source.attached_at IS NOT NULL AND source.revoked_at=NEW.attached_at
        AND source.revocation_reason='revoked'
        AND source.blob_present=1
        AND (source.expires_at IS NULL OR source.expires_at>NEW.attached_at)
        AND source.creator=NEW.creator AND source.creator_kind=NEW.creator_kind
        AND source.creator_agent_id IS NEW.creator_agent_id
        AND source.creator_generation IS NEW.creator_generation
        AND source.creator_incarnation IS NEW.creator_incarnation
))
BEGIN SELECT RAISE(ABORT,'invalid move predecessor'); END;

CREATE TRIGGER IF NOT EXISTS secret_edit_origin_immutable
BEFORE UPDATE OF id,device_id,name,creator,creator_kind,creator_agent_id,creator_generation,
    creator_incarnation,created_at,attached_at,message_operation_id,stage_kind,origin,stage_owner_id,
    stage_conversation_id,stage_generation,stage_draft_id,stage_project_id,stage_target,stage_task_id,
    upload_request_id,upload_digest,predecessor_id,activation_operation_id,activation_actor_id,
    grant_scope,grant_agent_id,grant_conversation_id,grant_generation,grant_project_id,
    grant_environment_id,agent_project_id,agent_owner_id
ON secret_records WHEN OLD.active_blob_id IS NOT NULL OR NEW.active_blob_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'immutable secret origin and grant'); END;

CREATE TRIGGER IF NOT EXISTS secret_edit_version_transition
BEFORE UPDATE OF active_blob_id,original_ttl_seconds,ttl_seconds,expires_at ON secret_records
WHEN (OLD.active_blob_id IS NOT NULL OR NEW.active_blob_id IS NOT NULL) AND (
    NEW.active_blob_id IS NULL OR
    (NEW.stage_kind!='settings_move' AND NEW.original_ttl_seconds IS NOT
        CASE WHEN OLD.active_blob_id IS NULL THEN OLD.ttl_seconds ELSE OLD.original_ttl_seconds END)
    OR (NEW.active_blob_id IS OLD.active_blob_id AND
        (NEW.ttl_seconds IS NOT OLD.ttl_seconds OR NEW.expires_at IS NOT OLD.expires_at))
    OR (NEW.active_blob_id IS NOT OLD.active_blob_id AND (
        NEW.revision!=OLD.revision+1 OR NEW.blob_present!=1
        OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NOT NULL
    ))
)
BEGIN SELECT RAISE(ABORT,'invalid secret version transition'); END;

CREATE TRIGGER IF NOT EXISTS secret_task_stage_ttl_immutable
BEFORE UPDATE OF ttl_seconds ON secret_records
WHEN OLD.stage_kind='task' AND OLD.active_blob_id IS NULL AND NEW.active_blob_id IS NULL
    AND NEW.ttl_seconds IS NOT OLD.ttl_seconds
BEGIN SELECT RAISE(ABORT,'immutable task secret stage TTL'); END;

-- One edit namespace. The selector digest binds the exact authorized
-- selector, and the accepted request digest binds intents and sealed bytes.
-- Abandonment with abandonment_advanced=0 records an already-advanced source.
CREATE TABLE IF NOT EXISTS secret_edit_receipts (
    device_id TEXT NOT NULL CHECK(length(device_id) BETWEEN 1 AND 128),
    principal_id TEXT NOT NULL CHECK(length(principal_id) BETWEEN 1 AND 128),
    operation_id TEXT NOT NULL CHECK(length(operation_id)=36),
    source_scope TEXT NOT NULL CHECK(source_scope IN ('agent','project','environment')),
    source_scope_id TEXT NOT NULL CHECK(length(source_scope_id) BETWEEN 1 AND 128),
    source_selector_digest BLOB NOT NULL CHECK(typeof(source_selector_digest)='blob' AND length(source_selector_digest)=32),
    source_secret_id TEXT NOT NULL CHECK(length(source_secret_id) BETWEEN 1 AND 128),
    expected_revision INTEGER NOT NULL CHECK(typeof(expected_revision)='integer' AND expected_revision>=1),
    status TEXT NOT NULL CHECK(status IN ('accepted','abandoned')),
    settled_at INTEGER NOT NULL CHECK(typeof(settled_at)='integer' AND settled_at>=0),
    source_revision INTEGER NOT NULL CHECK(typeof(source_revision)='integer' AND source_revision>expected_revision),
    request_digest BLOB,
    result_secret_id TEXT,
    result_revision INTEGER,
    result_expires_at INTEGER,
    abandonment_advanced INTEGER,
    PRIMARY KEY (device_id,principal_id,operation_id),
    CHECK ((CASE status WHEN 'accepted' THEN
        typeof(request_digest)='blob' AND length(request_digest)=32
        AND length(result_secret_id) BETWEEN 1 AND 128 AND abandonment_advanced IS NULL
        AND source_revision=expected_revision+1 AND typeof(result_revision)='integer'
        AND result_revision=(CASE WHEN result_secret_id=source_secret_id THEN source_revision ELSE 1 END)
        AND (result_expires_at IS NULL OR (typeof(result_expires_at)='integer' AND result_expires_at>settled_at))
    ELSE
        request_digest IS NULL AND result_secret_id IS NULL AND result_revision IS NULL
        AND result_expires_at IS NULL AND abandonment_advanced IN (0,1)
        AND (abandonment_advanced=0 OR source_revision=expected_revision+1)
    END) IS TRUE)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS secret_edit_receipts_retention
    ON secret_edit_receipts(settled_at,device_id,principal_id,operation_id);

CREATE UNIQUE INDEX IF NOT EXISTS secret_audit_edit_operation
    ON secret_audit(edit_device_id,actor_id,edit_operation_id,outcome) WHERE stage_kind='settings_edit';
CREATE INDEX IF NOT EXISTS secret_audit_edit_project
    ON secret_audit(edit_device_id,project_id,secret_id,sequence) WHERE stage_kind='settings_edit' AND project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS secret_audit_edit_environment
    ON secret_audit(edit_device_id,environment_id,secret_id,sequence) WHERE stage_kind='settings_edit' AND environment_id IS NOT NULL;
"#;

pub(super) fn upgrade(connection: &Connection, stored: i64) -> rusqlite::Result<()> {
    if !task::has_column(connection, "secret_records", "active_blob_id")? {
        task::drop_record_references(connection)?;
        let columns = format!(
            "{},stage_kind,stage_project_id,stage_target,stage_task_id,origin,creator_kind,
             creator_agent_id,creator_generation,creator_incarnation",
            records::COLUMNS
        );
        task::rebuild(
            connection,
            "secret_records",
            include_str!("schema_edit_records.sql"),
            &columns,
        )?;
    }
    if !task::has_column(connection, "secret_audit", "edit_operation_id")? {
        connection.execute_batch("DROP TRIGGER IF EXISTS secret_records_prune_lifecycle_audit")?;
        connection.execute_batch(include_str!("schema_edit_audit.sql"))?;
        let columns = format!(
            "{AUDIT_COLUMNS},stage_kind,task_id,comment_id,actor_kind,actor_id,
             actor_generation,actor_incarnation"
        );
        copy_audit_and_preserve_sequence(connection, &columns)?;
    }
    upgrade_physical(connection, stored)?;
    connection.execute_batch(&SCHEMA)?;
    ensure_lifecycle_retention(connection)?;
    task::install_owners(connection)?;
    connection.execute_batch(EDIT_SCHEMA)?;
    task::validate_binding_references(connection)
}

fn upgrade_physical(connection: &Connection, stored: i64) -> rusqlite::Result<()> {
    if task::has_column(connection, "secret_blob_allocations", "physical_id")? {
        return Ok(());
    }
    if stored == 30 {
        connection.execute_batch("DROP TRIGGER IF EXISTS secret_records_prune_lifecycle_audit")?;
        connection.execute_batch(include_str!("schema_edit_audit.sql"))?;
        let columns = format!(
            "{AUDIT_COLUMNS},stage_kind,task_id,comment_id,actor_kind,actor_id,actor_generation,
             actor_incarnation,edit_device_id,edit_operation_id,edit_origin_kind,edit_grant_scope,
             edit_previous_revision,edit_revision,edit_value_changed,edit_expiry_changed,
             edit_previous_expires_at,edit_expires_at"
        );
        copy_audit_and_preserve_sequence(connection, &columns)?;
    }
    connection.execute_batch(include_str!("blob_allocations.sql"))
}
