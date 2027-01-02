//! Durable persistence for Tasks, under the bridge state dir
//! (`~/.build/tasks/` by default, next to the identity file):
//!
//! ```text
//! build.db                 every record and every conversation
//! issues/<task_id>/docs/… canonical stage-plan docs (named before #190)
//! ```
//!
//! One SQLite database, and one table in it carries the design: `thread_items`,
//! a row per conversation item. Everything else is a small, bounded record read
//! and written whole, so those rows keep their serde shape in a `record`
//! column. A conversation is the opposite — it grows without bound and is
//! appended to constantly — so appending one message writes one row, and paging
//! is a `LIMIT` rather than a full read.
//!
//! That is what this store replaced: one `record.json` per Task holding the
//! Task, every implementation inside it, and every thread on all of them,
//! rewritten whole on every state transition. 593 KB per transition on the
//! largest Task in the one real installation.
//!
//! Writes are transactional: a record and the conversation rows that belong to
//! it land together or not at all. Everything is read back on boot so a restart
//! re-attaches every plan and run instead of orphaning the worktrees that
//! survived on disk.
//!
//! Plan docs live here as the **source of truth** (spec: Plan/Run Split):
//! the scratch docs dir is disposable, so `ingest_plan_docs` (scratch → store)
//! is fail-fast — a plan never advances with unpersisted docs — and
//! `materialize_plan_docs` (store → worktree) recreates the docs for run
//! dispatch and plan-revision sessions.
//!
//! **Backups have to stop the daemon.** WAL means the state dir holds three
//! live files — `build.db`, `build.db-wal`, `build.db-shm` — and a committed
//! change lives in the `-wal` until a checkpoint folds it back. Anything that
//! copies files one at a time while the bridge runs (Time Machine, Dropbox and
//! iCloud on `~`, `cp -r`, a `tar` of `~/.build`) can catch the database and
//! its log at different instants and produce a copy that will not open, or one
//! missing the last few state transitions. Restoring it looks like a bridge
//! that lost work rather than a bad backup, which is the dangerous part. The
//! answer is to stop the daemon first, so SQLite checkpoints and removes the
//! `-wal` on the last close and the copy is one consistent file — or, when
//! that lands, an explicit backup entry point here using SQLite's own online
//! backup API, which is the only way to take a consistent copy of a live
//! database.
//!
//! Live PTY output streams are intentionally **not** persisted: the terminal is
//! reconstructable observation, not state. What is durable is what the review
//! surfaces need — the lifecycle position and where the files live.

use rusqlite::Connection;
use rusqlite::OptionalExtension;
use std::path::PathBuf;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;

pub(crate) use operations::CommittedThreadItems;
pub(crate) use reviews::TrackingExpectation;

mod alerts;
pub(crate) use alerts::{
    message_alert_id, AlertEnding, AlertFilter, AlertNotice, AlertNoticeKind, AlertPageBounds,
    AlertParty, AlertPush, AlertRefusal, CarriedAlerts, HandedPost, ResolvedAlert, UnsentAlert,
};
#[cfg(test)]
pub(crate) use alerts::{AlertPage, NewAlert};
mod attachment_sweep;
pub use attachment_sweep::AttachmentSweep;
pub(crate) use attachment_sweep::{attachment_admission, refresh_attachment_admission};
mod conversation_reset;
mod conversations;
mod delivery_intents;
mod documents;
mod project_archive;
pub(crate) use delivery_intents::holder_stopped_on_a_blocker;
#[cfg(test)]
pub(crate) use delivery_intents::notices::ScreenedRelease;
pub(crate) use delivery_intents::notices::{DeliveryNoticeObservation, ReleaseFacts};
pub(crate) use delivery_intents::DeliveryClaim;
pub use delivery_intents::{DeliveryIntent, DeliveryNotice};
pub(crate) use waiting_on::ReleaseStanding;
mod entities;
mod icons;
pub(crate) use entities::RunNotice;
pub(crate) use icons::IconDescriptor;
mod legacy;
mod maintenance;
mod timing;
mod wal_checkpoint;
pub use maintenance::{StorageMaintenanceHandle, StorageMaintenanceProgress};
#[cfg(test)]
pub(crate) use wal_checkpoint::on_next_wal_sync_for_test;
mod migrations;
pub mod mutations;
mod writer;
pub use mutations::{
    MutationAdmission, MutationOutboxEntry, MutationOwner, MutationOwnerSequence, MutationRecord,
    MutationRecovery, MutationResource, ProjectDeletion, ProjectDeletionCheckout,
    ProjectDeletionPlan,
};
pub use writer::StoreWriter;
mod attachment_reads;
mod notice_wakes;
mod operations;
mod read_agents;
mod read_pool;
pub(crate) use read_pool::ReadClass;
pub use read_pool::{ReadConnection, ReadPool, ReadTransaction};
pub mod push_keys;
mod retention;
mod reviews;
pub use retention::{
    ConversationRetentionReport, RetentionBatch, RetentionBoundary, RetentionPolicy,
};
pub use reviews::verdict_delivery::{
    ReviewVerdictBatchAnchor, ReviewVerdictBatchComment, ReviewVerdictDelivery,
    ReviewVerdictDeliveryState, ReviewVerdictDeliverySummary, ReviewVerdictRetryContext,
};
pub(crate) use reviews::{RevisionDispatch, RevisionFailureNotice};
mod schema;
pub mod secrets;
mod source_sync;
mod subtask_events;
pub mod sync;
pub(crate) mod task_filing;
mod task_observation;
pub(crate) mod task_receipts;
mod task_rename;
pub(crate) mod task_secret_receipts;
pub use task_secret_receipts::{TaskSecretAcceptance, TaskSecretMethod, TaskSecretRequest};
pub(crate) mod task_custody;
mod task_stalls;
pub(crate) use task_stalls::{TaskStallChange, TaskStallFact};
mod task_summaries;
mod tracker;
mod tracker_asks;
pub mod webhook_hooks;
pub mod webhook_inbox;
pub mod webhook_outcome_rejections;
pub(crate) use task_observation::{
    TaskEditFootprint, ToldAs, TrackerNoticeAnchor, TrackerTaskObservation, TrackerTaskPublication,
    WatchedCommentCache,
};
pub(crate) use task_summaries::V2TaskPosition;
pub use task_summaries::{
    SubtaskDigest, TaskCounts, TaskFilterChoice, TaskQueryFilter, TaskQueryOrder,
    TaskQueryPosition, TaskSummaryCandidate, MAX_SUMMARY_CANDIDATES,
};
mod waiting_on;
pub(crate) use waiting_on::parse_edges;
pub use waiting_on::{
    ApprovalState, ConditionalEdge, DependencyCondition, DependencyDigest, DependencySummary,
    DependentsPage, WaitingOnEdge, WaitingOnPage,
};
mod terminal_attention;
mod user_messages;
mod user_session;
mod workspace_lifecycle;
pub use workspace_lifecycle::IdleDigestsSent;
pub(crate) use workspace_lifecycle::TaskStallReports;

#[cfg(test)]
pub use conversations::items_decoded;
pub(crate) use conversations::DismissalRange;
pub use conversations::RESIDENT_CONVERSATION_TAIL;
use conversations::{read_thread_page, stored_conversation_summary, stored_message_summary};
use entities::{migrate_agents_to_v6, write_run, write_task};
pub use entities::{
    PersistedArchivedWorktree, PersistedPlan, PersistedRun, PersistedTask, WorktreeFinishAction,
    WorktreeFinishStatus,
};
use legacy::{
    copy_tree, dir_contains_a_file, is_json_record, load_legacy_owner_context,
    remove_dir_if_present, remove_file_if_present, STAGE_PLAN_DIR,
};
use operations::ensure_operation_receipt_columns;
use schema::{
    HOISTED_ITEM_COLUMNS, SCHEMA, THREAD_ACTIVITY_COUNT_SQL, THREAD_ACTIVITY_RANGE_SQL,
    THREAD_CONVERSATION_FLOOR_SQL, THREAD_CURSOR_SQL, THREAD_FIRST_ATTENTION_AFTER_SQL,
    THREAD_FORWARD_PAGE_SQL, THREAD_ITEM_COUNT_SQL, THREAD_LAST_ATTENTION_SQL,
    THREAD_LAST_MESSAGE_SQL, THREAD_LAST_OWN_MESSAGE_SQL, THREAD_LAST_SENT_MESSAGE_SQL,
    THREAD_LAST_SEQUENCE_SQL, THREAD_MESSAGE_PAGE_SQL, THREAD_PAGE_SQL,
    THREAD_PRUNED_SENT_MESSAGE_SQL, THREAD_TOOL_CALL_COUNT_SQL,
};
pub(crate) use tracker::CommentReaders;
pub use tracker::{TaskFilter, TaskSeek, TaskStretch};

/// Things that can go wrong reading or writing the store.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error(transparent)]
    Alert(#[from] alerts::AlertRefusal),
    #[error("webhook post refused: {0}")]
    WebhookPostRefused(webhook_inbox::WebhookFailureCode),
    #[error("legacy delivery target changed before submission")]
    LegacyDeliveryTargetChanged,
    #[error("sync journal: {0}")]
    SyncInvalid(String),
    #[error("invalid task summary data: {0}")]
    TaskSummaryInvalid(String),
    #[error("Task history cursor is no longer current; read its newest page again")]
    TaskTimelineCursorInvalid,
    #[error("task stall read pool is busy")]
    TaskStallReadBusy,
    #[error("task custody changed since observation")]
    CustodyChanged,
    #[error("invalid retention policy: {0}")]
    RetentionInvalid(String),
    #[error("mutation journal: {0}")]
    MutationInvalid(String),
    /// Retryable refusal: another principal's unmaterialized reservation
    /// grants neither identity access nor a dependency edge.
    #[error("not_yet_available: resource reserved until its creator publishes")]
    MutationNotYetAvailable,
    #[error("busy: mutation command quota exceeded")]
    MutationBusy,
    #[error("secret_invalid")]
    TaskSecretInvalid,
    #[error("secret_unavailable")]
    TaskSecretUnavailable,
    #[error("unauthorized")]
    TaskSecretUnauthorized,
    #[error("stale_secret_refs")]
    StaleTaskSecretRefs,
    #[error("{0}")]
    TaskEditRejected(String),
    #[error("{0}")]
    TaskTerminal(String),
    #[error("conflict: task {task_id} changed; reload it and retry")]
    TaskRowChanged { task_id: String },
    #[error("invalid waiting-on dependency: {0}")]
    WaitingOnInvalid(String),
    #[error("conflict: unresolved waiting-on dependencies")]
    WaitingOnConflict,
    /// A new unfinished wait on active work: the holder's way forward is
    /// to put its task back in Ready first (#1571). Keeps the conflict
    /// prefix clients classify on.
    #[error(
        "conflict: unresolved waiting-on dependencies: a task In progress or In review cannot \
         start waiting on unfinished work. Call move_task with status \"ready\", then call \
         link_task again"
    )]
    WaitingOnActiveTask,
    /// The same refusal for a task created active with an unfinished wait:
    /// it is created Ready instead (#1571).
    #[error(
        "conflict: unresolved waiting-on dependencies: a task cannot be created In progress or \
         In review while it waits on unfinished work. Call create_task again with status \
         \"ready\""
    )]
    WaitingOnActiveCreation,
    #[error("webhook inbox: {0}")]
    WebhookInbox(#[from] webhook_inbox::WebhookInboxError),
    #[error("webhook hooks: {0}")]
    WebhookHooks(#[from] webhook_hooks::WebhookHookError),
    #[error("store io error: {0}")]
    Io(#[from] std::io::Error),
    /// A record file exists but cannot be parsed. Boot fails fast on this — a
    /// silently dropped record would orphan its worktree and lose the user's
    /// work without a trace.
    #[error("store database error: {0}")]
    Db(#[from] rusqlite::Error),
    /// The store directory or its database file could not be opened at all.
    /// Distinct from a bare io/rusqlite error because this is the failure the
    /// daemon dies on, and under a KeepAlive supervisor it dies on it over and
    /// over — so the message has to name the file the user must go look at
    /// rather than leaving them a cause with no location.
    #[error("cannot open the store at {path}: {cause}")]
    Unopenable { path: PathBuf, cause: String },
    /// The database was written by a newer bridge. Opening it read-write would
    /// corrupt state that build does not understand, so boot refuses.
    #[error("store schema version {found} is newer than this bridge supports ({supported}) — update build-bridge")]
    SchemaTooNew { found: i64, supported: i64 },
    #[error("store schema {found} requires successfully loaded authoritative config before upgrading to 27; restore the config and start the bridge first")]
    SecretMigrationConfigRequired { found: i64 },
    /// The JSON records this store imported have been written to since. An
    /// older bridge was run against this directory, and the two halves of the
    /// user's work now live in different places.
    #[error("{path} was written after this store was imported into build.db ({count} record(s) changed) — an older build-bridge has been run against this directory. Work now lives in two places: sort them out before starting, or move the JSON tree aside if the database is the copy you want")]
    RolledBack { path: PathBuf, count: usize },
    #[error("corrupt store record {path}: {source}")]
    Corrupt {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    /// A record file exists but is empty — the signature of a power loss
    /// between a rename becoming durable and the data blocks reaching disk.
    /// Named and actionable (the record held no recoverable data) rather than
    /// a bare JSON-parse error.
    #[error(
        "empty store record {path}: an interrupted write left no data — delete it to boot \
         (its worktree, if any, is untouched on disk)"
    )]
    Empty { path: PathBuf },
    /// An agent-supplied doc path tried to escape its containment dir (the
    /// worktree on ingest, the docs dir on reads). Fail fast: never read or
    /// write through such a path.
    #[error("plan doc path escapes its containment dir: {path}")]
    PathEscape { path: String },
    /// `ingest_plan_docs` found no docs at all. The caller only ingests when a
    /// `done` report claimed docs exist, so an empty ingest means the agent
    /// misreported (or the worktree vanished) — the plan must not advance with
    /// unpersisted docs.
    #[error(
        "no plan docs to ingest for {plan_id}: neither {plan_path} nor .build/plan/ \
         exists under {worktree_path}"
    )]
    NothingToIngest {
        plan_id: String,
        plan_path: String,
        worktree_path: PathBuf,
    },
    /// `materialize_plan_docs` found no canonical docs to copy. Dispatching a
    /// planned run (or a revision session) without its docs would silently
    /// build from nothing — an error, never a no-op.
    #[error("plan {plan_id} has no docs in the store: nothing to materialize")]
    NoStoredDocs { plan_id: String },
    #[error("operation {operation_id} was already used with a different request or target")]
    OperationConflict { operation_id: String },
    #[error("task filing caller is no longer authorized")]
    TaskFilingUnauthorized,
    #[error("task filing receipt store changed")]
    TaskFilingStoreChanged,
    #[error("stale_version: review {task_id} expected version {expected}, found {found}")]
    ReviewVersionConflict {
        task_id: String,
        expected: u64,
        found: u64,
    },
    #[error("unknown review for task_id: {task_id}")]
    ReviewNotFound { task_id: String },
    #[error("unknown task_id: {task_id}")]
    ReviewTaskNotFound { task_id: String },
    #[error("review {task_id} is already completed")]
    ReviewCompleted { task_id: String },
    #[error("review snapshot {snapshot_id} already exists")]
    ReviewSnapshotExists { snapshot_id: String },
    #[error(
        "review completion needs a brief action description (1 to {} UTF-8 bytes)",
        crate::reviews::records::MAX_REVIEW_DESCRIPTION_BYTES
    )]
    ReviewDescriptionInvalid,
    #[error("release review pins: {0}")]
    ReviewPinCleanup(String),
    #[error("{0}")]
    ReviewAction(String),
    #[error("workspace {workspace_id} already belongs to active PR {task_id}")]
    ReviewWorkspaceBusy {
        workspace_id: String,
        task_id: String,
        request_id: Option<String>,
    },
    #[error("review request {request_id} was already used with different arguments")]
    ReviewRequestConflict { request_id: String },
    #[error("review operation {request_id} expected version {expected}, found {found}")]
    ReviewOperationVersionConflict {
        request_id: String,
        expected: u64,
        found: u64,
    },
    #[error("invalid pull request: {0}")]
    ReviewPullRequestInvalid(String),
    #[error("review work task {task_id} is unavailable ({reason})")]
    ReviewForTaskInvalid {
        task_id: String,
        reason: &'static str,
    },
}

/// The schema this build writes. A stored value ahead of this one means the
/// database was written by a newer bridge; opening it read-write would corrupt
/// what that build knows, so the daemon refuses rather than guessing.
///
/// 9 added retained inbox timestamps for finished workspaces. The table is
/// empty on upgrade; older finished conversations were already deleted.
///
/// 10 is the task rename (#190): tables, columns, ids and record keys take the
/// new word, after a copy of the whole database (`store/task_rename.rs`).
///
/// 11 adds `push_keys`, the notification keys push content is sealed to
/// (#200). A new table only: a v10 store gains it empty, and nothing it held
/// is touched.
///
/// 12 adds task review metadata and append-only snapshot rows (#328).
/// 13 adds persisted per-source review Git actions (#330).
/// 14 persists workspace removal locks (#398).
/// 15 adds PR bindings, operation journals, workspace claims and sync observations.
/// 16 adds task dependencies, readiness reconciliation and transition receipts.
/// 17 adds explicit assignment delivery intents and coordinator notice receipts.
/// 18 adds the durable mutation journal, reservations and confirmation outbox.
/// 19 adds durable conversation retention boundaries.
/// 20 adds transactional task summary projections.
/// 21 adds durable review verdict and revision delivery journals.
/// 22 adds the separate scoped sync journal and retained stream floors.
/// 24 adds device-local secret metadata, attachment bindings and clock high-water.
/// 27 adds environment secret grants and config-owned membership projections.
/// 28 adds the receipt for secret-bearing tracker mutations.
/// 30 adds secret edit metadata, receipts and audit.
/// 31 accounts for immutable physical vault versions and their cleanup.
pub const SCHEMA_VERSION: i64 = 31;
/// Published by the first vault edit, after syncing the format floor.
pub(crate) const SECRET_VAULT_EDIT_SCHEMA_VERSION: i64 = 32;

/// The database file, inside the store directory beside the docs it does not
/// hold.
pub(crate) const DB_FILE: &str = "build.db";

/// The bridge's record store: one SQLite database for entity state and
/// conversations, plus the directories holding the things that have to be
/// files — canonical plan docs an agent reads and writes in a worktree, and
/// conversation attachments handed to agents by path.
///
/// Cloneable on purpose: the lock-free half of a mutation carries its own
/// handle rather than borrowing the daemon's. Clones share one connection
/// behind a mutex for writes and legacy callers. Independent read requests
/// borrow a read-only connection from the bounded WAL pool.
#[derive(Clone)]
pub struct Store {
    dir: Arc<PathBuf>,
    writer: StoreWriter,
    journal_incarnation: Arc<str>,
    read_pool: ReadPool,
    attention_map_epoch: Arc<std::sync::atomic::AtomicU64>,
    pub(crate) waiting_on_wakeup: Arc<tokio::sync::Notify>,
    /// Test-only: make the next write fail.
    ///
    /// Several contracts are about what happens when the store REFUSES —
    /// a worktree is not removed until its archive record is durable, most
    /// of all. The JSON store let a test force that by putting a file where
    /// a directory belonged; a database has no such accident to stage, so
    /// the refusal is injected here instead of simulated.
    #[cfg(test)]
    fail_next_write: Arc<std::sync::atomic::AtomicBool>,
    /// Test-only pause at the actual canonical plan-doc directory probe.
    #[cfg(test)]
    plan_docs_probe_gate: Arc<Mutex<Option<crate::test_support::off_lock::OffLockGate>>>,
    #[cfg(test)]
    pub(crate) task_authority_queries: Arc<std::sync::atomic::AtomicUsize>,
    /// Whether this open ran the task rename (#190): the boot that did is
    /// the one whose resumed agents remember tools that no longer exist.
    renamed_tasks: bool,
}

/// What the caller knows about the config that owns secret membership.
#[derive(Clone, Copy)]
enum ConfigAuthority<'a> {
    Loaded(&'a serde_json::Value),
    /// The caller looked, and there is no config file.
    Absent,
    /// The caller has no config and doesn't know whether there is one.
    NotOffered,
}

impl Store {
    /// Open (creating if absent) the store under `dir`.
    ///
    /// Fails rather than degrading: a store that cannot be opened is a daemon
    /// that would silently orphan every worktree it cannot see.
    pub fn new(dir: impl Into<PathBuf>) -> Result<Self, StoreError> {
        Self::open(dir.into(), false, ConfigAuthority::NotOffered)
    }

    /// Cold restore boundary. All handles to the previous database must be
    /// closed before restoring its files. Use this for in-place restores,
    /// which cannot be distinguished from an intact restart by file identity.
    pub fn new_after_restore(dir: impl Into<PathBuf>) -> Result<Self, StoreError> {
        Self::open(dir.into(), true, ConfigAuthority::NotOffered)
    }

    /// Open with authoritative configuration successfully loaded by the caller.
    /// Required to upgrade an existing pre-27 store; defaults are not authority.
    pub fn new_with_secret_config(
        dir: impl Into<PathBuf>,
        config: &serde_json::Value,
    ) -> Result<Self, StoreError> {
        Self::open(dir.into(), false, ConfigAuthority::Loaded(config))
    }

    /// Open for a caller that looked for the config file and found none, as on
    /// a bridge that was paired but never given a project. A pre-27 store
    /// upgrades only when it holds no secret state for that config to place.
    pub fn new_with_absent_config(dir: impl Into<PathBuf>) -> Result<Self, StoreError> {
        Self::open(dir.into(), false, ConfigAuthority::Absent)
    }

    fn validate_schema_authority(
        stored: Option<i64>,
        existing_database: bool,
        secret_config: Option<&serde_json::Value>,
    ) -> Result<(), StoreError> {
        if let Some(found) = stored {
            if found > SECRET_VAULT_EDIT_SCHEMA_VERSION {
                return Err(StoreError::SchemaTooNew {
                    found,
                    supported: SECRET_VAULT_EDIT_SCHEMA_VERSION,
                });
            }
        }
        if existing_database && stored.unwrap_or(0) < 27 && secret_config.is_none() {
            return Err(StoreError::SecretMigrationConfigRequired {
                found: stored.unwrap_or(0),
            });
        }
        Ok(())
    }

    fn open(
        dir: PathBuf,
        restored: bool,
        authority: ConfigAuthority<'_>,
    ) -> Result<Self, StoreError> {
        let empty_config = serde_json::json!({});
        let mut secret_config = match authority {
            ConfigAuthority::Loaded(config) => Some(config),
            ConfigAuthority::Absent | ConfigAuthority::NotOffered => None,
        };
        crate::private_dir::create_all(&dir).map_err(|cause| StoreError::Unopenable {
            path: dir.clone(),
            cause: cause.to_string(),
        })?;
        let database_path = dir.join(DB_FILE);
        let existing_database = database_path.exists();
        // Probe through a read-only handle: refusal must not run a writable
        // connection's close-time WAL checkpoint against the old store.
        let stored = if existing_database {
            let probe = Connection::open_with_flags(
                &database_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|cause| StoreError::Unopenable {
                path: database_path.clone(),
                cause: cause.to_string(),
            })?;
            let stored: Option<i64> = probe
                .query_row(
                    "SELECT CAST(value AS INTEGER) FROM meta WHERE key='schema_version'",
                    [],
                    |row| row.get(0),
                )
                .optional()
                .unwrap_or(None);
            // Without secret state there is no grant an empty config could
            // drop. A store whose version or tables can't be read is refused.
            if matches!(authority, ConfigAuthority::Absent)
                && stored.is_some_and(|found| found < 27)
                && secrets::holds_no_secret_state(&probe).unwrap_or(false)
            {
                secret_config = Some(&empty_config);
            }
            Self::validate_schema_authority(stored, true, secret_config)?;
            stored
        } else {
            // A genuinely fresh database may use an empty initial authority.
            secret_config = secret_config.or(Some(&empty_config));
            None
        };
        let mut conn =
            Connection::open(&database_path).map_err(|cause| StoreError::Unopenable {
                path: database_path.clone(),
                cause: cause.to_string(),
            })?;
        // SQLite places the WAL next to the resolved database, including
        // when build.db itself is a symlink. Capture it before sharing the writer.
        let checkpoint_database = match conn.path() {
            Some(path) => PathBuf::from(path),
            None => database_path.canonicalize()?,
        };
        // Keep the hot canonical, task and device publication programs resident.
        conn.set_prepared_statement_cache_capacity(128);
        // Refuse partial sync state before any migration, repair, pragma or
        // metadata update can modify the database we were asked to inspect.
        sync::validate_startup(&conn)?;
        // Schema 26 already has all non-secret structures. Run the complete
        // 27 transaction before any startup DDL or persistent pragma so a
        // failed upgrade leaves even the database file bytes unchanged.
        let secrets_initialized = match stored {
            Some(26) => {
                secrets::initialize_store(&conn, secret_config)?;
                true
            }
            Some(version @ 27..=30) => {
                secrets::upgrade_edit_schema(&conn, version, secret_config)?;
                true
            }
            _ => false,
        };
        // WAL is what makes an append cheap: the reader keeps reading while the
        // writer commits, and a commit appends to the log instead of rewriting
        // the page it touched. `synchronous = NORMAL` under WAL fsyncs at
        // checkpoint rather than per commit — durable against process death,
        // which is the failure the old tmp+rename+fsync was guarding, and it
        // gives up only the very last commits to a power cut.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        // A contended write waits instead of failing outright. Clones of this
        // Store share one connection, but the daemon is not the only process
        // that may ever open the file (a backup, a shell).
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        // The task rename BEFORE the schema batch, which would otherwise make
        // the renamed tables empty beside the full ones they replace.
        let renamed_tasks = stored.is_some_and(|found| found < task_rename::TASK_RENAME_VERSION);
        if renamed_tasks {
            let report = task_rename::migrate_to_task_names(&mut conn, &dir)?;
            eprintln!("store: schema {SCHEMA_VERSION} migration: {report:?}");
        }
        // The columns BEFORE the schema batch: `SCHEMA` indexes them, and an
        // older table has no such column for an index to name. A v1 database
        // arrives here needing all five, and reaches the current version in
        // one open.
        for (arrived_in, column) in HOISTED_ITEM_COLUMNS {
            if stored.is_some_and(|found| found < arrived_in) {
                Store::add_hoisted_column(&conn, column)?;
            }
        }
        waiting_on::ensure_reconciliation_columns(&conn)?;
        retention::upgrade_pending_delivery_index(&conn)?;
        retention::upgrade_thread_retention_indexes(&conn)?;
        retention::upgrade_agent_conversation_index(&conn)?;
        conn.execute_batch(SCHEMA)?;
        retention::ensure_chat_turn_indexes(&conn)?;
        user_messages::ensure_index(&conn)?;
        schema::ensure_tracker_task_row_version(&mut conn)?;
        conn.execute_batch(task_custody::SCHEMA)?;
        ensure_operation_receipt_columns(&conn)?;
        retention::ensure_upload_retention_columns(&conn)?;
        let journal_incarnation = mutations::initialize(&conn, stored.unwrap_or(0))?;
        // Against the newest HOISTED column's version rather than against the
        // schema's: a bump that adds a table has nothing for the classifier to
        // do, and running it anyway would rewrite every conversation row on
        // this device once for no change at all.
        let newest_hoisted = HOISTED_ITEM_COLUMNS
            .iter()
            .map(|(arrived_in, _)| *arrived_in)
            .max()
            .unwrap_or(SCHEMA_VERSION);
        if stored.is_some_and(|found| found < newest_hoisted) {
            Store::classify_stored_items(&conn)?;
        }
        if stored.unwrap_or(0) < 6 {
            migrate_agents_to_v6(&mut conn)?;
        }
        if !secrets_initialized {
            secrets::initialize_store(&conn, secret_config)?;
        }
        if stored.is_none_or(|found| found < 27) {
            secrets::upgrade_edit_schema(&conn, 27, None)?;
        }
        tracker::initialize_list_key(&conn)?;
        tracker_asks::install(&conn)?;
        task_filing::install(&conn)?;
        alerts::install(&conn)?;
        notice_wakes::install(&conn)?;
        webhook_inbox::install(&conn)?;
        webhook_hooks::install(&conn)?;
        webhook_outcome_rejections::install(&conn)?;
        let summaries_initialized = task_summaries::initialize(&mut conn)?;
        task_custody::install_summary_schema(&conn)?;
        sync::initialize(&mut conn, &dir.join(DB_FILE), restored)?;
        secrets::inventory::projection::initialize(&mut conn)?;
        // Before the vacuum, whose checkpoint then covers this write too.
        task_custody::save_baseline(&conn, !existing_database)?;
        maintenance::configure_incremental_vacuum(&conn)?;
        if summaries_initialized {
            task_summaries::mark_complete(&mut conn)?;
        }
        // The daemon backfills the WAL on its own connection. Keep the
        // startup VACUUM checkpoint above and SQLite's final close behavior.
        conn.pragma_update(None, "wal_autocheckpoint", 0)?;
        let mut writer = StoreWriter::new(conn, checkpoint_database);
        writer.alerts.projects.initialize(&writer.connection())?;
        tracker::migrate_terminal_status(&writer)?;
        tracker_asks::migrate(&writer)?;
        alerts::migrate(&writer)?;
        // Recover ambiguous claims without executing any command at startup.
        writer.recover_mutations()?;
        let read_pool = ReadPool::open(
            &dir.join(DB_FILE),
            writer.connection.clone(),
            writer.secret_read_retries.clone(),
            writer.secret_clock.clone(),
        )?;
        writer.read_pool = Some(read_pool.clone());
        Ok(Store {
            dir: Arc::new(dir),
            read_pool,
            attention_map_epoch: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            #[cfg(test)]
            fail_next_write: writer.fail_next_write.clone(),
            #[cfg(test)]
            plan_docs_probe_gate: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            task_authority_queries: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            writer,
            journal_incarnation: journal_incarnation.into(),
            waiting_on_wakeup: Arc::new(tokio::sync::Notify::new()),
            renamed_tasks,
        })
    }
    /// Cached immutable database identity; safe during bounded app capture.
    pub fn journal_incarnation(&self) -> &str {
        &self.journal_incarnation
    }

    /// New journal work must use this handle outside application/domain guards.
    pub fn writer(&self) -> StoreWriter {
        self.writer.clone()
    }

    pub fn mutation_wakeup(&self) -> Arc<tokio::sync::Notify> {
        self.writer.mutations.wakeup.clone()
    }

    /// Independent read-only connections opened after startup migrations.
    pub fn read_pool(&self) -> ReadPool {
        self.read_pool.clone()
    }

    /// Synchronous store adapters must never wait for the writer or for a
    /// read slot. Asynchronous readers have a separate admission path.
    fn with_read<T>(&self, work: impl FnOnce(&ReadTransaction<'_>) -> T) -> Result<T, StoreError> {
        self.read_pool.acquire_for_sync_read()?.read(work)
    }

    /// Whether opening this store ran the task rename (#190).
    pub fn renamed_tasks_on_open(&self) -> bool {
        self.renamed_tasks
    }
    /// Make every stored task unreadable, the way a damaged record is: what
    /// a test of a tracker read failure needs.
    #[cfg(test)]
    pub(crate) fn damage_tracker_tasks(&self) {
        self.connection()
            .execute("UPDATE tracker_tasks SET record = '{'", [])
            .expect("the damage lands");
    }

    /// The connection, whatever an earlier panic left behind.
    ///
    /// A poisoned mutex says only that some call panicked while it held the
    /// guard — never that the connection is torn. SQLite rolls an uncommitted
    /// transaction back when its handle drops, so the database is already at
    /// its last commit by the time the guard is released, and the next caller
    /// finds exactly the state a clean failure would have left. Treating the
    /// poison as fatal would turn one panic into a permanent one: every later
    /// store call would panic too, and the daemon would sit there up and
    /// connected while it could neither read nor write state.
    #[track_caller]
    fn connection(&self) -> writer::WriterConnection<'_> {
        self.writer.connection()
    }
    /// Fixture access to the actual writer mutex; production readers cannot
    /// obtain this guard.
    #[cfg(any(test, feature = "testing"))]
    pub fn writer_for_test(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.writer.lock_connection()
    }

    /// Only task/graph/delivery writes can make reconciliation work available.
    /// Empty polling transactions must not consume their own wakeup while a
    /// provisioning job is running outside the app lock.
    #[track_caller]
    fn in_waiting_on_transaction<T>(
        &self,
        work: impl FnOnce(&rusqlite::Transaction) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.in_waiting_on_transaction_with_durability(false, work)
    }

    #[track_caller]
    fn in_waiting_on_transaction_with_durability<T>(
        &self,
        full: bool,
        work: impl FnOnce(&rusqlite::Transaction) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let wrapper = |tx: &rusqlite::Transaction<'_>| {
            let before = tx.total_changes();
            let out = work(tx)?;
            let pending = tx.total_changes() != before && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM tracker_dependency_reconcile)
                 OR EXISTS(SELECT 1 FROM tracker_dependency_changes)
                 OR EXISTS(SELECT 1 FROM tracker_delivery_intents WHERE state IN ('queued', 'provisioning'))
                 OR EXISTS(SELECT 1 FROM tracker_delivery_notices WHERE state = 'queued')",
                [],
                |row| row.get::<_, bool>(0),
            )?;
            Ok((out, pending))
        };
        let (out, pending) = if full {
            self.writer.durable_transaction(wrapper)
        } else {
            self.in_transaction(wrapper)
        }?;
        // Notify after commit; failed writes never publish process-local work.
        if pending {
            self.waiting_on_wakeup.notify_one();
        }
        Ok(out)
    }

    /// Run `work` inside one transaction. Every save is all-or-nothing: a
    /// record and the conversation rows that belong to it land together or not
    /// at all, which is the guarantee the old tmp-file-and-rename bought one
    /// file at a time.
    #[track_caller]
    fn in_transaction<T>(
        &self,
        work: impl FnOnce(&rusqlite::Transaction) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.writer.transaction(work)
    }
}

/// Pin order is shared across task and agent rows. Keep the fractional part
/// fixed-width so clients can compare even same-millisecond pins as strings.
pub(crate) fn inbox_pin_time() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Iso8601::DEFAULT)
        .expect("UTC pin time formats as RFC 3339")
}

/// The current time as an RFC 3339 UTC string (the store's timestamp format).
pub fn now_rfc3339() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .expect("UTC now formats as RFC 3339")
}

#[cfg(test)]
mod tests;

#[cfg(all(test, target_os = "linux"))]
mod test_memory_status;

pub(crate) use conversations::SessionMessageTime;
