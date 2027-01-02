//! The bridge's wire API, as a version.
//!
//! One number for the whole wire: what `session.hello` and `ping` report, and
//! what a client's declared `api_range` is measured against. Semver, per the
//! wire spec (Part 2): a patch changes nothing on the wire, one minor covers
//! all additive wire changes in a release, and a major removes or reshapes.
//!
//! [`v1`] owns the shape of every verb it serves; [`ApiError`] is the closed
//! set of ways a verb refuses.

pub mod clients;
pub(crate) mod effects;
pub mod v1;
pub mod writes;

use serde_json::{json, Value};
use std::collections::BTreeSet;

/// The version of the wire API this bridge speaks.
/// 2.0.0 is the task rename (#190): every tracker and plan verb and feature
/// name moved to `tasks.*` or `task.*`.
/// 2.1.0 adds `push.registerKey` and `push.revokeKey` (#200): the notification
/// keys push content is sealed to.
/// 2.2.0 adds the `models.changed` push and, on every provider catalog, the
/// installed CLI's name and version and the models it is too old for (#203).
/// 3.0.0 is the pre-release cut (#207): the verbs and pushes no client used
/// are gone, among them every `plan.*` alias, the retired planning mutations
/// and the legacy `board.changed`/`entity.changed` pushes.
/// 3.1.0 adds `agents.createdBy`: an agent's digest names the agent whose
/// Build MCP call made it (#216).
/// 3.4.0 adds `workspace.measure_sizes` (#273): the Workspaces tab asks
/// for each workspace's size on disk, which lands on its row with
/// `size_measured_at_ms`.
/// 3.5.0 adds `updates.replaceDevelopmentBuild` (#322): the update status
/// carries `can_replace_development_build` and `running_from_cargo_target`,
/// and `bridge.install_update` takes `replace_development_build`, the
/// confirmation a development build the service runs needs before a release
/// replaces it. It also carries `to` on a `moved` task action, the column an
/// agent's own line names (#323).
/// 3.6.0 adds committed workspace review snapshots and explicit completion.
/// 3.7.0 adds anchored task comments, replies and snapshot opinions.
/// 3.8.0 adds selected review Git actions and persisted action results.
/// 3.9.0 adds configured project source scopes for file browsing and editing.
/// 3.10.0 adds conditional task body writes (`tasks.bodyPrecondition`, #347).
/// 3.11.0 adds generation-guarded conversation reset (#358).
/// 3.12.0 adds a bounded per-paired-client LAN discovery hint (#372) and
/// bounded host-socket conntrack sweeps for unresolved LAN names (#374).
/// 3.13.0 adds scoped directory creation, binary file uploads, and the
/// `already_exists` refusal (#391).
/// 3.14.0 adds user-controlled workspace locks (#398).
/// 3.15.0 adds PR review mutations, summaries and sync observations (#405).
/// 3.16.0 adds scoped empty file creation (`fs.createFile`, #433).
/// 3.17.0 adds `source_path` on project source file scopes (#360).
/// 3.18.0 adds the harness inventory: `harnesses.list`, `harnesses.refresh`
/// and the `harnesses.changed` push (#434).
/// 3.19.0 scopes unread to watched conversations and news after watch start (#474).
/// 3.20.0 adds newest-only thread page activity with exact digests (#496).
/// 3.21.0 adds original project source scopes on the Git verbs and
/// source-qualified change subscriptions (#529), and project workers on the
/// agent roster (#532), original-source terminal ownership (#531), and the
/// captured sync-base path precondition (#530), plus waiting-on task graph,
/// deferred assignment and read contracts (#562).
/// 3.22.0 adds per-harness compaction policies and observations.
/// 3.23.0 populates attachments on agent replies and agent-to-agent messages (#696).
/// 3.24.0 adds bridge epochs and the durable-write journal wire foundation (#739).
/// 3.25.0 adds generation-scoped conversation history retention floors (#836).
/// 3.26.0 adds bounded task summaries and project filter choices (#890).
/// 3.27.0 adds bounded task aggregates, point lookup and exact memberships (#900).
/// 3.28.0 adds commit and since-revision review reads, Git show paths and commit anchors (#968).
/// 3.29.0 adds durable work-task links when requesting a workspace review (#971).
/// 3.30.0 adds author, deciding reject and durable verdict delivery (#972).
/// 3.31.0 retires snapshot writes and adds the compact legacy-review marker (#974).
/// 3.32.0 adds bounded durable recovery for project task lists and opened tasks (#892).
/// 3.33.0 completes leased durable device recovery (#995).
/// 3.34.0 adds explicit device owner pins and live pooled session summaries (#997).
/// 3.35.0 adds bounded task timelines, directory pages and file invalidation hints (#894).
/// 3.36.0 adds sealed staged secrets and metadata-only attachment delivery (#1003).
/// 3.37.0 exposes M1 environments with journaled creation and read-only settings.
/// 3.38.0 exposes new-environment creation and project-only added folders.
/// 3.39.0 advertises project archive/restore, project rename and environment settings edits.
/// 3.40.0 releases environment-scoped secrets with the settings/composer consumer.
/// 3.41.0 releases environment and project/task deletion in settings.
/// 3.42.0 adds capability negotiation for the gated HTTP terminal WebSocket.
/// 3.43.0 adds task placement: `later`, `parent_task_id` on tasks.create/update (#1217).
/// 3.44.0 adds bounded relationship progress to task rows (#1309).
/// 3.45.0 adds bounded task secret detail reads (#1286).
/// 3.46.0 releases task secret attachments for device users and agents (#1290).
/// 3.47.0 reports the parent turn separately from background activity (#1418).
/// 3.48.0 registers secret management verbs ahead of feature rollout (#1338).
/// 3.49.0 releases project and agent secret management (#1339).
/// 3.50.0 adds project task stall thresholds and markers (#1460).
/// 3.51.0 adds persistent task asks and explicit comment dismissal (#1464).
/// 3.53.0 adds per-prerequisite review approval conditions (#1535).
/// 3.54.0 adds the withheld webhook settings verbs (#1519).
/// 3.55.0 advertises `webhooks.v1` and the webhook settings verbs (#1520).
/// 3.56.0 adds inbox message and completion facts (#1611).
/// 3.57.0 adds the confirmed Rift install for Work isolation.
/// 3.58.0 adds the explicit `"harness_default"` compaction choice (#205).
/// 3.59.0 adds `device.metrics`: CPU, memory and drive readings (#241).
/// 3.60.0 marks the models a recording reaches as sound, `audio_input` (#261).
/// 3.61.0 adds `device.metrics_history` (#276) and a project's activity and
/// disk use (#277).
/// 3.62.0 adds snoozed tasks and agents, and ending a chat by hand (#344).
/// 3.63.0 adds experimental Voice WSS to authorized, opted-in HTTPS Openings.
/// 3.64.0 adds durable voice filing through `tasks.file` (#1892).
/// 3.65.0 adds optional tool calls to the authorized Voice WSS Opening (#1890).
/// 3.66.0 adds typed announcements to the authorized Voice WSS Opening (#1893).
/// 3.67.0 adds Voice over WebRTC to a verified peer's greeting (#1909).
/// 3.68.0 adds a project's published pages and versioned assets (#410).
/// 3.69.0 adds alerts and attention levels (#423, #424, #426).
/// 3.70.0 adds `thread.user_messages`: where the user's own messages are (#462).
/// 3.71.0 lets Voice start with a map of what Build holds, `voice.context.v1` (#1941),
/// and answers speech the model ignored when the user asks for it, `voice.notices.v1` (#1969).
/// 3.72.0 adds transcription: a recording turned into text on the device (#556).
/// 3.73.0 adds Build's own transcription engine, installed on request (#557).
/// 3.74.0 adds live transcription on the chosen device (#689).
/// 3.75.0 adds replies to chat messages and quoted task comments (#693).
/// 3.76.0 lets durable environment creation complete with a project only (#695).
/// 3.77.0 adds fresh confirmation for project deletion (#697).
/// 3.78.0 lets Voice carry on after a network stall, `voice.clock.v1` (#2002).
/// 3.79.0 adds task comment readers and batched read updates (#713).
/// 3.80.0 adds a page’s file location and published source files (#721).
/// 3.81.0 adds scoped voice service discovery and bound selection (#2042).
/// 3.82.0 defines the opt-in dynamic model catalog (#2059).
/// 3.84.0 adds snoozing a single alert (#748).
/// 3.85.0 adds 1 GiB uploads and versioned attachment reads (#746).
/// 3.86.0 adds explicit opt-in for private voice logs (#2087).
/// 3.87.0 adds opt-in detailed project roster activity (#2131).
/// 3.88.0 lets Voice know which calls wait for an approval, `voice.approvals.v1` (#2129).
/// 3.89.0 adds optional processor temperature and clock readings and history (#2190).
/// 3.90.0 adds sealed, owner-authorized Direct HTTPS setup.
/// 3.91.0 adds workspace suspension and resume (#2196).
/// 3.92.0 adds Inbox pins on agents and tasks (#948).
/// 3.93.0 adds per-workspace automatic suspension settings (#2213).
/// 3.94.0 lets the user choose an agent's name (#949).
/// 3.95.0 adds optional project and agent icons (#950).
/// 3.96.0 adds optional encrypted spaces and project placement (#1049).
/// 3.97.0 adds signed HTTPS address suggestions and Tailscale provisioning (#956).
pub const API_VERSION: &str = "3.97.0";

/// An eligible device advertises this opt-in in the greeting and HTTP
/// Opening when it has enabled a dynamic picker.
pub const DYNAMIC_MODEL_CATALOG_CAPABILITY: &str = "models.dynamicCatalog";

/// Verbs served outside the typed v1 table. Keep this list beside the
/// capability builder so the greeting cannot silently omit a legacy verb.
pub const LEGACY_METHODS: &[&str] = &[
    "agent.attach",
    "agent.interrupt",
    "agent.start",
    "bridge.stats",
    "ping",
    "rtc.close",
    "rtc.ice",
    "rtc.offer",
    "session.hello",
    "term.ack",
    "term.attach",
    "term.close",
    "term.create",
    "term.input",
    "term.list",
    "term.resize",
];

/// Fixture-backed verbs served only by a bridge started in QA mode.
pub const QA_METHODS: &[&str] = &["stream.events", "stream.start", "stream.state"];

/// Cross-verb wire features whose availability cannot be expressed by a
/// single method name. The SPA consumes a subset as shape and behavior gates.
pub const FEATURE_CAPABILITIES: &[&str] = &[
    "inbox.pin",                          // Since 3.92.0 (#948).
    v1::voice_services::DEBUG_CAPABILITY, // Since 3.86.0, scoped to verified voice transports (#2087).
    "fs.largeUploads",                    // Since 3.85.0 (#746).
    // Since 3.81.0, only on a verified voice transport (#2042).
    v1::voice_services::CAPABILITY,
    v1::environment::PROJECT_ONLY_CREATION_CAPABILITY, // Since 3.76.0 (#695).
    "thread.replies", // Since 3.75.0: quoted replies in agent conversations (#693).
    // Since 3.74.0: live transcription on this opening (#689).
    v1::transcription_live::LIVE_CAPABILITY,
    // Since 3.73.0: installing Build's own transcription engine (#557).
    v1::transcription_engine::ENGINE_CAPABILITY,
    // Since 3.72.0: recordings turned into text on the device (#556).
    v1::transcription::TRANSCRIPTION_CAPABILITY,
    // Since 3.69.0: alerts and levels (#423).
    v1::alerts::ALERTS_CAPABILITY,
    // Since 3.62.0: snooze verbs and row facts, and conversation.complete (#344).
    INBOX_SNOOZE_CAPABILITY,
    INBOX_COMPLETE_CHAT_CAPABILITY,
    // Since 3.57.0: install the pinned Rift CLI from device settings.
    v1::rift_install::RIFT_INSTALL_CAPABILITY,
    // Since 3.56.0: last_message_at/ended_at on agent digests and
    // last_comment_at on task summaries (#1611).
    INBOX_MESSAGE_FACTS_CAPABILITY,
    v1::spaces::CAPABILITY,
    v1::icons::CAPABILITY,
    // Since 3.55.0: webhook settings (#1519), advertised once delivery is wired (#1520).
    v1::webhooks::WEBHOOKS_CAPABILITY,
    "tasks.asks",    // Since 3.51.0: pending ask comments and dismissal (#1464).
    "tasks.stalled", // Since 3.50.0: task stall markers and project thresholds (#1460).
    SECRETS_MANAGEMENT_CAPABILITY, // Since 3.49.0: settings inventory and edits (#1339).
    crate::mcp::TASK_SECRET_ATTACHMENTS, // Since 3.46.0: task secret attachment writes (#1290).
    "tasks.relationshipProgress", // Since 3.44.0: sub-task, dependent and prerequisite progress (#1309).
    TASKS_SUBTASKS_CAPABILITY,    // Since 3.43.0: sub-task placement (#1217).
    TASKS_LIST_SUBTASKS_CAPABILITY, // Since 3.43.0: sub-task selectors and counts (#1220).
    // Since 3.42.0: HTTP Opening also needs the WSS descriptor.
    "term.websocket",
    "environments.delete", // Since 3.41.0: delete empty environments from settings.
    "projects.deleteTasks", // Since 3.41.0: deliberate project and task deletion.
    "projects.deletePreview", // Since 3.77.0: preview and confirm unfinished work.
    SECRETS_ENVIRONMENT_SCOPE_CAPABILITY, // Since 3.40.0: environment secrets in settings/composer.
    "projects.archive",    // Since 3.39.0: retained archived projects and restore.
    "projects.rename",     // Since 3.39.0: project display-name edits.
    "environments.rename", // Since 3.39.0: environment display-name and settings edits.
    "environments.create", // Since 3.38.0: new environments and unused-environment discard.
    "projects.addedSources", // Since 3.38.0: folders added to a project only.
    "environments",        // Since 3.37.0: M1 environments, project creation and recovery.
    "sync.device",         // Since 3.33.0: complete leased device recovery (#995).
    "sync.projectTasks",   // Since 3.32.0: durable filtered project task recovery (#892).
    "sync.task",           // Since 3.32.0: durable opened-task head recovery (#892).
    "thread.retention",    // Since 3.25.0: inclusive generation-scoped history floors (#836).
    "bridge.epoch", // Since 3.24.0: authenticated process epochs and journal incarnation (#739).
    "unread.watchScoped", // Since 3.19.0: watched-only unread after the persisted watch baseline (#474).
    "agents.turnOpen",    // Since 3.47.0: turn_open on agent digests (#1418).
    "agents.createdBy",   // Since 3.1.0: created_by on an agent's digest (#216).
    "agents.names",
    "agents.projectWorkers", // Since 3.21.0: project_role, pinned_agent_id, include_project_workers (#532).
    "agents.projectWorkerSurfaces", // Since 3.87.0: opt-in project agent.list detail (#2131).
    "board.conversationSessions", // Since 1.28.0: a conversation row's own session_started_ms/last_activity_ms.
    "board.usageLimits",
    "bodies.pages", // Since 1.26.0: range on fs.read, git.diff, git.show, git.changeset_diff.
    "branches.finishDelete",
    "changes.bodies",
    "changes.filesHints", // Since 3.35.0: path invalidations without hidden tree bodies (#894).
    "changes.projectSources", // Since 3.21.0: project_source subscription scope and source-qualified items (#529).
    "changes.refusedKinds",
    "changes.subscriptions",
    "conversations.settings",
    "diffs.perFile",
    "errors.codes",
    "fs.treePaged",     // Since 3.35.0: bounded directory entries on demand (#894).
    "fs.mediaRawPages", // Since 1.30.0: exact binary ranges for Blob media reads, through 64 MiB.
    "fs.projectSourcePath", // Since 3.17.0: source_path refuses a moved project source (#360).
    "fs.projectSources", // Since 3.9.0: project_id + source_id on fs.tree/read/write (#359).
    "git.showPaths",    // Since 3.28.0: paths filter applied before rendering and paging (#968).
    "git.projectSources", // Since 3.21.0: project_id + source_id + source_path on the git.* verbs (#529).
    "term.projectSources", // Since 3.21.0: exact source selectors on term.create/list/attach/close (#531).
    "tasks.agentIdentities",
    "tasks.activitySessions", // Since 3.21.0: watched task activity streaks on task reads and board rows (#628).
    "tasks.assignProjectAgent", // Since 3.21.0: new_project_agent assignee, operation_id on tasks.assign (#533).
    "tasks.attachmentChunks",
    "tasks.attachments",
    "tasks.bodyPrecondition", // Since 3.10.0: expected_body_hash on tasks.update (#347).
    "tasks.commentReads",
    "tasks.commentUserMentions",
    "tasks.commentUserNotifies",
    "tasks.review.commits", // Since 3.28.0: bounded revision commit pages (#968).
    "tasks.review.commit",  // Since 3.28.0: one revision commit's first-parent diff (#968).
    "tasks.review.since",   // Since 3.28.0: tree diff from an earlier revision (#968).
    "tasks.review.anchorCommit", // Since 3.28.0: range-validated commit comment anchors (#968).
    "tasks.reviewComments", // Since 3.7.0: anchor, reply_to and opinion on task comments.
    "tasks.review.forTask", // Since 3.29.0: optional work-task parent on workspace review requests (#971).
    "tasks.review.reject", // Since 3.30.0: deciding rejection ends a review without merging (#972).
    "tasks.review.author", // Since 3.30.0: the agent responsible for acting on verdicts (#972).
    "tasks.review.verdictDelivery", // Since 3.30.0: durable verdict batches and explicit retry (#972).
    "tasks.review.snapshotRetired", // Since 3.31.0: legacy reviews are read-only and summaries identify them (#974).
    "tasks.review.pullRequests", // Since 3.15.0: PR lifecycle, summaries and sync observations (#405).
    "tasks.context",
    "tasks.createdUserMentions", // Since 1.27.0: mentions_user on an agent's created event.
    "tasks.doneSinceLeft",
    "tasks.listWatched",
    "tasks.listAttention",
    "tasks.listLinkedWorkspace",
    "tasks.listTracked",
    "tasks.listReviewMode",
    "tasks.listOrder",
    "tasks.listReadiness",
    "tasks.listExcludeAssignee",
    "tasks.listSummaries", // Since 3.26.0: bounded lightweight pages and plural filters (#890).
    "tasks.timelinePaged", // Since 3.35.0: opted-in bounded task detail/history reads (#894).
    "tasks.listPaged",     // Since 1.25.0: limit/cursor and next_cursor on tasks.list.
    "tasks.unreadCounts",  // Since 1.29.0: unread_count on a watched task (tasks.list, tasks.get).
    "tasks.waitingOnReviewApproval", // Since 3.53.0: conditional dependency edges and custody facts.
    "tasks.waitingOn", // Since 3.21.0: scoped graph, deferred assignment and bounded dependency reads (#562).
    "tasks.watching",
    "messages.context",
    "messages.fromAgent",
    "messages.taskNotices",
    "compaction.harnessThresholds", // Since 3.22.0: scoped policies and observations.
    "compaction.harnessDefault", // Since 3.58.0: "harness_default" as a scope or conversation choice.
    "models.audioInput", // Since 3.60.0: audio_input on a model that a recording reaches as sound.
    "models.installedCli", // Since 2.2.0: models.list offers what the installed CLI runs, with cli_version/unavailable; models.changed push.
    DYNAMIC_MODEL_CATALOG_CAPABILITY, // Since 3.82.0 (#2059), advertised by eligible devices.
    "params.strict",
    "requests.priority",
    "requests.receipts",
    "rtc.candidateDiagnostics", // Since 3.11.0: content-free candidate discovery diagnostics (#369).
    "rtc.clientLanCache",       // Since 3.12.0: optional client_id on rtc.offer (#372).
    "rtc.conntrackSweep",       // Since 3.12.0: bounded host-socket sweep diagnostics (#374).
    "settings.projectAgent",
    "settings.roleModels",
    "settings.workspaceLifecycle",
    "secrets.attachments", // Since 3.36.0: metadata-only secret attachments (#1003).
    "secrets.sealedUpload", // Since 3.36.0: device-sealed staged uploads (#1003).
    "secrets.metadataEvents", // Since 3.36.0: scoped metadata invalidations (#1003).
    "sources.syncBasePath", // Since 3.21.0: captured source_path on project.sync_source (#530).
    "sources.syncBase", // Since 3.3.0: sync_base/sync on source rows, sync_base on project.update_source (#267).
    "thread.attachmentChunks", // Since 1.30.0: offset/length on thread.attachment.
    "threads.dismissFailed", // Since 3.52.0: failed reviewer messages and dismissal deltas (#1480).
    "threads.leanActivity", // Since 3.20.0: activity on thread.page selects newest-only runs with exact digests (#496).
    "threads.newestDeltaPagination",
    "threads.postOperations",
    "updates.replaceDevelopmentBuild", // Since 3.5.0: can_replace_development_build, replace_development_build (#322).
    "workspaces.lifecycle",
    "workspaces.reclaimBranches",
];

pub(crate) const SECRETS_MANAGEMENT_CAPABILITY: &str = "secrets.management";
/// Environment grants and their SPA consumer ship together in wire 3.40.0.
pub const SECRETS_ENVIRONMENT_SCOPE_CAPABILITY: &str = "secrets.environmentScope";
/// Since 3.43.0: `later` and `parent_task_id` on tasks.create/update (#1217).
pub const TASKS_SUBTASKS_CAPABILITY: &str = "tasks.subtasks";
/// `last_message_at` and `ended_at` on agent digests and `last_comment_at`
/// on task summaries (#1611). Absent fields mean unknown, never zero.
pub const INBOX_MESSAGE_FACTS_CAPABILITY: &str = "inbox.messageFacts";
/// Since 3.62.0: `tasks.snooze`, `conversation.snooze`, their `unsnooze`
/// verbs, and `snooze` on task and agent rows (#344).
pub const INBOX_SNOOZE_CAPABILITY: &str = "inbox.snooze";
/// Since 3.62.0: `conversation.complete` ends a chat for the user (#344).
pub const INBOX_COMPLETE_CHAT_CAPABILITY: &str = "inbox.completeChat";
/// Since 3.43.0: `top_level`, `parent_task_id` and `later` selectors on summary
/// lists and sync scopes, and `subtasks`/`parent` on rows and tasks.get (#1220).
pub const TASKS_LIST_SUBTASKS_CAPABILITY: &str = "tasks.listSubtasks";
/// Registered methods and features withheld from the greeting.
pub const UNADVERTISED_CAPABILITIES: &[&str] = if v1::alerts::ALERTS_ENABLED {
    &[DYNAMIC_MODEL_CATALOG_CAPABILITY]
} else {
    &[
        DYNAMIC_MODEL_CATALOG_CAPABILITY,
        v1::alerts::ALERTS_CAPABILITY,
        v1::alerts::ALERT_METHODS[0],
        v1::alerts::ALERT_METHODS[1],
        v1::alerts::ALERT_METHODS[2],
        v1::alerts::ALERT_METHODS[3],
        v1::alerts::ALERT_METHODS[4],
        "alerts.snooze",
        "alerts.unsnooze",
    ]
};

/// Base session features and method names. A transport appends capabilities
/// that require its own verified authority after producing this list.
pub fn capabilities(qa_agent: bool) -> Vec<&'static str> {
    let mut names: BTreeSet<&'static str> = v1::methods().iter().map(|(name, _)| *name).collect();
    names.extend(LEGACY_METHODS.iter().copied());
    names.extend(
        FEATURE_CAPABILITIES.iter().copied().filter(|name| {
            *name != SECRETS_MANAGEMENT_CAPABILITY || v1::secrets::MANAGEMENT_ENABLED
        }),
    );
    if qa_agent {
        names.extend(QA_METHODS.iter().copied());
    }
    names
        .into_iter()
        .filter(|name| !UNADVERTISED_CAPABILITIES.contains(name))
        .filter(|name| !v1::voice_services::SCOPED_CAPABILITIES.contains(name))
        .collect()
}

/// Why a verb refused, as the wire spells it (step 2.4). A closed enum: a new
/// variant joins the next release's minor version, and a client that meets a
/// code it does not know treats it as `internal`.
///
/// `error` on the wire stays the message string in 1.x; the code, whether a
/// retry could succeed, and any structured detail ride beside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApiError {
    /// No verb by that name on this bridge; `details.method` names it.
    UnknownMethod {
        message: String,
        details: Option<Value>,
    },
    /// The params did not parse into what the verb takes.
    InvalidParams {
        message: String,
        details: Option<Value>,
    },
    /// The entity the params name is not here.
    NotFound {
        message: String,
        details: Option<Value>,
    },
    /// A file mutation would overwrite a destination without permission.
    AlreadyExists {
        message: String,
        details: Option<Value>,
    },
    /// The user locked a workspace against removal.
    Locked {
        message: String,
        details: Option<Value>,
    },
    /// Retained project data is read-only until restored.
    ProjectArchived {
        message: String,
        details: Option<Value>,
    },
    /// A stale `expected_revision` / `expected_choice_revision`; `details`
    /// carries the current value.
    Conflict {
        message: String,
        details: Option<Value>,
    },
    /// A review changed after the caller read it. Refetch before mutating.
    StaleVersion {
        message: String,
        details: Option<Value>,
    },
    /// A task body changed after the caller read it. Refetch before editing.
    StaleBody {
        message: String,
        details: Option<Value>,
    },
    /// A comment targeted a task that has finished.
    TaskTerminal { message: String },
    /// The ordered body attachment set changed after the caller read it.
    StaleSecretRefs {
        message: String,
        details: Option<Value>,
    },
    /// A backend this verb needs is not available (isolation, harness).
    Unavailable {
        message: String,
        details: Option<Value>,
    },
    /// A transient projection gap; same stable code, but safe to retry.
    RetryableUnavailable {
        message: String,
        details: Option<Value>,
    },
    /// A queue is full; the only retryable refusal.
    Busy {
        message: String,
        details: Option<Value>,
    },
    /// The client asked for an API major this bridge does not serve.
    UnsupportedVersion {
        message: String,
        details: Option<Value>,
    },
    /// A recognized feature that this bridge has not enabled.
    UnsupportedFeature { message: &'static str },
    /// The WSS terminal snapshot exceeds the supported grid or message size.
    SnapshotTooLarge,
    /// No WSS snapshot slot was available during the admission window.
    SnapshotBusy,
    /// A refusal the handler could not name more precisely.
    Internal {
        message: String,
        details: Option<Value>,
    },
}

impl ApiError {
    /// Every code, as a fixture may cite it.
    pub const CODES: [&'static str; 18] = [
        "unknown_method",
        "invalid_params",
        "not_found",
        "already_exists",
        "locked",
        "project_archived",
        "conflict",
        "stale_version",
        "stale_body",
        "task_terminal",
        "stale_secret_refs",
        "unavailable",
        "busy",
        "unsupported_version",
        "unsupported_feature",
        "snapshot_too_large",
        "snapshot_busy",
        "internal",
    ];

    pub fn unknown_method(method: &str) -> ApiError {
        ApiError::UnknownMethod {
            message: format!("unknown method: {method}"),
            details: Some(json!({ "method": method })),
        }
    }

    pub fn invalid_params(message: impl Into<String>) -> ApiError {
        ApiError::InvalidParams {
            message: message.into(),
            details: None,
        }
    }

    pub fn not_found(message: impl Into<String>) -> ApiError {
        ApiError::NotFound {
            message: message.into(),
            details: None,
        }
    }

    pub fn already_exists(message: impl Into<String>) -> ApiError {
        ApiError::AlreadyExists {
            message: message.into(),
            details: None,
        }
    }

    pub fn locked(message: impl Into<String>) -> ApiError {
        ApiError::Locked {
            message: message.into(),
            details: None,
        }
    }

    pub fn conflict(message: impl Into<String>, details: Option<Value>) -> ApiError {
        ApiError::Conflict {
            message: message.into(),
            details,
        }
    }

    pub fn unavailable(message: impl Into<String>) -> ApiError {
        ApiError::Unavailable {
            message: message.into(),
            details: None,
        }
    }

    pub fn retryable_unavailable(message: impl Into<String>) -> ApiError {
        ApiError::RetryableUnavailable {
            message: message.into(),
            details: None,
        }
    }

    pub fn busy(message: impl Into<String>) -> ApiError {
        ApiError::Busy {
            message: message.into(),
            details: None,
        }
    }

    pub fn unsupported_version(message: impl Into<String>) -> ApiError {
        ApiError::UnsupportedVersion {
            message: message.into(),
            details: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn task_secret_writes_unsupported() -> Self {
        Self::UnsupportedFeature {
            message: "Task secret writes are not supported",
        }
    }

    pub fn internal(message: impl Into<String>) -> ApiError {
        ApiError::Internal {
            message: message.into(),
            details: None,
        }
    }

    /// The wire code, snake_case.
    pub fn code(&self) -> &'static str {
        match self {
            ApiError::UnknownMethod { .. } => "unknown_method",
            ApiError::InvalidParams { .. } => "invalid_params",
            ApiError::NotFound { .. } => "not_found",
            ApiError::AlreadyExists { .. } => "already_exists",
            ApiError::Locked { .. } => "locked",
            ApiError::ProjectArchived { .. } => "project_archived",
            ApiError::Conflict { .. } => "conflict",
            ApiError::StaleVersion { .. } => "stale_version",
            ApiError::StaleBody { .. } => "stale_body",
            ApiError::TaskTerminal { .. } => "task_terminal",
            ApiError::StaleSecretRefs { .. } => "stale_secret_refs",
            ApiError::Unavailable { .. } | ApiError::RetryableUnavailable { .. } => "unavailable",
            ApiError::Busy { .. } => "busy",
            ApiError::UnsupportedVersion { .. } => "unsupported_version",
            ApiError::UnsupportedFeature { .. } => "unsupported_feature",
            ApiError::SnapshotTooLarge => "snapshot_too_large",
            ApiError::SnapshotBusy => "snapshot_busy",
            ApiError::Internal { .. } => "internal",
        }
    }

    /// Whether the same request could succeed if sent again.
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            ApiError::Busy { .. } | ApiError::SnapshotBusy | ApiError::RetryableUnavailable { .. }
        )
    }

    fn parts(&self) -> (&str, Option<&Value>) {
        match self {
            ApiError::UnsupportedFeature { message } => (message, None),
            ApiError::TaskTerminal { message } => (message, None),
            ApiError::SnapshotTooLarge => ("This screen is too large to display", None),
            ApiError::SnapshotBusy => ("Terminal snapshot is busy", None),
            ApiError::UnknownMethod { message, details }
            | ApiError::InvalidParams { message, details }
            | ApiError::NotFound { message, details }
            | ApiError::AlreadyExists { message, details }
            | ApiError::Locked { message, details }
            | ApiError::ProjectArchived { message, details }
            | ApiError::Conflict { message, details }
            | ApiError::StaleVersion { message, details }
            | ApiError::StaleBody { message, details }
            | ApiError::StaleSecretRefs { message, details }
            | ApiError::Unavailable { message, details }
            | ApiError::RetryableUnavailable { message, details }
            | ApiError::Busy { message, details }
            | ApiError::UnsupportedVersion { message, details }
            | ApiError::Internal { message, details } => (message, details.as_ref()),
        }
    }

    /// The human-readable refusal — the `error` string of 1.x.
    pub fn message(&self) -> &str {
        self.parts().0
    }

    /// Structured detail, when the code has any.
    pub fn details(&self) -> Option<&Value> {
        self.parts().1
    }

    /// The reply envelope for a refused request: the 1.0 `error` string, with
    /// the code, retryability and details beside it (additive in 1.1).
    pub fn into_reply(self, id: Value) -> Value {
        let mut reply = json!({
            "id": id,
            "ok": false,
            "error": self.message(),
            "error_code": self.code(),
            "retryable": self.retryable(),
        });
        if let Some(details) = self.details() {
            reply["details"] = details.clone();
        }
        reply
    }

    /// Name a code for a handler's bare `Err(String)`, from the messages the
    /// handlers already use: a param the verb needed (`missing required
    /// param`, `must`, `cannot be`), an entity that is not here (`unknown
    /// <thing>`), and `internal` for everything else — which a test counts,
    /// so the list shrinks over time.
    pub fn classify(message: String) -> ApiError {
        if let Some(error) = secret_refusal(&message) {
            return error;
        }
        if let Some(error) = crate::app::AppState::decode_file_error(&message) {
            return error;
        }
        if let Some(error) = v1::reviews::errors::decode(&message) {
            return error;
        }
        if let Some(error) = v1::webhooks::refusal(&message) {
            return error;
        }
        let sentence = Self::unlabelled(&message);
        if sentence.starts_with("Task #")
            && sentence.ends_with("Change its status to an active status before commenting.")
        {
            return ApiError::TaskTerminal { message };
        }
        if matches!(
            sentence,
            crate::workspace::LOCKED_REFUSAL | crate::workspace::SUSPENDED_REMOVAL_REFUSAL
        ) {
            return ApiError::locked(message);
        }
        if let Some(error) = review_refusal(sentence) {
            return error;
        }
        if sentence.starts_with("missing required param")
            || sentence.starts_with("missing scope")
            || sentence.starts_with("provide exactly one of")
            || sentence.contains(" must ")
            || sentence.contains(" cannot be ")
        {
            return ApiError::invalid_params(message);
        }
        if sentence.starts_with("unknown ") && !sentence.starts_with("unknown method") {
            return ApiError::not_found(message);
        }
        if unavailable_refusal(sentence) {
            return ApiError::unavailable(message);
        }
        // A refusal a deferred verb decided under the lock after its work ran
        // off it: `workspace.reclaim` reads its holds again once Git is
        // measured.
        if sentence.starts_with(crate::reclaim::REFUSAL) {
            return ApiError::conflict(message, None);
        }
        if sentence == crate::app::NOT_GIT_SOURCE {
            return ApiError::invalid_params(message);
        }
        if sentence.contains("deletion-pending")
            || sentence.starts_with("stale thread_id")
            || sentence.starts_with("stale unversioned mutation")
            || sentence == crate::app::MOVED_SOURCE
            || sentence == crate::app::MOVED_GIT_SOURCE
            || sentence == crate::app::MOVED_TERMINAL_SOURCE
            || sentence.starts_with(crate::app::SOURCE_SHELLS_LIVE)
            || sentence == crate::app::PINNED_AGENT_STAYS
        {
            return ApiError::conflict(message, None);
        }
        if sentence.contains("conversation is being cleared")
            || sentence.contains("process is still stopping")
            || sentence.contains("session delivery is in progress")
            || sentence.contains("native history became shared")
            || sentence == crate::app::SOURCE_TERMINAL_BUSY
            || sentence == crate::reclaim::BUSY
            || sentence == crate::reclaim::RESERVED
        {
            return ApiError::busy(message);
        }
        ApiError::internal(message)
    }

    /// The sentence behind a verb's own label: some handlers write
    /// `entity.mute: unknown entity run-7`, and the label is not the refusal.
    fn unlabelled(message: &str) -> &str {
        match message.split_once(": ") {
            Some((label, rest))
                if label.contains('.') && !label.contains(' ') && !rest.is_empty() =>
            {
                rest
            }
            _ => message,
        }
    }
}

impl From<String> for ApiError {
    fn from(message: String) -> ApiError {
        if let Some(error) = crate::api::v1::reviews::errors::decode(&message) {
            if error.code() == "project_archived" {
                return error;
            }
        }
        ApiError::internal(message)
    }
}

/// Secret work returns closed codes across the deferred boundary; never
/// include decrypted payloads or storage diagnostics in public errors.
fn secret_refusal(message: &str) -> Option<ApiError> {
    let error = match message {
        "project_archived" => ApiError::ProjectArchived {
            message: message.into(),
            details: None,
        },
        "secret_invalid" => ApiError::invalid_params(message),
        "stale_secret_refs" => ApiError::StaleSecretRefs {
            message: "The task's secret attachments changed. Refresh the task before editing it."
                .into(),
            details: None,
        },
        "secret_conflict" | "edit_abandoned" => ApiError::conflict(message, None),
        "secret_limit" => ApiError::busy(message),
        "secret_unavailable"
        | "secret_expired"
        | "secret_revoked"
        | "secret_clock_rollback"
        | "secret_io"
        | "secret_database"
        | "unauthorized" => ApiError::unavailable(message),
        _ => return None,
    };
    Some(error)
}

/// Review service errors cross the off-lock drain as strings, just like Git
/// errors. Keep their stable prefixes and the version refusal in one place.
fn review_refusal(message: &str) -> Option<ApiError> {
    if message.starts_with("stale_version:") {
        return Some(ApiError::StaleVersion {
            message: message.into(),
            details: None,
        });
    }
    if message == "Source unavailable" {
        return Some(ApiError::unavailable(message));
    }
    if message.starts_with("review ") && message.ends_with("is already completed") {
        return Some(ApiError::conflict(message, None));
    }
    if message.starts_with("invalid base override")
        || message.starts_with("invalid review")
        || message.starts_with("review completion needs")
    {
        return Some(ApiError::invalid_params(message));
    }
    None
}

/// One reply envelope for both outcomes, so the success shape and the refusal
/// shape are written in exactly one place.
pub fn reply(id: Value, result: Result<Value, ApiError>) -> Value {
    match result {
        Ok(result) => json!({ "id": id, "ok": true, "result": result }),
        Err(error) => error.into_reply(id),
    }
}

fn unavailable_refusal(sentence: &str) -> bool {
    sentence.starts_with(crate::github::REFUSAL)
        || sentence.starts_with("Rift isolation is unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_greeting_advertises_the_bounded_host_socket_sweep() {
        assert!(capabilities(false).contains(&"rtc.conntrackSweep"));
    }

    #[test]
    fn the_api_version_is_three_dot_separated_integers() {
        let parts: Vec<&str> = API_VERSION.split('.').collect();
        assert_eq!(parts.len(), 3, "{API_VERSION}");
        for part in parts {
            assert!(
                part.parse::<u64>().is_ok(),
                "{part:?} in {API_VERSION} is not an integer"
            );
        }
    }

    #[test]
    fn error_codes_are_snake_case_and_busy_is_retryable() {
        let errors = [
            ApiError::unknown_method("x"),
            ApiError::invalid_params("m"),
            ApiError::not_found("m"),
            ApiError::already_exists("m"),
            ApiError::locked("m"),
            ApiError::ProjectArchived {
                message: "m".into(),
                details: None,
            },
            ApiError::conflict("m", None),
            ApiError::StaleVersion {
                message: "m".into(),
                details: None,
            },
            ApiError::StaleBody {
                message: "m".into(),
                details: None,
            },
            ApiError::TaskTerminal {
                message: "m".into(),
            },
            ApiError::StaleSecretRefs {
                message: "m".into(),
                details: None,
            },
            ApiError::unavailable("m"),
            ApiError::busy("m"),
            ApiError::unsupported_version("m"),
            ApiError::task_secret_writes_unsupported(),
            ApiError::SnapshotTooLarge,
            ApiError::SnapshotBusy,
            ApiError::internal("m"),
        ];
        assert_eq!(errors.len(), ApiError::CODES.len());
        for (error, code) in errors.iter().zip(ApiError::CODES) {
            assert_eq!(error.code(), code);
            assert_eq!(error.retryable(), matches!(code, "busy" | "snapshot_busy"));
        }
    }

    #[test]
    fn the_refusal_envelope_keeps_the_string_and_adds_the_code() {
        let reply = ApiError::unknown_method("changes.subscribe").into_reply(json!("r12"));
        assert_eq!(
            reply,
            json!({
                "id": "r12", "ok": false,
                "error": "unknown method: changes.subscribe",
                "error_code": "unknown_method", "retryable": false,
                "details": { "method": "changes.subscribe" }
            })
        );
        let bare = ApiError::internal("boom").into_reply(json!(1));
        assert!(bare.get("details").is_none());
        assert_eq!(bare["error_code"], "internal");
        assert_eq!(
            ApiError::already_exists("destination exists").into_reply(json!(2)),
            json!({
                "id": 2, "ok": false, "error": "destination exists",
                "error_code": "already_exists", "retryable": false
            })
        );
    }

    #[test]
    fn deferred_secret_errors_keep_their_closed_public_classification() {
        for (message, code) in [
            ("project_archived", "project_archived"),
            ("secret_invalid", "invalid_params"),
            ("secret_conflict", "conflict"),
            ("secret_limit", "busy"),
            ("secret_unavailable", "unavailable"),
            ("secret_expired", "unavailable"),
            ("secret_revoked", "unavailable"),
            ("secret_clock_rollback", "unavailable"),
            ("secret_io", "unavailable"),
            ("secret_database", "unavailable"),
            ("unauthorized", "unavailable"),
        ] {
            let error = ApiError::classify(message.into());
            assert_eq!(error.code(), code, "{message}");
            assert_eq!(error.message(), message);
            assert_eq!(error.retryable(), message == "secret_limit");
        }
        assert_eq!(
            ApiError::classify("secret_invalid: diagnostic".into()).code(),
            "internal"
        );
    }

    #[test]
    fn classify_reads_past_a_verb_label_and_names_a_scope_complaint() {
        assert_eq!(
            ApiError::classify("entity.mute: unknown entity run-7".into()).code(),
            "not_found"
        );
        assert_eq!(
            ApiError::classify(
                "provide exactly one of project_id, run_id, or project_id + worktree_id".into()
            )
            .code(),
            "invalid_params"
        );
        // A label is a verb name, not any prefix: a sentence with a colon in it
        // is still read whole.
        assert_eq!(
            ApiError::classify("git switch failed: unknown ref".into()).code(),
            "internal"
        );
    }

    #[test]
    fn a_bare_string_error_is_internal_and_classify_names_the_common_ones() {
        assert_eq!(ApiError::from("boom".to_string()).code(), "internal");
        assert_eq!(
            ApiError::classify("missing required param: paths".into()).code(),
            "invalid_params"
        );
        assert_eq!(
            ApiError::classify("unknown project_id".into()).code(),
            "not_found"
        );
        assert_eq!(
            ApiError::classify("nothing staged to commit".into()).code(),
            "internal"
        );
    }
}
