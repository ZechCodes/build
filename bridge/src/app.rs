//! The application layer: an orchestrator-backed RPC carried over the E2EE relay.
//!
//! This is what the browser actually talks to. A decrypted request frame carries
//! `{ "method": "task.dispatch", "id": "...", "params": {...} }`; the handler runs
//! the corresponding [`Orchestrator`] operation and returns
//! `{ "id": "...", "ok": true, "result": {...} }` (or `ok: false` + `error`).
//!
//! For local QA without a real LLM, a deterministic *scripted agent* stands in for
//! the harness: on dispatch/approval it writes the plan/code files an agent would
//! and reports `done`, so the whole lifecycle (plan → build → review → merge) runs
//! end to end. In production the harness is a real CLI in a PTY reporting `done`
//! over MCP; the orchestrator code path is identical.

mod alerts;
pub(crate) mod asset_reads;
mod board;
mod board_index;
mod captures;
mod checkout_counts;
mod config;
mod creation;
mod device_lifecycle;
#[cfg(test)]
mod device_lifecycle_tests;
mod device_metrics;
mod device_signals;
mod environments;
mod facts;
mod fs;
mod git;
mod github;
mod harness_inventory;
mod icons;
mod mcp;
mod memory_log;
mod model_catalog;
mod mutations;
mod observation_reads;
mod project_details;
mod project_library;
mod projects;
mod push_keys;
pub(crate) mod read_context;
mod read_view;
mod rift_install;
mod rpc;
mod rtc;
mod runs;
mod runtime;
pub(crate) mod scopes;
mod transcription;
pub use scopes::gate::AppMutex;
pub(crate) type AppGuard<'a> = crate::timing::AppGuard<'a, AppState>;
mod secret_edit;
mod secret_publication;
mod secret_reads;
mod spaces;
pub use secret_reads::SecretInventoryReader;
#[cfg(unix)]
mod secret_release;
mod secret_storage;
mod secret_wire;
mod session_control;
mod session_leaves;
mod session_pushes;
mod session_summaries;
mod snapshot_projection;
mod streams;
mod tasks;
#[cfg(any(test, feature = "testing"))]
mod testing;
mod tracker;
mod transactions;
mod updates;
mod watchers;
mod webhook_delivery;
mod webhooks;
pub(crate) mod workspaces;
mod worktrees;

#[cfg(test)]
pub(in crate::app) use self::board::cache::DiffCacheEntry;
#[cfg(test)]
pub(in crate::app) use self::board::cache::DiffCacheKey;
pub(in crate::app) use self::board::cache::{
    DiffComputeObserver, ExternalWorktreeRows, WORKSPACE_SUMMARY_TTL,
};
pub(in crate::app) use self::board::views::EntitylessRow;
pub(in crate::app) use self::board_index::{BoardIndex, CacheEffect, RefreshClaim};
#[cfg(test)]
pub(in crate::app) use self::fs::FS_READ_MAX_BYTES;
pub(in crate::app) use self::git::deferred::{DeferredGit, GitCallScope, ScopedGitCall};
pub(in crate::app) use self::git::diff_file_rows;
pub(in crate::app) use self::mcp::AddressedSession;
#[cfg(test)]
pub(in crate::app) use self::mcp::MCP_CONTROL_METHOD;
#[cfg(test)]
pub(in crate::app) use self::mcp::{
    authenticated_mcp_owner, bind_done_listener, serve_done_listener,
};
#[cfg(test)]
pub(in crate::app) use self::rpc::dispatch_frame_for_test as dispatch_frame;
/// What a `ping` answers, so the carrier's fast path answers it identically.
pub(crate) use self::rpc::pong;
pub(in crate::app) use self::rpc::{
    entity_ids_of, err, optional_nonempty_string, require_array, require_str, require_value,
};
pub(in crate::app) use self::rtc::{rtc_close, rtc_ice, rtc_offer, PeersSlot};
#[cfg(test)]
pub(in crate::app) use self::runs::reporting::run_outcome_mirrors_to_task;
pub(in crate::app) use self::runs::reporting::{
    abandoned_branch_summary, append_plan_stage_announcements, close_abandoned_run_conversations,
    open_session_id, record_current_stage_started, record_idle_in_thread, record_report_in_thread,
    HarnessExit,
};
#[cfg(test)]
pub(in crate::app) use self::runs::review::{merge_cleanup_from, MergeCleanup};
pub(in crate::app) use self::runs::views::{
    diff_file_edited_at, diff_json, run_state_str, worktree_diff_json,
};
#[cfg(test)]
pub(in crate::app) use self::runtime::agents::endpoints::agent_is_working;
pub(in crate::app) use self::runtime::agents::endpoints::{
    activity_event_kind, agent_attach, agent_interrupt, agent_start, asked_level, has_agent_choice,
    model_choice_from, named_agent_id, AgentSpawnRequest, DigestCaptures, DigestScope,
    RenderedDigests,
};
pub(in crate::app) use self::runtime::agents::records::{
    record_activity, PumpWake, SelfReport, NO_ANSWER_SESSION_ENDED,
};
pub(in crate::app) use self::runtime::deferred::wants_patch;
/// How a deferred reply is held to its verb's declared result type; see
/// [`runtime::deferred::DeferredResultCheck`].
pub(crate) use self::runtime::deferred::DeferredResultCheck;
#[cfg(test)]
pub use self::runtime::deferred::OffLockGate;
#[cfg(test)]
pub(in crate::app) use self::runtime::deferred::OffLockGateHandle;
/// What a verb gives back; see [`runtime::deferred::VerbReply`].
pub(crate) use self::runtime::deferred::VerbReply;
/// The `changes.*` verbs' off-lock half; see [`runtime::deferred::WatchAnswer`].
pub(crate) use self::runtime::deferred::WatchAnswer;
pub(in crate::app) use self::runtime::deferred::{
    DeferredJob, DeferredNext, DeferredRead, DeferredWork, OffLockJob, ProjectListRow, ReadSubject,
};
pub(in crate::app) use self::runtime::delivery::preflight::{chosen_option_id, deliver};
pub(in crate::app) use self::runtime::delivery::runner::{
    BackgroundDrain, DeliveryRunner, AGENT_DELIVERY_METHOD,
};
pub(in crate::app) use self::runtime::delivery::types::{
    DeliveryOutcome, DeliveryPreflight, ImplementationTarget, PendingAgentTurn, PendingTurns,
    TurnText, AGENT_START_DECLINED_SESSION_OVER, NO_TERMINAL_LEFT, SPAWN_NEVER_OPENED,
    TAB_CLOSED_UNDER_A_TURN,
};
pub(in crate::app) use self::runtime::lifecycle::WorktreeLifecycleJob;
pub use self::runtime::lifecycle::{
    BranchDispatched, BranchJoined, DiscardSettlement, ImplementationAdopted, ImplementationCaller,
    ImplementationOpened, ImplementationRefused, PlanSessionOpening, PlanWorkspaceOpened,
    PlanWorkspaceRefused, ProjectAdded, ProjectRemoteSet, RestoredCheckout, RunAdopted,
    RunAdoptionSettled, WorktreeCreated,
};
pub(in crate::app) use self::runtime::off_the_workers::off_the_workers;
#[cfg(test)]
pub(in crate::app) use self::runtime::pumps::capture_conversation_names;
pub(in crate::app) use self::runtime::pumps::spawn_tab_pumps;
#[cfg(test)]
pub(in crate::app) use self::runtime::pumps::{
    end_of_session, spawn_activity_pump, spawn_status_pump,
};
#[cfg(test)]
pub(in crate::app) use self::runtime::recovery::{
    classify_stage_publication, unregistered_restore_for,
};
pub(in crate::app) use self::runtime::recovery::{
    load_stored_tasks, merge_archived_worktree_facts, reconcile_missing_run_worktree,
    record_session_loss_in_thread,
};
pub(in crate::app) use self::runtime::sessions::{
    agent_tab_id, build_agent, default_resume_id_probe, default_session_locator_factory,
    IdleObservation, LifecycleDiagnostic, McpTokenLease, SessionRegistry, SpawnAvailability,
    SpawnClaimToken, Tab, TabKey, TabPumps, TabRole,
};
#[cfg(test)]
pub(in crate::app) use self::runtime::spawning::nudge_live_agent_tab;
#[cfg(test)]
pub(in crate::app) use self::runtime::spawning::{
    agent_open_request, inherit_waiting_clients, reserve_agent_spawn, SpawnClaim, AGENT_SPAWN_WAIT,
};
pub(in crate::app) use self::runtime::spawning::{
    ensure_agent_tab, open_session_lineage, task_session, SettlingHandle, Spawned,
};
pub use self::runtime::storage_maintenance::shut_down_with_storage_maintenance;
pub(in crate::app) use self::runtime::terminals::{
    attach_to_tab, attach_view, no_terminal_here, session_hello, term_ack, term_attach,
    term_create, term_input, term_resize, TabFacts, TermScope,
};
#[cfg(test)]
pub(in crate::app) use self::runtime::terminals::{
    require_shell_kind, shell_harness_spec, terminal_size, MAX_USER_TERMINALS,
};
/// The spec a user's terminal tab spawns, for the harness's identity tests.
#[cfg(test)]
pub(crate) fn shell_harness_spec_for_test(shell: &str) -> crate::pty::HarnessSpec {
    shell_harness_spec(shell)
}
pub(in crate::app) use self::streams::{sha256_hex, stream_start, StreamState};
pub(in crate::app) use self::tasks::documents::{attach_plan_operation_turn, comment_json};
pub(in crate::app) use self::tasks::sessions::PlanDraftingStarted;
pub(in crate::app) use self::tasks::views::{
    dispatchable_next_run_stage, next_unsettled_stage, plan_state_str,
};

#[cfg(test)]
use crate::orchestrator::Orchestrator;
#[cfg(test)]
use crate::templates::Templates;
use captures::RouteRecorded;
pub use captures::RoutedCapture;
pub use config::ConfigError;
use config::DEFAULT_HARNESS;
pub(crate) use config::{announce_isolation_downgrade, expand_tilde};
#[cfg(test)]
use config::{read_config, ConfigPersistStep};
pub(crate) use fs::MOVED_SOURCE;
pub use projects::base_sync::{SourceSyncPolicy, SyncPass};
pub(crate) use projects::PINNED_AGENT_STAYS;
use projects::{
    AgentChoiceArgs, Project, ProjectRegistry, ProjectSourceArgs, WorkspaceAgentAddress,
    WorkspaceDirectoryArgs,
};
pub(crate) use projects::{MOVED_GIT_SOURCE, NOT_GIT_SOURCE};
pub use push_keys::PushKeyRefusal;
pub(crate) use runtime::terminals::{
    MOVED_TERMINAL_SOURCE, SOURCE_SHELLS_LIVE, SOURCE_TERMINAL_BUSY,
};

use std::collections::HashMap;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(test)]
use portable_pty::PtySize;
#[cfg(test)]
use serde_json::json;
#[cfg(test)]
use tokio::sync::broadcast;

#[cfg(test)]
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

use crate::agent_modes::AgentModes;
#[cfg(test)]
use crate::carrier::{FrameHandler, SessionSender};
use crate::changes::{ChangeBus, DEFAULT_COALESCE_WINDOW};
#[cfg(test)]
use crate::encoding::b64decode;
use crate::harness::HarnessContext;
#[cfg(test)]
use crate::harness::{
    harness_for, AgentStatus, SessionOpenRequest, SessionOutput, TerminalOpenOptions,
    TurnChoiceSupport,
};
use crate::isolation::Isolation;
#[cfg(test)]
use crate::lifecycle::BranchDispatchStep;
#[cfg(test)]
use crate::mcp::{BridgeAction, DoneReport, DoneStatus};
use crate::models::{AgentProvider, ModelChoice};
use crate::notify::Notifier;
use crate::orchestrator::{ActivePlan, ActiveRun, Agent, ResumeIdProbe, SessionLocatorFactory};
#[cfg(test)]
use crate::orchestrator::{
    AgentTurn, ImplementableTask, PreparedAgentLaunch, RunSource, SpawnOptions,
};
#[cfg(test)]
use crate::plan::{PlanId, PlanState};
#[cfg(test)]
use crate::pty::HarnessSpec;
use crate::rtc::{NoPeerFactory, SessionPeers};
#[cfg(test)]
#[cfg(test)]
use crate::run::{RunId, RunState, StagePublication};
#[cfg(test)]
use crate::screen::ScreenHandle;
#[cfg(test)]
use crate::screen::TERM_FLUSH_MS;
use crate::store::Store;
#[cfg(test)]
use crate::store::{
    now_rfc3339, PersistedPlan, PersistedRun, WorktreeFinishAction, WorktreeFinishStatus,
};
pub use crate::terminal_environment::{capture_login_path, resolve_term_shell};
#[cfg(test)]
use crate::thread::SessionInstance;
use crate::timing::FrameClock;
#[cfg(test)]
use crate::timing::FrameTimer;
#[cfg(test)]
use crate::transport::{self, Frame};
#[cfg(test)]
use crate::worktree::{git_remote_origin, git_stdout, WorktreeManager};
pub(crate) use crate::{encoding::b64encode, fs_scope::fenced_scope_path};
use facts::FactsHandle;
use watchers::WorktreeWatchers;

mod comment_reads;
mod conversations;
mod qa;
pub(crate) use conversations::mime_hint;
use conversations::{
    append_user_thread_messages, apply_thread_action, locate_conversations, media_mime_hint,
    parse_thread_inputs, parse_viewing_context, thread_cursor, thread_detail, view_thread_detail,
    with_post_receipt, AgentSender, ReadReport,
};
pub use conversations::{ATTACHMENT_MAX_BYTES, LATEST_THREAD_ITEMS};
pub use tracker::sync_scopes::TaskSyncScope;
pub use tracker::{AGENT_ATTACHMENT_MAX_BYTES, ATTACHMENT_READ_CHUNK_BYTES};

/// Shared application state behind the relay handler.
pub struct AppState {
    /// Registered projects and the entity bindings that route work to them.
    projects: ProjectRegistry,
    device_name: String,
    /// Prevent new mutations while project cleanup runs with the mutex released.
    project_deletion_in_progress: bool,
    project_deletion_fences: Vec<crate::store::ProjectDeletionPlan>,
    project_deletion_cache: Vec<crate::store::ProjectDeletion>,
    project_deletion_operations:
        std::collections::HashMap<String, Arc<std::sync::Mutex<&'static str>>>,
    project_deletion_provisional:
        std::collections::HashMap<String, crate::store::ProjectDeletionPlan>,
    project_deletion_retirements: std::collections::HashMap<String, Vec<crate::reaper::Retirement>>,
    deletion_config_write: bool,
    /// Task ownership from the Store at attach, kept current by every
    /// committed task observation. It answers admission only while the read
    /// overlay is cold; the overlay starts from it and is the only source once
    /// it exists. Never consult SQLite from a guard.
    task_admission_seed: arc_swap::ArcSwap<imbl::HashMap<String, String>>,
    read_context: read_context::ReadContextSlot,
    committed_entities: transactions::CommittedEntities,
    read_view: read_view::ReadViewSlot,
    snapshot_observations: snapshot_projection::SnapshotObservations,
    device_lifecycle_holds: usize,
    installing_maintenance: bool,
    maintenance_notice: std::cell::Cell<Option<(u64, crate::changes::BoardLists)>>,
    device_lifecycle_dirty: device_lifecycle::DirtyFlag,
    device_lifecycle_revision: std::cell::Cell<u64>,
    deletion_reconciliation_failed: std::cell::Cell<bool>,
    secret_membership_dirty: std::cell::Cell<bool>,
    secret_membership_revision: secret_storage::MembershipRevision,
    source_directory_claims: projects::SourceDirectoryClaims,
    /// Revisions fenced review checks hold against new writer reservations.
    writer_revisions: workspaces::writer_revisions::WriterRevisions,
    active_deferred_filesystem_jobs: workspaces::filesystem_claims::FilesystemClaims,
    /// Only jobs that can publish project/workspace registry changes fence sync.
    // Jobs settled explicitly use the manual count. Owned jobs keep a lease.
    active_device_registry_jobs: usize,
    leased_device_registry_jobs: Arc<()>,
    worktrees_root: std::path::PathBuf,
    /// Durable multi-source workspaces plus adopted legacy Git-root checkouts.
    workspaces: crate::workspace::WorkspaceRegistry,
    /// Where cloned repos land and the directory browser starts; user-configurable.
    projects_dir: std::path::PathBuf,
    /// The harness a new agent is created on when nobody names one. An agent is
    /// locked to its harness for life, so this is asked once on the Account
    /// page and spent at creation — never re-read to move an agent that
    /// already exists.
    default_harness: AgentProvider,
    /// What a project's agent starts on, as this device chose it. Read at every
    /// mint on a project's conversation owner, so moving it moves what the next
    /// project agent opens on and leaves the ones already running alone.
    project_agent: crate::models::ProjectAgentChoice,
    /// What a new agent runs on, by what it is doing and how big the job is
    /// (spec: Agent choices). Empty until the user fills a cell in, and then
    /// what every create path resolves through.
    role_models: crate::models::RoleModels,
    /// Independent launch presentation for each agent family.
    agent_modes: AgentModes,
    /// How a new checkout is isolated from the project it comes from, for
    /// every project that names no isolation of its own. Spent at creation,
    /// like `default_harness`: an existing checkout says what it is itself.
    isolation: Isolation,
    /// Where to persist the projects + settings, if persistence is enabled.
    config_path: Option<std::path::PathBuf>,
    config_loaded_from_disk: bool,
    secret_membership_publication:
        std::cell::RefCell<secret_publication::SecretMembershipPublication>,
    retention: crate::retention::RetentionConfig,
    #[cfg(test)]
    config_persist_failure: Option<ConfigPersistStep>,
    #[cfg(test)]
    environment_secret_revocation_error: Option<String>,
    #[cfg(test)]
    project_deletion_failure: Option<&'static str>,
    #[cfg(test)]
    config_persist_gate: Option<OffLockGate>,
    agent: Agent,
    harness: String,
    /// Project-scoped plans, keyed by `plan_id`.
    plans: HashMap<String, ActivePlan>,
    /// Worktree-scoped runs, keyed by `run_id`.
    runs: HashMap<String, ActiveRun>,
    /// Running inbox sessions by conversation owner and project. Replayed from
    /// indexed messages after recovery; updated once per appended live message.
    session_summaries: HashMap<String, crate::session_summary::SessionSummary>,
    session_seen: HashMap<(String, String), u64>,
    /// The user's own session, device-wide. Updated by the verbs that are the
    /// user acting (`rpc::USER_ACTIVITY_VERBS`), persisted on every change, and
    /// replayed with the stored actions at boot.
    user_session: session_summaries::Presence,
    /// Durable plan/run records under the bridge state dir, if persistence is
    /// enabled.
    store: Option<Store>,
    comment_reads: comment_reads::CommentReads,
    pub(crate) connection_setup: Option<crate::http::setup::Setup>,
    secret_service: Option<crate::secrets::SecretService>,
    secret_edit: Option<Arc<crate::secrets::EditAdmission>>,
    secret_management: crate::api::v1::secrets::ManagementRollout,
    webhook_settings: Option<Arc<dyn crate::webhook_controls::WebhookSettings>>,
    webhook_retirement: Option<webhooks::HookRetirement>,
    webhooks: crate::api::v1::webhooks::WebhookRollout,
    secret_upload_opener: Option<Arc<dyn crate::secrets::upload::UploadOpener>>,
    task_secret_upload_opener:
        Option<Arc<dyn crate::secrets::upload::UploadOpener<crate::secrets::TaskStageContext>>>,
    // Source admission keeps the vault fence even when secret startup degrades.
    secret_state_root: Option<std::path::PathBuf>,
    /// What the user said, before anything decided where it goes, keyed by
    /// capture id. Durable from the moment it is taken — the router runs after
    /// the write, never instead of it.
    captures: HashMap<String, crate::capture::Capture>,
    /// The routing decisions in flight, keyed by the capture each one is about.
    /// Single-flight per capture: one router at a time decides where one thing
    /// the user said goes, however many times something asks for it to.
    router_sessions: HashMap<String, crate::router::RouterSession>,
    /// Update checks and installs live outside the app mutex and survive app
    /// requests finishing. Each greeted session gets one status watch task.
    updates: Option<Arc<crate::update::UpdateService>>,
    /// The device's one Rift install, outside the app mutex like `updates`.
    rift_install: Option<Arc<crate::rift_install::RiftInstallService>>,
    /// Recordings being turned into text, outside the app mutex too.
    transcription: Option<Arc<crate::transcription::TranscriptionService>>,
    /// What the installed agent CLIs said, for the `models.changed` push.
    cli_readings: Arc<crate::harness::installed::Readings>,
    /// The harness inventory service, for the `harnesses.changed` push.
    harness_inventory: Arc<crate::harness::inventory::Inventory>,
    /// The approving issuer, device and account for the private space key.
    space_owner: Option<Arc<spaces::SpaceOwner>>,
    /// Each greeted session's watches on the three services above. A leaf
    /// lock of its own, shared with the session-control lane (#1549).
    session_pushes: Arc<session_pushes::SessionPushes>,
    /// Build's own state directory, fixed at construction. Router scratch is
    /// cut here, beside the store; attaching a store validates its parent and
    /// never changes this root.
    state_root: std::path::PathBuf,
    /// The canonical executable fact supplied by [`HarnessContext`]. Every
    /// project orchestrator receives this same path for MCP scaffolding.
    bridge_exe: std::path::PathBuf,
    /// The provider/model routing runs on when the config file names one.
    /// `None` is the account default at low effort.
    router_choice: Option<ModelChoice>,
    /// Board-owned attention, clocks, caches, refresh claims, and archive mirror.
    board: BoardIndex,
    /// Bound the Git walks maintenance can run across the board's checkouts.
    board_git_slots: board::BoardGitSlots,
    /// Test seam: see [`DiffComputeObserver`]. `None` in production.
    diff_compute_observer: Option<DiffComputeObserver>,
    /// Whether a [`sweep_vanished_runs`](AppState::sweep_vanished_runs) is
    /// deciding right now. Single-flight, for the same reason a diff refresh
    /// is: the board polls faster than a fetch per stage returns.
    vanished_run_sweep_in_flight: bool,
    restored_recovery: runtime::restored_recovery::RestoredRecovery,
    /// Test seam: see [`OffLockGate`]. `None` in production.
    #[cfg(test)]
    off_lock_gate: Option<OffLockGate>,
    #[cfg(test)]
    reclaim_probe_gate: Option<OffLockGate>,
    #[cfg(test)]
    deletion_cleanup_gate: Option<OffLockGate>,
    #[cfg(test)]
    deletion_reconciliation_gate: Option<OffLockGate>,
    /// Test-only pause after workspace OID preparation, before materialization.
    #[cfg(test)]
    off_lock_workspace_prepared_gate: Option<OffLockGate>,
    /// Test-only pause after review publication, before its observation query.
    #[cfg(test)]
    off_lock_review_open_observation_gate: Option<OffLockGate>,
    #[cfg(test)]
    off_lock_review_observation_gate: Option<OffLockGate>,
    #[cfg(test)]
    off_lock_review_observation_loaded: Option<OffLockGate>,
    /// Test-only synchronous drains own AppState directly, even when the
    /// test holds it through an Arc. Their source preflights cannot relock it.
    #[cfg(test)]
    inline_deferred: bool,
    /// Test-only stand-in for work a verb, tool or stage returned: a test
    /// that needs a dispatch to hand out a job it controls sets this, and the
    /// next claim point that found no returned work takes it instead (see
    /// [`AppState::returned_or_probe`]). Release builds have no such field.
    #[cfg(test)]
    returned_work_probe: Option<DeferredWork>,
    /// Project-list-only gate, kept separate so a lifecycle test's global git
    /// gate does not also stop the unrelated project.list probe it uses to
    /// prove the mutex is free.
    #[cfg(test)]
    off_lock_project_list_gate: Option<OffLockGate>,
    #[cfg(test)]
    off_lock_environment_probe_gate: Option<OffLockGate>,
    #[cfg(test)]
    off_lock_repository_publication_gate: Option<OffLockGate>,
    /// Pause a terminal create after RPC admission, before its spawn guard.
    #[cfg(test)]
    terminal_create_admission_gate: Option<OffLockGate>,
    #[cfg(test)]
    terminal_create_spawn_gate: Option<OffLockGate>,
    #[cfg(test)]
    terminal_adoption_observer: Option<device_lifecycle::AdoptionObserver>,
    terminal_list_adoptions: std::collections::HashSet<String>,
    /// Human attention owners coalesced only inside one RPC thread.post guard.
    rpc_post_attention_owners: Option<std::collections::BTreeSet<String>>,
    pending_attention_saves: std::collections::VecDeque<String>,
    retry_attention_map: bool,
    attention_prune_pending: bool,
    attention_retry_revision: u64,
    mutation_service: Option<mutations::MutationService>,
    project_creation_claims: std::collections::HashMap<String, creation::ProjectClaims>,
    creation_recovery_blocks: std::collections::HashMap<i64, creation::RecoveryDestination>,
    creation_wakeup: Option<std::sync::mpsc::SyncSender<()>>,
    /// Signals each creation sweep that queues for admission or finishes.
    #[cfg(test)]
    pub(in crate::app) creation_sweep_witness: Option<std::sync::mpsc::Sender<()>>,
    /// Parks the next creation once its activity is claimed, off the lock.
    #[cfg(test)]
    pub(in crate::app) creation_activity_pause: Option<crate::test_support::off_lock::OffLockGate>,
    workspace_claims: workspaces::lifecycle_claims::WorkspaceLifecycleClaims,
    /// Ordered board rows for lifecycle work in flight.
    lifecycle_claims: runtime::lifecycle::LifecycleClaims,
    /// Where who is working goes, so a death that runs no shutdown still
    /// leaves a roster to resume from. `None` outside the daemon.
    live_roster: Option<crate::resume::LiveRoster>,
    /// Tests only: read every diff cache as aged out, so a stale-poll test does
    /// not have to sleep out a ten-second TTL.
    #[cfg(test)]
    force_stale_diff_caches: bool,
    /// Tests only: see [`BranchDispatchStep`]. `None` everywhere else.
    #[cfg(test)]
    dispatch_fault: Option<BranchDispatchStep>,
    /// The shell user terminals spawn (resolved once; see [`resolve_term_shell`]).
    term_shell: String,
    streams: HashMap<String, StreamState>,
    uploads: HashMap<String, self::fs::uploads::Upload>,
    upload_receipts: std::collections::VecDeque<self::fs::uploads::Receipt>,
    /// Every live PTY the daemon owns — human shells and agent sessions — keyed
    /// by (canonical worktree root, tab id). One
    /// registry over one id space: there is no second place a terminal can be,
    /// so no verb has to ask which kind of thing an id names before serving it.
    session_registry: SessionRegistry,
    /// Turns queued by the verbs running under the state lock, drained by
    /// [`dispatch_frame`] once that lock is free. The synchronous test entry
    /// point ([`AppState::handle`]) has no `Arc` to deliver over, so it leaves
    /// the queue for the test to inspect instead.
    ///
    /// DELIBERATE DIVERGENCE — do not "fix" this back into an inline `deliver`
    /// at each verb. A verb runs holding this lock; a delivery spawns a harness
    /// and waits seconds on its readiness, and every terminal pump needs the
    /// same lock to make progress, so delivering inline deadlocks the daemon
    /// for as long as the spawn takes. The split is the contract: under the
    /// lock a verb RECORDS what to say (a `PendingAgentTurn`), and
    /// [`DeliveryRunner`] SAYS it on a thread of its own, after the frame that
    /// queued it has answered. The queue's in-flight counters let the idle
    /// sweep distinguish an agent on its way from one that never arrived.
    delivery_queue: self::runtime::delivery::queue::DeliveryQueue,
    /// Whether a task an AGENT files goes into the user's inbox without
    /// being asked for (spec: Tasks → Watching).
    ///
    /// Off by default: agent bookkeeping stays out of the user's inbox unless
    /// the agent explicitly asks or the user enables the setting.
    watch_agent_filed_tasks: bool,
    /// How many tokens of context an agent's last turn may leave before its
    /// next warm turn is preceded by a compaction. Always positive; legacy
    /// zero loads as the default. An agent's own `max_context_tokens`
    /// overrides it.
    compact_above_tokens: u64,
    compaction_policies: config::CompactionPolicies,
    /// The compactions agents have asked for and not yet had, and the ones
    /// Build sent and has not yet measured. See
    /// [`CompactionLedger`](self::runtime::delivery::compaction::CompactionLedger).
    compactions: self::runtime::delivery::compaction::CompactionLedger,
    /// The task each agent's CURRENT turn was dispatched under (spec: Tasks
    /// → Automatic activity).
    ///
    /// A report says something about the work that turn was started for, and
    /// nothing about the rest of the agent's queue. Without this the Complete
    /// move guessed — it took the newest open task assigned to the agent —
    /// and twice today moved a task nobody had touched.
    ///
    /// This readable mirror is set only when a delivery is consumed. The
    /// generation and conversation fences live in task_completion_authority;
    /// a checked native receipt can recover them from the Store after restart.
    dispatched_task: HashMap<String, String>,
    agent_failures: self::runtime::turn_failures::FailureNoticeLedger,
    task_completion_authority: HashMap<String, self::tracker::TaskCompletionAuthority>,
    spent_task_completion_operations: HashMap<String, std::collections::HashSet<String>>,
    pending_task_completion_authority:
        HashMap<String, self::tracker::PendingTaskCompletionAuthority>,
    /// Saved assignments with an attempt in flight. Shared with `AppMutex`,
    /// whose sweep reserves without the app lock.
    pub(in crate::app) task_deliveries: self::tracker::TaskDeliveryReservations,
    /// What each agent was last told it still holds (spec: Tasks → The
    /// Complete reminder), so the same list is not sent twice.
    ///
    /// In memory rather than on disk, and per agent id. A bridge restart
    /// forgets it, which is the right way round: the reminder exists to catch
    /// an agent walking away from work inside a session, and a session that
    /// has been restarted is one whose agent is reading its conversation from
    /// the top anyway.
    reminded_holdings: HashMap<String, Vec<String>>,
    /// What the workspace reclaim service last concluded about each workspace
    /// (#135), by workspace id. Persisted in the store's `meta`.
    workspace_lifecycle: HashMap<String, crate::reclaim::LifecycleRecord>,
    /// The local day each project's idle-workspace digest last went out for
    /// (#958), by project id. Persisted in the store's `meta`.
    idle_digest_sent: crate::store::IdleDigestsSent,
    /// Wakes the reclaim service early, when a task linking a workspace
    /// finishes.
    reclaim_nudge: std::sync::Arc<tokio::sync::Notify>,
    /// Sources somebody asked to sync now (#267), by project and source id,
    /// until the source sync service takes them.
    source_sync_requested:
        std::collections::HashMap<(String, String), self::projects::base_sync::SyncSubject>,
    /// Git projection inputs from the last settled service observation per checkout.
    source_sync_git_inputs:
        HashMap<std::path::PathBuf, self::projects::base_sync::SettledSourceGit>,
    /// Wakes the source sync service for `source_sync_requested`.
    source_sync_nudge: std::sync::Arc<tokio::sync::Notify>,
    source_sync_stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// What the reclaim service runs under: its budgets, for
    /// `workspace.reclaim` as much as for a sweep.
    reclaim_policy: crate::reclaim::ReclaimPolicy,
    /// The device's own idle threshold and prune switch (#167), over
    /// `reclaim_policy` wherever the environment did not set them.
    reclaim_settings: crate::reclaim::ReclaimSettings,
    /// Set when the daemon is going down: a sweep still walking stops at its
    /// next entry.
    reclaim_stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// The size walks the Workspaces tab asked for (#273), which the size
    /// walker (`app/workspaces/sizes.rs`) takes one at a time.
    size_requests: std::sync::Arc<crate::reclaim::SizeRequests>,
    /// The notify windows, the stall sweep's wakeup and the verdict poll
    /// cursor. [`AppMutex`] holds a clone outside its lock.
    device_signals: self::device_signals::DeviceSignals,
    /// The harnesses out of usage on this device, and the agents whose turns
    /// stopped at a limit (task #58). In memory: a restart resumes every live
    /// agent anyway, and one still limited says so again on its first turn.
    usage_limits: self::runtime::usage_limits::UsageLimits,
    /// Operation receipts cached only for Store-free execution, plus the one
    /// acceptance awaiting its canonical owner persistence. SQLite remains
    /// authoritative whenever configured.
    operation_ledger: self::conversations::operation_ledger::OperationLedger,
    /// Shared notice order for scoped moves and Device task writes.
    board_notices: Arc<tracker::scoped::BoardNoticeQueue>,
    /// Weak self-handle set once at [`AppState::shared`] time, so `&mut self`
    /// hooks can spawn pump tasks that need the `Arc`. Dispatch paths that run
    /// in tests without an Arc simply skip pump spawning (they assert on
    /// state, not pushes).
    self_handle: Option<std::sync::Weak<AppMutex>>,
    /// The daemon's push runtime (`liveness.rs`), where the change bus's
    /// flusher runs; the session registry holds it too, for the byte pumps.
    /// `None` is the runtime that shares the state.
    push_runtime: Option<tokio::runtime::Handle>,
    next_stream: u64,
    /// When true, simulate the agent deterministically (local QA, no LLM).
    qa_agent: bool,
    /// Builds the watcher that names the conversation a spawning session is
    /// having — consulted once per agent-tab spawn, before the child exists.
    /// Never builds one in QA mode: the scripted harness has no transcript
    /// tree to watch.
    session_locator_factory: SessionLocatorFactory,
    /// Whether a recorded resume id still names a conversation the provider
    /// holds — consulted at every spawn that has one to spend, so a dead one is
    /// cleared where it is read instead of costing a session to find out.
    resume_id_probe: ResumeIdProbe,
    /// Web-push notifier, if configured: one notify whenever something adds
    /// to the unread counter (#191). The api sees only ids and ciphertext;
    /// what the push says is sealed to each registered key (#200).
    notifier: Option<Notifier>,
    /// Machine readings, outside the app mutex like `updates`.
    device_metrics: Arc<crate::device_metrics::DeviceMetricsService>,
    /// Remembered commit histories and disk walks, read off this mutex.
    project_details: Arc<crate::project_details::ProjectDetails>,
    /// Pages and assets agents published, on disk behind a lock of its own.
    project_library: Arc<crate::project_library::ProjectLibrary>,
    /// Every committed alert change, for the sessions that follow them.
    alert_feed: Arc<alerts::AlertFeed>,
    /// The `gh` that `github.repos` runs.
    github: crate::github::GithubCli,
    /// Every notify [`spawn_notify`](Self::spawn_notify) was asked to send, as
    /// `(entity_id, kind)`: what the tests read instead of an api.
    #[cfg(test)]
    pub(in crate::app) sent_notifies: Vec<(String, &'static str)>,
    /// What each of those notifies would have sealed, in the same order:
    /// the content the tests read instead of opening a blob.
    #[cfg(test)]
    pub(in crate::app) sent_push_contents: Vec<Option<crate::notify::content::PushContent>>,
    /// Which peer connection each E2EE session has (spec §Signaling), and the
    /// factory that builds them. The bridge is always the answerer, so there is
    /// nothing here until a browser offers; a bridge with no peer transport
    /// built in refuses every offer and its clients keep working over the relay
    /// carrier.
    peers: Arc<PeersSlot>,
    /// Push invalidation: every browser session that asked to be told when
    /// state moves, and the changes waiting to reach them.
    ///
    /// Held as an `Arc` behind its own leaf mutexes rather than as plain
    /// fields, because the two halves run in opposite places: mutations NOTE
    /// changes holding this state's mutex, and the flusher SENDS them holding
    /// no lock at all. See [`crate::changes`].
    changes: Arc<ChangeBus>,
    /// The filesystem watchers on the worktrees subscriptions cover, and the
    /// board's worktree roots they are reconciled against. See
    /// [`watchers::WorktreeWatchers`].
    watchers: Arc<WorktreeWatchers>,
    /// Where the bus's facts source finds this state once it is shared.
    facts_handle: FactsHandle,
    /// What every frame's four durations are recorded against.
    ///
    /// It lives on the state rather than beside it because the state is what
    /// every path that takes this mutex can already reach: the relay's frame
    /// handler, the MCP done socket, and the delivery path both of them share.
    /// A clock built per handler would leave the socket's frames, which have
    /// no handler behind them, counted nowhere.
    /// Answering `bridge.stats` never goes through here — a frame parked on
    /// this mutex is exactly when the counters are needed, so the frame reads
    /// them off the clock its own timer holds.
    frame_clock: Arc<FrameClock>,
    /// Keeps the default fixture's state alive for the app's lifetime.
    #[cfg(test)]
    _test_state_dir: Option<tempfile::TempDir>,
}

struct StartupTimings {
    started: Instant,
    phase_started: Instant,
}

#[derive(Default)]
struct BoardWarmupTimings {
    capture: Duration,
    install: Duration,
    run_stat: BoardWarmupJobTiming,
    external_scan: BoardWarmupJobTiming,
    workspace_summary: BoardWarmupJobTiming,
}

#[derive(Default)]
struct BoardWarmupJobTiming {
    jobs: usize,
    compute: Duration,
    wall: Duration,
}

impl StartupTimings {
    fn new() -> Self {
        let started = Instant::now();
        Self {
            started,
            phase_started: started,
        }
    }

    fn phase(&mut self, name: &str) {
        Self::log(name, self.phase_started.elapsed());
        self.phase_started = Instant::now();
    }

    fn projection_phase(&mut self, name: &str, warmup: Option<BoardWarmupTimings>) {
        let Some(warmup) = warmup else {
            self.phase(name);
            return;
        };
        let ms = |elapsed: Duration| elapsed.as_secs_f64() * 1000.0;
        crate::logline::say(format_args!(
            "app.shared.startup phase={name} elapsed_ms={:.3} capture_ms={:.3} install_ms={:.3} \
             run_stat_jobs={} run_stat_compute_ms={:.3} external_scan_jobs={} \
             external_scan_compute_ms={:.3} workspace_summary_jobs={} workspace_summary_compute_ms={:.3} \
             run_stat_wall_ms={:.3} external_scan_wall_ms={:.3} workspace_summary_wall_ms={:.3}",
            ms(self.phase_started.elapsed()),
            ms(warmup.capture),
            ms(warmup.install),
            warmup.run_stat.jobs,
            ms(warmup.run_stat.compute),
            warmup.external_scan.jobs,
            ms(warmup.external_scan.compute),
            warmup.workspace_summary.jobs,
            ms(warmup.workspace_summary.compute),
            ms(warmup.run_stat.wall),
            ms(warmup.external_scan.wall),
            ms(warmup.workspace_summary.wall),
        ));
        self.phase_started = Instant::now();
    }

    fn finish(self, name: &str) {
        Self::log(name, self.started.elapsed());
    }

    fn log(name: &str, elapsed: Duration) {
        crate::logline::say(format_args!(
            "app.shared.startup phase={name} elapsed_ms={:.3}",
            elapsed.as_secs_f64() * 1000.0,
        ));
    }
}

impl AppState {
    pub fn new(
        repo_path: impl Into<std::path::PathBuf>,
        worktrees_root: impl Into<std::path::PathBuf>,
        base_branch: impl Into<String>,
        qa_agent: bool,
        mcp_socket: impl Into<String>,
    ) -> Self {
        Self::new_with_default_context(
            Some(repo_path.into()),
            worktrees_root.into(),
            base_branch.into(),
            qa_agent,
            mcp_socket.into(),
        )
    }

    fn new_with_default_context(
        repo_path: Option<std::path::PathBuf>,
        worktrees_root: std::path::PathBuf,
        base_branch: String,
        qa_agent: bool,
        mcp_socket: String,
    ) -> Self {
        #[cfg(test)]
        let test_state_dir = tempfile::tempdir().expect("create isolated app state");
        #[cfg(test)]
        let state_root = test_state_dir.path().to_path_buf();
        #[cfg(not(test))]
        let state_root = config::default_state_root();

        let context = HarnessContext::resolved(mcp_socket.into(), state_root)
            .expect("resolve the default harness context");
        Self::new_with_context(
            repo_path,
            worktrees_root,
            base_branch,
            qa_agent,
            context,
            #[cfg(test)]
            Some(test_state_dir),
        )
    }

    pub fn new_configured(
        repo_path: impl Into<std::path::PathBuf>,
        worktrees_root: impl Into<std::path::PathBuf>,
        base_branch: impl Into<String>,
        qa_agent: bool,
        context: HarnessContext,
    ) -> Self {
        Self::new_with_context(
            Some(repo_path.into()),
            worktrees_root.into(),
            base_branch.into(),
            qa_agent,
            context,
            #[cfg(test)]
            None,
        )
    }

    fn new_with_context(
        repo_path: Option<std::path::PathBuf>,
        worktrees_root: std::path::PathBuf,
        base_branch: String,
        qa_agent: bool,
        context: HarnessContext,
        #[cfg(test)] test_state_dir: Option<tempfile::TempDir>,
    ) -> Self {
        #[cfg(any(test, feature = "testing"))]
        let projects_dir = {
            crate::config::assert_test_state_path(&context.state_root);
            let projects_dir = context.state_root.join("projects");
            crate::config::assert_test_state_path(&projects_dir);
            projects_dir
        };
        #[cfg(not(any(test, feature = "testing")))]
        let projects_dir = projects::default_projects_dir();

        let harness = if qa_agent { "QA agent" } else { "Claude Code" }.to_string();
        let session_locator_factory: SessionLocatorFactory = if qa_agent {
            Arc::new(|_, _| None)
        } else {
            default_session_locator_factory()
        };
        let state_root = context.state_root.clone();
        let bridge_exe = context.bridge_exe.clone();
        let cli_readings = crate::harness::installed::readings_for_context(&context);
        let mut session_registry = SessionRegistry::new();
        session_registry.configure_secret_context(&context);
        let agent = build_agent(qa_agent, context, Arc::clone(&cli_readings));
        let watchers = WorktreeWatchers::new();
        let facts_handle = FactsHandle::default();
        let changes = facts::bus_with_sources(DEFAULT_COALESCE_WINDOW, &watchers, &facts_handle);
        let workspaces =
            crate::workspace::WorkspaceRegistry::recover(worktrees_root.join("workspaces"))
                .unwrap_or_else(|error| {
                    eprintln!("load workspaces: {error}");
                    crate::workspace::WorkspaceRegistry::empty(worktrees_root.join("workspaces"))
                });
        let mut state = AppState {
            projects: ProjectRegistry::new(),
            device_name: "bridge".into(),
            project_deletion_in_progress: false,
            project_deletion_fences: Vec::new(),
            project_deletion_cache: Vec::new(),
            project_deletion_operations: Default::default(),
            project_deletion_provisional: Default::default(),
            project_deletion_retirements: Default::default(),
            deletion_config_write: false,
            task_admission_seed: Default::default(),
            read_context: Arc::new(arc_swap::ArcSwapOption::empty()),
            committed_entities: Default::default(),
            read_view: read_view::ReadViewSlot::default(),
            snapshot_observations: snapshot_projection::SnapshotObservations::default(),
            device_lifecycle_holds: 0,
            installing_maintenance: false,
            maintenance_notice: Default::default(),
            device_lifecycle_dirty: device_lifecycle::DirtyFlag::default(),
            device_lifecycle_revision: std::cell::Cell::new(0),
            deletion_reconciliation_failed: std::cell::Cell::new(false),
            secret_membership_dirty: std::cell::Cell::new(false),
            secret_membership_revision: Default::default(),
            source_directory_claims: projects::SourceDirectoryClaims::default(),
            writer_revisions: Default::default(),
            active_deferred_filesystem_jobs: Default::default(),
            active_device_registry_jobs: 0,
            leased_device_registry_jobs: Arc::new(()),
            worktrees_root,
            workspaces,
            projects_dir,
            default_harness: DEFAULT_HARNESS,
            project_agent: crate::models::ProjectAgentChoice::default(),
            role_models: crate::models::RoleModels::default(),
            agent_modes: AgentModes::from_legacy_default(DEFAULT_HARNESS),
            isolation: Isolation::default(),
            config_path: None,
            config_loaded_from_disk: false,
            secret_membership_publication: Default::default(),
            retention: crate::retention::RetentionConfig::default(),
            #[cfg(test)]
            config_persist_failure: None,
            #[cfg(test)]
            environment_secret_revocation_error: None,
            #[cfg(test)]
            project_deletion_failure: None,
            #[cfg(test)]
            config_persist_gate: None,
            agent,
            harness,
            plans: HashMap::new(),
            runs: HashMap::new(),
            session_summaries: HashMap::new(),
            session_seen: HashMap::new(),
            user_session: Default::default(),
            store: None,
            comment_reads: Default::default(),
            connection_setup: None,
            secret_service: None,
            secret_edit: None,
            secret_management: Default::default(),
            webhook_settings: None,
            webhook_retirement: None,
            webhooks: Default::default(),
            secret_upload_opener: None,
            task_secret_upload_opener: None,
            secret_state_root: None,
            captures: HashMap::new(),
            router_sessions: HashMap::new(),
            updates: None,
            rift_install: None,
            transcription: None,
            cli_readings,
            harness_inventory: Arc::clone(crate::harness::inventory::shared()),
            space_owner: None,
            session_pushes: Default::default(),
            alert_feed: Arc::default(),
            project_library: Arc::new(crate::project_library::ProjectLibrary::new(
                crate::project_library::library_root(&state_root),
            )),
            state_root,
            bridge_exe,
            router_choice: None,
            board: BoardIndex::new(HashMap::new(), HashMap::new()),
            board_git_slots: board::BoardGitSlots::default(),
            vanished_run_sweep_in_flight: false,
            restored_recovery: Default::default(),
            diff_compute_observer: None,
            #[cfg(test)]
            off_lock_gate: None,
            #[cfg(test)]
            reclaim_probe_gate: None,
            #[cfg(test)]
            deletion_cleanup_gate: None,
            #[cfg(test)]
            deletion_reconciliation_gate: None,
            #[cfg(test)]
            off_lock_workspace_prepared_gate: None,
            #[cfg(test)]
            off_lock_review_open_observation_gate: None,
            #[cfg(test)]
            off_lock_review_observation_gate: None,
            #[cfg(test)]
            off_lock_review_observation_loaded: None,
            #[cfg(test)]
            inline_deferred: false,
            #[cfg(test)]
            returned_work_probe: None,
            #[cfg(test)]
            off_lock_project_list_gate: None,
            #[cfg(test)]
            off_lock_environment_probe_gate: None,
            #[cfg(test)]
            off_lock_repository_publication_gate: None,
            #[cfg(test)]
            terminal_create_admission_gate: None,
            #[cfg(test)]
            terminal_create_spawn_gate: None,
            #[cfg(test)]
            terminal_adoption_observer: None,
            terminal_list_adoptions: Default::default(),
            rpc_post_attention_owners: None,
            pending_attention_saves: Default::default(),
            retry_attention_map: false,
            attention_prune_pending: false,
            attention_retry_revision: 0,
            mutation_service: None,
            project_creation_claims: Default::default(),
            creation_recovery_blocks: Default::default(),
            creation_wakeup: None,
            #[cfg(test)]
            creation_sweep_witness: None,
            #[cfg(test)]
            creation_activity_pause: None,
            workspace_claims: Default::default(),
            lifecycle_claims: Default::default(),
            live_roster: None,
            #[cfg(test)]
            force_stale_diff_caches: false,
            #[cfg(test)]
            dispatch_fault: None,
            term_shell: resolve_term_shell(),
            streams: HashMap::new(),
            uploads: HashMap::new(),
            upload_receipts: Default::default(),
            session_registry,
            delivery_queue: Default::default(),
            watch_agent_filed_tasks: false,
            compact_above_tokens: crate::agent::DEFAULT_COMPACT_ABOVE_TOKENS,
            compaction_policies: config::CompactionPolicies::default(),
            compactions: Default::default(),
            dispatched_task: HashMap::new(),
            agent_failures: Default::default(),
            task_completion_authority: HashMap::new(),
            spent_task_completion_operations: HashMap::new(),
            pending_task_completion_authority: HashMap::new(),
            task_deliveries: Default::default(),
            reminded_holdings: HashMap::new(),
            workspace_lifecycle: HashMap::new(),
            idle_digest_sent: Default::default(),
            reclaim_nudge: Default::default(),
            source_sync_requested: Default::default(),
            source_sync_git_inputs: Default::default(),
            source_sync_nudge: Default::default(),
            source_sync_stop: Default::default(),
            reclaim_policy: Default::default(),
            reclaim_settings: Default::default(),
            reclaim_stop: Default::default(),
            size_requests: Default::default(),
            device_signals: Default::default(),
            usage_limits: Default::default(),
            operation_ledger: Default::default(),
            board_notices: Default::default(),
            self_handle: None,
            push_runtime: None,
            next_stream: 1,
            qa_agent,
            session_locator_factory,
            resume_id_probe: default_resume_id_probe(),
            notifier: None,
            project_details: Default::default(),
            device_metrics: Arc::new(crate::device_metrics::DeviceMetricsService::this_machine()),
            #[cfg(not(test))]
            github: crate::github::GithubCli::default(),
            #[cfg(test)]
            github: crate::github::GithubCli::absent(),
            #[cfg(test)]
            sent_notifies: Vec::new(),
            #[cfg(test)]
            sent_push_contents: Vec::new(),
            peers: PeersSlot::new(SessionPeers::with_factory(Arc::new(NoPeerFactory))),
            changes,
            watchers,
            facts_handle,
            frame_clock: FrameClock::new(),
            #[cfg(test)]
            _test_state_dir: test_state_dir,
        };
        if let Some(repo_path) = repo_path {
            state.add_project(repo_path, base_branch);
        }
        state
    }

    /// Like [`AppState::new`] but with no default project: projects arrive only
    /// through the UI (`project.create`) and persisted config. This
    /// is the end-user path — a default like `/repo` would register a phantom
    /// project on machines where that path never existed.
    pub fn new_unrooted(
        worktrees_root: impl Into<std::path::PathBuf>,
        base_branch: impl Into<String>,
        qa_agent: bool,
        mcp_socket: impl Into<String>,
    ) -> Self {
        Self::new_with_default_context(
            None,
            worktrees_root.into(),
            base_branch.into(),
            qa_agent,
            mcp_socket.into(),
        )
    }

    pub fn new_unrooted_configured(
        worktrees_root: impl Into<std::path::PathBuf>,
        base_branch: impl Into<String>,
        qa_agent: bool,
        context: HarnessContext,
    ) -> Self {
        Self::new_with_context(
            None,
            worktrees_root.into(),
            base_branch.into(),
            qa_agent,
            context,
            #[cfg(test)]
            None,
        )
    }

    /// Use the paired identity's display name on project and environment rows.
    pub fn with_device_name(mut self, name: String) -> Self {
        self.device_name = name;
        self
    }

    /// Enable sealed web-push notifications for watched activity.
    pub fn with_notifier(mut self, notifier: Notifier) -> Self {
        self.notifier = Some(notifier);
        self
    }

    /// Enable durable task persistence at `dir` and recover every stored task:
    /// re-attach tasks whose worktrees survived, surface tasks that were mid-phase
    /// when the daemon died as `interrupted`, and abandon tasks whose worktrees are
    /// gone. A corrupt task file is a hard error naming the file — boot fails
    /// rather than silently dropping a task.
    pub fn with_task_store(self, dir: impl Into<std::path::PathBuf>) -> Result<Self, String> {
        let dir = dir.into();
        self.with_resolved_task_store(&dir, &dir)
    }

    /// Open the store at the path resolved during locking. Validate the
    /// harness state root against the configured path so a symlink at the
    /// task directory's leaf does not move the harness or upload ledger.
    pub fn with_resolved_task_store(
        mut self,
        dir: &std::path::Path,
        configured_dir: &std::path::Path,
    ) -> Result<Self, String> {
        let parent = configured_dir
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or_else(|| std::path::Path::new("."));
        let resolved_parent = std::fs::canonicalize(parent)
            .map_err(|error| format!("resolve task store parent {}: {error}", parent.display()))?;
        if resolved_parent != self.state_root {
            return Err(format!(
                "task store parent {} does not match configured state root {}",
                resolved_parent.display(),
                self.state_root.display()
            ));
        }
        let config = self.config_value(&self.projects_dir, self.default_harness, self.isolation);
        let stored = load_stored_tasks(
            dir.to_path_buf(),
            self.config_loaded_from_disk.then_some(&config),
            // `with_config` sets the path only after an unreadable or invalid
            // file has already stopped startup, so what is left is no file.
            self.config_path.is_some() && !self.config_loaded_from_disk,
        )?;
        self.restore_stored_tasks(stored)?;
        self.task_admission_seed = arc_swap::ArcSwap::from_pointee(
            self.store
                .as_ref()
                .expect("attached store")
                .task_admission_snapshot()
                .map_err(|e| e.to_string())?,
        );
        Ok(self)
    }

    /// Clone the attached Store so fixtures hold its actual writer mutex.
    #[cfg(any(test, feature = "testing"))]
    pub fn attached_store_for_test(&self) -> Option<Store> {
        self.store.clone()
    }

    /// One client call to a bridge serving a store that another module's tests
    /// filled.
    #[cfg(test)]
    pub(crate) fn call_on_store_for_test(
        store: Store,
        method: &str,
        params: serde_json::Value,
    ) -> serde_json::Value {
        let root = tempfile::tempdir().unwrap();
        let mut app = Self::new_unrooted(root.path().join("worktrees"), "main", false, "");
        app.store = Some(store);
        let answered = app.handle(tests::req(method, params));
        assert_eq!(answered["ok"], true, "{method}: {answered:?}");
        answered["result"].clone()
    }

    #[cfg(test)]
    pub(crate) fn post_agent_message_for_test(&mut self, owner: &str, agent: &str, body: &str) {
        self.edit_agent_conversation(owner, agent, |thread, _| {
            thread.post_agent(body, None, now_rfc3339());
            Ok(())
        })
        .unwrap();
    }

    /// Push to the clients from `runtime`: the change bus's flush and every
    /// terminal's paint, serialized and encrypted per client, apart from the
    /// runtime that answers the clients' requests.
    pub fn with_push_runtime(mut self, runtime: tokio::runtime::Handle) -> Self {
        self.session_registry.set_push_runtime(runtime.clone());
        self.push_runtime = Some(runtime);
        self
    }

    /// Share this state so the relay handler and the done-socket listener both
    /// drive the same tasks. Stashes a weak self-handle so `&mut self` hooks
    /// can spawn pump tasks (see the `self_handle` field).
    pub fn shared(mut self) -> Arc<AppMutex> {
        let mut startup = StartupTimings::new();
        if let Err(error) = self.migrate_task_read_fields() {
            eprintln!("task read metadata migration: {error}; retaining derived read fields");
        }
        startup.phase("task_read_migration");
        let mut projection = StartupTimings::new();
        self.initialize_snapshot_projection_with_phases(Some(&mut |name, warmup| {
            projection.projection_phase(name, warmup);
        }));
        startup.phase("snapshot_projection");
        let state = Arc::new(AppMutex::new(self));
        let (changes, watchers, push_runtime, recovery_clock) = {
            let mut app = state.lock().unwrap();
            app.self_handle = Some(Arc::downgrade(&state));
            app.changes
                .set_publication_clock(Arc::clone(&app.frame_clock));
            let _ = app.facts_handle.set(facts::FactsSource::new(
                app.read_view.clone(),
                Arc::downgrade(&state),
            ));
            app.watchers.set_roots(app.worktree_roots());
            (
                Arc::clone(&app.changes),
                Arc::clone(&app.watchers),
                app.push_runtime.clone(),
                Arc::clone(&app.frame_clock),
            )
        };
        startup.phase("shared_state");
        Self::attach_secret_publication_source(&state);
        Self::spawn_snapshot_maintenance(&state);
        drop(Self::spawn_attention_recovery(&state));
        if let Some(updates) = state.lock().unwrap().update_service() {
            let weak = Arc::downgrade(&state);
            let probe = Arc::new(move || {
                weak.upgrade()
                    .and_then(|state| {
                        state
                            .try_lock()
                            .ok()
                            .map(|app| app.update_has_working_agents())
                    })
                    .unwrap_or(true)
            });
            assert!(
                updates.set_working_agents_probe(probe).is_ok(),
                "an update service belongs to one shared app state"
            );
            let weak = Arc::downgrade(&state);
            let resume = Arc::new(move || {
                let Some(state) = weak.upgrade() else {
                    return;
                };
                let drain = move || {
                    let clock = Arc::clone(&state.lock().unwrap().frame_clock);
                    DeliveryRunner::drain(&state, &clock.frame("update.admission_reopened"));
                };
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    runtime.spawn_blocking(drain);
                } else {
                    drain();
                }
            });
            assert!(
                updates.admission().set_resume_work(resume).is_ok(),
                "an update admission gate belongs to one shared app state"
            );
        }
        // The flusher runs on a task of its own and never takes this mutex —
        // that is the whole reason the bus is not a field it would have to
        // lock. A build with no runtime under it (the synchronous unit tests)
        // gets no flusher and simply never sends. The watcher reconciler is
        // the same shape: it starts watchers, which is a tree walk, so it too
        // runs off this mutex.
        ChangeBus::spawn_flusher_on(Arc::clone(&changes), push_runtime);
        WorktreeWatchers::spawn_reconciler(watchers, changes);
        Self::spawn_restored_recovery_service(&state, recovery_clock);
        Self::spawn_waiting_on_service(&state);
        Self::spawn_task_delivery_service(&state);
        startup.phase("services");
        startup.finish("total");
        state
    }

    /// The push-invalidation bus — how a frame handler subscribes the session it
    /// is serving, and how the flusher finds its subscribers.
    pub fn changes(&self) -> Arc<ChangeBus> {
        Arc::clone(&self.changes)
    }

    /// The per-worktree watchers — how the subscribe verbs and the board
    /// reconcile which checkouts are watched.
    pub(in crate::app) fn watchers(&self) -> Arc<WorktreeWatchers> {
        Arc::clone(&self.watchers)
    }

    /// Tests only: coalesce over a shorter window, so a push test does not have
    /// to sleep out the production one. Must precede [`AppState::shared`] —
    /// that is where the flusher takes its handle.
    #[cfg(test)]
    fn with_change_window(mut self, window: Duration) -> Self {
        self.changes = facts::bus_with_sources(window, &self.watchers, &self.facts_handle);
        self
    }
}

#[cfg(test)]
#[test]
fn shared_logs_startup_phase_durations() {
    const CHILD_ENV: &str = "BUILD_TEST_SHARED_STARTUP_LOG_CHILD";
    if let Ok(entrypoint) = std::env::var(CHILD_ENV) {
        let root = tempfile::tempdir().unwrap();
        let socket = root.path().join("mcp.sock");
        let mut app = AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            socket.to_str().unwrap(),
        );
        let repo = crate::git_fixture::init_repo_named(root.path(), "project");
        app.add_project(repo, "main".into());
        let state = match entrypoint.as_str() {
            "shared" => app.shared(),
            "handler" => {
                assert!(!app.snapshot_projection_initialized());
                let state = Arc::new(AppMutex::new(app));
                let _handler = AppState::handler(Arc::clone(&state));
                state
            }
            _ => panic!("unknown startup log test entry point {entrypoint}"),
        };
        assert!(state.lock().unwrap().snapshot_projection_initialized());
        return;
    }

    let capture = |entrypoint: &str| {
        let output = crate::core_dump::command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "app::shared_logs_startup_phase_durations",
                "--nocapture",
            ])
            .env(CHILD_ENV, entrypoint)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stderr}");
        stderr.into_owned()
    };
    let handler_stderr = capture("handler");
    assert!(
        !handler_stderr.contains(" app.shared.startup phase="),
        "{handler_stderr}"
    );

    let stderr = capture("shared");
    let phases: Vec<_> = stderr
        .lines()
        .filter_map(|line| line.split_once(" app.shared.startup phase="))
        .map(|(stamp, timing)| {
            use time::format_description::well_known::Rfc3339;

            assert!(stamp.ends_with('Z'));
            time::OffsetDateTime::parse(stamp, &Rfc3339).unwrap();
            let (phase, fields) = timing.split_once(' ').unwrap();
            let mut fields = fields.split_whitespace();
            let elapsed = fields.next().unwrap().strip_prefix("elapsed_ms=").unwrap();
            let elapsed = elapsed.parse::<f64>().unwrap();
            assert!(elapsed.is_finite() && elapsed >= 0.0);
            let counts = match phase {
                "snapshot.board_warmup_before_workspace_refresh" => Some([0, 1, 0]),
                "snapshot.board_warmup_after_workspace_refresh" => Some([0, 0, 1]),
                _ => None,
            };
            if let Some(counts) = counts {
                assert_board_warmup_timing_fields(timing, fields.by_ref(), counts);
            }
            assert!(fields.next().is_none(), "{timing}");
            phase
        })
        .collect();
    assert_eq!(
        phases,
        [
            "task_read_migration",
            "snapshot.device_lifecycle",
            "snapshot.cli_readings",
            "snapshot.project_and_environment_warmup",
            "snapshot.board_warmup_before_workspace_refresh",
            "snapshot.workspace_observations",
            "snapshot.board_warmup_after_workspace_refresh",
            "snapshot.board_and_project_observations",
            "snapshot.review_observations",
            "snapshot.task_observations",
            "snapshot.native_and_stream_snapshots",
            "snapshot.histories",
            "snapshot.publish",
            "snapshot_projection",
            "shared_state",
            "services",
            "total",
        ],
        "{stderr}"
    );
}

#[cfg(test)]
fn assert_board_warmup_timing_fields<'a>(
    timing: &str,
    fields: impl Iterator<Item = &'a str>,
    counts: [usize; 3],
) {
    let fields = fields
        .map(|field| field.split_once('=').unwrap())
        .collect::<std::collections::BTreeMap<_, _>>();
    for name in [
        "capture_ms",
        "install_ms",
        "run_stat_compute_ms",
        "external_scan_compute_ms",
        "workspace_summary_compute_ms",
        "run_stat_wall_ms",
        "external_scan_wall_ms",
        "workspace_summary_wall_ms",
    ] {
        let value = fields
            .get(name)
            .unwrap_or_else(|| panic!("missing {name}: {timing}"));
        let value = value.parse::<f64>().unwrap();
        assert!(value.is_finite() && value >= 0.0);
    }
    for (name, count) in [
        "run_stat_jobs",
        "external_scan_jobs",
        "workspace_summary_jobs",
    ]
    .into_iter()
    .zip(counts)
    {
        assert_eq!(fields[name].parse::<usize>().unwrap(), count, "{timing}");
    }
    assert_eq!(fields.len(), 11, "{timing}");
}

#[cfg(test)]
mod tests;
