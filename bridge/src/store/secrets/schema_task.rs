//! The schema-29 rebuild keeps legacy context bytes and operation strings intact.
use super::{copy_audit_and_preserve_sequence, ensure_lifecycle_retention, AUDIT_COLUMNS, SCHEMA};
use crate::store::secrets::records;
use rusqlite::{Connection, OptionalExtension};

const RECORDS: &str = r#"
CREATE TABLE secret_records_next (
    id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    creator TEXT NOT NULL,
    name TEXT NOT NULL,
    ttl_seconds INTEGER CHECK (ttl_seconds IS NULL OR ttl_seconds > 0),
    grant_scope TEXT NOT NULL CHECK (grant_scope IN ('agent','project','environment')),
    grant_agent_id TEXT,
    grant_conversation_id TEXT,
    grant_generation TEXT,
    grant_project_id TEXT,
    grant_environment_id TEXT,
    stage_owner_id TEXT,
    stage_conversation_id TEXT,
    stage_generation TEXT,
    stage_draft_id TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    attached_at INTEGER,
    expires_at INTEGER,
    revoked_at INTEGER,
    revocation_reason TEXT CHECK (revocation_reason IS NULL OR revocation_reason IN ('key_lost','revoked','expired')),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    message_operation_id TEXT,
    upload_request_id TEXT NOT NULL,
    upload_digest TEXT,
    blob_present INTEGER NOT NULL CHECK (blob_present IN (0,1)),
    stage_kind TEXT NOT NULL DEFAULT 'thread' CHECK (stage_kind IN ('thread','task')),
    stage_project_id TEXT,
    stage_target TEXT,
    stage_task_id TEXT,
    origin TEXT NOT NULL DEFAULT 'browser' CHECK (origin IN ('browser','private')),
    creator_kind TEXT NOT NULL DEFAULT 'device_user' CHECK (creator_kind IN ('device_user','agent')),
    creator_id TEXT GENERATED ALWAYS AS (CASE creator_kind WHEN 'device_user' THEN creator ELSE creator_agent_id END) VIRTUAL,
    creator_agent_id TEXT,
    creator_generation TEXT,
    creator_incarnation TEXT,
    UNIQUE (device_id, origin, creator, upload_request_id),
    CHECK ((origin='browser' AND creator_kind='device_user' AND creator_agent_id IS NULL
            AND creator_generation IS NULL AND creator_incarnation IS NULL
            AND upload_digest IS NOT NULL AND length(upload_digest)=64
            AND upload_digest NOT GLOB '*[^0-9A-Fa-f]*')
        OR (origin='private' AND stage_kind='task' AND creator_kind='agent'
            AND creator_agent_id IS NOT NULL AND creator_generation IS NOT NULL
            AND creator_incarnation IS NOT NULL AND upload_digest IS NULL)),
    CHECK ((stage_kind='thread' AND stage_owner_id IS NOT NULL AND stage_conversation_id IS NOT NULL
            AND stage_generation IS NOT NULL AND stage_project_id IS NULL
            AND stage_target IS NULL AND stage_task_id IS NULL)
        OR (stage_kind='task' AND stage_owner_id IS NULL AND stage_conversation_id IS NULL
            AND stage_generation IS NULL AND stage_draft_id IS NOT NULL
            AND grant_scope='project' AND stage_project_id IS NOT NULL AND stage_project_id=grant_project_id
            AND stage_target IS NOT NULL
            AND ((stage_target='new_body' AND stage_task_id IS NULL)
                OR (stage_target IN ('body','comment') AND stage_task_id IS NOT NULL)))),
    CHECK ((grant_scope='agent' AND grant_agent_id IS NOT NULL AND grant_conversation_id IS NOT NULL AND grant_generation IS NOT NULL AND grant_project_id IS NULL AND grant_environment_id IS NULL)
        OR (grant_scope='project' AND grant_agent_id IS NULL AND grant_conversation_id IS NULL AND grant_generation IS NULL AND grant_project_id IS NOT NULL AND grant_environment_id IS NULL)
        OR (grant_scope='environment' AND grant_agent_id IS NULL AND grant_conversation_id IS NULL AND grant_generation IS NULL AND grant_project_id IS NULL AND grant_environment_id IS NOT NULL)),
    CHECK ((attached_at IS NULL AND expires_at IS NULL AND message_operation_id IS NULL)
        OR (attached_at IS NOT NULL AND message_operation_id IS NOT NULL))
);
"#;

const AUDIT: &str = r#"
CREATE TABLE secret_audit_next (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    secret_id TEXT NOT NULL,
    creator TEXT,
    project_id TEXT NOT NULL,
    owner_id TEXT,
    agent_id TEXT,
    conversation_id TEXT,
    generation TEXT,
    session_incarnation TEXT,
    request_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count > 0),
    last_occurred_at INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL CHECK (outcome IN ('released','secret_unavailable','secret_expired','secret_revoked','created','attached','expired','revoked')),
    environment_id TEXT,
    stage_kind TEXT NOT NULL DEFAULT 'thread' CHECK (stage_kind IN ('thread','task')),
    task_id TEXT,
    comment_id TEXT,
    actor_kind TEXT,
    actor_id TEXT,
    actor_generation TEXT,
    actor_incarnation TEXT,
    CHECK ((stage_kind='thread' AND owner_id IS NOT NULL AND agent_id IS NOT NULL
            AND conversation_id IS NOT NULL AND generation IS NOT NULL AND session_incarnation IS NOT NULL
            AND task_id IS NULL AND comment_id IS NULL AND actor_kind IS NULL AND actor_id IS NULL
            AND actor_generation IS NULL AND actor_incarnation IS NULL)
        OR (stage_kind='task' AND owner_id IS NULL AND agent_id IS NULL
            AND conversation_id IS NULL AND generation IS NULL AND session_incarnation IS NULL
            AND environment_id IS NULL AND (comment_id IS NULL OR task_id IS NOT NULL)
            AND (outcome!='attached' OR task_id IS NOT NULL)
            AND actor_kind IS NOT NULL AND actor_id IS NOT NULL
            AND ((actor_kind IN ('device_user','system') AND actor_generation IS NULL AND actor_incarnation IS NULL)
                OR (actor_kind='agent' AND actor_generation IS NOT NULL AND actor_incarnation IS NOT NULL))
            AND (outcome!='revoked' OR actor_kind IN ('device_user','system'))))
);
"#;

const CLAIMS: &str = "
CREATE TABLE secret_bindings_next (
    kind TEXT NOT NULL DEFAULT 'thread' CHECK (kind IN ('thread','task')),
    device_id TEXT NOT NULL DEFAULT '',
    creator_kind TEXT NOT NULL DEFAULT '',
    creator TEXT NOT NULL DEFAULT '',
    operation_id TEXT NOT NULL,
    secret_ids TEXT NOT NULL,
    attached_at INTEGER NOT NULL,
    PRIMARY KEY (kind,device_id,creator_kind,creator,operation_id),
    CHECK ((kind='thread' AND device_id='' AND creator_kind='' AND creator='')
        OR (kind='task' AND device_id!='' AND creator_kind IN ('device_user','agent') AND creator!=''))
) WITHOUT ROWID;
";

const OWNERS: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS tracker_comments_task_owner ON tracker_comments(task_id,id);
CREATE TABLE IF NOT EXISTS secret_task_bindings (
    secret_id TEXT PRIMARY KEY NOT NULL REFERENCES secret_records(id),
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) DEFERRABLE INITIALLY DEFERRED,
    comment_id TEXT,
    ordinal INTEGER NOT NULL CHECK(typeof(ordinal)='integer' AND ordinal BETWEEN 0 AND 9),
    operation_id TEXT NOT NULL,
    descriptor TEXT NOT NULL CHECK(length(CAST(descriptor AS BLOB))<=1024 AND json_valid(descriptor)),
    FOREIGN KEY(task_id,comment_id) REFERENCES tracker_comments(task_id,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS secret_task_bindings_owner
    ON secret_task_bindings(task_id,comment_id,ordinal,secret_id);
CREATE INDEX IF NOT EXISTS secret_task_bindings_project
    ON secret_task_bindings(project_id,task_id,comment_id,secret_id);
CREATE INDEX IF NOT EXISTS secret_task_metadata_project
    ON secret_records(device_id,stage_project_id,id) WHERE stage_kind='task';
CREATE INDEX IF NOT EXISTS secret_audit_task_project
    ON secret_audit(project_id,sequence) WHERE stage_kind='task';

CREATE TRIGGER IF NOT EXISTS secret_task_stage_immutable
BEFORE UPDATE OF stage_kind,stage_project_id,stage_target,stage_task_id,stage_draft_id,
    device_id,creator,origin,creator_kind,creator_agent_id,creator_generation,creator_incarnation,
    upload_digest,upload_request_id,grant_project_id,name,id
ON secret_records WHEN OLD.stage_kind='task' OR NEW.stage_kind='task'
BEGIN SELECT RAISE(ABORT,'immutable task secret stage'); END;

CREATE TRIGGER IF NOT EXISTS secret_final_bindings_thread_insert BEFORE INSERT ON secret_final_bindings
WHEN (SELECT stage_kind FROM secret_records WHERE id=NEW.secret_id)!='thread'
BEGIN SELECT RAISE(ABORT,'thread secret stage required'); END;

CREATE TRIGGER IF NOT EXISTS secret_final_bindings_thread_update
BEFORE UPDATE OF secret_id ON secret_final_bindings
WHEN (SELECT stage_kind FROM secret_records WHERE id=NEW.secret_id)!='thread'
BEGIN SELECT RAISE(ABORT,'thread secret stage required'); END;

CREATE TRIGGER IF NOT EXISTS secret_task_bindings_owner_immutable
BEFORE UPDATE OF secret_id,project_id,task_id,comment_id,operation_id,descriptor ON secret_task_bindings
BEGIN SELECT RAISE(ABORT,'immutable task secret owner'); END;

CREATE TRIGGER IF NOT EXISTS secret_task_bindings_project_guard
BEFORE UPDATE OF project_key ON tracker_tasks
WHEN OLD.project_key!=NEW.project_key AND EXISTS (
    SELECT 1 FROM secret_task_bindings binding
    WHERE binding.task_id=OLD.id AND NOT EXISTS (
        SELECT 1 FROM device_project_ids p
        WHERE p.path=NEW.project_key AND p.project_id=binding.project_id
    )
)
BEGIN SELECT RAISE(ABORT,'task with secrets cannot change projects'); END;
";

// A reorder may restore a retired chip to its original owner. A prior
// attachment fact is required for a tombstoned record, and the tombstone stays.
const OWNER_INSERT: &str = "
CREATE TRIGGER secret_task_bindings_owner_insert BEFORE INSERT ON secret_task_bindings
WHEN NOT EXISTS (
    SELECT 1 FROM secret_records r
    JOIN secret_bindings b ON b.kind='task' AND b.device_id=r.device_id
        AND b.creator_kind=r.creator_kind AND b.creator=r.creator AND b.operation_id=NEW.operation_id
    JOIN tracker_tasks t ON t.id=NEW.task_id
    JOIN device_project_ids p ON p.path=t.project_key AND p.project_id=NEW.project_id
    WHERE r.id=NEW.secret_id AND r.stage_kind='task' AND (r.revoked_at IS NULL OR EXISTS (
        SELECT 1 FROM secret_audit a WHERE a.project_id=NEW.project_id AND a.secret_id=NEW.secret_id
            AND a.stage_kind='task' AND a.outcome='attached'
            AND a.task_id=NEW.task_id AND a.comment_id IS NEW.comment_id
    ))
        AND r.stage_project_id=NEW.project_id AND r.message_operation_id=NEW.operation_id
        AND (r.stage_task_id IS NULL OR r.stage_task_id=NEW.task_id)
        AND (r.stage_target='comment')=(NEW.comment_id IS NOT NULL)
)
BEGIN SELECT RAISE(ABORT,'task secret stage and owner mismatch'); END;
";

// Ten legal ordinals per owner, including task bodies with a NULL comment ID.
const OWNER_ORDINALS: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS secret_task_bindings_owner_ordinal
    ON secret_task_bindings(task_id, ifnull(comment_id,''), ordinal);
";

fn needs_upgrade(connection: &Connection) -> rusqlite::Result<bool> {
    for (table, column) in [
        ("secret_records", "stage_kind"),
        ("secret_bindings", "kind"),
        ("secret_audit", "stage_kind"),
    ] {
        if !has_column(connection, table, column)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn upgrade(connection: &Connection) -> rusqlite::Result<()> {
    if needs_upgrade(connection)? {
        rebuild_tables(connection)?;
    }
    ensure_owner_insert(connection)?;
    connection.execute_batch(OWNER_ORDINALS)
}

fn ensure_owner_insert(connection: &Connection) -> rusqlite::Result<()> {
    let installed: Option<String> = connection
        .query_row(
            "SELECT sql FROM sqlite_schema
             WHERE type='trigger' AND name='secret_task_bindings_owner_insert'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let expected = OWNER_INSERT.trim().trim_end_matches(';');
    if installed.as_deref() != Some(expected) {
        drop_owner_insert(connection)?;
        connection.execute_batch(OWNER_INSERT)?;
    }
    Ok(())
}

pub(super) fn drop_owner_insert(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch("DROP TRIGGER IF EXISTS secret_task_bindings_owner_insert")
}

fn rebuild_tables(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch("DROP TRIGGER IF EXISTS secret_records_prune_lifecycle_audit;")?;
    if !has_column(connection, "secret_records", "stage_kind")? {
        drop_record_references(connection)?;
        rebuild(connection, "secret_records", RECORDS, records::COLUMNS)?;
    }
    if !has_column(connection, "secret_bindings", "kind")? {
        rebuild(
            connection,
            "secret_bindings",
            CLAIMS,
            "operation_id,secret_ids,attached_at",
        )?;
    }
    if !has_column(connection, "secret_audit", "stage_kind")? {
        connection.execute_batch(AUDIT)?;
        copy_audit_and_preserve_sequence(connection, AUDIT_COLUMNS)?;
    }
    connection.execute_batch(&SCHEMA)?;
    ensure_lifecycle_retention(connection)?;
    install_owners(connection)?;
    connection.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS secret_task_stage_ttl_immutable
         BEFORE UPDATE OF ttl_seconds ON secret_records WHEN OLD.stage_kind='task'
         BEGIN SELECT RAISE(ABORT,'immutable task secret stage TTL'); END;",
    )?;
    validate_binding_references(connection)
}

pub(super) fn install_owners(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch(OWNERS)?;
    ensure_owner_insert(connection)?;
    connection.execute_batch(OWNER_ORDINALS)
}

pub(super) fn drop_record_references(connection: &Connection) -> rusqlite::Result<()> {
    // SQLite checks all triggers on rename. On a fresh store sync installs
    // device_project_ids after the vault migrations publish their tables.
    connection.execute_batch(
        "DROP TRIGGER IF EXISTS secret_final_bindings_thread_insert;
         DROP TRIGGER IF EXISTS secret_final_bindings_thread_update;
         DROP TRIGGER IF EXISTS secret_task_bindings_project_guard;",
    )?;
    drop_owner_insert(connection)
}

pub(super) fn validate_binding_references(connection: &Connection) -> rusqlite::Result<()> {
    for table in ["secret_final_bindings", "secret_task_bindings"] {
        let invalid: Option<i64> = connection
            .query_row(
                "SELECT 1 FROM pragma_foreign_key_check(?1) LIMIT 1",
                [table],
                |row| row.get(0),
            )
            .optional()?;
        if invalid.is_some() {
            return Err(rusqlite::Error::InvalidQuery);
        }
    }
    Ok(())
}

pub(super) fn has_column(
    connection: &Connection,
    table: &str,
    column: &str,
) -> rusqlite::Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        [table, column],
        |row| row.get(0),
    )
}

// Table names and column lists are static, old columns copied by name.
pub(super) fn rebuild(
    connection: &Connection,
    table: &str,
    ddl: &str,
    columns: &str,
) -> rusqlite::Result<()> {
    connection.execute_batch(ddl)?;
    connection.execute_batch(&format!(
        "INSERT INTO {table}_next ({columns}) SELECT {columns} FROM {table};
         DROP TABLE {table};
         ALTER TABLE {table}_next RENAME TO {table};"
    ))
}
