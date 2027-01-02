// Lazy CASE excludes SQLite's dynamic date literals and malformed JSON before
// evaluating date/JSON functions. Queries repeat these indexed expressions.
pub(super) const RETENTION_MESSAGE_TIME_SQL: &str = "CASE WHEN json_valid(item) THEN CASE WHEN json_extract(item, '$.data.created_at') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN julianday(json_extract(item, '$.data.created_at')) END END";
/// Retention counts and the inbox sorts by the user's own words and the
/// agent's posts to its own thread. Paging still counts every message.
///
/// A row whose writer is unclear is not counted. `thread_post` marks an agent's
/// post, and every other agent-side writer leaves its own mark on the row.
/// Rows older than that marker count when nothing suggests another writer: an
/// outcome may be a failure Build reported for the agent, and links may be a
/// plan stage Build announced. Every index and query repeats this predicate verbatim.
pub(super) const CHAT_TURN_SQL: &str = "message = 1 AND CASE \
    WHEN NOT json_valid(item) THEN 0 \
    WHEN COALESCE(json_extract(item, '$.data.from_build'), 0) != 0 THEN \
        json_type(item, '$.data.task_ask_answer') = 'object' \
    WHEN json_extract(item, '$.data.role') = 'user' THEN \
        json_extract(item, '$.data.from_agent') IS NULL \
        AND json_extract(item, '$.data.from_task') IS NULL \
        AND json_extract(item, '$.data.task_notice') IS NULL \
    WHEN json_extract(item, '$.data.role') = 'agent' THEN \
        json_extract(item, '$.data.sent_to') IS NULL \
        AND json_extract(item, '$.data.task_action') IS NULL \
        AND (COALESCE(json_extract(item, '$.data.thread_post'), 0) = 1 \
            OR (json_extract(item, '$.data.outcome') IS NULL \
                AND COALESCE(json_extract(item, '$.data.done'), 0) = 0 \
                AND COALESCE(json_extract(item, '$.data.source'), 'chat') = 'chat' \
                AND COALESCE(json_array_length(item, '$.data.links'), 0) = 0)) \
    ELSE 0 END";
/// The agent's own-side messages [`CHAT_TURN_SQL`] cannot place: a report from
/// before the marker is either a Complete the agent posted or a failure Build
/// reported for it, and a linked one is a post or a stage announcement. Never
/// counted, but a recent one is not pruned while the turn cap allows.
pub(super) const UNCLEAR_AGENT_POST_SQL: &str = "message = 1 AND CASE \
    WHEN NOT json_valid(item) THEN 0 \
    WHEN json_extract(item, '$.data.role') = 'agent' THEN \
        COALESCE(json_extract(item, '$.data.from_build'), 0) = 0 \
        AND json_extract(item, '$.data.sent_to') IS NULL \
        AND json_extract(item, '$.data.task_action') IS NULL \
        AND COALESCE(json_extract(item, '$.data.thread_post'), 0) = 0 \
        AND (json_extract(item, '$.data.outcome') IS NOT NULL \
            OR COALESCE(json_extract(item, '$.data.done'), 0) != 0 \
            OR COALESCE(json_extract(item, '$.data.source'), 'chat') != 'chat' \
            OR COALESCE(json_array_length(item, '$.data.links'), 0) != 0) \
    ELSE 0 END";
pub(super) const RETENTION_PENDING_ITEM_SQL: &str = "CASE WHEN json_valid(item) THEN json_extract(item, '$.data.role') = 'user' AND json_extract(item, '$.data.operation_id') IS NULL AND json_extract(item, '$.data.seen_at') IS NULL AND COALESCE(json_extract(item, '$.data.delivery_status'), 'queued') IN ('queued','submitted') ELSE 1 END";

/// The database schema. Applied on open; `schema_version` in `meta` is what a
/// future change reads to decide whether it has work to do.
///
/// One table carries the design: `thread_items`. Everything else is a small,
/// bounded record that is read and written whole, so those rows keep their
/// serde shape in a `record` column — normalizing them would buy nothing and
/// multiply the diff. A conversation is the opposite: it grows without bound
/// and is appended to constantly, so an item is a row, an append is one
/// `INSERT`, and a page is a `LIMIT`.
pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
    id         TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    record     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS implementations (
    id         TEXT PRIMARY KEY,
    task_id   TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    record     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS implementations_by_task
    ON implementations(task_id, created_at);

CREATE TABLE IF NOT EXISTS agents (
    id       TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    ordinal  INTEGER NOT NULL,
    record   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_by_owner ON agents(owner_id, ordinal);
CREATE INDEX IF NOT EXISTS agents_by_conversation
    ON agents(CASE WHEN json_valid(record) THEN json_extract(record, '$.conversation_id') END);

-- Empty agent_id is the project itself. Overrides have no activity clocks.
-- Agent removal (including a whole workspace) retires the bytes atomically.
-- A roster update or a conversation reset preserves the same agent row.
CREATE TABLE IF NOT EXISTS identity_icons (
    project_id TEXT NOT NULL,
    agent_id   TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK(kind IN ('harness','project','image','emoji')),
    revision   TEXT NOT NULL,
    emoji      TEXT,
    png        BLOB,
    PRIMARY KEY (project_id, agent_id),
    CHECK (agent_id <> '' OR kind IN ('image','emoji')),
    CHECK ((kind = 'emoji') = (emoji IS NOT NULL)),
    CHECK ((kind = 'image') = (png IS NOT NULL)),
    CHECK (length(png) BETWEEN 1 AND 98304)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS identity_icons_by_agent ON identity_icons(agent_id);
CREATE TRIGGER IF NOT EXISTS identity_icons_retire_agent AFTER DELETE ON agents
BEGIN
    DELETE FROM identity_icons WHERE agent_id = OLD.id AND agent_id <> '';
END;

-- Draft uploads belong to the generation that accepted them, even before
-- a message references them. Content-addressed bytes may be shared.
CREATE TABLE IF NOT EXISTS conversation_attachment_uploads (
    conversation_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    path TEXT NOT NULL,
    uploaded_at TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (conversation_id, thread_id, path)
);

-- User/agent message times from a workspace removed by Done. Its run and
-- conversation are intentionally deleted, but the project's inbox session
-- must still include those messages after a bridge restart.
CREATE TABLE IF NOT EXISTS inbox_retained_messages (
    project_id TEXT NOT NULL,
    ts_ms      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_retained_by_project
    ON inbox_retained_messages(project_id, ts_ms);

-- Message times from removed agents on a still-live run. The conversation
-- goes away with the agent, but its activity still belongs to the workspace
-- and project session until the run itself is removed.
CREATE TABLE IF NOT EXISTS inbox_retained_run_messages (
    run_id TEXT NOT NULL,
    ts_ms  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_retained_by_run
    ON inbox_retained_run_messages(run_id, ts_ms);

-- One conversation item. `sequence` orders the conversation and
-- `updated_sequence` carries an in-place mutation (seen, resolved), which is
-- what the client cursor compares against — so both are columns rather than
-- fields buried in the item JSON.
CREATE TABLE IF NOT EXISTS thread_items (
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
CREATE INDEX IF NOT EXISTS thread_items_attention
    ON thread_items(agent_id, attention, sequence);
CREATE INDEX IF NOT EXISTS thread_items_cursor
    ON thread_items(agent_id, updated_sequence);
-- The counted rule, indexed: an item the human reads as conversation. Partial,
-- so the index holds the conversation and not the activity between it, and
-- every statement that seeks down it repeats the predicate verbatim.
CREATE INDEX IF NOT EXISTS thread_items_conversation
    ON thread_items(agent_id, sequence) WHERE message = 1 OR attention = 1;
-- The page measure, indexed: a page's limit buys messages, so the seek that
-- finds where a page reaches back to walks the words and never the work
-- between them.
CREATE INDEX IF NOT EXISTS thread_items_messages
    ON thread_items(agent_id, sequence) WHERE message = 1;
-- Retention must not scan old message bodies on every bounded batch just to
-- discover a delivery that is still pending.
CREATE INDEX IF NOT EXISTS thread_items_pending_delivery
    ON thread_items(agent_id) WHERE message = 1
    AND CASE WHEN json_valid(item) THEN json_extract(item, '$.data.role') = 'user' AND json_extract(item, '$.data.operation_id') IS NULL AND json_extract(item, '$.data.seen_at') IS NULL AND COALESCE(json_extract(item, '$.data.delivery_status'), 'queued') IN ('queued','submitted') ELSE 1 END;
-- The dismissal line, indexed: what a row was cleared against is the newest
-- message the conversation's own two parties spoke, so the seek that finds it
-- walks past the hand-offs between them without reading one.
CREATE INDEX IF NOT EXISTS thread_items_own_messages
    ON thread_items(agent_id, sequence) WHERE message = 1 AND handoff = 0;
-- The census, indexed: a page's digest counts the tool calls of a run exactly,
-- including the ones the per-run cap left off the wire. Partial and covering,
-- so the count is a seek down the calls themselves and never reads a row.
CREATE INDEX IF NOT EXISTS thread_items_tool_calls
    ON thread_items(agent_id, sequence) WHERE tool_call = 1;
-- The runs, indexed: a page reads the newest of each run between two things
-- somebody said, and the span above a page's floor holds far more work than
-- conversation. Partial, so the seek that bounds a run walks the work itself.
CREATE INDEX IF NOT EXISTS thread_items_activity
    ON thread_items(agent_id, sequence) WHERE activity = 1;
-- Whole-run edges seek through conversation structure, skipping activity
-- without visiting its large item bodies. Applied on every store open so
-- existing databases gain the index without rewriting stored items.
CREATE INDEX IF NOT EXISTS thread_items_structure
    ON thread_items(agent_id, sequence) WHERE activity = 0;

-- Retention survives empty histories, preserving counter monotonicity.
CREATE TABLE IF NOT EXISTS conversation_retention (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    history_start_sequence INTEGER NOT NULL,
    high_watermark INTEGER NOT NULL,
    -- Julian-day values for pruned messages; capped at the policy maximum.
    -- Counts survive out-of-order timestamp pruning without keeping bodies.
    pruned_message_times TEXT NOT NULL DEFAULT '[]',
    -- The newest sent message retention deleted, as MessageSummary JSON:
    -- sequence, time and completion, plus the latest chat turn's sequence
    -- and time. No bodies. Older summaries lack the chat turn.
    latest_sent_message TEXT
);

CREATE TABLE IF NOT EXISTS captures (
    id     TEXT PRIMARY KEY,
    record TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attention (
    entity_id TEXT PRIMARY KEY,
    record    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS archived_worktrees (
    id     TEXT PRIMARY KEY,
    record TEXT NOT NULL
);

-- An accepted mutation and the provider delivery it requires. The transcript
-- row is written in the same SQLite transaction as this receipt. `claimed` is
-- persisted before handoff so a restart can distinguish safe queued work from
-- an ambiguous provider write.
CREATE TABLE IF NOT EXISTS operations (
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
CREATE INDEX IF NOT EXISTS operations_by_status ON operations(status, created_at);
CREATE INDEX IF NOT EXISTS operations_by_conversation_status
    ON operations(conversation_id, status);
CREATE INDEX IF NOT EXISTS operations_pending_delivery_target
    ON operations(CASE WHEN json_valid(delivery) THEN json_extract(delivery, '$.agent_id') END)
    WHERE status IN ('queued','claimed','uncertain');

-- The per-project task tracker (spec: Tasks). NOT the `tasks` table above:
-- that one is the retired plan-and-stages flow, which shares the English word
-- and nothing else, so these are namespaced apart and neither reads the other.
--
-- A record is a record: a task, a comment and an event are each small,
-- bounded and read and written whole, so each keeps its serde shape in
-- `record`. Only what is QUERIED is hoisted into a column — the project key
-- and number (the list read and the number mint), the state and status (the
-- two filters answered in SQL), and the timestamps (the ordering). An
-- assignee and a label filter are read out of the record: hoisting a label
-- list would mean a join table, which phase 1 does not need.
--
-- `project_key` is the project's canonical repository PATH, not its `proj-N`
-- id: an id is minted per boot from the config that restored it, so an
-- id-keyed row would strand its tasks when the same repository comes back
-- wearing another one. `PersistedPlan` and `PersistedRun` carry a path for
-- exactly this reason.
CREATE TABLE IF NOT EXISTS tracker_tasks (
    id          TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    number      INTEGER NOT NULL,
    state       TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    record      TEXT NOT NULL
);
-- The number mint's backstop. Numbers are per project and never reused, so a
-- second writer that read the same maximum fails here rather than handing two
-- tasks one number.
CREATE UNIQUE INDEX IF NOT EXISTS tracker_tasks_number
    ON tracker_tasks(project_key, number);
-- The list read: one project's tasks, newest first, as a seek down the index
-- rather than a scan and a sort.
CREATE INDEX IF NOT EXISTS tracker_tasks_by_project
    ON tracker_tasks(project_key, number DESC);
-- The same seek narrowed by a column filter, so a page of the open tasks,
-- or of a column nobody is in, reads only the rows it answers (#85). Both
-- filters together have an index of their own: through either one alone, a
-- page of the closed tasks in a column full of open ones would step over
-- every open one to find nothing.
CREATE INDEX IF NOT EXISTS tracker_tasks_by_state
    ON tracker_tasks(project_key, state, number DESC);
CREATE INDEX IF NOT EXISTS tracker_tasks_by_status
    ON tracker_tasks(project_key, status, number DESC);
CREATE INDEX IF NOT EXISTS tracker_tasks_by_state_status
    ON tracker_tasks(project_key, state, status, number DESC);
-- Detail-only work-task review discovery seeks one parent and bounds child rows.
CREATE INDEX IF NOT EXISTS tracker_tasks_by_parent
    ON tracker_tasks(project_key, CASE WHEN json_valid(record) THEN json_extract(record, '$.links.parent_task_id') END, number DESC);


CREATE TABLE IF NOT EXISTS tracker_comments (
    id         TEXT PRIMARY KEY,
    task_id   TEXT NOT NULL,
    created_at TEXT NOT NULL,
    record     TEXT NOT NULL
);
-- Cache only inbox comment metadata. A committed edit invalidates it in the
-- same transaction, including edits made by imports and ask resolution.
CREATE TRIGGER IF NOT EXISTS tracker_comment_revision_insert
    AFTER INSERT ON tracker_comments
    BEGIN
        INSERT INTO meta(key,value) VALUES('tracker_comment_revision','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(meta.value AS INTEGER)+1;
    END;
CREATE TRIGGER IF NOT EXISTS tracker_comment_revision_update
    AFTER UPDATE ON tracker_comments
    BEGIN
        INSERT INTO meta(key,value) VALUES('tracker_comment_revision','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(meta.value AS INTEGER)+1;
    END;
CREATE TRIGGER IF NOT EXISTS tracker_comment_revision_delete
    AFTER DELETE ON tracker_comments
    BEGIN
        INSERT INTO meta(key,value) VALUES('tracker_comment_revision','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(meta.value AS INTEGER)+1;
    END;
-- Installed additively on open. Only a new writer knows who tracked the task
-- at insertion. No audience row means unknown, including a rollback's writes.
CREATE TABLE IF NOT EXISTS tracker_comment_audiences (
    comment_id TEXT PRIMARY KEY REFERENCES tracker_comments(id) ON DELETE CASCADE,
    author_id TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS tracker_comment_readers (
    comment_id TEXT NOT NULL REFERENCES tracker_comment_audiences(comment_id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    name TEXT NOT NULL,
    read_at TEXT,
    PRIMARY KEY(comment_id, agent_id)
) WITHOUT ROWID;
-- Half of a timeline read, ordered as the timeline is: when it happened, then
-- the id, which is time-ordered itself.
CREATE INDEX IF NOT EXISTS tracker_comments_by_task
    ON tracker_comments(task_id, created_at, id);
-- A bounded task page retains the user's last-reviewed hint even when that
-- opinion is outside its timeline window. Guard corrupt historical records;
-- the indexed expression avoids decoding the comment body on this read.
CREATE INDEX IF NOT EXISTS tracker_comments_user_opinions
    ON tracker_comments(task_id,created_at,id,
        CASE WHEN length(CAST(json_extract(record,'$.opinion.snapshot_id') AS BLOB))<=256
        THEN json_extract(record,'$.opinion.snapshot_id') END)
    WHERE CASE WHEN json_valid(record) THEN
        json_extract(record,'$.author.kind')='user'
        AND json_type(record,'$.opinion.snapshot_id')='text' ELSE 0 END;

CREATE TABLE IF NOT EXISTS tracker_events (
    id       TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    at       TEXT NOT NULL,
    record   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tracker_events_by_task
    ON tracker_events(task_id, at, id);

-- Notice plans are created for events written by the running bridge, so old
-- timelines need no backfill. SQLite assigns this order in the event's write
-- transaction and preserves it through VACUUM.
CREATE TABLE IF NOT EXISTS tracker_notice_events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE REFERENCES tracker_events(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    agent_id TEXT,
    finished INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tracker_notice_moves
    ON tracker_notice_events(task_id, sequence) WHERE kind = 'moved';
CREATE INDEX IF NOT EXISTS tracker_notice_untracks
    ON tracker_notice_events(task_id, agent_id, finished, sequence) WHERE kind = 'untracked';
CREATE TRIGGER IF NOT EXISTS tracker_notice_event_insert
    AFTER INSERT ON tracker_events
    WHEN CASE WHEN json_valid(NEW.record)
        THEN json_extract(NEW.record, '$.kind') IN ('moved', 'untracked')
        ELSE 0 END
    BEGIN
        INSERT INTO tracker_notice_events(event_id, task_id, kind, agent_id, finished)
        VALUES (NEW.id, NEW.task_id, json_extract(NEW.record, '$.kind'),
                json_extract(NEW.record, '$.payload.agent_id'),
                json_extract(NEW.record, '$.payload.by') IS 'finished');
    END;
-- A tracker can subscribe again on Done and receive a later close without an
-- automatic untrack. Its close event is the notice's eligibility anchor.
CREATE TRIGGER IF NOT EXISTS tracker_notice_close_insert
    AFTER INSERT ON tracker_events
    WHEN CASE WHEN json_valid(NEW.record)
        THEN json_extract(NEW.record, '$.kind') = 'closed'
        ELSE 0 END
    BEGIN
        INSERT INTO tracker_notice_events(event_id, task_id, kind, finished)
        VALUES (NEW.id, NEW.task_id, 'closed', 0);
    END;
-- Reopening always has its own eligibility anchor. Keep this trigger
-- separate so stores with the earlier move and close triggers pick it up.
CREATE TRIGGER IF NOT EXISTS tracker_notice_reopen_insert
    AFTER INSERT ON tracker_events
    WHEN CASE WHEN json_valid(NEW.record)
        THEN json_extract(NEW.record, '$.kind') = 'reopened'
        ELSE 0 END
    BEGIN
        INSERT INTO tracker_notice_events(event_id, task_id, kind, finished)
        VALUES (NEW.id, NEW.task_id, 'reopened', 0);
    END;

-- Placement and label notices use the same durable order. A separate trigger
-- extends eligibility when opening a store with the earlier triggers.
CREATE TRIGGER IF NOT EXISTS tracker_notice_edit_insert
    AFTER INSERT ON tracker_events
    WHEN CASE WHEN json_valid(NEW.record)
        THEN json_extract(NEW.record, '$.kind') IN ('placed', 'labelled')
        ELSE 0 END
    BEGIN
        INSERT INTO tracker_notice_events(event_id, task_id, kind, finished)
        VALUES (NEW.id, NEW.task_id, json_extract(NEW.record, '$.kind'), 0);
    END;

CREATE TRIGGER IF NOT EXISTS tracker_notice_link_insert
    AFTER INSERT ON tracker_events
    WHEN CASE WHEN json_valid(NEW.record)
        THEN json_extract(NEW.record, '$.kind') = 'linked'
        ELSE 0 END
    BEGIN
        INSERT INTO tracker_notice_events(event_id, task_id, kind, finished)
        VALUES (NEW.id, NEW.task_id, 'linked', 0);
    END;

-- Order a comment just after the last notice event and before the next.
-- The event table's AUTOINCREMENT watermark survives deletion of old events.
-- The local sequence orders comments that share the same watermark.
CREATE TABLE IF NOT EXISTS tracker_notice_comments (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    comment_id TEXT NOT NULL UNIQUE REFERENCES tracker_comments(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL,
    preceding_event_sequence INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS tracker_notice_comment_insert
    AFTER INSERT ON tracker_comments
    BEGIN
        INSERT INTO tracker_notice_comments(comment_id, task_id, preceding_event_sequence)
        VALUES (NEW.id, NEW.task_id,
                COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'tracker_notice_events'), 0));
    END;

-- W1: the relation is the sole writable dependency authority. Old tasks
-- acquire neither edges nor dispatch authority when these empty tables land.
CREATE TABLE IF NOT EXISTS tracker_task_dependencies (
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    waiting_on_task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    task_number INTEGER NOT NULL,
    condition TEXT NOT NULL DEFAULT 'done' CHECK(condition IN ('done', 'review_approved')),
    PRIMARY KEY(task_id, waiting_on_task_id),
    CHECK(task_id <> waiting_on_task_id)
);
CREATE INDEX IF NOT EXISTS tracker_dependencies_reverse
    ON tracker_task_dependencies(waiting_on_task_id, task_number);
CREATE TABLE IF NOT EXISTS tracker_dependency_readiness (
    task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    blocked INTEGER NOT NULL DEFAULT 0,
    removed_task_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS tracker_dependency_reconcile (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    after_number INTEGER NOT NULL DEFAULT 0,
    self_done INTEGER NOT NULL DEFAULT 0,
    fanout INTEGER NOT NULL DEFAULT 1,
    resolution_changed INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL,
    cause_event_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS tracker_reconcile_by_source
    ON tracker_dependency_reconcile(source_task_id, id DESC);
DROP INDEX IF EXISTS tracker_reconcile_lifecycle_causes;
CREATE INDEX IF NOT EXISTS tracker_reconcile_resolution_causes
    ON tracker_dependency_reconcile(source_task_id, id DESC)
    WHERE fanout = 1 AND resolution_changed = 1;
-- Transition receipts are retained for W2 to admit notices/delivery. A read
-- or an old assignment can never create one.
CREATE TABLE IF NOT EXISTS tracker_dependency_outbox (
    event_id TEXT PRIMARY KEY REFERENCES tracker_events(id) ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS tracker_dependency_changes (
    task_id TEXT PRIMARY KEY REFERENCES tracker_tasks(id) ON DELETE CASCADE
);

-- W2: only explicit assignments insert authority, never migrated history.
CREATE TABLE IF NOT EXISTS tracker_delivery_intents (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    project_key TEXT NOT NULL,
    generation INTEGER NOT NULL,
    operation_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    UNIQUE(task_id, generation)
);
CREATE INDEX IF NOT EXISTS tracker_deliveries_ready
    ON tracker_delivery_intents(state);
CREATE UNIQUE INDEX IF NOT EXISTS tracker_deliveries_current
    ON tracker_delivery_intents(task_id) WHERE state <> 'cancelled';
CREATE TABLE IF NOT EXISTS tracker_delivery_notices (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tracker_tasks(id) ON DELETE CASCADE,
    project_key TEXT NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tracker_delivery_notices_ready
    ON tracker_delivery_notices(state);
-- Notices held for reconciliation, found by task when it reconciles (#1571).
CREATE INDEX IF NOT EXISTS tracker_delivery_notices_waiting
    ON tracker_delivery_notices(task_id) WHERE state='waiting';
-- An unfinished head (including one held for reconciliation) orders only
-- the notices of its own task. The implicit rowid breaks ties in queue order.
CREATE INDEX IF NOT EXISTS tracker_delivery_notices_task_pending
    ON tracker_delivery_notices(task_id) WHERE state IN ('queued','waiting');

-- One task review names one workspace. Snapshots are separate rows so adding
-- one never rewrites older metadata. Git bodies and patches stay in Git.
CREATE TABLE IF NOT EXISTS reviews (
    task_id      TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    version      INTEGER NOT NULL,
    record       TEXT NOT NULL
);
-- Match discovery's exact predicate so inactive history is never scanned.
CREATE INDEX IF NOT EXISTS reviews_active_sync ON reviews(task_id)
    WHERE json_extract(record, '$.mode') = 'pull_request'
    AND json_extract(record, '$.pull_request.status') IN ('open', 'changes_requested', 'approved');
CREATE TABLE IF NOT EXISTS review_snapshots (
    id       TEXT PRIMARY KEY,
    task_id  TEXT NOT NULL,
    number   INTEGER NOT NULL,
    record   TEXT NOT NULL,
    UNIQUE(task_id, number)
);
CREATE INDEX IF NOT EXISTS review_snapshots_by_task
    ON review_snapshots(task_id, number);

-- A deciding verdict and its immutable comment batch are accepted atomically.
-- Pending rows survive offline clients, process restarts and stopped authors.
CREATE TABLE IF NOT EXISTS review_verdict_deliveries (
    comment_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','delivered','failed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_verdict_deliveries_pending
    ON review_verdict_deliveries(state, updated_at, created_at, comment_id);
CREATE INDEX IF NOT EXISTS review_verdict_deliveries_by_task
    ON review_verdict_deliveries(task_id, created_at DESC, comment_id DESC);

CREATE TABLE IF NOT EXISTS review_actions (
    id       TEXT PRIMARY KEY,
    task_id  TEXT NOT NULL,
    status   TEXT NOT NULL,
    record   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_actions_by_task ON review_actions(task_id);
CREATE INDEX IF NOT EXISTS review_actions_by_source ON review_actions(
    CASE WHEN json_valid(record) THEN json_extract(record, '$.source_path') END
);

-- Claims span opening preparation and active published PRs. Failed/interrupted
-- preparation retains ownership until its owned Git state is safely unwound.
CREATE TABLE IF NOT EXISTS review_workspace_claims (
    workspace_id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS review_openings (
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
CREATE TABLE IF NOT EXISTS review_branch_bindings (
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
-- Revision hand-offs are enqueued with the saved revision, then settled by
-- the daemon independently of connected clients.
CREATE TABLE IF NOT EXISTS review_revision_dispatches (
    task_id TEXT NOT NULL,
    snapshot_id TEXT NOT NULL PRIMARY KEY,
    previous_snapshot_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    recipient_agent_id TEXT,
    reviewer TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_after_ms INTEGER NOT NULL DEFAULT 0,
    failure_comment_id TEXT,
    failure_notice_posted INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','failed','superseded')),
    updated_at TEXT NOT NULL DEFAULT '',
    error TEXT
);
CREATE INDEX IF NOT EXISTS review_revision_dispatches_pending
    ON review_revision_dispatches(state, retry_after_ms, updated_at, snapshot_id);
CREATE INDEX IF NOT EXISTS review_revision_dispatches_notices
    ON review_revision_dispatches(state, failure_notice_posted, updated_at, snapshot_id);
CREATE INDEX IF NOT EXISTS review_revision_dispatches_delivered
    ON review_revision_dispatches(task_id, recipient_agent_id, number DESC) WHERE state='delivered';
CREATE INDEX IF NOT EXISTS review_revision_dispatches_by_task
    ON review_revision_dispatches(task_id, number DESC);

-- One outstanding sync capture; retained after task closure for bounded recovery.
CREATE TABLE IF NOT EXISTS review_sync_candidates (
    task_id TEXT PRIMARY KEY,
    snapshot_id TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS review_sync_observations (
    task_id TEXT NOT NULL,
    directory_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (task_id, directory_id)
);
CREATE TABLE IF NOT EXISTS review_merge_intents (
    project_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    state TEXT NOT NULL,
    record TEXT NOT NULL,
    PRIMARY KEY (project_key, request_id)
);
CREATE INDEX IF NOT EXISTS review_merge_intents_by_task ON review_merge_intents(task_id);
CREATE UNIQUE INDEX IF NOT EXISTS review_merge_running_by_task
    ON review_merge_intents(task_id) WHERE state = 'running';

-- One bounded copy of each pre-v6 agent skeleton. The migration materializes
-- formerly inherited settings and implicit conversation aliases; retaining the
-- source makes that one-way interpretation auditable without copying any
-- transcript rows.
CREATE TABLE IF NOT EXISTS agent_migration_backups (
    agent_id          TEXT NOT NULL,
    migration_version INTEGER NOT NULL,
    record            TEXT NOT NULL,
    PRIMARY KEY (agent_id, migration_version)
);

-- The notification keys push content is sealed to (#200): one per push
-- subscription, keyed by `b64u(SHA-256(endpoint))`, at most 32 kept
-- (`store/push_keys.rs` evicts the oldest `registered_at`, unix millis).
CREATE TABLE IF NOT EXISTS push_keys (
    subscription_id TEXT PRIMARY KEY,
    public_key      TEXT NOT NULL,
    registered_at   INTEGER NOT NULL
);
"#;

/// The two conversation reads that must never walk a whole conversation, held
/// here rather than inline so the test that checks their query plans checks
/// the statements that actually run.
///
/// `sequence DESC` with a `LIMIT` walks the primary key backward from the seek
/// point and stops, so the cost of a page is the page.
pub(super) const THREAD_PAGE_SQL: &str = "SELECT item FROM thread_items \
     WHERE agent_id = ?1 AND sequence < ?2 \
     ORDER BY sequence DESC LIMIT ?3";

/// One forward page of a conversation: the oldest items strictly after the
/// cursor, in the order they happened.
///
/// The mirror of [`THREAD_PAGE_SQL`], and the read the cache-first client's
/// sync makes for the history a bounded load left in the store. `sequence`
/// ascending IS the primary key's own order, so the seek starts at the cursor
/// and stops at the limit — no sort, and the cost of a page is the page.
pub(super) const THREAD_FORWARD_PAGE_SQL: &str = "SELECT item FROM thread_items \
     WHERE agent_id = ?1 AND sequence > ?2 \
     ORDER BY sequence LIMIT ?3";

/// The messages of a conversation, newest-first from the end — what a resumed
/// agent's catch-up packet is built from when the tail it booted onto holds
/// only activity.
///
/// `message = 1` is the message index's own predicate, so the planner's
/// implication check is trivial and the seek runs down the words themselves.
pub(super) const THREAD_MESSAGE_PAGE_SQL: &str = "SELECT item FROM thread_items \
     WHERE agent_id = ?1 AND message = 1 \
     ORDER BY sequence DESC LIMIT ?2";

/// How many tool calls a span of a conversation holds, counted off the hoisted
/// column: the census a page's activity digests are exact by.
///
/// Inclusive at both ends, because a digest's span is the run's own first and
/// last item — and exact over the whole run, including the items the page's
/// per-run cap left off the wire.
pub(super) const THREAD_TOOL_CALL_COUNT_SQL: &str = "SELECT COUNT(*) FROM thread_items \
     WHERE agent_id = ?1 AND tool_call = 1 AND sequence >= ?2 AND sequence <= ?3";

/// The other half of a run's census: every row of work in the span, the calls
/// among them. The same seek down the partial `activity` index the page's own
/// run walk uses.
pub(super) const THREAD_ACTIVITY_COUNT_SQL: &str = "SELECT COUNT(*) FROM thread_items \
     WHERE agent_id = ?1 AND activity = 1 AND sequence >= ?2 AND sequence <= ?3";

/// Where a page reaches back to: the sequence of the `limit`-th MESSAGE below
/// the seek, found by one seek down the partial index. Nothing found means the
/// conversation runs out above the page, and the floor is the bottom.
///
/// The page measure, and the reason the floor is always a message: whatever
/// the span above it holds, its oldest item is something somebody said.
pub(super) const THREAD_CONVERSATION_FLOOR_SQL: &str = "SELECT sequence FROM thread_items \
     WHERE agent_id = ?1 AND message = 1 AND sequence < ?2 \
     ORDER BY sequence DESC LIMIT 1 OFFSET ?3";

/// What a page is made of, newest-first: everything between the floor and the
/// seek that is not the agent working — the conversation, and the quiet
/// lifecycle markers beside it.
///
/// The runs of activity between these items are read one at a time, bounded,
/// through [`THREAD_ACTIVITY_RANGE_SQL`]. So a page's cost is its own size
/// rather than the size of the work it reaches over: a turn of five thousand
/// tool calls contributes the hundred rows the page ships, not five thousand
/// rows read, deserialized and dropped.
pub(super) const THREAD_CONVERSATION_STRUCTURE_SQL: &str =
    "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND activity = 0 AND sequence < ?2 AND sequence >= ?3 \
     ORDER BY sequence DESC";

/// The newest activity between two sequences, exclusive at both ends and
/// bounded by a limit — the run read, and the whole of what `thread.activity`
/// answers with.
///
/// Exclusive on both ends because the run read's bounds ARE the items that end
/// the run on either side, and a verb whose span is inclusive says so at its
/// own call site rather than here. One statement, two readers, so a page and a
/// client scrolling one open run read the conversation the same way.
pub(super) const THREAD_ACTIVITY_RANGE_SQL: &str = "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND activity = 1 AND sequence > ?2 AND sequence < ?3 \
     ORDER BY sequence DESC LIMIT ?4";

/// Where a run of activity starts — the row a folded run's digest names as its
/// `from_sequence`.
///
/// Read on its own because the page ships a run's NEWEST items: without it a
/// bounded read would name the oldest row it happened to fetch, and a client
/// would cache the run under a span it never had.
pub(super) const THREAD_RUN_OLDEST_SQL: &str = "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND activity = 1 AND sequence > ?2 AND sequence < ?3 \
     ORDER BY sequence ASC LIMIT 1";

/// The last call a run made — the row a folded run prints beside its count.
///
/// Read on its own for the same reason the oldest row is: a run that ended in
/// a hundred thoughts keeps its last call under everything the page ships, and
/// a digest is answered off the span it was handed. Memory sees the whole run
/// and names the call, so a stored page that did not go looking for it would
/// print a different row from the same conversation.
pub(super) const THREAD_RUN_LAST_CALL_SQL: &str = "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND tool_call = 1 AND sequence > ?2 AND sequence < ?3 \
     ORDER BY sequence DESC LIMIT 1";

/// The complete boundaries around one activity item. The partial structure
/// index makes both edge seeks cover sequence alone and skip all work rows.
pub(super) const THREAD_RUN_BOUNDARIES_SQL: &str =
    "SELECT COALESCE((SELECT sequence FROM thread_items WHERE agent_id = ?1 AND activity = 0
     AND sequence < ?2 ORDER BY sequence DESC LIMIT 1), 0),
     COALESCE((SELECT sequence FROM thread_items WHERE agent_id = ?1 AND activity = 0
     AND sequence > ?2 ORDER BY sequence ASC LIMIT 1), 9223372036854775807)";

/// How long a conversation is, asked of the primary key rather than of the
/// items: the load needs the total to say how much of a conversation it left
/// behind, and reading the items to count them would spend what paging saves.
pub(super) const THREAD_ITEM_COUNT_SQL: &str =
    "SELECT COUNT(*) FROM thread_items WHERE agent_id = ?1";

/// The forward cursor, which `thread_items_cursor` covers: the seek is the
/// filter, so a poll that finds nothing new reads nothing.
pub(super) const THREAD_CURSOR_SQL: &str = "SELECT item FROM thread_items \
     WHERE agent_id = ?1 AND updated_sequence > ?2 \
     ORDER BY updated_sequence";

/// The newest counter value anything in a conversation has reached, read off
/// the far end of `thread_items_cursor` rather than by looking at the items.
///
/// A load reads the tail, so it cannot see that an item under the tail was
/// mutated in place — a message marked seen, a comment resolved — before the
/// process before it stopped. This is how far a cursor has to have travelled
/// for the tail to be the whole answer to it.
pub(super) const THREAD_LAST_SEQUENCE_SQL: &str =
    "SELECT MAX(COALESCE((SELECT MAX(updated_sequence) FROM thread_items WHERE agent_id = ?1), 0),
     COALESCE((SELECT high_watermark FROM conversation_retention WHERE agent_id = ?1), 0))";

/// Durable inbox summary inputs. Both are single indexed seeks; boot never
/// deserializes the activity that may separate the last message from the tail.
pub(super) const THREAD_LAST_MESSAGE_SQL: &str = "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND message = 1 ORDER BY sequence DESC LIMIT 1";

/// Build notices only count when they carry the user's answer to this
/// agent's task ask. Match SentMessageFacts::of here and when pruning.
pub(super) const THREAD_LAST_SENT_MESSAGE_SQL: &str = "SELECT sequence, item FROM thread_items \
     WHERE agent_id = ?1 AND message = 1 \
     AND (COALESCE(json_extract(item, '$.data.from_build'), 0) = 0 \
          OR json_type(item, '$.data.task_ask_answer') = 'object') \
     ORDER BY sequence DESC LIMIT 1";

/// Newest chat turn through the last sent message in a store read or a
/// retention batch. The partial index skips even long runs of handoffs.
/// Like the retention projection, ignore sparse rows with no date.
pub(super) fn latest_chat_turn_sql() -> String {
    format!(
        "SELECT sequence, json_extract(item, '$.data.created_at') FROM thread_items \
         INDEXED BY thread_items_chat_turns WHERE agent_id = ?1 AND sequence <= ?2 \
         AND {CHAT_TURN_SQL} AND json_type(item, '$.data.created_at') = 'text' \
         ORDER BY sequence DESC LIMIT 1"
    )
}

/// The newest sent message retention has already deleted, if any.
pub(super) const THREAD_PRUNED_SENT_MESSAGE_SQL: &str =
    "SELECT latest_sent_message FROM conversation_retention WHERE agent_id = ?1";

/// The newest sent message one retention batch is about to delete: the same
/// rows as its delete, so nothing still stored is recorded as pruned. A
/// projection of exactly the facts kept, read by SQLite, so retention never
/// deserializes a message and old or sparse rows (an obsolete role, a row
/// that is not JSON) cannot fail it. Completion mirrors `reported_outcome`:
/// an agent message whose `outcome` is completed, or that predates outcomes
/// and says `done`. Anything else, a missing role included, is not.
pub(super) const RETENTION_BATCH_SENT_MESSAGE_SQL: &str = "SELECT sequence, created_at, COALESCE(completed, 0) FROM ( \
     SELECT sequence, \
         CASE WHEN json_valid(item) THEN json_extract(item, '$.data.created_at') END AS created_at, \
         CASE WHEN json_valid(item) THEN json_extract(item, '$.data.role') = 'agent' \
             AND COALESCE(json_extract(item, '$.data.outcome'), \
                 CASE WHEN json_extract(item, '$.data.done') THEN 'completed' END) = 'completed' \
             ELSE 0 END AS completed, \
         CASE WHEN json_valid(item) THEN (COALESCE(json_extract(item, '$.data.from_build'), 0) = 0 \
             OR json_type(item, '$.data.task_ask_answer') = 'object') \
             AND json_type(item, '$.data.created_at') = 'text' ELSE 0 END AS sent \
     FROM thread_items WHERE agent_id = ?1 AND message = 1 \
     AND sequence IN (SELECT sequence FROM thread_items WHERE agent_id = ?1 AND sequence < ?2 \
         ORDER BY sequence LIMIT ?3)) \
     WHERE sent ORDER BY sequence DESC LIMIT 1";

/// The dismissal line: the newest message no other agent signed. Read on its
/// own because a hand-off is a message — it is the newest one whenever a
/// project agent spoke last — and a line drawn off it would put a row the
/// human cleared back on the list at every restart.
pub(super) const THREAD_LAST_OWN_MESSAGE_SQL: &str =
    "SELECT COALESCE(MAX(sequence), 0) FROM thread_items \
     WHERE agent_id = ?1 AND message = 1 AND handoff = 0";

pub(super) const THREAD_FIRST_ATTENTION_AFTER_SQL: &str = "SELECT item FROM thread_items \
     WHERE agent_id = ?1 AND attention = 1 AND sequence > ?2 ORDER BY sequence LIMIT 1";

pub(super) const THREAD_LAST_ATTENTION_SQL: &str =
    "SELECT COALESCE(MAX(sequence), 0) FROM thread_items \
     WHERE agent_id = ?1 AND attention = 1";

/// The classification columns hoisted out of an item's JSON, each with the
/// schema version it arrived in: a stored database older than that version is
/// missing the column, and [`classify_stored_items`](Store::classify_stored_items)
/// fills it in.
///
/// One list rather than one migration step per column, because every one of
/// them is the same upgrade — an integer flag, defaulted to zero, backfilled
/// from the items already stored.
pub(super) const HOISTED_ITEM_COLUMNS: [(i64, &str); 5] = [
    (2, "attention"),
    (3, "message"),
    (4, "tool_call"),
    (5, "activity"),
    (7, "handoff"),
];

/// An additive migration at the current format floor. Previous binaries can
/// still insert explicit columns and the trigger versions their updates too.
pub(super) fn ensure_tracker_task_row_version(
    conn: &mut rusqlite::Connection,
) -> rusqlite::Result<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let has_version: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tracker_tasks') WHERE name='row_version')",
        [],
        |row| row.get(0),
    )?;
    if !has_version {
        tx.execute_batch(
            "ALTER TABLE tracker_tasks ADD COLUMN row_version INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    tx.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS tracker_task_row_version
         AFTER UPDATE OF id, project_key, number, state, status, created_at, updated_at, record
         ON tracker_tasks
         BEGIN
             UPDATE tracker_tasks SET row_version = row_version + 1 WHERE id = NEW.id;
         END;",
    )?;
    tx.commit()
}
