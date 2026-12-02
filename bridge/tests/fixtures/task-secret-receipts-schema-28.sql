-- Frozen schema-28 receipt and its accepted tracker row for the schema-29 upgrade.
-- The operation digest covers the sorted reference-only request in the replay test.
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE tracker_tasks (
    id          TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    number      INTEGER NOT NULL,
    state       TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    record      TEXT NOT NULL
);
CREATE TABLE tracker_comments (
    id         TEXT PRIMARY KEY,
    task_id   TEXT NOT NULL,
    created_at TEXT NOT NULL,
    record     TEXT NOT NULL
);
CREATE TABLE device_project_ids(path TEXT PRIMARY KEY, project_id TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE task_secret_receipts (
    device_id           TEXT NOT NULL,
    creator             TEXT NOT NULL,
    operation_id        TEXT NOT NULL,
    method              TEXT NOT NULL CHECK(method IN ('tasks.create','tasks.update','tasks.comment')),
    project_id          TEXT NOT NULL,
    draft_id            TEXT NOT NULL,
    destination_task_id TEXT,
    request_digest      BLOB NOT NULL CHECK(length(request_digest)=32),
    task_id             TEXT NOT NULL,
    task_number         INTEGER NOT NULL CHECK(task_number>0),
    comment_id          TEXT,
    descriptors         TEXT CHECK(length(CAST(descriptors AS BLOB))<=8192),
    PRIMARY KEY (device_id,creator,operation_id),
    CHECK((method='tasks.create')=(destination_task_id IS NULL)),
    CHECK((method='tasks.comment')=(comment_id IS NOT NULL)),
    CHECK(destination_task_id IS NULL OR destination_task_id=task_id)
) WITHOUT ROWID;
CREATE INDEX task_secret_receipts_by_task ON task_secret_receipts(task_id)
    WHERE descriptors IS NOT NULL;
CREATE INDEX task_secret_receipts_by_comment ON task_secret_receipts(comment_id)
    WHERE comment_id IS NOT NULL AND descriptors IS NOT NULL;
CREATE INDEX task_secret_receipts_by_project ON task_secret_receipts(project_id)
    WHERE descriptors IS NOT NULL;
CREATE TRIGGER task_secret_receipt_deleted_task AFTER DELETE ON tracker_tasks
BEGIN
    UPDATE task_secret_receipts SET descriptors=NULL WHERE task_id=OLD.id AND descriptors IS NOT NULL;
END;
CREATE TRIGGER task_secret_receipt_deleted_comment AFTER DELETE ON tracker_comments
BEGIN
    UPDATE task_secret_receipts SET descriptors=NULL WHERE comment_id=OLD.id AND descriptors IS NOT NULL;
END;
INSERT INTO meta(key,value) VALUES ('schema_version','28');
INSERT INTO device_project_ids VALUES ('project:receipt','proj-receipt');
INSERT INTO tracker_tasks VALUES (
    'task-00000000000000000000000001','project:receipt',1,'open','backlog','2026-12-03T00:00:00Z','2026-12-03T00:00:00Z',
    '{"id":"task-00000000000000000000000001","project_path":"project:receipt","number":1,"title":"Schema 28 accepted filing","body":"original","state":"open","status":"backlog","created_by":{"kind":"user"},"created_at":"2026-12-03T00:00:00Z","updated_at":"2026-12-03T00:00:00Z"}'
);
INSERT INTO task_secret_receipts VALUES (
    'device-fixture','device_user','33333333-3333-4333-8333-333333333333',
    'tasks.create','proj-receipt','11111111-1111-4111-8111-111111111111',NULL,
    X'b4d9545608f70bf5edebec49af5a8b46bfd6de8cd3a2d5061da589b12a5b0720',
    'task-00000000000000000000000001',1,NULL,'[{"name":"Synthetic fixture","secret_id":"sec-fixture","scope":"project","ttl_seconds":3600,"expires_at":"2026-12-03T01:00:00Z"}]'
);
