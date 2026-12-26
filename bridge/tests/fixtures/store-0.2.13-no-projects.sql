-- The whole store build-bridge 0.2.13 leaves after its first start on a paired
-- device that was never given a project (no config.json). Dumped from the released
-- binary with made-up pairing data (#653).
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT INTO meta VALUES('journal_incarnation','ed7bd4c3-67e7-4c03-a5ae-ed479fdab533');
INSERT INTO meta VALUES('schema_version','18');
INSERT INTO meta VALUES('tracker_list_key','00000000000000000000000000000000');
INSERT INTO meta VALUES('json_import','2026-12-26T02:07:54.26792476Z');
INSERT INTO meta VALUES('tracker_tracking_ended_on_finished','2026-12-26T02:07:54.282980273Z');
CREATE TABLE tasks (
    id         TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    record     TEXT NOT NULL
);
CREATE TABLE implementations (
    id         TEXT PRIMARY KEY,
    task_id   TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    record     TEXT NOT NULL
);
CREATE TABLE agents (
    id       TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    ordinal  INTEGER NOT NULL,
    record   TEXT NOT NULL
);
CREATE TABLE conversation_attachment_uploads (
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (conversation_id, thread_id, path)
);
CREATE TABLE inbox_retained_messages (
    project_id TEXT NOT NULL,
    ts_ms      INTEGER NOT NULL
);
CREATE TABLE inbox_retained_run_messages (
    run_id TEXT NOT NULL,
    ts_ms  INTEGER NOT NULL
);
CREATE TABLE thread_items (
    agent_id         TEXT NOT NULL,
    sequence         INTEGER NOT NULL,
    updated_sequence INTEGER NOT NULL,
    -- 1 when this item calls the human: what an unread badge counts. Hoisted
    -- out of the item JSON because a conversation is loaded as its tail, so the
    -- items under it can only be counted by the database — and counting them
    -- by deserializing every one would undo the tail.
    attention        INTEGER NOT NULL DEFAULT 0,
    -- 1 when this item is a message, either role. Hoisted for the same reason
    -- `attention` is: what a page's limit buys and what a catch-up packet
    -- carries is conversation, and a conversation buried in activity can only
    -- be found under the tail by the database.
    message          INTEGER NOT NULL DEFAULT 0,
    -- 1 when this item is a tool call. Hoisted for the same reason the other
    -- two are: a page folds a run of activity into one row that says how many
    -- calls it made, and the calls a page did not ship can only be counted by
    -- the database.
    tool_call        INTEGER NOT NULL DEFAULT 0,
    -- 1 when this message is one agent's words in another agent's
    -- conversation. Hoisted for the same reason the rest are: the line a
    -- dismissal is judged against is the newest message that is NOT one of
    -- these, and a conversation loaded as its tail cannot find that message
    -- under a long run of hand-offs without the database.
    handoff          INTEGER NOT NULL DEFAULT 0,
    -- 1 when this item is the agent working rather than something said or
    -- decided. Hoisted because a page reads the conversation and the newest of
    -- each run between it: without the column the read has to fetch a run to
    -- find out where it ends, which is the cost the bounded read exists to
    -- skip. `message = 1 OR attention = 1` is not this rule read backwards --
    -- a lifecycle marker is neither conversation nor activity.
    activity         INTEGER NOT NULL DEFAULT 0,
    item             TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence)
);
CREATE TABLE captures (
    id     TEXT PRIMARY KEY,
    record TEXT NOT NULL
);
CREATE TABLE attention (
    entity_id TEXT PRIMARY KEY,
    record    TEXT NOT NULL
);
CREATE TABLE archived_worktrees (
    id     TEXT PRIMARY KEY,
    record TEXT NOT NULL
);
CREATE TABLE operations (
    operation_id    TEXT PRIMARY KEY,
    method          TEXT NOT NULL,
    entity_id       TEXT NOT NULL,
    agent_id        TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    choice_revision INTEGER NOT NULL,
    request_hash    TEXT NOT NULL,
    posted_sequence INTEGER NOT NULL,
    message_start_sequence INTEGER NOT NULL,
    status          TEXT NOT NULL,
    execution_error TEXT,
    delivery        TEXT,
    -- The agent that asked for this operation, when one did. Null is the human.
    requested_by    TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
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
CREATE TABLE tracker_events (
    id       TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    at       TEXT NOT NULL,
    record   TEXT NOT NULL
);
CREATE TABLE tracker_task_dependencies (
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    waiting_on_task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    task_number INTEGER NOT NULL,
    PRIMARY KEY(task_id, waiting_on_task_id),
    CHECK(task_id <> waiting_on_task_id)
);
CREATE TABLE tracker_dependency_readiness (
    task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    blocked INTEGER NOT NULL DEFAULT 0,
    removed_task_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE tracker_dependency_reconcile (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    after_number INTEGER NOT NULL DEFAULT 0,
    self_done INTEGER NOT NULL DEFAULT 0,
    fanout INTEGER NOT NULL DEFAULT 1,
    resolution_changed INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL,
    cause_event_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE tracker_dependency_outbox (
    event_id TEXT PRIMARY KEY REFERENCES tracker_events(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE
);
CREATE TABLE tracker_dependency_changes (
    task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE
);
CREATE TABLE tracker_delivery_intents (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    project_key TEXT NOT NULL,
    generation INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    UNIQUE(task_id, generation)
);
CREATE TABLE tracker_delivery_notices (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    project_key TEXT NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE TABLE reviews (
    task_id      TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    version      INTEGER NOT NULL,
    record       TEXT NOT NULL
);
CREATE TABLE review_snapshots (
    id       TEXT PRIMARY KEY,
    task_id  TEXT NOT NULL,
    number   INTEGER NOT NULL,
    record   TEXT NOT NULL,
    UNIQUE(task_id, number)
);
CREATE TABLE review_actions (
    id       TEXT PRIMARY KEY,
    task_id  TEXT NOT NULL,
    status   TEXT NOT NULL,
    record   TEXT NOT NULL
);
CREATE TABLE review_workspace_claims (
    workspace_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE
);
CREATE TABLE review_openings (
    project_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE,
    number INTEGER NOT NULL,
    version INTEGER NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (project_key, request_id),
    UNIQUE (project_key, number)
);
CREATE TABLE review_branch_bindings (
    task_id TEXT NOT NULL,
    directory_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    dedicated_ref TEXT NOT NULL,
    receiving_repository TEXT NOT NULL,
    receiving_ref TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (task_id, directory_id),
    UNIQUE (repository_id, dedicated_ref),
    UNIQUE (receiving_repository, receiving_ref)
);
CREATE TABLE review_sync_candidates (
    task_id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL UNIQUE
);
CREATE TABLE review_sync_observations (
    task_id TEXT NOT NULL,
    directory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (task_id, directory_id)
);
CREATE TABLE review_merge_intents (
    project_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (project_key, request_id)
);
CREATE TABLE agent_migration_backups (
    agent_id          TEXT NOT NULL,
    migration_version INTEGER NOT NULL,
    record            TEXT NOT NULL,
    PRIMARY KEY (agent_id, migration_version)
);
CREATE TABLE push_keys (
    subscription_id TEXT PRIMARY KEY,
    public_key      TEXT NOT NULL,
    registered_at   INTEGER NOT NULL
);
CREATE TABLE mutation_commands (
 command_id INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL,
 operation_id TEXT NOT NULL, state TEXT NOT NULL, accepted_at INTEGER NOT NULL,
 terminal_at INTEGER, intent TEXT NOT NULL, record TEXT NOT NULL,
 UNIQUE(principal, operation_id));
CREATE TABLE mutation_owner_order (
 kind TEXT NOT NULL, owner_id TEXT NOT NULL, generation INTEGER NOT NULL,
 sequence INTEGER NOT NULL, command_id INTEGER NOT NULL REFERENCES mutation_commands(command_id),
 active INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(kind, owner_id, generation, sequence));
CREATE TABLE mutation_dependencies (
 command_id INTEGER NOT NULL REFERENCES mutation_commands(command_id),
 predecessor INTEGER NOT NULL REFERENCES mutation_commands(command_id),
 PRIMARY KEY(command_id, predecessor));
CREATE TABLE mutation_reservations (
 kind TEXT NOT NULL, resource_id TEXT NOT NULL, command_id INTEGER NOT NULL REFERENCES mutation_commands(command_id),
 record TEXT NOT NULL, PRIMARY KEY(kind, resource_id));
CREATE TABLE mutation_outbox (
 cursor INTEGER PRIMARY KEY AUTOINCREMENT,
 principal TEXT NOT NULL,
 command_id INTEGER NOT NULL REFERENCES mutation_commands(command_id), revision INTEGER NOT NULL,
 UNIQUE(command_id, revision));
PRAGMA writable_schema=ON;
CREATE TABLE IF NOT EXISTS sqlite_sequence(name,seq);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES('mutation_outbox',0);
CREATE INDEX implementations_by_task
    ON implementations(task_id, created_at);
CREATE INDEX agents_by_owner ON agents(owner_id, ordinal);
CREATE INDEX inbox_retained_by_project
    ON inbox_retained_messages(project_id, ts_ms);
CREATE INDEX inbox_retained_by_run
    ON inbox_retained_run_messages(run_id, ts_ms);
CREATE INDEX thread_items_attention
    ON thread_items(agent_id, attention, sequence);
CREATE INDEX thread_items_cursor
    ON thread_items(agent_id, updated_sequence);
CREATE INDEX thread_items_conversation
    ON thread_items(agent_id, sequence) WHERE message = 1 OR attention = 1;
CREATE INDEX thread_items_messages
    ON thread_items(agent_id, sequence) WHERE message = 1;
CREATE INDEX thread_items_own_messages
    ON thread_items(agent_id, sequence) WHERE message = 1 AND handoff = 0;
CREATE INDEX thread_items_tool_calls
    ON thread_items(agent_id, sequence) WHERE tool_call = 1;
CREATE INDEX thread_items_activity
    ON thread_items(agent_id, sequence) WHERE activity = 1;
CREATE INDEX thread_items_structure
    ON thread_items(agent_id, sequence) WHERE activity = 0;
CREATE INDEX operations_by_status ON operations(status, created_at);
CREATE UNIQUE INDEX tracker_tasks_number
    ON tracker_tasks(project_key, number);
CREATE INDEX tracker_tasks_by_project
    ON tracker_tasks(project_key, number DESC);
CREATE INDEX tracker_tasks_by_state
    ON tracker_tasks(project_key, state, number DESC);
CREATE INDEX tracker_tasks_by_status
    ON tracker_tasks(project_key, status, number DESC);
CREATE INDEX tracker_tasks_by_state_status
    ON tracker_tasks(project_key, state, status, number DESC);
CREATE INDEX tracker_comments_by_task
    ON tracker_comments(task_id, created_at, id);
CREATE INDEX tracker_events_by_task
    ON tracker_events(task_id, at, id);
CREATE INDEX tracker_dependencies_reverse
    ON tracker_task_dependencies(waiting_on_task_id, task_number);
CREATE INDEX tracker_reconcile_by_source
    ON tracker_dependency_reconcile(source_task_id, id DESC);
CREATE INDEX tracker_reconcile_resolution_causes
    ON tracker_dependency_reconcile(source_task_id, id DESC)
    WHERE fanout = 1 AND resolution_changed = 1;
CREATE INDEX tracker_deliveries_ready
    ON tracker_delivery_intents(state);
CREATE UNIQUE INDEX tracker_deliveries_current
    ON tracker_delivery_intents(task_id) WHERE state <> 'cancelled';
CREATE INDEX tracker_delivery_notices_ready
    ON tracker_delivery_notices(state);
CREATE INDEX reviews_active_sync ON reviews(task_id)
    WHERE json_extract(record, '$.mode') = 'pull_request'
    AND json_extract(record, '$.pull_request.status') IN ('open', 'changes_requested', 'approved');
CREATE INDEX review_snapshots_by_task
    ON review_snapshots(task_id, number);
CREATE INDEX review_actions_by_task ON review_actions(task_id);
CREATE INDEX review_actions_by_source ON review_actions(
    CASE WHEN json_valid(record) THEN json_extract(record, '$.source_path') END
);
CREATE INDEX review_merge_intents_by_task ON review_merge_intents(task_id);
CREATE UNIQUE INDEX review_merge_running_by_task
    ON review_merge_intents(task_id) WHERE state = 'running';
CREATE INDEX mutation_commands_state ON mutation_commands(state, command_id);
CREATE INDEX mutation_order_command ON mutation_owner_order(command_id);
CREATE INDEX mutation_active_order ON mutation_owner_order(kind, owner_id, generation, sequence) WHERE active=1;
CREATE INDEX mutation_outbox_principal_cursor ON mutation_outbox(principal, cursor);
PRAGMA writable_schema=OFF;
COMMIT;
