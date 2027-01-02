//! The Build MCP server — the one way an agent talks *to* Build.
//!
//! Spawned per session over stdio (`build-bridge mcp --task <id>`), the owner id
//! baked into the transport: no shared server, no auth, no ambiguity. The
//! `--task` flag stays opaque across the plan/run split — the id is a plan id or
//! a run id, and the daemon routes each completion report by owner lookup (plans
//! map, then runs map). It exposes one conversation tool whose terminal
//! statuses double as the completion report. Everything here is hand-rolled
//! newline-delimited JSON-RPC 2.0 — the MCP stdio framing — so the surface stays
//! minimal and the parsing stays testable.

use std::io::{BufRead, Write};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::alert::words::{ASK_STAYS_OPEN, PLAIN_UPDATE_OR_ASK, POST_ONLY, WAITING_AND_BLOCKED};
use crate::alert::{AlertDraft, AttentionLevel};
use crate::renamed_ids::current_id;
use crate::templates::USER_ASK_NOTE;

const TITLE_GUIDANCE: &str = "Keep the title short and glanceable, aiming for roughly 3–7 words. Lead with the overall idea; add brief context only where necessary. Put details in the body. For example, replace \"Project settings as a full settings view with secrets management (project + agent secrets), per-agent secrets view, editable secrets\" with \"Project Settings Refactor w/ Secrets Editor\".";

/// The shared note every body a person reads ends with (#229): how to link a
/// Build thing in it. The shapes are spa/src/core/markdownRefs.js's; the
/// full note with an example of each is templates/notes/link_markup.md.
macro_rules! reference_shapes_note {
    () => {
        " Link Build things by reference: `#42`, `#42/c/<comment-id>`, `@agent:<agent-id>`, `@workspace:<name or id>`, `@project:<name or id>`, `[[<workspace>:<path>#L10]]`, `[[<workspace>:commit:<sha>]]`, `[[<workspace>:commit:<sha>:<path>#L42]]` for a file’s diff in a workspace commit, `[[#<task>:r<N>:<range>:<dir>:<path>#L42]]` for a review diff. In diff links the anchor is optional: `#L42` names a new-side line, `#old-L42` an old-side line. Review ranges are `all`, `since`, or `commit/<sha>`; omit `<dir>:` only when the review has one directory. Copy `<dir>` from `get_review` or `read_review` exactly as given, including any `:`; an encoded token (`:` as `%3A`, `%` as `%25`) also works. When the path contains `:`, include `<dir>` explicitly."
    };
}
#[cfg(test)]
const REFERENCE_SHAPES_NOTE: &str = reference_shapes_note!();

/// The tools whose `body` a person reads, and so carries the note above.
#[cfg(test)]
const READABLE_BODIES: &[&str] = &[
    "post_thread_message",
    "comment_task",
    "create_task",
    "message_agent",
    "message_workspace_agent",
];

mod alert_tools;
mod client;
mod compaction;
pub(crate) mod control_timing;
mod library_tools;
mod model_tools;
mod reviews;
pub(crate) mod task_secret;
mod waiting_on;
mod webhook_tools;

pub use client::request_daemon;

/// The private socket can confirm delivery of these replies. Check the same
/// serialized action on both ends without decoding a second writer payload.
pub(crate) fn may_return_comment(request: &Value) -> bool {
    matches!(
        request["action"].as_str(),
        Some(
            "tracker_get_task"
                | "search_conversation"
                | "tracker_read_comment"
                | "tracker_assign_task"
                | "tracker_retry_task_delivery"
                | "tracker_comment_task"
                | "tracker_review_comment_task"
                | "tracker_comment_task_with_secrets"
                | "list_alerts"
                | "answer_alert"
                | "clear_alert"
                | "surface_alert"
        )
    )
}

/// The protocol version this server advertises when a client omits one.
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";

pub(crate) const TASK_SECRET_ATTACHMENTS: &str = "tasks.secretAttachments";
pub(crate) const TASK_APPROVAL_EDGES: &str = "tasks.waitingOnReviewApproval";
pub(crate) const OPENCODE_AGENT_CREATION: &str = "agents.create.opencode";
pub(crate) const PI_RPC_AGENT_CREATION: &str = "agents.create.pi_rpc";
const TASK_APPROVAL_EDGES_UNAVAILABLE: &str =
    "Update the Build daemon to use conditional prerequisites.";
pub(crate) const TASK_SECRET_MCP_UNAVAILABLE: &str = "MCP task secret attachments are unavailable";

/// The agent's claim about how its turn ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DoneStatus {
    /// The objective is met (a claim, not a verdict — the human gate decides).
    Completed,
    /// The agent cannot proceed and is saying why.
    Blocked,
    /// The agent tried and asserts the approach did not work.
    Failed,
}

/// Whether a message ends the current turn or describes an in-progress one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
enum MessageStatus {
    #[serde(alias = "complete")]
    Complete,
    #[serde(alias = "blocked")]
    Blocked,
    #[serde(alias = "waiting")]
    Waiting,
    #[serde(alias = "working")]
    Working,
}

impl MessageStatus {
    /// The report a terminal message makes, or `None` for a progress note or
    /// a question: only `Complete` and `Blocked` hand the turn back.
    fn report(self) -> Option<DoneStatus> {
        match self {
            MessageStatus::Complete => Some(DoneStatus::Completed),
            MessageStatus::Blocked => Some(DoneStatus::Blocked),
            MessageStatus::Waiting | MessageStatus::Working => None,
        }
    }
}

#[derive(Debug, Deserialize)]
struct SendMessageArgs {
    status: MessageStatus,
    body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InternalFailureKind {
    ManagedCompactionUnavailable,
}

/// A terminal message — the typed completion event the lifecycle consumes.
///
/// It carries no phase: the session that sent it already is one. A plan
/// session's report is a plan report, a run's is a run report, a router's is
/// a routing report — the daemon routes by owner, so the agent never has to
/// say which, and cannot say the wrong thing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DoneReport {
    pub status: DoneStatus,
    pub summary: String,
    /// Exact visible message carrying this report, filled after a successful
    /// post. Internal correlation only; never part of the MCP wire shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Bridge-only attribution. A serialized agent report cannot forge it.
    #[serde(skip)]
    pub(crate) failure_kind: Option<InternalFailureKind>,
}

impl DoneReport {
    pub fn new(status: DoneStatus, summary: impl Into<String>) -> DoneReport {
        DoneReport {
            status,
            summary: summary.into(),
            message_id: None,
            failure_kind: None,
        }
    }
}

/// The result of handling one JSON-RPC message: a line to write back (absent for
/// notifications) and a `done` report to forward to the daemon, if one was made.
#[derive(Debug, Default)]
pub struct Handled {
    /// The JSON-RPC reply to write to stdout, or `None` for a notification.
    pub reply: Option<String>,
    /// A validated `done` the lifecycle should consume, if this message was one.
    pub report: Option<DoneReport>,
    /// A thread operation the stdio adapter executes against the owning daemon
    /// entity before it can write the JSON-RPC reply.
    pub action: Option<BridgeAction>,
    action_id: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum BridgeAction {
    #[cfg(test)]
    TaskSecretProbe {
        topic: String,
    },
    PostThreadMessage {
        /// Whether the agent keeps working after this post (a progress note)
        /// rather than handing the turn back. See the tool description.
        still_working: bool,
        /// Whether the turn ends here for an answer, which takes an ask.
        #[serde(default)]
        waiting: bool,
        /// Whether the work cannot go on, which its owner hears at any level.
        #[serde(default)]
        blocked: bool,
        body: String,
        /// What it pins above the reader's composer, checked against the body.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alert: Option<AlertDraft>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Value>,
    },
    /// Ask the agent's own conversation history a question. Read-only, and
    /// scoped by the daemon to what this agent may read.
    SearchConversation {
        query: crate::thread::ConversationQuery,
    },
    /// Name what this conversation is about: a 2-4 word objective the header
    /// wears in place of the harness name. Already normalized — trimmed, one
    /// space between words — by the tool boundary.
    SetTopic {
        topic: String,
    },
    /// Say what to CALL this agent: a short, meaningful name that replaces
    /// "Agent 1" everywhere it is drawn. Already normalized — trimmed, one
    /// space between words — by the tool boundary; the daemon still has the
    /// last word on whether it is taken.
    SetName {
        name: String,
    },
    /// Supply the missing label of the calling coding agent's workspace.
    SetWorkspaceName {
        name: String,
    },
    /// Compact this agent's own session once its current turn ends, keeping
    /// what `instructions` names. Every agent with a session.
    CompactSelf {
        instructions: String,
    },
    /// Compact another agent of this project's session: now between its
    /// turns, else when its current one ends. Project only.
    CompactAgent {
        agent_id: String,
        instructions: String,
    },
    /// Change an existing agent's model on its live session. Project only.
    SetAgentModel {
        agent_id: String,
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    /// Register a webhook that delivers to the calling agent, in its project.
    /// The handler script is an absolute path, pinned by the bridge.
    CreateWebhook {
        label: String,
        script: String,
    },
    /// Delete one of the calling agent's own webhooks.
    DeleteWebhook {
        hook_id: String,
    },
    /// Keep a file as an asset of the calling agent's project, or as the next
    /// version of one.
    PublishAsset {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        asset_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// Publish the page in a folder to the calling agent's project.
    PublishPage {
        path: String,
    },
    /// The project's pages and assets.
    ListProjectLibrary,
    /// Take a page out of the project. Its assets stay.
    RemovePage {
        page_id: String,
    },
    /// The alerts the calling agent raised or holds, or those raised on an
    /// agent or task it owns.
    ListAlerts {
        held: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        /// Ended ones too, not only the open.
        all: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<String>,
    },
    /// Answer an ask the calling agent holds.
    AnswerAlert {
        alert_id: String,
        answer: crate::alert::AlertAnswer,
    },
    /// Pass an alert the calling agent holds up toward the user.
    SurfaceAlert {
        alert_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    /// Take back an alert the calling agent raised, or dismiss one it holds.
    ClearAlert {
        alert_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// Every harness this bridge can run, with its models and efforts, and
    /// which of them are installed here. Dynamic offers, when present, carry
    /// their own discovery and provider availability under dynamic_harnesses.
    /// A positive dropped_models count leaves absent choices unresolved.
    ListHarnesses,
    /// Every project on this device. Router only.
    ListProjects,
    /// The branches and tasks in flight, as a digest. Router only.
    ListWork,
    /// One work item's conversation, read-only. Router only.
    ReadConversation {
        entity_id: String,
        agent_id: Option<String>,
        limit: usize,
    },
    /// Put an agent on a branch with an instruction. Router only.
    DispatchBranch {
        project_id: String,
        branch: Option<String>,
        name: String,
        instruction: String,
        rationale: Option<String>,
    },
    /// Ask the user the one question that unblocks a routing decision, with up
    /// to three concrete choices offered beside it. Router only.
    AskUser {
        question: String,
        options: Vec<crate::capture::CaptureOptionDraft>,
    },
    /// A router status message shown on the capture itself.
    RouterMessage {
        body: String,
        waiting: bool,
    },
    /// The workspaces of the project this agent belongs to. Project only, and
    /// read-only: which project is asked about comes from the agent's owner.
    ListWorkspaces,
    /// Current effective sources of the caller's project, including ownership
    /// scope. Project only; neither selector comes from arguments.
    ListProjectSources,
    /// The agents on one of this project's workspaces. Project only, and
    /// read-only.
    ListWorkspaceAgents {
        workspace_id: String,
    },
    /// Cut a workspace in this agent's project. Project only. There is no
    /// project field: which project it is cut in comes from the owner binding,
    /// so the agent cannot ask for one in a project it is not the agent of.
    CreateWorkspace {
        name: String,
        isolation: Option<String>,
    },
    /// Put an agent on one of this project's workspaces. Project only. The
    /// workspace is checked against the owner binding, so the only workspaces
    /// reachable are this project's.
    AddWorkspaceAgent {
        workspace_id: String,
        /// How much of it reaches the user; muted when absent.
        level: Option<AttentionLevel>,
        /// The harness the agent runs on; the account's default when absent.
        harness: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        /// What to call it. Whoever cuts an agent for a piece of work can name
        /// that work better than the agent can before it has read anything.
        name: Option<String>,
        /// What the agent is to BE, and — when it matters — how much
        /// direction it should need. The user has chosen a model for each
        /// role, so asking for one is how a caller gets that choice.
        role: Option<String>,
        capability: Option<String>,
    },
    /// The agents of this agent's own project's conversation: the pinned
    /// coordinator and every worker below it. On both working surfaces, and
    /// read-only; which project comes from the caller's binding.
    ListProjectAgents,
    /// Put one more worker on this agent's own project's conversation. On both
    /// working surfaces. Always a worker: the bridge alone makes the
    /// coordinator, so no argument names a purpose.
    AddProjectAgent {
        /// How much of it reaches the user; muted when absent.
        level: Option<AttentionLevel>,
        harness: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        name: Option<String>,
        role: Option<String>,
        capability: Option<String>,
    },
    /// Take an agent off one of this project's workspaces. Project only.
    RemoveWorkspaceAgent {
        workspace_id: String,
        agent_id: String,
    },
    /// Say something to another agent of this project, by its id. On every
    /// surface that has a conversation, because every agent has to be able to
    /// answer the ones that write to it.
    MessageAgent {
        agent_id: String,
        body: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<Value>,
    },
    /// Say something to an agent on one of this project's workspaces. Project
    /// only. Naming no agent is that workspace's primary one. A thin alias for
    /// [`BridgeAction::MessageAgent`] addressed by workspace rather than by id.
    MessageWorkspaceAgent {
        workspace_id: String,
        agent_id: Option<String>,
        body: String,
    },
    /// Take one of this project's workspaces away. Project only.
    DeleteWorkspace {
        workspace_id: String,
    },
    /// One more folder on this agent's project. Project only. There is no
    /// project field: which project gains it comes from the owner binding.
    AddProjectSource {
        path: Option<String>,
        remote: Option<String>,
        name: Option<String>,
        base_branch: Option<String>,
    },
    /// Take a folder off this agent's project. Project only.
    RemoveProjectSource {
        source_id: String,
    },
    /// One more folder on the calling agent's environment. Project only;
    /// the environment is derived from the bound project, never an argument.
    AddEnvironmentSource {
        path: Option<String>,
        remote: Option<String>,
        name: Option<String>,
        base_branch: Option<String>,
    },
    /// Unlink a source from the calling agent's environment. Project only.
    RemoveEnvironmentSource {
        source_id: String,
    },
    /// Remove a workspace whose work is somewhere else and whose tasks are
    /// finished (#135). Project only: what becomes of a quiet workspace is
    /// the project agent's call.
    ReclaimWorkspace {
        workspace_id: String,
    },
    /// Keep the workspace and recoverable Git state while freeing checkout space.
    SuspendWorkspace {
        workspace_id: String,
    },
    /// Set whether the daily check may suspend one of this project's workspaces.
    SetWorkspaceAutoSuspend {
        workspace_id: String,
        enabled: bool,
    },
    /// Restore a suspended workspace at the same paths.
    ResumeWorkspace {
        workspace_id: String,
    },
    /// One more directory in one of this project's workspaces. Project only.
    AddWorkspaceDirectory {
        workspace_id: String,
        source_id: Option<String>,
        path: Option<String>,
        remote: Option<String>,
        name: Option<String>,
    },
    /// Take a directory out of one of this project's workspaces. Project only.
    RemoveWorkspaceDirectory {
        workspace_id: String,
        directory_id: String,
    },

    // ---------------------------------------------------- task tracker ---
    // The per-project task tracker (spec: Tasks), on the coding and project
    // surfaces alike. Every one of them is `Tracker`-prefixed, the name the
    // tracker's actions have carried since the router's own `CreateTask` went
    // with the retired plan flow.
    //
    // None of these takes a project or an author. The scope is the calling
    // agent's own project, and the author is the calling agent; a call that
    // carries either anyway is parsed as though it had not.
    /// One bounded page of this agent's project tasks, narrowed.
    TrackerListTasks {
        state: Option<String>,
        status: Option<String>,
        label: Option<String>,
        limit: Option<u64>,
        cursor: Option<String>,
    },
    /// One task and its whole timeline.
    TrackerGetTask {
        task_id: String,
    },
    /// One comment, by the id a notice named. What a notice deliberately does
    /// not carry, for an agent that decides it cares.
    TrackerReadComment {
        comment_id: String,
    },
    /// File one.
    TrackerCreateTask {
        title: String,
        body: Option<String>,
        status: Option<String>,
        labels: Vec<String>,
        priority: Option<String>,
        /// Files to file WITH the task, as `{path, name?}` — the same shape a
        /// message carries them in, so an agent hands on what the user sent it
        /// by passing the path it was given.
        attachments: Vec<Value>,
        /// And put the caller on the task's trackers. Absent means YES here
        /// and nowhere else: an agent that files a task almost always wants
        /// to know how it goes.
        track: Option<bool>,
        /// How much of it reaches the user; muted when absent.
        level: Option<AttentionLevel>,
        /// Where it goes: under a parent, and in or out of Later (#1217).
        /// `default` so an action serialised before placement existed reads
        /// as one that asked nothing.
        #[serde(default)]
        placement: crate::tracker::Placement,
    },
    TrackerWithWaitingOn {
        wrapped: Box<BridgeAction>,
        waiting_on: Vec<crate::store::WaitingOnEdge>,
    },
    TrackerUnlinkWaitingOn {
        task_id: String,
        waiting_on: Vec<String>,
        track: Option<bool>,
    },
    TrackerTaskDependents {
        task_id: String,
        limit: Option<u64>,
        cursor: Option<String>,
    },
    TrackerRetryTaskDelivery {
        task_id: String,
        retry_deferred_id: String,
        track: Option<bool>,
    },
    TrackerCreateTaskWithSecrets(task_secret::Write),
    TrackerCommentTaskWithSecrets(task_secret::Write),
    TrackerAttachTaskSecrets(task_secret::Attach),
    /// Say something on one, with typed references fenced by what it is about.
    TrackerCommentTask {
        task_id: String,
        body: String,
        /// The same, said with the comment.
        attachments: Vec<Value>,
        refs: Vec<crate::thread::ThreadLink>,
        track: Option<bool>,
        alert: Option<AlertDraft>,
    },
    /// A comment carrying saved review context; kept separate so existing
    /// callers of the plain comment action retain their simple shape.
    TrackerReviewCommentTask {
        task_id: String,
        body: String,
        attachments: Vec<Value>,
        refs: Vec<crate::thread::ThreadLink>,
        track: Option<bool>,
        alert: Option<AlertDraft>,
        anchor: Option<crate::tracker::ReviewCommentAnchor>,
        reply_to: Option<String>,
        opinion: Option<crate::tracker::ReviewOpinion>,
    },
    /// Hand one over, which starts whoever gets it.
    ///
    /// The assignee is carried whole rather than as five sets of fields: the
    /// five kinds have different shapes, and the daemon's own parse is the one
    /// place that reads them and names each refusal.
    TrackerAssignTask {
        assignee: Value,
        task_id: String,
        note: Option<String>,
        track: Option<bool>,
    },
    /// Move one to another column.
    TrackerMoveTask {
        task_id: String,
        status: String,
        track: Option<bool>,
    },
    /// Add and remove labels on an existing task.
    TrackerLabelTask {
        task_id: String,
        add: Vec<String>,
        remove: Vec<String>,
        track: Option<bool>,
    },
    /// Close one.
    TrackerCloseTask {
        task_id: String,
        reason: Option<String>,
        track: Option<bool>,
    },
    /// Start or stop hearing about a task. Which agent is the CALLER: a
    /// tool cannot subscribe somebody else, the way it cannot sign a comment
    /// as somebody else, so neither carries an agent id.
    TrackerTrackTask {
        task_id: String,
    },
    TrackerUntrackTask {
        task_id: String,
    },
    /// Record what one is about.
    TrackerLinkTask {
        task_id: String,
        workspace_id: Option<String>,
        branch: Option<String>,
        commit: Option<String>,
        conversation_id: Option<String>,
        parent_task_id: Option<String>,
        track: Option<bool>,
    },
    /// Put one under another, back at the top, or in or out of Later
    /// (#1217).
    TrackerPlaceTask {
        task_id: String,
        #[serde(default)]
        placement: crate::tracker::Placement,
        track: Option<bool>,
    },
    /// Review metadata and its saved directory snapshots.
    TrackerGetReview {
        task_id: String,
    },
    /// Read a saved directory's changes, full tree, or file blob.
    TrackerReadReview {
        task_id: String,
        snapshot_id: String,
        directory_id: String,
        mode: crate::reviews::read::ReviewReadMode,
        path: Option<String>,
        paths: Vec<String>,
        #[serde(default)]
        commit: Option<String>,
        #[serde(default)]
        from_snapshot_id: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
        #[serde(default)]
        cursor: Option<String>,
        patch: bool,
        range: Option<crate::body_page::FileRange>,
    },
    /// Open a PR task from a managed workspace in the caller's project.
    TrackerOpenReview {
        params: crate::api::v1::reviews::ReviewOpenParams,
    },
    /// Unwind an unpublished PR opening from its saved request.
    TrackerCancelReviewOpening {
        params: crate::api::v1::reviews::ReviewCancelOpeningParams,
    },
    /// Publish the selected bound PR branches with explicit head leases.
    TrackerPushReview {
        params: crate::api::v1::reviews::ReviewPushParams,
    },
    /// Change selected PR comparison branches.
    TrackerUpdateReviewBase {
        params: crate::api::v1::reviews::ReviewUpdateParams,
    },
    /// Integrate a published PR snapshot into its recorded base branches.
    TrackerMergeReview {
        params: crate::api::v1::reviews::ReviewMergeParams,
    },
    TrackerCloseReview {
        params: crate::api::v1::reviews::ReviewCloseParams,
    },
    TrackerReopenReview {
        params: crate::api::v1::reviews::ReviewVersionParams,
    },
    TrackerRefreshReview {
        params: crate::api::v1::reviews::ReviewVersionParams,
    },
    TrackerRetryReviewDelivery {
        params: crate::api::v1::reviews::ReviewRetryDeliveryParams,
    },
}

/// The choices an `ask_user` call offered beside its question. Absent reads as
/// none — a question with no options is the question this surface started with.
/// Whether the offer is a legal one is Build's to say, not this parser's.
fn ask_options(arguments: &Value) -> Result<Vec<crate::capture::CaptureOptionDraft>, String> {
    match arguments.get("options") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(options) => {
            serde_json::from_value(options.clone()).map_err(|error| format!("options: {error}"))
        }
    }
}

/// How many conversation items `read_conversation` returns when the router does
/// not say.
const DEFAULT_CONVERSATION_LIMIT: usize = 40;

/// The most it will return however much the router asks for: the router is
/// triaging, not reading the whole history of a branch.
const MAX_CONVERSATION_LIMIT: usize = 200;

impl BridgeAction {
    /// The tool this action came from, for errors that have to name it.
    pub fn tool_name(&self) -> &'static str {
        match self {
            BridgeAction::PostThreadMessage { .. } => "post_thread_message",
            BridgeAction::SearchConversation { .. } => "search_conversation",
            BridgeAction::SetTopic { .. } => "set_topic",
            BridgeAction::SetName { .. } => "set_name",
            BridgeAction::SetWorkspaceName { .. } => "set_workspace_name",
            #[cfg(test)]
            BridgeAction::TaskSecretProbe { .. } => "task_secret_probe",
            BridgeAction::CompactSelf { .. } => "compact_self",
            BridgeAction::CompactAgent { .. } => "compact_agent",
            BridgeAction::SetAgentModel { .. } => "set_agent_model",
            BridgeAction::CreateWebhook { .. } => webhook_tools::CREATE_TOOL,
            BridgeAction::DeleteWebhook { .. } => webhook_tools::DELETE_TOOL,
            BridgeAction::PublishAsset { .. } => library_tools::PUBLISH_ASSET,
            BridgeAction::PublishPage { .. } => library_tools::PUBLISH_PAGE,
            BridgeAction::ListProjectLibrary => library_tools::LIST_LIBRARY,
            BridgeAction::RemovePage { .. } => library_tools::REMOVE_PAGE,
            BridgeAction::ListAlerts { .. } => alert_tools::LIST,
            BridgeAction::AnswerAlert { .. } => alert_tools::ANSWER,
            BridgeAction::SurfaceAlert { .. } => alert_tools::SURFACE,
            BridgeAction::ClearAlert { .. } => alert_tools::CLEAR,
            BridgeAction::ListHarnesses => "list_harnesses",
            BridgeAction::ListProjects => "list_projects",
            BridgeAction::ListWork => "list_work",
            BridgeAction::ReadConversation { .. } => "read_conversation",
            BridgeAction::DispatchBranch { .. } => "dispatch_branch",
            BridgeAction::AskUser { .. } => "ask_user",
            BridgeAction::RouterMessage { .. } => "post_thread_message",
            BridgeAction::ListWorkspaces => "list_workspaces",
            BridgeAction::ListProjectSources => "list_project_sources",
            BridgeAction::ListWorkspaceAgents { .. } => "list_workspace_agents",
            BridgeAction::CreateWorkspace { .. } => "create_workspace",
            BridgeAction::AddWorkspaceAgent { .. } => "add_workspace_agent",
            BridgeAction::RemoveWorkspaceAgent { .. } => "remove_workspace_agent",
            BridgeAction::ListProjectAgents => "list_project_agents",
            BridgeAction::AddProjectAgent { .. } => "add_project_agent",
            BridgeAction::MessageAgent { .. } => "message_agent",
            BridgeAction::MessageWorkspaceAgent { .. } => "message_workspace_agent",
            BridgeAction::DeleteWorkspace { .. } => "delete_workspace",
            BridgeAction::AddProjectSource { .. } => "add_project_source",
            BridgeAction::RemoveProjectSource { .. } => "remove_project_source",
            BridgeAction::AddEnvironmentSource { .. } => "add_environment_source",
            BridgeAction::RemoveEnvironmentSource { .. } => "remove_environment_source",
            BridgeAction::ReclaimWorkspace { .. } => "reclaim_workspace",
            BridgeAction::SuspendWorkspace { .. } => "suspend_workspace",
            BridgeAction::ResumeWorkspace { .. } => "resume_workspace",
            BridgeAction::SetWorkspaceAutoSuspend { .. } => "set_workspace_auto_suspend",
            BridgeAction::AddWorkspaceDirectory { .. } => "add_workspace_directory",
            BridgeAction::RemoveWorkspaceDirectory { .. } => "remove_workspace_directory",
            // The task tracker's twelve, on both working surfaces.
            BridgeAction::TrackerListTasks { .. } => "list_tasks",
            BridgeAction::TrackerGetTask { .. } => "get_task",
            BridgeAction::TrackerReadComment { .. } => "read_comment",
            BridgeAction::TrackerCreateTask { .. }
            | BridgeAction::TrackerCreateTaskWithSecrets(_) => "create_task",
            BridgeAction::TrackerCommentTask { .. }
            | BridgeAction::TrackerCommentTaskWithSecrets(_) => "comment_task",
            BridgeAction::TrackerReviewCommentTask { .. } => "comment_task",
            BridgeAction::TrackerAttachTaskSecrets(_) => task_secret::ATTACH_TOOL,
            BridgeAction::TrackerAssignTask { .. } => "assign_task",
            BridgeAction::TrackerMoveTask { .. } => "move_task",
            BridgeAction::TrackerLabelTask { .. } => "label_task",
            BridgeAction::TrackerCloseTask { .. } => "close_task",
            BridgeAction::TrackerWithWaitingOn { wrapped, .. } => wrapped.tool_name(),
            BridgeAction::TrackerUnlinkWaitingOn { .. } => "unlink_task",
            BridgeAction::TrackerTaskDependents { .. } => "list_task_dependents",
            BridgeAction::TrackerRetryTaskDelivery { .. } => "assign_task",
            BridgeAction::TrackerLinkTask { .. } => "link_task",
            BridgeAction::TrackerPlaceTask { .. } => "place_task",
            BridgeAction::TrackerTrackTask { .. } => "track_task",
            BridgeAction::TrackerUntrackTask { .. } => "untrack_task",
            BridgeAction::TrackerGetReview { .. } => "get_review",
            BridgeAction::TrackerReadReview { .. } => "read_review",
            BridgeAction::TrackerOpenReview { .. } => "open_review",
            BridgeAction::TrackerCancelReviewOpening { .. } => "cancel_review_opening",
            BridgeAction::TrackerPushReview { .. } => "push_review",
            BridgeAction::TrackerUpdateReviewBase { .. } => "update_review_base",
            BridgeAction::TrackerMergeReview { .. } => "merge_review",
            BridgeAction::TrackerCloseReview { .. } => "close_review",
            BridgeAction::TrackerReopenReview { .. } => "reopen_review",
            BridgeAction::TrackerRefreshReview { .. } => "refresh_review",
            BridgeAction::TrackerRetryReviewDelivery { .. } => "retry_review_delivery",
        }
    }

    /// Which surfaces carry this action. The socket enforces it against the
    /// session that sent it, so a harness cannot reach another surface's tools
    /// by writing the frame itself.
    ///
    /// A conversation tool is on every surface that HAS a conversation, and
    /// the workspace tools are on every surface whose agent is bound to a
    /// project — which is why this is a list. What belongs to exactly one
    /// surface is what [`surface_name`](Self::surface_name) names.
    pub fn surfaces(&self) -> &'static [McpSurface] {
        match self {
            BridgeAction::SetWorkspaceName { .. } => &[McpSurface::Coding],
            #[cfg(test)]
            BridgeAction::TaskSecretProbe { .. } => &[McpSurface::Coding, McpSurface::Project],
            BridgeAction::PostThreadMessage { .. }
            | BridgeAction::SearchConversation { .. }
            | BridgeAction::SetTopic { .. }
            | BridgeAction::SetName { .. }
            | BridgeAction::CompactSelf { .. }
            | BridgeAction::ListHarnesses
            | BridgeAction::ListAlerts { .. }
            | BridgeAction::AnswerAlert { .. }
            | BridgeAction::SurfaceAlert { .. }
            | BridgeAction::ClearAlert { .. }
            | BridgeAction::MessageAgent { .. } => &[McpSurface::Coding, McpSurface::Project],
            BridgeAction::ListProjects
            | BridgeAction::ListWork
            | BridgeAction::ReadConversation { .. }
            | BridgeAction::DispatchBranch { .. }
            | BridgeAction::AskUser { .. }
            | BridgeAction::RouterMessage { .. } => &[McpSurface::Router],
            BridgeAction::ListWorkspaces
            | BridgeAction::ListWorkspaceAgents { .. }
            | BridgeAction::CreateWorkspace { .. }
            | BridgeAction::AddWorkspaceAgent { .. }
            | BridgeAction::RemoveWorkspaceAgent { .. }
            | BridgeAction::ListProjectAgents
            | BridgeAction::AddProjectAgent { .. }
            | BridgeAction::MessageWorkspaceAgent { .. }
            | BridgeAction::DeleteWorkspace { .. }
            | BridgeAction::AddWorkspaceDirectory { .. }
            | BridgeAction::RemoveWorkspaceDirectory { .. } => {
                &[McpSurface::Project, McpSurface::Coding]
            }
            // A hook delivers to the agent that made it, so any agent bound
            // to a project may make its own.
            BridgeAction::CreateWebhook { .. } | BridgeAction::DeleteWebhook { .. } => {
                &[McpSurface::Coding, McpSurface::Project]
            }
            // Whoever made the file or the page publishes it.
            BridgeAction::PublishAsset { .. }
            | BridgeAction::PublishPage { .. }
            | BridgeAction::ListProjectLibrary
            | BridgeAction::RemovePage { .. } => &[McpSurface::Coding, McpSurface::Project],
            // The folders a project is cut FROM stay with the project agent: an
            // agent in a checkout changes what its workspace holds, never what
            // the next workspace will be made of.
            BridgeAction::ListProjectSources
            | BridgeAction::AddProjectSource { .. }
            | BridgeAction::RemoveProjectSource { .. }
            | BridgeAction::AddEnvironmentSource { .. }
            | BridgeAction::RemoveEnvironmentSource { .. }
            | BridgeAction::SuspendWorkspace { .. }
            | BridgeAction::ResumeWorkspace { .. }
            | BridgeAction::SetWorkspaceAutoSuspend { .. }
            | BridgeAction::ReclaimWorkspace { .. } => &[McpSurface::Project],
            // Managing another agent's session belongs to the coordinator.
            BridgeAction::CompactAgent { .. } | BridgeAction::SetAgentModel { .. } => {
                &[McpSurface::Project]
            }
            // The tracker is on every surface that WORKS a project: a coding
            // agent files and moves the tasks it is given, and a project
            // agent runs the board. The router has no project to be scoped to.
            BridgeAction::TrackerWithWaitingOn { .. }
            | BridgeAction::TrackerUnlinkWaitingOn { .. }
            | BridgeAction::TrackerTaskDependents { .. }
            | BridgeAction::TrackerRetryTaskDelivery { .. }
            | BridgeAction::TrackerListTasks { .. }
            | BridgeAction::TrackerGetTask { .. }
            | BridgeAction::TrackerReadComment { .. }
            | BridgeAction::TrackerCreateTask { .. }
            | BridgeAction::TrackerCommentTask { .. }
            | BridgeAction::TrackerCreateTaskWithSecrets(_)
            | BridgeAction::TrackerCommentTaskWithSecrets(_)
            | BridgeAction::TrackerAttachTaskSecrets(_)
            | BridgeAction::TrackerReviewCommentTask { .. }
            | BridgeAction::TrackerAssignTask { .. }
            | BridgeAction::TrackerMoveTask { .. }
            | BridgeAction::TrackerLabelTask { .. }
            | BridgeAction::TrackerCloseTask { .. }
            | BridgeAction::TrackerLinkTask { .. }
            | BridgeAction::TrackerPlaceTask { .. }
            | BridgeAction::TrackerTrackTask { .. }
            | BridgeAction::TrackerUntrackTask { .. }
            | BridgeAction::TrackerGetReview { .. }
            | BridgeAction::TrackerReadReview { .. }
            | BridgeAction::TrackerOpenReview { .. }
            | BridgeAction::TrackerCancelReviewOpening { .. }
            | BridgeAction::TrackerPushReview { .. }
            | BridgeAction::TrackerUpdateReviewBase { .. }
            | BridgeAction::TrackerMergeReview { .. }
            | BridgeAction::TrackerCloseReview { .. }
            | BridgeAction::TrackerReopenReview { .. }
            | BridgeAction::TrackerRefreshReview { .. }
            | BridgeAction::TrackerRetryReviewDelivery { .. } => {
                &[McpSurface::Coding, McpSurface::Project]
            }
        }
    }

    /// Only typed task-secret mutations use the live capability gate.
    pub(crate) fn requires_task_secret_attachments(&self) -> bool {
        match self {
            Self::TrackerCreateTaskWithSecrets(_)
            | Self::TrackerCommentTaskWithSecrets(_)
            | Self::TrackerAttachTaskSecrets(_) => true,
            Self::TrackerWithWaitingOn { wrapped, .. } => {
                wrapped.requires_task_secret_attachments()
            }
            #[cfg(test)]
            Self::TaskSecretProbe { .. } => true,
            _ => false,
        }
    }

    fn requires_task_approval_edges(&self) -> bool {
        match self {
            Self::TrackerWithWaitingOn { waiting_on, .. } => waiting_on
                .iter()
                .any(|edge| matches!(edge, crate::store::WaitingOnEdge::Conditional(_))),
            Self::TrackerCreateTaskWithSecrets(write) => {
                write.mutation.requires_task_approval_edges()
            }
            _ => false,
        }
    }

    /// Whether a session on `surface` may call this action at all.
    pub fn allowed_on(&self, surface: McpSurface) -> bool {
        self.surfaces().contains(&surface)
    }

    /// The surface an error names when refusing this action: the first one it
    /// is on, which for everything that can be refused is its only one.
    pub fn surface_name(&self) -> &'static str {
        self.surfaces()
            .first()
            .copied()
            .unwrap_or(McpSurface::Coding)
            .as_str()
    }
}

/// Which set of tools a session gets.
///
/// Not a permission flag on one server: three surfaces, and a session is on
/// exactly one of them for its whole life. A coding agent never sees the
/// router's tools and a router never sees a coding agent's, so neither can
/// reach the other's by asking. The coding and project surfaces do share the
/// workspace tools, because both agents are bound to a project — and each is
/// held to its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpSurface {
    Coding,
    Router,
    /// The agent of a project's conversation owner: it reads the project's
    /// workspaces, staffs them and talks, and holds no checkout to change.
    Project,
}

impl McpSurface {
    pub(crate) fn supports_task_secret_attachments(self) -> bool {
        matches!(self, Self::Coding | Self::Project)
    }

    /// The surface an owner id names. The id itself carries the answer — a
    /// router session's id is prefixed, and so is a project agent's — so the
    /// surface can never disagree with the session it was resolved for.
    pub fn for_owner(owner_id: &str) -> McpSurface {
        if crate::router::is_router_agent(owner_id) {
            McpSurface::Router
        } else if crate::agent::is_project_agent(owner_id) {
            McpSurface::Project
        } else {
            McpSurface::Coding
        }
    }

    /// The surface a launched server lists: the one its owner id names,
    /// narrowed to the coding surface when the launch declared it.
    ///
    /// A project's agents all carry the project prefix, and only its pinned
    /// coordinator is on the project surface; the bridge declares the coding
    /// surface for a worker in [`MCP_SURFACE_ENV`]. A declaration only ever
    /// narrows. It cannot hand an id the project or router tools, and the
    /// daemon checks every call against the agent's persisted purpose anyway,
    /// so a copied declaration grants nothing.
    pub fn launched(owner_id: &str, declared: Option<&str>) -> McpSurface {
        let named = McpSurface::for_owner(owner_id);
        match (named, declared) {
            (McpSurface::Project, Some("coding")) => McpSurface::Coding,
            _ => named,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            McpSurface::Coding => "coding",
            McpSurface::Router => "router",
            McpSurface::Project => "project",
        }
    }
}

/// The environment variable a harness hands its Build MCP server when the
/// agent's persisted purpose narrows the surface its id names: `coding`, for a
/// project worker. See [`McpSurface::launched`].
pub const MCP_SURFACE_ENV: &str = "BRIDGE_MCP_SURFACE";

/// Dynamic harnesses the daemon offers to this authenticated session.
#[derive(Clone, Copy, Default)]
struct CreationHarnesses {
    opencode: bool,
    pi_rpc: bool,
}

/// The conversation-aware MCP server. Identity-scoped to one owner (a plan or a run);
/// `owner_id` is opaque here — the daemon disambiguates it by owner lookup.
pub struct DoneServer {
    owner_id: String,
    surface: McpSurface,
    offer_private_pi_rpc: bool,
}

impl DoneServer {
    /// The coding-agent surface, for a session owned by a plan or a run.
    pub fn new(owner_id: impl Into<String>) -> Self {
        DoneServer {
            owner_id: owner_id.into(),
            surface: McpSurface::Coding,
            offer_private_pi_rpc: false,
        }
    }

    /// The surface `owner_id` names. The one constructor the stdio entry point
    /// uses, so which tools a session gets is decided by who it is rather than
    /// by a flag someone has to remember to pass.
    pub fn for_owner(owner_id: impl Into<String>) -> Self {
        let owner_id = owner_id.into();
        let surface = McpSurface::for_owner(&owner_id);
        DoneServer {
            owner_id,
            surface,
            offer_private_pi_rpc: false,
        }
    }

    /// The server a harness launched: the surface its owner id names, as its
    /// launch declared it narrowed ([`McpSurface::launched`]).
    pub fn launched(owner_id: impl Into<String>, declared: Option<&str>) -> Self {
        let owner_id = owner_id.into();
        let surface = McpSurface::launched(&owner_id, declared);
        DoneServer {
            owner_id,
            surface,
            offer_private_pi_rpc: false,
        }
    }

    #[cfg(all(any(target_os = "linux", target_os = "macos"), feature = "testing"))]
    pub(crate) fn with_private_pi_rpc(mut self) -> Self {
        self.offer_private_pi_rpc = true;
        self
    }

    pub fn surface(&self) -> McpSurface {
        self.surface
    }

    /// The router's message schema. A terminal message also reports routing status.
    fn router_message_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": { "type": "string", "enum": ["Complete", "Blocked", "Waiting", "Working"] },
                "body": { "type": "string", "description": "One concise sentence saying where the capture went and why. If you could not route it, say what stopped you." }
            },
            "required": ["status", "body"]
        })
    }

    /// The router's tools. Read broadly, dispatch branch work, or ask the user
    /// for the missing routing choice.
    fn router_tools() -> Value {
        json!([{
            "name": "list_projects",
            "description": "Every project on this device, with its id, name and repository path. Start here: a capture is routed to a project before it is routed to anything else.",
            "inputSchema": { "type": "object", "properties": {} }
        }, {
            "name": "list_work",
            "description": "The branches and tasks in flight across every project: what each one is, which project it belongs to, its state, and whether an agent is working it right now. This is what you check the capture against before you believe it continues existing work.",
            "inputSchema": { "type": "object", "properties": {} }
        }, {
            "name": "read_conversation",
            "description": "Read one work item's conversation, newest last. Read-only — you cannot post to it. Use it to confirm a capture really continues the work on a branch before dispatching to it; a branch whose conversation is about something else is not the destination.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "entity_id": { "type": "string", "description": "The run_id or task_id from list_work." },
                    "agent_id": { "type": "string", "description": "Which agent's conversation, when the item has several. Omit for the item's own." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 40 }
                },
                "required": ["entity_id"]
            }
        }, {
            "name": "dispatch_branch",
            "description": "Put an agent on a branch with this instruction, creating or adopting the checkout as needed. Use ONLY when the capture names an existing branch or worktree, or unambiguously continues work already in flight on one — this starts an agent that changes code.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "branch": { "type": "string", "description": "The existing branch the work continues on, spelled exactly as it is — it is used as given, prefix and all. Omit only when the capture is new branch work whose name comes from the instruction." },
                    "name": { "type": "string", "description": "A short name for the new agent, 2 to 24 characters, required because you are creating it." },
                    "instruction": { "type": "string", "description": "What the agent should do, in the user's terms." },
                    "rationale": { "type": "string", "description": "One line on why this branch is the destination." }
                },
                "required": ["project_id", "name", "instruction"]
            }
        }, {
            "name": "ask_user",
            "description": "Ask the user the ONE question that would let you decide, and stop. Reserved for a capture whose project is ambiguous — asking is the friction capture exists to remove, so dispatch to the best-guess project when the choice is clear enough. The question reaches them as the capture's own inbox entry. Offer up to 3 options when you can name the destinations you are choosing between: each is one tap for the user, and the answer comes back naming the one they picked. They can always type an answer instead, so options are a shortcut and never the whole answer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "question": { "type": "string" },
                    "options": {
                        "type": "array",
                        "maxItems": 3,
                        "description": "Up to 3 concrete choices, in the order the user should see them. Omit entirely when the question has no obvious candidate answers.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string", "description": "What the user taps, in a few words: the destination, not the question again. e.g. \"Continue on Build\"." },
                                "project_id": { "type": "string", "description": "The project this choice routes to, from list_projects." },
                                "kind": { "type": "string", "enum": ["branch"], "description": "The branch destination this choice represents." },
                                "branch": { "type": "string", "description": "The existing branch this choice continues, spelled exactly as it is. Naming one makes the choice a branch." }
                            },
                            "required": ["label"]
                        }
                    }
                },
                "required": ["question"]
            }
        }, {
            "name": "post_thread_message",
            "description": "Send a message to the user. This is the only way the user sees what you say. Use status=Complete after dispatching, Blocked when routing cannot proceed, Waiting when you need the user's answer, or Working for a progress update.",
            "inputSchema": Self::router_message_input_schema()
        }])
    }

    /// The coding agent's tools: its conversation, and the workspaces of the
    /// project its checkout belongs to.
    fn coding_tools(&self, creation: CreationHarnesses) -> Value {
        let mut tools = vec![
            json!({
                "name": "post_thread_message",
                // MUST agree with the "Build conversation protocol"
                // block in `conversation_prompt` (orchestrator.rs),
                // which is canonical — change both together.
                //
                // Deliberately self-contained rather than a pointer at
                // that block: this description is re-sent on every
                // tools/list and so outlives context compaction, which
                // means it is the ONE statement guaranteed to still be
                // in context when an ambiguous message actually arrives.
                // A pointer would resolve to nothing exactly then.
                "description": format!("Send a message in this thread. The user reads this thread and the Build tasks they are on. In this thread, this tool is the only way they see what you say; terminal output and ordinary assistant responses are not visible to them. Once the user is on a task (they filed it, commented on it, were asked on it, or chose to get its messages), talk to them about it on the task with comment_task. Comment on the task with comment_task when something changes what the reader should know: a decision or finding that changes the plan, a question, a handoff, or the final result with its evidence. The board already shows the task's column and assignee; do not comment to say you are still working. A question asked in your thread is answered in your thread, even when it is about a task. When the result is on a task the user is on, the Complete in your thread is one line that points to it. A task comment notice says who else was told of the comment: user notified, agents notified, or both. Never post a thread message or message another agent only to announce or forward that comment to anyone notified. Still read it with read_comment when it matters to you, act on the task, reply there when an answer is needed, and share meaningful new information. If you have none, end the turn without posting. Every call needs a status: Complete when the objective is met, Blocked when an environment or implementation problem prevents progress, Waiting when you need a user response, or Working for a progress update while you continue. When work or a question you were given reaches its outcome, always call post_thread_message once with Complete or Blocked to report it. A turn that only brought a task comment notice, and gave you nothing to do, answer or add, has no outcome to report: end it without calling post_thread_message. The comment_task result says whether the user was notified and lists the agents notified. Do not post in your thread or message anyone it lists about the same comment, not even as Waiting: an ask on a task needs no thread message. A question the user asked in your thread is still answered there, and finished work still gets its one Complete or Blocked. {POST_ONLY} {PLAIN_UPDATE_OR_ASK} {ASK_STAYS_OPEN} {WAITING_AND_BLOCKED}"),
                "inputSchema": Self::message_input_schema()
            }),
            json!({
                "name": "message_agent",
                "description": format!("{MESSAGE_AGENT_DESCRIPTION} {POST_ONLY}"),
                "inputSchema": Self::message_agent_input_schema()
            }),
            json!({
                "name": "search_conversation",
                "description": SEARCH_CONVERSATION_DESCRIPTION,
                "inputSchema": Self::search_conversation_input_schema()
            }),
            json!({
                "name": "set_topic",
                "description": SET_TOPIC_DESCRIPTION,
                "inputSchema": Self::set_topic_input_schema()
            }),
            compaction::compact_self_tool(),
            json!({
                "name": "set_name",
                "description": SET_NAME_DESCRIPTION,
                "inputSchema": Self::set_name_input_schema()
            }),
            json!({
                "name": "set_workspace_name",
                "description": "Name your workspace when its creator left the name blank. Choose 2-4 words for what the work is, then carry on. This changes its label only; the branch stays the same. A workspace already named by a person cannot be renamed with this tool. Busy calls can be retried.",
                "inputSchema": {
                    "type": "object",
                    "properties": {"name": {"type": "string", "description": "The workspace label, at most 80 bytes. Whitespace is collapsed."}},
                    "required": ["name"],
                    "additionalProperties": false
                }
            }),
        ];
        tools.extend(self.workspace_tools(creation));
        tools.extend(self.task_tools(creation));
        Value::Array(tools)
    }

    /// Who to write to and what to say — the whole of `message_agent`. There
    /// is no workspace and no project on it: the id is the address, and the
    /// scope is read off the sender.
    fn message_agent_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "agent_id": { "type": "string", "description": "The agent to write to. A message from an agent carries the id to answer it on; list_workspace_agents answers the ids on a workspace. An agent outside your project, an id that names nobody, and your own id are refused." },
                "attachments": Self::agent_attachments_input_schema(),
                "body": { "type": "string", "description": concat!("What to say, in full. The other agent has none of your conversation, so say what it needs rather than pointing at what you were told.", reference_shapes_note!()) }
            },
            "required": ["agent_id", "body"]
        })
    }

    /// Shared file policy for task evidence and agent chat messages.
    fn agent_attachments_input_schema() -> Value {
        json!({
            "type": "array",
            "maxItems": 10,
            "description": "Files shown with this message or task, including on a phone. Use this for the screenshots, recordings and logs that prove a claim — a before/after, a failing run, a UI you changed — instead of listing their paths in the text, which nobody reading the message or task can open. Pass an attachment's path through unchanged, or give the full path of a file on this machine. Any regular file that is not empty is taken, up to 1 GB each: PDFs, archives, office documents, binaries and files without an extension too. Small images and videos preview in place. Larger files, HTML and SVG are offered as downloads. Build copies your file when the call lands, so you may delete it afterwards.",
            "items": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "An attachment's path exactly as you received it, or the full (absolute) path of a file you made." },
                    "name": { "type": "string", "description": "What to call it. Optional; the stored name is used otherwise." }
                },
                "required": ["path"]
            }
        })
    }

    /// The conversation search schema, shared by every surface that has a
    /// conversation to search.
    fn search_conversation_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Case-insensitive text to look for in message bodies and event summaries." },
                "file": { "type": "string", "description": "A worktree-relative path, or the tail of one: finds items that referenced that file." },
                "commit": { "type": "string", "description": "A commit sha, short or full: finds items that referenced it." },
                "stage": { "type": "string", "description": "A stage id: finds items linked to that stage." },
                "role": { "type": "string", "enum": ["user", "agent", "event"], "description": "Only what the reviewer wrote, only what an agent wrote, or only what the bridge recorded." },
                "since_sequence": { "type": "integer", "minimum": 0, "description": "Only items after this sequence number — page back through a conversation you have already partly read." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
            }
        })
    }

    /// The topic schema, shared for the same reason.
    fn set_topic_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "topic": { "type": "string", "description": "The objective, in 2-4 words. Title-case the first word, no trailing period. Examples: \"Unify prompt delivery\", \"Fix login redirect\"." }
            },
            "required": ["topic"]
        })
    }

    /// The harnesses a new agent can use, with their installation status.
    fn harness_enum(&self, creation: CreationHarnesses) -> Value {
        let catalogs = crate::models::creation_catalogs_from(crate::harness::installed::readings());
        let mut ids = catalogs
            .iter()
            .map(|catalog| catalog.id.wire_id())
            .collect::<Vec<_>>();
        let mut described = catalogs
            .iter()
            .map(|catalog| {
                let installed = if catalog.installed {
                    String::new()
                } else {
                    format!(
                        " (not installed on this machine — `{}` is not on PATH)",
                        catalog.binary
                    )
                };
                format!("{} — {}{installed}", catalog.id.wire_id(), catalog.label)
            })
            .collect::<Vec<_>>();
        if creation.pi_rpc || self.offer_private_pi_rpc {
            let id = crate::models::AgentProvider::PiRpc.wire_id();
            ids.push(id);
            described.push(format!("{id} — Pi"));
        }
        if creation.opencode {
            let id = crate::models::AgentProvider::OpenCode.wire_id();
            ids.push(id);
            described.push(format!("{id} — OpenCode"));
        }
        let described = described.join("; ");
        json!({
            "type": "string",
            "enum": ids,
            "description": format!("What the agent runs on. {described}. Omit to use the device's choice for this task and scope."),
        })
    }

    /// The roles the user can have declared a model for, as a schema.
    fn role_enum() -> Value {
        json!({
            "type": "string",
            "enum": crate::models::AgentRole::ALL.map(|role| role.wire_id()),
            "description": format!(
                "What this agent is to be. The user has chosen which model fills each role, so asking for one is how you get their choice instead of guessing. {}. The answer tells you how much direction that model needs.",
                crate::models::AgentRole::ALL
                    .map(|role| format!("{} — {}", role.wire_id(), role.describes()))
                    .join("; ")
            ),
        })
    }

    /// How much direction the created agent should need. An input only when
    /// the caller knows what kind of brief it can write.
    fn capability_enum() -> Value {
        json!({
            "type": "string",
            "enum": crate::models::AgentCapability::ALL.map(|capability| capability.wire_id()),
            "description": format!(
                "Only when you need a particular kind: {}. Omit and you get the user's first choice for the role, whatever its capability — and are told which it is.",
                crate::models::AgentCapability::ALL
                    .map(|capability| format!("{} — {}", capability.wire_id(), capability.describes()))
                    .join("; ")
            ),
        })
    }

    fn creation_model_schema(creation: CreationHarnesses) -> Value {
        let mut description = "A model id, when the user named one. list_harnesses is where the ids are. Omit to take the user's own choice for the role.".to_owned();
        if creation.opencode {
            description.push_str(" For OpenCode, use an exact provider/model ID from the dynamic offer, or omit the model to use OpenCode's default when no role supplies one.");
        }
        if creation.pi_rpc {
            description.push_str(" For Pi, use an exact provider/model ID from the dynamic offer, or omit the model to use Pi's default when no role supplies one.");
        }
        json!({"type": "string", "description": description})
    }

    fn creation_effort_schema(creation: CreationHarnesses) -> Value {
        if creation.opencode || creation.pi_rpc {
            return json!({
                "type": "string",
                "description": "The reasoning effort. Use the variant, thinking level or effort listed for the chosen harness and exact model in list_harnesses. Omit to use the harness's default.",
            });
        }
        let mut efforts: Vec<&'static str> = crate::models::provider_catalogs()
            .iter()
            .flat_map(|catalog| catalog.efforts.iter().copied())
            .collect();
        efforts.dedup();
        let mut seen = Vec::new();
        for effort in efforts {
            if !seen.contains(&effort) {
                seen.push(effort);
            }
        }
        json!({
            "type": "string",
            "enum": seen,
            "description": "The reasoning effort, for a harness that takes one. This one is YOURS to judge — the user chooses the model for a role, you choose how hard it thinks about this piece of work. Not every harness accepts every value; list_harnesses says which.",
        })
    }

    /// The name schema. Separate from the topic's for the reason the tools are
    /// separate: they are asked for different things and refused on different
    /// grounds.
    fn set_name_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "A short, meaningful name for what you are: \"Tracker\", \"Rail scroll\", \"Prompt & tool polish\". It must be 2 to 24 characters, and not a name another agent on this conversation already has." }
            },
            "required": ["name"]
        })
    }

    // -------------------------------------------------- task tracker ---
    // The per-project task tracker (spec: Tasks). One block, shown by both
    // working surfaces, so a coding agent and a project agent are offered the
    // same twelve tools with the same words.

    /// The tracker's twelve, appended to whichever surface is being built.
    ///
    /// None takes a project: the scope is the calling agent's own, read off
    /// the session, so there is nothing to pass and no other project reachable.
    /// None takes an author either — the bridge knows who is calling, so a
    /// comment is signed by whoever wrote it and an event by whoever caused it.
    fn task_tools(&self, creation: CreationHarnesses) -> Vec<Value> {
        let task_id = json!({
            "type": "string",
            "description": "From list_tasks, or the task you were handed."
        });
        let status = json!({
            "type": "string",
            "enum": ["backlog", "ready", "in_progress", "in_review", "done", "closed"],
            "description": "The task status. Done means completed, not released. Closed means discarded."
        });
        // Every write carries it, so following a task is never a second
        // call. `create_task` describes its own default, which is the other
        // way round.
        let track = json!({
            "type": "boolean",
            "description": "And follow this task from now on: every later change to it arrives as a message here. Defaults to false; asking twice is not two trackers."
        });
        // Where a task sits (#1217), on the filing and on `place_task`.
        let later = json!({
            "type": "boolean",
            "description": "Non-essential: the parent can be Done without it. It stays out of the board's top-level view until someone promotes it with `place_task`."
        });
        let attachments = Self::agent_attachments_input_schema();
        let mut tools = vec![
            json!({
                "name": "list_tasks",
                "description": "One page of your project's tasks, newest first, with full task rows. Defaults to 20 and accepts at most 20. When next_cursor is present, pass it as cursor with the same filters to continue, even after a short or empty filtered page. Which project is read comes from who you are; no other project is reachable from here.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "state": { "type": "string", "enum": ["open", "closed"], "description": "Legacy state filter. Use status for exact task statuses. Omit state for both legacy states." },
                        "status": status,
                        "label": { "type": "string" },
                        "limit": { "type": "integer", "minimum": 1, "maximum": MCP_TASK_LIST_MAX, "default": MCP_TASK_LIST_MAX },
                        "cursor": { "type": "string", "description": "The previous page's next_cursor; retain the same filters." }
                    }
                }
            }),
            json!({
                "name": "get_task",
                "description": "One task and its whole timeline: every comment and everything that has happened to it, oldest first. Read this before you act on a task somebody handed you — the body says what is wanted and the timeline says what has already been tried. Prerequisite digests report their condition, current column, approval state and responsible actor. Attached secrets are listed as metadata. Read an eligible value privately with buildctl --env <channel> secrets get --id <secret_id>.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "task_id": task_id },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "read_comment",
                "description": "One comment on one task, by the id a notice gave you. A notice is one line and carries no comment text on purpose — this is how you read the words when you decide you care, and not reading it costs nothing. Use get_task instead when you want the whole timeline rather than the one comment. Attached secrets are listed as metadata. Read an eligible value privately with buildctl --env <channel> secrets get --id <secret_id>.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "comment_id": { "type": "string", "description": "From a notice, or from a task's timeline." }
                    },
                    "required": ["comment_id"]
                }
            }),
            json!({
                "name": "create_task",
                "description": "File a Build task: a card on your project's board, not an entry in your harness's own task or todo list. Choose where it goes. A top-level task is one direct ask from the user: file one when the user asked for something and no task holds it yet. Work that serves an existing ask is a sub-task: pass `parent_task_id`. Something you noticed that nobody needs now is a later item: pass `later: true`, with `parent_task_id` when it belongs to a task. File nothing for a step you will finish in this turn; your own todo list is for that. With no parent, a task filed by the Project Builder is top-level and one filed by any other agent goes to Later unless you pass `later: false`; the answer says where it went. It is filed, not started; assign it to start anyone on it, yourself included. A question in the body alone asks nobody: post the ask in a comment with an ask alert after filing. The task starts muted. Pass `level` only when the user has explicitly asked to be notified about this task. Asking for the work, reporting the problem or calling it urgent is not asking for notifications. If the user must do only part of the work, file a sub-task for that work and assign it to them.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "title": { "type": "string", "description": TITLE_GUIDANCE },
                        "body": { "type": "string", "description": concat!("Markdown. What you know: what happens, where you saw it, what you think is behind it.", reference_shapes_note!()) },
                        "status": status,
                        "labels": { "type": "array", "items": { "type": "string" }, "maxItems": 20 },
                        "priority": { "type": "string", "enum": ["none", "low", "medium", "high", "urgent"] },
                        "attachments": attachments.clone(),
                        "track": {
                            "type": "boolean",
                            "description": "Follow this task: every later change to it arrives as a message here. Defaults to TRUE — a task you filed is one you almost always want to hear about. Pass false for one you are filing for somebody else. Following ends when the task reaches Done or Closed. You hear that last change. Tasks filed directly into either status start without trackers."
                        },
                        "level": alert_tools::task_level_schema(),
                        "parent_task_id": {
                            "type": "string",
                            "description": "The task this one is part of. Work for an ask goes under the ask; a cycle is refused."
                        },
                        "later": later
                    },
                    "required": ["title"]
                }
            }),
            json!({
                "name": "comment_task",
                "description": format!("Say something on an active task. Done and Closed refuse new comments and replies with a message such as “Task #45 is Closed. Change its status to an active status before commenting.” The device RPC code is `task_terminal`. Post evidence and handoffs while the task is active. Move an ordinary task to an active status before commenting only when work genuinely resumes. Leave finished tasks finished for cleanup. Never change a task status to bypass a review rejection. When the user comments on a task an agent holds, that agent answers. If you only track it, you are woken with a short notice that the comment is not for you; leave the answer to the holder unless the user replied to your comment. The task is where the user and the other agents look. Once the user is on a task (they filed it, commented on it, were asked on it, or chose to get its messages), talk to them about it on the task with comment_task. Comment on the task with comment_task when something changes what the reader should know: a decision or finding that changes the plan, a question, a handoff, or the final result with its evidence. The board already shows the task's column and assignee; do not comment to say you are still working. When they write on it, reply there. A question asked in your thread is answered in your thread, even when it is about a task. The task is also where you ANSWER: a comment on a task you hold is a question, and it is answered here rather than in your own thread. The same goes for asking: a question about a task that came from outside your conversation goes here, because the assigner and the user both read the task and the answer comes back to you. When you answer what the user wrote, move it forward: settle the question, make the call, or add the detail that was missing. Do not quote it or say it back. {POST_ONLY} {PLAIN_UPDATE_OR_ASK} {ASK_STAYS_OPEN} The comment_task result says whether the user was notified and lists the agents notified. Do not post in your thread or message anyone it lists about the same comment, not even as Waiting: an ask on a task needs no thread message. A question the user asked in your thread is still answered there, and finished work still gets its one Complete or Blocked. A question left only in the task body asks nobody.\n\n{}", USER_ASK_NOTE.trim()),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": task_id,
                        "body": { "type": "string", "description": concat!("Markdown.", reference_shapes_note!()) },
                        "anchor": {"type": "object", "description": "Line in a saved task review, including unchanged Files content.", "properties": {
                            "snapshot_id": {"type": "string"}, "directory_id": {"type": "string"},
                            "path": {"type": "string"}, "side": {"type": "string", "enum": ["old", "new"]},
                            "line": {"type": "integer", "minimum": 1},
                            "commit": {"type": "string", "description": "Full commit OID in this saved directory revision’s base..head range."}
                        }, "required": ["snapshot_id", "directory_id", "path", "side", "line"]},
                        "reply_to": {"type": "string", "description": "Comment ID on this task to reply to."},
                        "opinion": {"type": "object", "description": "Opinion on one saved snapshot. Only the review task's assignee and the user decide on the current revision, and other agents' opinions are advisory. Use assign_task to become the deciding reviewer. Only a deciding reviewer may reject, with a nonempty body explaining why.", "properties": {
                            "snapshot_id": {"type": "string"}, "verdict": {"type": "string", "enum": ["approve", "request_changes", "reject"]}
                        }, "required": ["snapshot_id", "verdict"]},
                        "track": track,
                        "attachments": attachments,
                        "alert": alert_tools::alert_schema(),
                        "refs": {
                            "type": "array",
                            "maxItems": 20,
                            "description": "Typed references. A file needs the task to link the workspace it is in; a commit must be one the task links.",
                            "items": { "type": "object", "properties": {
                                "kind": { "type": "string", "enum": ["file", "commit", "worktree"] },
                                "path": { "type": "string" },
                                "line_start": { "type": "integer", "minimum": 1 },
                                "line_end": { "type": "integer", "minimum": 1 },
                                "sha": { "type": "string" },
                                "worktree_id": { "type": "string" }
                            }, "required": ["kind"] }
                        }
                    },
                    "required": ["task_id", "body"]
                }
            }),
            json!({
                "name": "assign_task",
                "description": "Hand a task to somebody. Assigning IS dispatching: it delivers the task into that agent's conversation and starts it. Assigning a sub-task to an agent does not put it in front of the user. This is how you hand work off — anything beyond a quick question or a one-line correction is filed and assigned rather than sent as a message, because the task is where the user and the other agents look and a brief sent as a message is a brief only its reader has. Assign it to yourself to plan and track work you are doing yourself. The assignee of a review task becomes its deciding reviewer. Reuse an idle agent if it fits the work. Use `new_workspace` for work that changes files and needs its own branch. Use `new_agent` to put an agent in the existing workspace to help with its work. Use `new_project_agent` for work that changes no files. Project workers share the original sources with the user and other agents. Choose one for edits only when the work calls for changes in those shared sources. Don't create a workspace just to review. Tell a project worker assigned to review to leave the shared sources unchanged. Use the existing workspace if the reviewer needs to build or run its code or inspect newer or uncommitted changes. Give any new agent a short job name in `agent_name`. For hands-on work the user must do, post a comment with an ask alert and assign the task to `kind: user`. Create and assign a sub-task if only part is theirs. A question or approval uses the comment alone. Assigning a task or review to the user switches it to messages, unless they picked its level.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": task_id,
                        "assignee": {
                            "type": "object",
                            "description": "Who gets it, and where the work runs. Pass null to unassign.",
                            "properties": {
                                "kind": { "type": "string", "enum": ["user", "project_agent", "agent", "new_workspace", "new_agent", "new_project_agent"], "description": "Use `project_agent` for the Project Builder. Use `agent` with `agent_id` for an existing project worker or workspace agent." },
                                "agent_id": { "type": "string", "description": "With kind=agent. An agent of your project; one outside it is refused." },
                                "workspace_id": { "type": "string", "description": "With kind=new_agent: the workspace the new agent works in." },
                                "name": { "type": "string", "description": "With kind=new_workspace, the WORKSPACE name. The task's title when omitted." },
                                "agent_name": { "type": "string", "minLength": 1, "description": "Required with kind=new_workspace, new_agent or new_project_agent. A short name describing the agent's job, 2 to 24 characters, like \"Flaky test fixer\"." },
                                "isolation": { "type": "string", "enum": ["worktree", "rift"], "description": "With kind=new_workspace. Omit for the project's own setting." },
                                "harness": self.harness_enum(creation),
                                "model": { "type": "string" },
                                "effort": { "type": "string" }
                            },
                            "required": ["kind"],
                            "allOf": [
                                { "if": { "properties": { "kind": { "const": "new_workspace" } } }, "then": { "required": ["agent_name"] } },
                                { "if": { "properties": { "kind": { "const": "new_agent" } } }, "then": { "required": ["agent_name"] } },
                                { "if": { "properties": { "kind": { "const": "new_project_agent" } } }, "then": { "required": ["agent_name"] } }
                            ]
                        },
                        "note": { "type": "string", "description": "Extra instruction delivered under the task. The task's body is the task; this is what you would have said in a message." },
                        "track": track
                    },
                    "required": ["task_id", "assignee"]
                }
            }),
            json!({
                "name": "move_task",
                "description": "Change the status of a task. Move it to In review when you report Complete and it is ready for review. Done means completed. Closed means discarded. Post evidence and handoffs before either transition. Explicitly move an ordinary task to an active status before commenting when work genuinely resumes. Moving a task with an open legacy review to Done records review completion as 'Marked done', attributed to the mover. Use merge_review, close_review, and reopen_review for PR lifecycle actions. Never change a task status to bypass a review rejection. When the next step needs the user, post a comment with an ask alert as soon as you start waiting. Assign hands-on work to the user before you stop.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "task_id": task_id, "status": status, "track": track },
                    "required": ["task_id", "status"]
                }
            }),
            json!({
                "name": "label_task",
                "description": "Add or remove labels on an existing task. Labels are free text, including spaces. Returns the task and its labels after the change. Adding a label already present or removing one absent does nothing.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": task_id,
                        "add": { "type": "array", "items": { "type": "string" }, "maxItems": 20 },
                        "remove": { "type": "array", "items": { "type": "string" }, "maxItems": 20 },
                        "track": track
                    },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "close_task",
                "description": "Discard a task by setting its status to Closed. This is the compatibility tool for move_task with status `closed`. Post evidence and handoffs while the task is active. Use close_review to close a PR without merging.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "task_id": task_id, "reason": { "type": "string", "description": "One line on why." }, "track": track },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "link_task",
                "description": "Record what a task is about: the workspace being worked in, the branch, a commit, or the conversation working it. Assigning a task already links the assignee's workspace and conversation, so this is for the branch you cut for it, each commit that lands for it, and any second workspace. A link has to name something of your own project. Name at least one.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": task_id,
                        "workspace_id": { "type": "string" },
                        "branch": { "type": "string", "description": "Spelled exactly as it is." },
                        "commit": { "type": "string", "description": "A full 40-character sha." },
                        "conversation_id": { "type": "string", "description": "A conversation owner id of your project." },
                        "parent_task_id": { "type": "string", "description": "The task this one is part of. A cycle is refused. `parent_task_id` here is the older spelling of `place_task`." },
                        "track": track
                    },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "place_task",
                "description": "Change where a task sits. `parent_task_id` makes it a sub-task of that task; `null` makes it top-level again. `later: true` marks it non-essential (the parent can be Done without it); `later: false` promotes it. Use it when you filed something in the wrong place or the user changes what is required. Name at least one.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": task_id,
                        "parent_task_id": {
                            "type": ["string", "null"],
                            "description": "The task this one is part of, or null to make it top-level. Work for an ask goes under the ask; a cycle is refused."
                        },
                        "later": later,
                        "track": track
                    },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "track_task",
                "description": "Start hearing about a task. Every later change to it — a move, a comment, an assignment, an edit — arrives as a message in your conversation, and starts your turn if you are idle. Use it on a task you depend on or are collaborating around; you are tracked automatically on anything assigned to you. Your own changes are never echoed back to you. Tracking ends on its own when the task reaches Done or Closed. You hear that final move. Reopening leaves it untracked. Track it again if you still want to hear about it after that. A comment from the user on a task another agent holds arrives as a short notice that it is not for you; the holder answers it unless the user replied to your comment. A task comment notice says who else was told of the comment: user notified, agents notified, or both. Never post a thread message or message another agent only to announce or forward that comment to anyone notified. Still read it with read_comment when it matters to you, act on the task, reply there when an answer is needed, and share meaningful new information. If you have none, end the turn without posting.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "task_id": task_id.clone() },
                    "required": ["task_id"]
                }
            }),
            json!({
                "name": "untrack_task",
                "description": "Stop hearing about a task before it is finished. Use this on an active task you no longer need. Reaching Done or Closed drops its trackers automatically. Being unassigned does not do it — handing work on is often exactly when you still want to know how it went — so say so when you no longer do.",
                "inputSchema": {
                    "type": "object",
                    "properties": { "task_id": task_id.clone() },
                    "required": ["task_id"]
                }
            }),
        ];
        waiting_on::extend_tools(&mut tools);
        tools.extend(reviews::tools());
        tools
    }

    /// The tracker's `tools/call` arms, shared by both working surfaces.
    /// `None` is "not one of mine", which every other tool is.
    fn handle_task_tools_call(id: &Value, name: &str, params: Option<&Value>) -> Option<Handled> {
        if let Some(handled) = waiting_on::handle_call(id, name, params) {
            return Some(handled);
        }
        if let Some(handled) = reviews::handle_call(id, name, params) {
            return Some(handled);
        }
        if let Some(action) = built_task_action(name, params) {
            return Some(match action {
                Ok(action) => acted(id.clone(), action),
                Err(message) => refused(id.clone(), message),
            });
        }
        // An id an agent read before the rename (#190) names the same task.
        let task = || required_argument(params, "task_id").map(|id| current_id(&id));
        Some(match name {
            "read_comment" => match required_argument(params, "comment_id") {
                Ok(comment_id) => {
                    let comment_id = current_id(&comment_id);
                    acted(id.clone(), BridgeAction::TrackerReadComment { comment_id })
                }
                Err(message) => refused(id.clone(), message),
            },
            "get_task" => match task() {
                Ok(task_id) => acted(id.clone(), BridgeAction::TrackerGetTask { task_id }),
                Err(message) => refused(id.clone(), message),
            },
            "assign_task" => match task().and_then(|task_id| {
                let assignee = argument(params, "assignee").unwrap_or(Value::Null);
                require_created_agent_name(&assignee)?;
                Ok((task_id, assignee))
            }) {
                Ok((task_id, assignee)) => acted(
                    id.clone(),
                    BridgeAction::TrackerAssignTask {
                        task_id,
                        // Absent and null are both unassignment, which is a
                        // legible thing to ask for.
                        assignee,
                        note: optional_argument(params, "note"),
                        track: optional_flag(params, "track"),
                    },
                ),
                Err(message) => refused(id.clone(), message),
            },
            "move_task" => {
                match task().and_then(|task_id| Ok((task_id, required_argument(params, "status")?)))
                {
                    Ok((task_id, status)) => acted(
                        id.clone(),
                        BridgeAction::TrackerMoveTask {
                            task_id,
                            status,
                            track: optional_flag(params, "track"),
                        },
                    ),
                    Err(message) => refused(id.clone(), message),
                }
            }
            "label_task" => match task().and_then(|task_id| {
                Ok((
                    task_id,
                    label_list_argument(params, "add")?,
                    label_list_argument(params, "remove")?,
                ))
            }) {
                Ok((task_id, add, remove)) => acted(
                    id.clone(),
                    BridgeAction::TrackerLabelTask {
                        task_id,
                        add,
                        remove,
                        track: optional_flag(params, "track"),
                    },
                ),
                Err(message) => refused(id.clone(), message),
            },
            "close_task" => match task() {
                Ok(task_id) => acted(
                    id.clone(),
                    BridgeAction::TrackerCloseTask {
                        task_id,
                        reason: optional_argument(params, "reason"),
                        track: optional_flag(params, "track"),
                    },
                ),
                Err(message) => refused(id.clone(), message),
            },
            "track_task" => match task() {
                Ok(task_id) => acted(id.clone(), BridgeAction::TrackerTrackTask { task_id }),
                Err(message) => refused(id.clone(), message),
            },
            "untrack_task" => match task() {
                Ok(task_id) => acted(id.clone(), BridgeAction::TrackerUntrackTask { task_id }),
                Err(message) => refused(id.clone(), message),
            },
            "link_task" => match task() {
                Ok(task_id) => acted(
                    id.clone(),
                    BridgeAction::TrackerLinkTask {
                        task_id,
                        workspace_id: optional_argument(params, "workspace_id"),
                        branch: optional_argument(params, "branch"),
                        commit: optional_argument(params, "commit"),
                        conversation_id: optional_argument(params, "conversation_id"),
                        // And by the name it had before the rename (#190):
                        // dropped, it would leave the link half made.
                        parent_task_id: optional_argument(params, "parent_task_id")
                            .or_else(|| optional_argument(params, "parent_issue_id"))
                            .map(|id| current_id(&id)),
                        track: optional_flag(params, "track"),
                    },
                ),
                Err(message) => refused(id.clone(), message),
            },
            _ => return None,
        })
    }

    /// The tools one surface is shown, by name and in the order it shows them.
    ///
    /// Codex is handed its allow-list in argv and never asks `tools/list`, so
    /// the list it is given is built from this rather than written a second
    /// time (`harness/codex.rs`).
    pub fn tool_names_of(surface: McpSurface) -> Vec<String> {
        let server = DoneServer {
            owner_id: String::new(),
            surface,
            offer_private_pi_rpc: false,
        };
        server
            .tools()
            .as_array()
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(|tool| tool["name"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The tools this session is shown. One inventory per surface, resolved
    /// from the id the session was opened with, so the list a harness is given
    /// and the calls the socket accepts can never be two different answers.
    fn tools(&self) -> Value {
        self.tools_for_session(false)
    }

    fn tools_for_session(&self, task_secret_attachments: bool) -> Value {
        self.tools_offering(
            task_secret_attachments,
            webhook_tools::offered(),
            CreationHarnesses::default(),
        )
    }

    fn tools_offering(
        &self,
        task_secret_attachments: bool,
        webhooks: bool,
        creation: CreationHarnesses,
    ) -> Value {
        let mut tools = match self.surface {
            McpSurface::Coding => self.coding_tools(creation),
            McpSurface::Router => Self::router_tools(),
            McpSurface::Project => self.project_tools(creation),
        };
        if task_secret_attachments && self.surface.supports_task_secret_attachments() {
            task_secret::extend_tools(&mut tools);
            tools
                .as_array_mut()
                .expect("tools are an array")
                .push(task_secret::attach_tool());
        }
        if self.surface != McpSurface::Router {
            tools.as_array_mut().expect("tools are an array").extend(
                library_tools::tools()
                    .into_iter()
                    .chain(alert_tools::tools()),
            );
        }
        if webhooks && self.surface != McpSurface::Router {
            tools
                .as_array_mut()
                .expect("tools are an array")
                .extend(webhook_tools::tools());
        }
        tools
    }

    /// The project agent's message schema: a status and a sentence. No phase —
    /// it plans nothing, builds nothing and validates nothing, so there is no
    /// phase for it to claim.
    fn project_message_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": { "type": "string", "enum": ["Complete", "Blocked", "Waiting", "Working"] },
                "attachments": Self::agent_attachments_input_schema(),
                "body": { "type": "string", "description": concat!("What you have to say, in the user's terms. Complete for an outcome or an answer, Waiting when the next step is their call, Working only while a long read on their question is still going, never as a progress report.", reference_shapes_note!()) },
                "alert": alert_tools::alert_schema()
            },
            "required": ["status", "body"]
        })
    }

    /// The workspace tools, in the order every surface that carries them shows
    /// them.
    ///
    /// One inventory, shared by the project agent and by the agents working in
    /// a checkout, because the scope rule is the same for both: the project is
    /// the one the ASKING agent is bound to, no tool takes a project, and a
    /// workspace outside that project is refused before anything runs. That is
    /// why none of these descriptions names a project — there is nothing for
    /// the caller to name.
    fn workspace_tools(&self, creation: CreationHarnesses) -> Vec<Value> {
        vec![
            json!({
                "name": "list_workspaces",
                "description": "Every workspace in your project: its id and name, the branch it stands on and how its checkout is doing. Which project is read comes from who you are — there is nothing to pass, and no other project is reachable from here.",
                "inputSchema": { "type": "object", "properties": {} }
            }),
            json!({
                "name": "list_workspace_agents",
                "description": "The agents on one workspace's conversation, in rail order: who each one is, what it runs on, and whether it is working right now. Read-only — you cannot post to them.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." }
                    },
                    "required": ["workspace_id"]
                }
            }),
            json!({
                "name": "create_workspace",
                "description": "Use a new workspace for work that changes files and needs its own branch. Don't create a workspace just to review. A new workspace checks out every project source. This is how a separate checkout is obtained in Build — never `git worktree add`, never a manual clone or copy of the folder you are standing in, because a checkout Build did not cut is one nobody can see, review or clean up. It is made the way the project is configured (a git worktree, or a copy-on-write clone) unless you say otherwise, cut in your project — there is nothing to name — and nobody is working in it until you add an agent.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "What the workspace is for, in the user's words. It names the branch too." },
                        "isolation": { "type": "string", "enum": ["worktree", "rift"], "description": "How the checkout is made. Omit for the project's own setting." }
                    },
                    "required": ["name"]
                }
            }),
            json!({
                "name": "add_workspace_agent",
                "description": "Use an agent in the existing workspace to help with its work. The new agent gets its own conversation. The workspace gets a conversation of its own if it has none yet. The agent starts receiving work when you message it or assign it a task. The agent starts muted unless you pass `level`.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." },
                        "role": Self::role_enum(),
                        "capability": Self::capability_enum(),
                        "harness": self.harness_enum(creation),
                        "model": Self::creation_model_schema(creation),
                        "effort": Self::creation_effort_schema(creation),
                        "name": { "type": "string", "minLength": 1, "description": "Required. A short name describing the agent's job, 2 to 24 characters, like \"Flaky test fixer\". It is what you and the user will see instead of \"Agent 2\"." },
                        "level": alert_tools::agent_level_schema()
                    },
                    "required": ["workspace_id", "name"]
                }
            }),
            json!({
                "name": "list_harnesses",
                "description": "Every harness offered for new agents on this device, with its models, its reasoning efforts, which of them are installed here, and what the user has chosen for each kind of task. Read it when the user names a model — the ids are here — or when you want to know what you are choosing between. Prefer passing `task` and `scope` to a create tool over picking a model yourself: those are the user's own choices.",
                "inputSchema": { "type": "object", "properties": {} }
            }),
            json!({
                "name": "remove_workspace_agent",
                "description": "Take an agent off one of your workspaces. Its session ends and its conversation goes with it; the workspace and its files are untouched.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." },
                        "agent_id": { "type": "string", "description": "From list_workspace_agents." }
                    },
                    "required": ["workspace_id", "agent_id"]
                }
            }),
            json!({
                "name": "message_workspace_agent",
                "description": format!("Say something to an existing agent on one of your workspaces: what to work on, or a question about what it is doing. With no agent_id, this addresses the existing primary agent; an empty workspace roster is refused, so call add_workspace_agent with a name first. It arrives knowing you sent it and not the user, and its reply comes back to you. Use post_thread_message to talk to the user; this one talks to an agent. {POST_ONLY}"),
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." },
                        "agent_id": { "type": "string", "description": "From list_workspace_agents. Omit for the workspace's first agent." },
                        "body": { "type": "string", "description": concat!("What to say, in full. The agent has none of your conversation, so say what it needs rather than pointing at what you were told.", reference_shapes_note!()) }
                    },
                    "required": ["workspace_id", "body"]
                }
            }),
            json!({
                "name": "delete_workspace",
                "description": "Take one of your workspaces away: its agents and terminals stop, its checkouts are handed back to the repositories they were cut from, and the folder goes. Anything in it that is not committed and pushed is gone with it.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." }
                    },
                    "required": ["workspace_id"]
                }
            }),
            json!({
                "name": "add_workspace_directory",
                "description": "Put one more directory into a workspace that is already standing. A Git source arrives as its own checkout on the workspace's branch; anything else is copied in. This and create_workspace are how a separate checkout is obtained in Build — never `git worktree add`, never a manual clone or copy of the folder you are standing in. Name exactly one of source_id, path or remote.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." },
                        "source_id": { "type": "string", "description": "A source of your project this workspace was not cut with." },
                        "path": { "type": "string", "description": "A folder on this device, for a directory that is nobody's project source." },
                        "remote": { "type": "string", "description": "A clone url. The clone lands in the workspace and is its own repository." },
                        "name": { "type": "string", "description": "What to call it, and the folder it mounts under." }
                    },
                    "required": ["workspace_id"]
                }
            }),
            json!({
                "name": "remove_workspace_directory",
                "description": "Take one directory out of a workspace: its checkout is handed back to the repository it was cut from and the folder goes. The workspace and its other directories stay. Uncommitted work in that directory is gone with it.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." },
                        "directory_id": { "type": "string", "description": "From list_workspaces' directories." }
                    },
                    "required": ["workspace_id", "directory_id"]
                }
            }),
            json!({
                "name": "list_project_agents",
                "description": "The agents of your project's own conversation, in rail order: the project's pinned agent first, then every worker that works in the project's original sources. Each says who it is, what it runs on, its project_role and whether it is working right now. Which project is read comes from who you are. Message one with message_agent.",
                "inputSchema": { "type": "object", "properties": {} }
            }),
            json!({
                "name": "add_project_agent",
                "description": "Default to a project worker for work that changes no files. This includes reviews, research, planning, and answering questions. Project workers share the original sources with the user and other agents. Choose one for edits only when the work calls for changes in those shared sources. For a review, tell the agent to leave the shared sources unchanged and use `get_review` and `read_review`. Nothing is said to the agent until you message it or assign it a task. The agent starts muted unless you pass `level`.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "role": Self::role_enum(),
                        "capability": Self::capability_enum(),
                        "harness": self.harness_enum(creation),
                        "model": Self::creation_model_schema(creation),
                        "effort": Self::creation_effort_schema(creation),
                        "name": { "type": "string", "minLength": 1, "description": "Required. A short name describing the agent's job, 2 to 24 characters, like \"Docs writer\". It is what you and the user will see instead of \"Agent 2\"." },
                        "level": alert_tools::agent_level_schema()
                    },
                    "required": ["name"]
                }
            }),
        ]
    }

    /// The project agent's tools include source membership for its own
    /// project and environment. These forward-looking changes belong here
    /// alone: Coding agents can change their existing workspace's directories.
    /// Neither project nor environment selectors come from tool arguments;
    /// the daemon resolves both from the caller's owner binding.
    fn project_tools(&self, creation: CreationHarnesses) -> Value {
        let mut tools = self.workspace_tools(creation);
        tools.extend([json!({
            "name": "list_project_sources",
            "description": "Read this project's current sources from configuration, including sources added since any workspace was cut. Returns project_id, environment_id and sources with id, path and scope (environment or project). Use an environment-scoped id with remove_environment_source and a project-scoped id with remove_project_source. Works when the project has no workspaces. No files are changed and no filesystem discovery runs.",
            "inputSchema": { "type": "object", "properties": {} }
        }), json!({
            "name": "add_project_source",
            "description": "Add a folder to this project only, making it diverge from its environment. New workspaces in this project include it; use add_workspace_directory to put the folder into a workspace that already exists. Name exactly one of path or remote.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "A folder on this device. A Git repository or an ordinary folder." },
                    "remote": { "type": "string", "description": "A clone url. Build clones it into the project's own sources folder." },
                    "name": { "type": "string", "description": "What to call it. The folder's own name when omitted." },
                    "base_branch": { "type": "string", "description": "The branch workspaces are cut from. The repository's own when omitted." }
                }
            }
        }), json!({
            "name": "remove_project_source",
            "description": "Remove a folder added to this project only, reducing its divergence from its environment. Removing the last added folder ends that divergence. Environment sources must be removed with remove_environment_source. Nothing on disk moves and no existing workspace loses a directory; new workspaces in this project stop including it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source_id": { "type": "string", "description": "A source id with scope project from list_project_sources." }
                },
                "required": ["source_id"]
            }
        }), json!({
            "name": "add_environment_source",
            "description": "Add a folder to this project's environment. New workspaces in every project in this environment include it; use add_workspace_directory for a workspace that already exists. Name exactly one of path or remote.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "A folder on this device. A Git repository or an ordinary folder." },
                    "remote": { "type": "string", "description": "A clone url. Build clones it into the environment's own sources folder." },
                    "name": { "type": "string", "description": "What to call it. The folder's own name when omitted." },
                    "base_branch": { "type": "string", "description": "The branch workspaces are cut from. The repository's own when omitted." }
                }
            }
        }), json!({
            "name": "remove_environment_source",
            "description": "Remove a folder from this project's environment. Nothing on disk moves and no existing workspace loses a directory; new workspaces in every project in this environment stop including it. An environment keeps at least one source.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source_id": { "type": "string", "description": "A source id with scope environment from list_project_sources." }
                },
                "required": ["source_id"]
            }
        }), json!({
            "name": "reclaim_workspace",
            "description": "Remove a workspace whose work is safe somewhere else: every commit is pushed, nothing is uncommitted, no agent is working in it, and every task linked to it is Done or Closed. Its agents and terminals stop, its checkouts are handed back, the folder goes, and each linked task records the reclaim. The local branch each checkout carried goes too, unless it is a default branch, is checked out elsewhere or has commits no remote has; then it stays and the task says why. Refused, with the reasons, while anything still holds it. That refusal is the difference from delete_workspace, which removes whatever is there.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_id": { "type": "string", "description": "From list_workspaces. A workspace outside your project is refused." }
                },
                "required": ["workspace_id"]
            }
        }), workspace_suspension_tool("suspend_workspace",
            "Free checkout space for work you may return to. Keeps workspace settings, conversations, recoverable branches and local files Git cannot recreate. You can suspend a locked workspace and the user's removal lock stays in effect. Lists blockers by directory and reports starting, freed and retained bytes. Use reclaim_workspace for finished work and delete_workspace to discard an unlocked workspace."),
            workspace_suspension_tool("resume_workspace",
            "Restore a suspended workspace at its recorded paths, branches and commits. The same agents, conversations and queued notices are available after resume."),
            json!({
                "name": "set_workspace_auto_suspend",
                "description": "Choose whether the daily quiet-workspace check may suspend this workspace. Disable it for a workspace serving ongoing work even when its agent is idle. Manual suspension remains available.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "workspace_id": { "type": "string", "description": "From list_workspaces. Must be in your project." },
                        "enabled": { "type": "boolean" }
                    },
                    "required": ["workspace_id", "enabled"]
                }
            }),
            compaction::compact_agent_tool(), model_tools::set_agent_model_tool(), json!({
            "name": "post_thread_message",
            "description": format!("Send a message in your thread with the user. In this thread it is the only way they see what you say. Once the user is on a task (they filed it, commented on it, were asked on it, or chose to get its messages), talk to them about it on the task with comment_task. Comment on the task with comment_task when something changes what the reader should know: a decision or finding that changes the plan, a question, a handoff, or the final result with its evidence. The board already shows the task's column and assignee; do not comment to say you are still working. A question asked in your thread is answered in your thread, even when it is about a task. When the result is on a task the user is on, the Complete in your thread is one line that points to it. A task comment notice says who else was told of the comment: user notified, agents notified, or both. Never post a thread message or message another agent only to announce or forward that comment to anyone notified. Still read it with read_comment when it matters to you, act on the task, reply there when an answer is needed, and share meaningful new information. If you have none, end the turn without posting. Use status=Complete for an outcome or an answer, Waiting when the next step is the user's call, Blocked when you cannot proceed without them, or Working only while a long read on their question is still going, never as a progress report. The comment_task result says whether the user was notified and lists the agents notified. Do not post in your thread or message anyone it lists about the same comment, not even as Waiting: an ask on a task needs no thread message. A question the user asked in your thread is still answered there, and finished work still gets its one Complete or Blocked. {POST_ONLY} {PLAIN_UPDATE_OR_ASK} {ASK_STAYS_OPEN} {WAITING_AND_BLOCKED}"),
            "inputSchema": Self::project_message_input_schema()
        }), json!({
            "name": "message_agent",
            "description": format!("{MESSAGE_AGENT_DESCRIPTION} {POST_ONLY}"),
            "inputSchema": Self::message_agent_input_schema()
        }), json!({
            "name": "search_conversation",
            "description": SEARCH_CONVERSATION_DESCRIPTION,
            "inputSchema": Self::search_conversation_input_schema()
        }), json!({
            "name": "set_topic",
            "description": SET_TOPIC_DESCRIPTION,
            "inputSchema": Self::set_topic_input_schema()
        }), compaction::compact_self_tool()]);
        tools.extend(self.task_tools(creation));
        Value::Array(tools)
    }

    /// The coding agent's message: what it says, how its turn stands, and the
    /// choices it offers. Nothing else — which phase a report closes is the
    /// session's to know, not the agent's to claim.
    fn message_input_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "status": { "type": "string", "enum": ["Complete", "Blocked", "Waiting", "Working"] },
                "attachments": Self::agent_attachments_input_schema(),
                "body": { "type": "string", "description": SUMMARY_DESCRIPTION },
                "alert": alert_tools::alert_schema()
            },
            "required": ["status", "body"]
        })
    }

    /// Handle one newline-delimited JSON-RPC message.
    pub fn handle_message(&self, line: &str) -> Handled {
        self.handle_message_with_discovery(line, |_| false)
    }

    fn task_secret_attachments_available(&self, discover: impl FnOnce(&str) -> bool) -> bool {
        self.surface.supports_task_secret_attachments() && discover(TASK_SECRET_ATTACHMENTS)
    }

    fn task_approval_edges_available(&self, discover: impl FnOnce(&str) -> bool) -> bool {
        matches!(self.surface, McpSurface::Coding | McpSurface::Project)
            && discover(TASK_APPROVAL_EDGES)
    }

    fn negotiated_tools(&self, mut discover: impl FnMut(&str) -> bool) -> Value {
        let task_secret_attachments = self.task_secret_attachments_available(&mut discover);
        let approval_edges = self.task_approval_edges_available(&mut discover);
        let creation = match self.surface {
            McpSurface::Router => CreationHarnesses::default(),
            McpSurface::Coding | McpSurface::Project => CreationHarnesses {
                opencode: discover(OPENCODE_AGENT_CREATION),
                pi_rpc: discover(PI_RPC_AGENT_CREATION),
            },
        };
        let mut tools =
            self.tools_offering(task_secret_attachments, webhook_tools::offered(), creation);
        if approval_edges {
            waiting_on::extend_approval_tools(&mut tools);
        }
        tools
    }

    fn handle_message_with_discovery(
        &self,
        line: &str,
        discover: impl FnMut(&str) -> bool,
    ) -> Handled {
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => {
                return Handled {
                    reply: Some(error(Value::Null, -32700, "parse error")),
                    report: None,
                    ..Handled::default()
                }
            }
        };

        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");

        // No id → a notification: act, never reply.
        let Some(id) = id else {
            return Handled::default();
        };

        match method {
            "initialize" => {
                let version = msg
                    .get("params")
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_PROTOCOL_VERSION)
                    .to_string();
                Handled {
                    reply: Some(result(
                        id,
                        json!({
                            "protocolVersion": version,
                            "capabilities": { "tools": {} },
                            "serverInfo": { "name": format!("build-{}[{}]", self.surface.as_str(), self.owner_id), "version": env!("CARGO_PKG_VERSION") }
                        }),
                    )),
                    report: None,
                    ..Handled::default()
                }
            }
            "tools/list" => Handled {
                reply: Some(result(
                    id,
                    json!({ "tools": self.negotiated_tools(discover) }),
                )),
                ..Handled::default()
            },
            "tools/call" => self.handle_tools_call(id, msg.get("params")),
            _ => Handled {
                reply: Some(error(id, -32601, "method not found")),
                report: None,
                ..Handled::default()
            },
        }
    }

    fn handle_tools_call(&self, id: Value, params: Option<&Value>) -> Handled {
        let name = params
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        #[cfg(test)]
        if name == "task_secret_probe" {
            return acted(
                id,
                BridgeAction::TaskSecretProbe {
                    topic: "Protected probe call".into(),
                },
            );
        }
        if name == task_secret::ATTACH_TOOL
            || (matches!(name, "create_task" | "comment_task")
                && legacy_task_secret_refusal(params.and_then(|p| p.get("arguments"))).is_some())
        {
            return task_secret::handle_call(id, self.surface, name, params);
        }
        if self.surface != McpSurface::Router {
            let handled = library_tools::call(id.clone(), name, params)
                .or_else(|| alert_tools::call(id.clone(), name, params))
                .or_else(|| {
                    webhook_tools::call(id.clone(), name, params, webhook_tools::offered())
                });
            if let Some(handled) = handled {
                return handled;
            }
        }
        match self.surface {
            McpSurface::Router => self.handle_router_tools_call(id, name, params),
            McpSurface::Project => Self::handle_project_tools_call(id, name, params),
            McpSurface::Coding => self.handle_coding_tools_call(id, name, params),
        }
    }

    /// The project surface's `tools/call`: reads and writes of the project the
    /// agent belongs to, and the conversation tools every agent has.
    ///
    /// No arm reads a project out of the arguments. A call that carries one
    /// anyway is parsed as though it had not: the scope is the owner binding
    /// the daemon holds, and there is nothing here for an argument to widen.
    fn handle_project_tools_call(id: Value, name: &str, params: Option<&Value>) -> Handled {
        // The tracker first, then the workspace tools: both are shared by
        // the two working surfaces, so each is parsed in one place.
        if let Some(handled) = Self::handle_task_tools_call(&id, name, params) {
            return handled;
        }
        if let Some(handled) = workspace_tool_call(id.clone(), name, params) {
            return handled;
        }
        match name {
            "list_project_sources" => acted(id, BridgeAction::ListProjectSources),
            "add_project_source" => acted(
                id,
                BridgeAction::AddProjectSource {
                    path: optional_argument(params, "path"),
                    remote: optional_argument(params, "remote"),
                    name: optional_argument(params, "name"),
                    base_branch: optional_argument(params, "base_branch"),
                },
            ),
            "remove_project_source" => match required_argument(params, "source_id") {
                Ok(source_id) => acted(id, BridgeAction::RemoveProjectSource { source_id }),
                Err(message) => refused(id, message),
            },
            "add_environment_source" => acted(
                id,
                BridgeAction::AddEnvironmentSource {
                    path: optional_argument(params, "path"),
                    remote: optional_argument(params, "remote"),
                    name: optional_argument(params, "name"),
                    base_branch: optional_argument(params, "base_branch"),
                },
            ),
            "remove_environment_source" => match required_argument(params, "source_id") {
                Ok(source_id) => acted(id, BridgeAction::RemoveEnvironmentSource { source_id }),
                Err(message) => refused(id, message),
            },
            "suspend_workspace" => match required_argument(params, "workspace_id") {
                Ok(workspace_id) => acted(id, BridgeAction::SuspendWorkspace { workspace_id }),
                Err(message) => refused(id, message),
            },
            "set_workspace_auto_suspend" => {
                let workspace_id = match required_argument(params, "workspace_id") {
                    Ok(id) => id,
                    Err(message) => return refused(id, message),
                };
                let Some(enabled) = optional_flag(params, "enabled") else {
                    return refused(id, "enabled must be a boolean.");
                };
                acted(
                    id,
                    BridgeAction::SetWorkspaceAutoSuspend {
                        workspace_id,
                        enabled,
                    },
                )
            }
            "resume_workspace" => match required_argument(params, "workspace_id") {
                Ok(workspace_id) => acted(id, BridgeAction::ResumeWorkspace { workspace_id }),
                Err(message) => refused(id, message),
            },
            "reclaim_workspace" => match required_argument(params, "workspace_id") {
                Ok(workspace_id) => acted(id, BridgeAction::ReclaimWorkspace { workspace_id }),
                Err(message) => refused(id, message),
            },
            "message_agent" => message_agent_action(id, params),
            "search_conversation" => search_action(id, params),
            "set_topic" => topic_action(id, params),
            "set_name" => name_action(id, params),
            "compact_agent" => compaction::compact_agent_action(id, params),
            "set_agent_model" => model_tools::set_agent_model_action(id, params),
            "compact_self" => compaction::compact_self_action(id, params),
            "post_thread_message" => project_message(id, params),
            other => refused(id, unknown_tool(McpSurface::Project, other)),
        }
    }

    /// The coding surface's `tools/call`: its conversation, and the workspace
    /// tools it shares with the project surface.
    fn handle_coding_tools_call(&self, id: Value, name: &str, params: Option<&Value>) -> Handled {
        // The tracker first, then the workspace tools: both are shared by
        // the two working surfaces, so each is parsed in one place.
        if let Some(handled) = Self::handle_task_tools_call(&id, name, params) {
            return handled;
        }
        if let Some(handled) = workspace_tool_call(id.clone(), name, params) {
            return handled;
        }
        if name == "search_conversation" {
            return search_action(id, params);
        }
        if name == "set_topic" {
            return topic_action(id, params);
        }
        if name == "set_name" {
            return name_action(id, params);
        }
        if name == "set_workspace_name" {
            return workspace_name_action(id, params);
        }
        if name == "compact_self" {
            return compaction::compact_self_action(id, params);
        }
        if name == "message_agent" {
            return message_agent_action(id, params);
        }
        if name == "post_thread_message" {
            return match thread_post(params) {
                Ok(post) => Handled {
                    report: post.report(),
                    ..acted(id, post.into_action())
                },
                Err(error) => refused(id, error),
            };
        }
        Handled {
            reply: Some(tool_error(id, unknown_tool(McpSurface::Coding, name))),
            ..Handled::default()
        }
    }

    /// The router surface's `tools/call`. Router reads and mutations are daemon
    /// actions; terminal messages also emit a lifecycle report after posting.
    fn handle_router_tools_call(&self, id: Value, name: &str, params: Option<&Value>) -> Handled {
        let arguments = params
            .and_then(|p| p.get("arguments"))
            .cloned()
            .unwrap_or(Value::Null);
        let text = |field: &str| {
            arguments
                .get(field)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        };
        let required = |field: &'static str| text(field).ok_or(format!("{field} is required"));
        let action = match name {
            "list_projects" => Ok(BridgeAction::ListProjects),
            "list_work" => Ok(BridgeAction::ListWork),
            "read_conversation" => {
                required("entity_id").map(|entity_id| BridgeAction::ReadConversation {
                    entity_id,
                    agent_id: text("agent_id"),
                    limit: arguments
                        .get("limit")
                        .and_then(Value::as_u64)
                        .map(|limit| limit as usize)
                        .unwrap_or(DEFAULT_CONVERSATION_LIMIT)
                        .clamp(1, MAX_CONVERSATION_LIMIT),
                })
            }
            "dispatch_branch" => required("project_id").and_then(|project_id| {
                Ok(BridgeAction::DispatchBranch {
                    project_id,
                    branch: text("branch"),
                    name: required_created_agent_name(params, "name")?,
                    instruction: required("instruction")?,
                    rationale: text("rationale"),
                })
            }),
            "ask_user" => required("question").and_then(|question| {
                let options = ask_options(&arguments)?;
                if options
                    .iter()
                    .any(|option| option.kind == Some(crate::capture::CaptureTarget::Task))
                {
                    return Err("router task destinations have been retired".to_string());
                }
                Ok(BridgeAction::AskUser { question, options })
            }),
            "post_thread_message" => {
                let args = match serde_json::from_value::<SendMessageArgs>(arguments) {
                    Ok(args) => args,
                    Err(error) => {
                        return Handled {
                            reply: Some(tool_error(
                                id,
                                format!("invalid message arguments: {error}"),
                            )),
                            ..Handled::default()
                        }
                    }
                };
                if args.body.trim().is_empty() {
                    return Handled {
                        reply: Some(tool_error(id, "body is required".to_string())),
                        ..Handled::default()
                    };
                }
                let Some(status) = args.status.report() else {
                    return Handled {
                        action: Some(BridgeAction::RouterMessage {
                            body: args.body,
                            waiting: args.status == MessageStatus::Waiting,
                        }),
                        action_id: Some(id),
                        ..Handled::default()
                    };
                };
                let report = DoneReport::new(status, args.body);
                return Handled {
                    reply: Some(tool_ok(id, &report.summary)),
                    report: Some(report),
                    ..Handled::default()
                };
            }
            other => Err(unknown_tool(McpSurface::Router, other)),
        };
        match action {
            Ok(action) => Handled {
                action: Some(action),
                action_id: Some(id),
                ..Handled::default()
            },
            Err(message) => Handled {
                reply: Some(tool_error(id, message)),
                ..Handled::default()
            },
        }
    }

    /// Run the server over real stdio, forwarding each `done` to `on_report`
    /// and each thread operation to the scoped daemon callback.
    /// Blocks until stdin reaches EOF.
    pub fn run_stdio(
        &self,
        input: impl BufRead,
        output: impl Write,
        on_report: impl FnMut(DoneReport),
        mut on_action: impl FnMut(BridgeAction) -> Result<Value, String>,
    ) -> std::io::Result<()> {
        self.run_stdio_with_discovery(
            input,
            output,
            on_report,
            |action| on_action(action).map(Into::into),
            |_| false,
        )
    }

    /// Serve a launched session, negotiating against its daemon socket when
    /// listing tools and immediately before forwarding any protected action.
    pub fn run_stdio_with_daemon(
        &self,
        input: impl BufRead,
        output: impl Write,
        on_report: impl FnMut(DoneReport),
        socket: Option<&str>,
        session_token: Option<&str>,
    ) -> std::io::Result<()> {
        self.run_stdio_with_discovery(
            input,
            output,
            on_report,
            |action| {
                let path = socket.ok_or("Build daemon socket is not configured")?;
                let request = json!({
                    "task_id": self.owner_id,
                    "session_token": session_token,
                    "request": action,
                });
                client::forward(path, request)
            },
            |capability| {
                socket.zip(session_token).is_some_and(|(path, token)| {
                    client::discovers_capability(
                        path,
                        &self.owner_id,
                        token,
                        self.surface,
                        capability,
                    )
                })
            },
        )
    }

    fn forward_action(
        &self,
        action: BridgeAction,
        forward: impl FnOnce(BridgeAction) -> Result<client::Forwarded, String>,
        mut discover: impl FnMut(&str) -> bool,
    ) -> Result<client::Forwarded, String> {
        if action.requires_task_approval_edges()
            && !self.task_approval_edges_available(&mut discover)
        {
            return Err(TASK_APPROVAL_EDGES_UNAVAILABLE.into());
        }
        if action.requires_task_secret_attachments()
            && !self.task_secret_attachments_available(discover)
        {
            return Err(TASK_SECRET_MCP_UNAVAILABLE.into());
        }
        forward(action)
    }

    fn run_stdio_with_discovery(
        &self,
        input: impl BufRead,
        mut output: impl Write,
        mut on_report: impl FnMut(DoneReport),
        mut on_action: impl FnMut(BridgeAction) -> Result<client::Forwarded, String>,
        mut discover: impl FnMut(&str) -> bool,
    ) -> std::io::Result<()> {
        for line in input.lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let handled = self.handle_message_with_discovery(&line, &mut discover);
            let mut action_succeeded = true;
            let mut posted_message_id = None;
            if let (Some(id), Some(action)) = (handled.action_id, handled.action) {
                let mut confirmation = None;
                let reply = match self.forward_action(action, &mut on_action, &mut discover) {
                    Ok(client::Forwarded { value, output }) => {
                        confirmation = output;
                        posted_message_id = value
                            .get("message_id")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        tool_ok(id, &value.to_string())
                    }
                    Err(message) => {
                        action_succeeded = false;
                        tool_error(id, message)
                    }
                };
                output.write_all(reply.as_bytes())?;
                output.write_all(b"\n")?;
                output.flush()?;
                if let Some(confirmation) = confirmation {
                    confirmation.flushed(reply.len());
                }
            }
            if let Some(reply) = handled.reply {
                output.write_all(reply.as_bytes())?;
                output.write_all(b"\n")?;
                output.flush()?;
            }
            if action_succeeded {
                if let Some(report) = handled.report {
                    let mut report = report;
                    report.message_id = posted_message_id;
                    on_report(report);
                }
            }
        }
        Ok(())
    }
}

/// Read a `search_conversation` call's arguments into the typed query the
/// daemon runs. A filter the daemon could not act on (an author nobody is) is
/// rejected here rather than silently returning nothing.
fn conversation_query(arguments: &Value) -> Result<crate::thread::ConversationQuery, String> {
    let text = |field: &str| {
        arguments
            .get(field)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let role = text("role");
    if let Some(role) = &role {
        if !["user", "agent", crate::thread::EVENT_ROLE].contains(&role.as_str()) {
            return Err(format!(
                "role must be one of user, agent, {}",
                crate::thread::EVENT_ROLE
            ));
        }
    }
    Ok(crate::thread::ConversationQuery {
        text: text("query"),
        file: text("file"),
        commit: text("commit"),
        stage: text("stage"),
        role,
        since_sequence: arguments.get("since_sequence").and_then(Value::as_u64),
        limit: arguments
            .get("limit")
            .and_then(Value::as_u64)
            .map(|limit| limit as usize)
            .unwrap_or(crate::thread::DEFAULT_QUERY_LIMIT),
    })
}

/// A JSON-RPC success response line.
fn result(id: Value, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string()
}

/// A JSON-RPC error response line (protocol-level failure).
fn error(id: Value, code: i64, message: &str) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }).to_string()
}

/// An MCP tool result reporting success (`isError: false`).
/// What `done` asks for in `summary`: the whole report, because it is the
/// one thing the reviewer reads. There used to be a structured
/// `completion_report` beside a one-sentence summary; the card it drew was
/// noise under a sentence too short to stand alone, and the detail lived in
/// the activity log nobody should have to open. Now the summary carries it.
/// A tool call that became the action the daemon will run.
fn acted(id: Value, action: BridgeAction) -> Handled {
    Handled {
        action: Some(action),
        action_id: Some(id),
        ..Handled::default()
    }
}

/// A tool call the parser refused, with the reason the agent can act on.
/// What a call to a tool this surface does not have is told. An agent resumed
/// across the task rename (#190) remembers the tools by their old names: when
/// the surface has the tool under its new name, the refusal says so.
fn unknown_tool(surface: McpSurface, name: &str) -> String {
    let renamed = name
        .strip_suffix("_issues")
        .map(|stem| format!("{stem}_tasks"))
        .or_else(|| {
            name.strip_suffix("_issue")
                .map(|stem| format!("{stem}_task"))
        })
        .filter(|now| DoneServer::tool_names_of(surface).contains(now));
    match renamed {
        Some(now) => format!("unknown tool: {name}; it is now called {now}"),
        None => format!("unknown tool: {name}"),
    }
}

fn refused(id: Value, message: impl Into<String>) -> Handled {
    Handled {
        reply: Some(tool_error(id, message.into())),
        ..Handled::default()
    }
}

// Reject secret fields before either ingress decodes a legacy action as a
// text-only mutation.
pub(crate) fn legacy_task_secret_refusal(fields: Option<&Value>) -> Option<&'static str> {
    fields
        .is_some_and(crate::execution::dispatch::has_task_secret_write_fields)
        .then_some(TASK_SECRET_MCP_UNAVAILABLE)
}

const COMMENT_ARGUMENTS: &[&str] = &[
    "task_id",
    "body",
    "attachments",
    "refs",
    "track",
    "alert",
    "anchor",
    "reply_to",
    "opinion",
];

fn comment_task_action(params: Option<&Value>) -> Result<BridgeAction, String> {
    only_known_arguments(params, COMMENT_ARGUMENTS)?;
    let task_id = current_id(&required_argument(params, "task_id")?);
    let body = required_argument(params, "body")?;
    comment_task_with_body(params, task_id, body)
}

fn comment_task_with_body(
    params: Option<&Value>,
    task_id: String,
    body: String,
) -> Result<BridgeAction, String> {
    let refs = task_refs(params)?;
    let attachments = value_list_argument(params, "attachments");
    let track = optional_flag(params, "track");
    let alert = alert_argument(params, &body)?;
    let anchor =
        optional_json_argument::<crate::tracker::ReviewCommentAnchorInput>(params, "anchor")?
            .map(Into::into);
    let reply_to = optional_json_argument(params, "reply_to")?;
    let opinion = optional_json_argument::<crate::tracker::ReviewOpinionInput>(params, "opinion")?
        .map(Into::into);
    if anchor.is_some() || reply_to.is_some() || opinion.is_some() {
        Ok(BridgeAction::TrackerReviewCommentTask {
            task_id,
            body,
            refs,
            attachments,
            track,
            alert,
            anchor,
            reply_to,
            opinion,
        })
    } else {
        Ok(BridgeAction::TrackerCommentTask {
            task_id,
            body,
            refs,
            attachments,
            track,
            alert,
        })
    }
}

/// One optional string argument, trimmed. Blank reads as absent, because a
/// harness filling a schema in reaches for "" long before it omits a key.
fn optional_argument(params: Option<&Value>, field: &str) -> Option<String> {
    params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get(field))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn optional_json_argument<T: serde::de::DeserializeOwned>(
    params: Option<&Value>,
    field: &str,
) -> Result<Option<T>, String> {
    params
        .and_then(|params| params.get("arguments"))
        .and_then(|arguments| arguments.get(field))
        .filter(|value| match value {
            Value::Null => false,
            Value::String(text) => !text.trim().is_empty(),
            Value::Object(fields) => !fields.is_empty(),
            _ => true,
        })
        .map(|value| {
            let normalized = match value {
                Value::String(text) => Value::String(text.trim().to_string()),
                _ => value.clone(),
            };
            serde_json::from_value(normalized).map_err(|error| format!("invalid {field}: {error}"))
        })
        .transpose()
}

/// One required string argument, trimmed, or why the call cannot be made.
fn required_argument(params: Option<&Value>, field: &str) -> Result<String, String> {
    params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get(field))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("{field} is required"))
}

/// Agent-originated creation always names its agent. The wire's `agent.add`
/// and `tasks.assign` remain optional so a user can create an unnamed agent.
fn created_agent_name(name: Option<&str>) -> Result<String, String> {
    let name = name
        .filter(|name| !name.trim().is_empty())
        .ok_or("Build cannot start an agent without a name.")?;
    crate::agent::agent_name_from(name)
}

fn required_created_agent_name(params: Option<&Value>, field: &str) -> Result<String, String> {
    created_agent_name(
        params
            .and_then(|p| p.get("arguments"))
            .and_then(|arguments| arguments.get(field))
            .and_then(Value::as_str),
    )
}

fn require_created_agent_name(assignee: &Value) -> Result<(), String> {
    if matches!(
        assignee.get("kind").and_then(Value::as_str),
        Some("new_workspace" | "new_agent" | "new_project_agent")
    ) {
        created_agent_name(assignee.get("agent_name").and_then(Value::as_str))?;
    }
    Ok(())
}

/// One workspace tool call, on whichever surface asked for it. `None` is "not
/// one of theirs", which is how each surface goes on to its own tools.
///
/// The surfaces share this parser so that a tool a surface gains is parsed the
/// one way: the arguments a workspace tool takes, and the refusals for the ones
/// it was not given, cannot come out different depending on who called.
fn workspace_tool_call(id: Value, name: &str, params: Option<&Value>) -> Option<Handled> {
    Some(match workspace_tool_action(name, params)? {
        Ok(action) => acted(id, action),
        Err(message) => refused(id, message),
    })
}

/// The typed action behind one workspace tool name, or the argument the call is
/// missing. `None` when the name is not a workspace tool at all.
fn workspace_tool_action(
    name: &str,
    params: Option<&Value>,
) -> Option<Result<BridgeAction, String>> {
    let parsed = match name {
        "list_workspaces" => Ok(BridgeAction::ListWorkspaces),
        "list_harnesses" => Ok(BridgeAction::ListHarnesses),
        "list_workspace_agents" => required_argument(params, "workspace_id")
            .map(|workspace_id| BridgeAction::ListWorkspaceAgents { workspace_id }),
        "create_workspace" => {
            required_argument(params, "name").map(|name| BridgeAction::CreateWorkspace {
                name,
                isolation: optional_argument(params, "isolation"),
            })
        }
        "add_workspace_agent" => {
            required_argument(params, "workspace_id").and_then(|workspace_id| {
                let name = required_created_agent_name(params, "name")?;
                Ok(BridgeAction::AddWorkspaceAgent {
                    workspace_id,
                    level: optional_json_argument(params, "level")?,
                    harness: optional_json_argument(params, "harness")?,
                    model: optional_json_argument(params, "model")?,
                    effort: optional_json_argument(params, "effort")?,
                    name: Some(name),
                    role: optional_argument(params, "role"),
                    capability: optional_argument(params, "capability"),
                })
            })
        }
        "remove_workspace_agent" => {
            required_argument(params, "workspace_id").and_then(|workspace_id| {
                Ok(BridgeAction::RemoveWorkspaceAgent {
                    workspace_id,
                    agent_id: required_argument(params, "agent_id")?,
                })
            })
        }
        "message_workspace_agent" => {
            required_argument(params, "workspace_id").and_then(|workspace_id| {
                Ok(BridgeAction::MessageWorkspaceAgent {
                    workspace_id,
                    agent_id: optional_argument(params, "agent_id"),
                    body: required_argument(params, "body")?,
                })
            })
        }
        "list_project_agents" => Ok(BridgeAction::ListProjectAgents),
        "add_project_agent" => required_created_agent_name(params, "name").and_then(|name| {
            Ok(BridgeAction::AddProjectAgent {
                level: optional_json_argument(params, "level")?,
                harness: optional_json_argument(params, "harness")?,
                model: optional_json_argument(params, "model")?,
                effort: optional_json_argument(params, "effort")?,
                name: Some(name),
                role: optional_argument(params, "role"),
                capability: optional_argument(params, "capability"),
            })
        }),
        "delete_workspace" => required_argument(params, "workspace_id")
            .map(|workspace_id| BridgeAction::DeleteWorkspace { workspace_id }),
        "add_workspace_directory" => {
            required_argument(params, "workspace_id").map(|workspace_id| {
                BridgeAction::AddWorkspaceDirectory {
                    workspace_id,
                    source_id: optional_argument(params, "source_id"),
                    path: optional_argument(params, "path"),
                    remote: optional_argument(params, "remote"),
                    name: optional_argument(params, "name"),
                }
            })
        }
        "remove_workspace_directory" => {
            required_argument(params, "workspace_id").and_then(|workspace_id| {
                Ok(BridgeAction::RemoveWorkspaceDirectory {
                    workspace_id,
                    directory_id: required_argument(params, "directory_id")?,
                })
            })
        }
        _ => return None,
    };
    Some(parsed)
}

/// Every advertised MCP page size is covered by the busy latency budget.
pub(crate) const MCP_TASK_LIST_MAX: u64 = 20;

fn task_list_action(params: Option<&Value>) -> Result<BridgeAction, String> {
    let limit = argument(params, "limit")
        .filter(|value| !value.is_null())
        .map(|value| {
            value
                .as_u64()
                .filter(|limit| (1..=MCP_TASK_LIST_MAX).contains(limit))
                .ok_or_else(|| format!("limit must be 1 to {MCP_TASK_LIST_MAX}"))
        })
        .transpose()?;
    let cursor = argument(params, "cursor")
        .filter(|value| !value.is_null())
        .map(|value| {
            serde_json::from_value(value).map_err(|_| "cursor must be a string".to_string())
        })
        .transpose()?;
    Ok(BridgeAction::TrackerListTasks {
        state: optional_argument(params, "state"),
        status: optional_argument(params, "status"),
        label: optional_argument(params, "label"),
        limit,
        cursor,
    })
}

// ------------------------------------------------------ task tracker ---
/// The task tools whose arguments are read whole by one builder; `None` for
/// every other tool.
fn built_task_action(name: &str, params: Option<&Value>) -> Option<Result<BridgeAction, String>> {
    let build: fn(Option<&Value>) -> Result<BridgeAction, String> = match name {
        "list_tasks" => task_list_action,
        "create_task" => create_task_action,
        "place_task" => place_task_action,
        "comment_task" => comment_task_action,
        _ => return None,
    };
    Some(build(params))
}

/// `create_task`'s arguments as the action that files the task.
fn create_task_action(params: Option<&Value>) -> Result<BridgeAction, String> {
    Ok(BridgeAction::TrackerCreateTask {
        title: required_argument(params, "title")?,
        body: optional_argument(params, "body"),
        status: optional_argument(params, "status"),
        labels: string_list_argument(params, "labels"),
        priority: optional_argument(params, "priority"),
        attachments: value_list_argument(params, "attachments"),
        track: optional_flag(params, "track"),
        level: optional_json_argument(params, "level")?,
        placement: placement_argument(params)?,
    })
}

/// `place_task`'s arguments as the action that moves the task.
fn place_task_action(params: Option<&Value>) -> Result<BridgeAction, String> {
    Ok(BridgeAction::TrackerPlaceTask {
        task_id: current_id(&required_argument(params, "task_id")?),
        placement: placement_argument(params)?,
        track: optional_flag(params, "track"),
    })
}

/// `parent_task_id` and `later`, read the way every entry reads them (#1217).
fn placement_argument(params: Option<&Value>) -> Result<crate::tracker::Placement, String> {
    let arguments = params
        .and_then(|p| p.get("arguments"))
        .cloned()
        .unwrap_or(Value::Null);
    crate::tracker::Placement::from_params(&arguments)
}

// Three argument readers the tracker's tools need and the ones above do not:
// a whole value, a list of words, and a list of typed references.

/// One argument whole, for a tool whose argument is not a string.
/// One optional boolean argument. Absent and a non-boolean are both `None`,
/// so the caller's own default stands: a flag nobody set is not a flag set to
/// false.
fn optional_flag(params: Option<&Value>, field: &str) -> Option<bool> {
    params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get(field))
        .and_then(Value::as_bool)
}

fn argument(params: Option<&Value>, field: &str) -> Option<Value> {
    params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get(field))
        .cloned()
}

/// A list of words, with anything that is not one dropped. Absent is empty:
/// a tool that was given no labels was given no labels.
/// A list of objects an argument carries through untouched — the attachment
/// descriptors, which the tracker resolves and re-reads from disk. Nothing is
/// validated here: a path is a fence question, and the fence is where the file
/// is opened.
fn value_list_argument(params: Option<&Value>, field: &str) -> Vec<Value> {
    argument(params, field)
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| entry.is_object())
        .collect()
}

fn string_list_argument(params: Option<&Value>, field: &str) -> Vec<String> {
    argument(params, field)
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// Unlike older list arguments, a malformed label list must be refused rather
/// than silently dropping a requested change.
fn label_list_argument(params: Option<&Value>, field: &str) -> Result<Vec<String>, String> {
    match argument(params, field) {
        None => Ok(Vec::new()),
        Some(Value::Array(values)) => values
            .into_iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| format!("{field} labels must be strings"))
            })
            .collect(),
        Some(_) => Err(format!("{field} labels must be an array")),
    }
}

/// A comment's typed references, parsed here so a malformed one refuses the
/// call rather than reaching the daemon as an empty list.
fn task_refs(params: Option<&Value>) -> Result<Vec<crate::thread::ThreadLink>, String> {
    match argument(params, "refs") {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(values)) => values
            .into_iter()
            .map(|value| serde_json::from_value(value).map_err(|error| format!("refs: {error}")))
            .collect(),
        Some(_) => Err("refs must be an array".to_string()),
    }
}

/// `search_conversation`, on every surface that has a conversation.
fn search_action(id: Value, params: Option<&Value>) -> Handled {
    let arguments = params
        .and_then(|p| p.get("arguments"))
        .cloned()
        .unwrap_or(Value::Null);
    match conversation_query(&arguments) {
        Ok(query) => acted(id, BridgeAction::SearchConversation { query }),
        Err(message) => refused(id, message),
    }
}

/// `message_agent`, on every surface that has a conversation.
fn message_agent_action(id: Value, params: Option<&Value>) -> Handled {
    let parsed: Result<BridgeAction, String> = (|| {
        let agent_id = required_argument(params, "agent_id")?;
        let body = required_argument(params, "body")?;
        let arguments = params
            .and_then(|params| params.get("arguments"))
            .unwrap_or(&Value::Null);
        let attachments = message_attachment_arguments(arguments)?;
        Ok(BridgeAction::MessageAgent {
            agent_id,
            body,
            attachments,
        })
    })();
    match parsed {
        Ok(action) => acted(id, action),
        Err(message) => refused(id, message),
    }
}

/// A malformed file list must never silently become a text-only message.
fn message_attachment_arguments(arguments: &Value) -> Result<Vec<Value>, String> {
    let Some(value) = arguments
        .get("attachments")
        .filter(|value| !value.is_null())
    else {
        return Ok(Vec::new());
    };
    let listed = value.as_array().ok_or("attachments must be an array")?;
    for entry in listed {
        entry
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .ok_or("each attachment needs a path")?;
        if entry.get("name").is_some_and(|name| !name.is_string()) {
            return Err("attachment name must be a string".into());
        }
    }
    Ok(listed.clone())
}

/// `set_topic`, on every surface that has a conversation.
fn topic_action(id: Value, params: Option<&Value>) -> Handled {
    let topic = params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get("topic"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    match normalized_topic(topic) {
        Ok(topic) => acted(id, BridgeAction::SetTopic { topic }),
        Err(message) => refused(id, message),
    }
}

/// `set_name`, on every surface that has a conversation. Shape is checked
/// here; whether the name is already taken is the daemon's, because only it
/// knows who else is on the conversation.
fn name_action(id: Value, params: Option<&Value>) -> Handled {
    let name = params
        .and_then(|p| p.get("arguments"))
        .and_then(|arguments| arguments.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    match crate::agent::agent_name_from(name) {
        Ok(name) => acted(id, BridgeAction::SetName { name }),
        Err(message) => refused(id, message),
    }
}

fn workspace_name_action(id: Value, params: Option<&Value>) -> Handled {
    let arguments = params.and_then(|p| p.get("arguments"));
    if arguments
        .and_then(Value::as_object)
        .is_some_and(|args| args.keys().any(|key| key != "name"))
    {
        return refused(id, "set_workspace_name accepts only name");
    }
    let raw = arguments
        .and_then(|args| args.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    match normalized_workspace_name(raw) {
        Ok(name) => acted(id, BridgeAction::SetWorkspaceName { name }),
        Err(message) => refused(id, message),
    }
}

pub(crate) fn normalized_workspace_name(raw: &str) -> Result<String, String> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err("set_workspace_name: name cannot be empty".into());
    }
    if name.len() > MAX_TOPIC_BYTES {
        return Err(format!(
            "set_workspace_name: name must be at most {MAX_TOPIC_BYTES} bytes"
        ));
    }
    Ok(name)
}

/// A project agent's message: a status and a sentence, and no phase to report.
/// Complete and Blocked end the turn the way they do everywhere else; they end
/// no phase, because a project agent runs none.
fn project_message(id: Value, params: Option<&Value>) -> Handled {
    match thread_post(params) {
        Ok(post) => acted(id, post.into_action()),
        Err(error) => refused(id, error),
    }
}

/// What one `post_thread_message` call says, on either surface that has it.
struct ThreadPost {
    status: MessageStatus,
    body: String,
    alert: Option<AlertDraft>,
    attachments: Vec<Value>,
}

impl ThreadPost {
    fn report(&self) -> Option<DoneReport> {
        let status = self.status.report()?;
        Some(DoneReport::new(status, self.body.clone()))
    }

    fn into_action(self) -> BridgeAction {
        BridgeAction::PostThreadMessage {
            still_working: self.status == MessageStatus::Working,
            waiting: self.status == MessageStatus::Waiting,
            blocked: self.status == MessageStatus::Blocked,
            body: self.body,
            alert: self.alert,
            attachments: self.attachments,
        }
    }
}

/// What a thread post may carry. An agent on an older prompt still sends the
/// last four, which are ignored: the message they ride is a real outcome.
const POST_ARGUMENTS: &[&str] = &[
    "status",
    "body",
    "alert",
    "attachments",
    "phase",
    "outputs",
    "anchor",
    "links",
];

fn thread_post(params: Option<&Value>) -> Result<ThreadPost, String> {
    only_known_arguments(params, POST_ARGUMENTS)?;
    let status = argument(params, "status").ok_or("status is required")?;
    let status =
        serde_json::from_value(status).map_err(|error| format!("invalid status: {error}"))?;
    let body = required_argument(params, "body")?;
    Ok(ThreadPost {
        status,
        alert: alert_argument(params, &body)?,
        attachments: message_attachment_arguments(
            params
                .and_then(|params| params.get("arguments"))
                .unwrap_or(&Value::Null),
        )?,
        body,
    })
}

/// The alert a message or comment carries, refused here when it could not be
/// raised from these words.
fn alert_argument(params: Option<&Value>, body: &str) -> Result<Option<AlertDraft>, String> {
    let alert = optional_json_argument::<AlertDraft>(params, "alert")?;
    if let Some(alert) = &alert {
        alert.checked(body)?;
    }
    Ok(alert)
}

/// Refuses an argument the tool does not take. Dropping one that asks the user
/// something would leave its agent waiting for an answer nobody was asked for.
fn only_known_arguments(params: Option<&Value>, known: &[&str]) -> Result<(), String> {
    let arguments = params
        .and_then(|params| params.get("arguments"))
        .and_then(Value::as_object);
    let unknown = arguments
        .into_iter()
        .flat_map(|arguments| arguments.keys())
        .find(|key| !known.contains(&key.as_str()));
    match unknown {
        Some(key) => Err(format!("{key} is not a caller field")),
        None => Ok(()),
    }
}

const SUMMARY_DESCRIPTION: &str = concat!("The full report of this turn, in markdown, written for a reviewer who will not open the activity log. Lead with the outcome in one sentence, then say what changed and where (the files that carry it and why), how you verified it and what you could not, the decisions a reviewer would otherwise have to reverse-engineer, and what you deliberately left out or that remains at risk. Leave a heading out rather than pad it. If blocked or failed, lead with what is needed instead. When the result is on a task the user is on, the Complete in your thread is one line that points to it.", reference_shapes_note!());

/// What `set_topic` says about itself on every `tools/list`. The cold prompt
/// asks for the call; this is what is still in context when the agent makes
/// it, so it carries the shape rule itself.
/// The one tool a session with no memory of the work needs to know exists, so
/// the description says what to do INSTEAD of scrolling: ask a question.
const MESSAGE_AGENT_DESCRIPTION: &str = "Say something to another agent working this project: a question for whoever is on the piece you depend on, or work to hand over. It arrives knowing you sent it and not the user, and when that agent finishes the turn its report comes back to you as a message. You cannot message yourself, and no agent outside this project is reachable. This talks to an agent. post_thread_message talks to the user in your thread, and comment_task talks to them on the tasks they are on. A task comment notice says who else was told of the comment: user notified, agents notified, or both. Never post a thread message or message another agent only to announce or forward that comment to anyone notified. Still read it with read_comment when it matters to you, act on the task, reply there when an answer is needed, and share meaningful new information. If you have none, end the turn without posting.";

const SEARCH_CONVERSATION_DESCRIPTION: &str = "Search your Build conversation history — every past message and event, including the ones from sessions before yours. Use it whenever you need context you do not have: what was decided about a file, why a commit was made, what the reviewer already asked for. Search rather than replay: never scroll the terminal or re-read the whole conversation to find something. Filters combine, results are newest first, and each hit is an excerpt with its sequence number, not the full item.";

const SET_NAME_DESCRIPTION: &str = "Say what to call you: a short, meaningful name for what you are working on — \"Tracker\", \"Rail scroll\", \"Prompt & tool polish\". This is your NAME, not your topic: the topic is what you are doing now and changes with the work, the name is who you are and replaces \"Agent 1\" in the rail, in every message you send and everywhere else you are named. Pick something the user would recognise from across a list of agents, and set it once.";

const SET_TOPIC_DESCRIPTION: &str = "Name what this conversation is about, in 2-4 words: the objective you are setting out to achieve, not the steps. The conversation header shows it in place of the harness name, and says \"Starting\" until you call this. Call it first thing in a new conversation, and again if the objective changes.";

/// The most bytes a topic may carry after normalization. Four words leave
/// room under this; it is the guard against one enormous \"word\".
const MAX_TOPIC_BYTES: usize = 80;

/// The topic a `set_topic` call names, normalized to one space between words,
/// or why the call is refused. Two to four words, because the header wears it
/// where a harness name used to fit.
fn normalized_topic(raw: &str) -> Result<String, String> {
    let words: Vec<&str> = raw.split_whitespace().collect();
    if !(2..=4).contains(&words.len()) {
        return Err(format!(
            "topic must be an objective in 2-4 words, got {} word(s): {:?}",
            words.len(),
            raw.trim()
        ));
    }
    let topic = words.join(" ");
    if topic.len() > MAX_TOPIC_BYTES {
        return Err(format!(
            "topic must be at most {MAX_TOPIC_BYTES} bytes, got {}",
            topic.len()
        ));
    }
    Ok(topic)
}

fn tool_ok(id: Value, text: &str) -> String {
    result(
        id,
        json!({ "content": [{ "type": "text", "text": text }], "isError": false }),
    )
}

/// An MCP tool result reporting a tool-level error the agent can correct.
fn tool_error(id: Value, text: String) -> String {
    result(
        id,
        json!({ "content": [{ "type": "text", "text": text }], "isError": true }),
    )
}

/// The stdio adapter preserves structured PR refusals carried by the daemon.
/// Other tools keep their established success value and plain error text.
pub fn daemon_action_result(value: Value) -> Result<Value, String> {
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(value.get("result").cloned().unwrap_or(Value::Null));
    }
    let message = value
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("Build daemon rejected the request");
    if let (Some(code), Some(retryable)) = (
        value.get("error_code").and_then(Value::as_str),
        value.get("retryable").and_then(Value::as_bool),
    ) {
        let mut refusal = json!({"error":message,"error_code":code,"retryable":retryable});
        if let Some(details) = value.get("details") {
            refusal["details"] = details.clone();
        }
        return Err(refusal.to_string());
    }
    Err(message.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(any(target_os = "linux", target_os = "macos"), feature = "testing"))]
    #[test]
    fn private_pi_rpc_changes_only_the_agent_creation_harness_choices() {
        let tools_list = |server: DoneServer| {
            let reply = server
                .handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
                .reply
                .unwrap();
            parse(&reply)["result"]["tools"].as_array().unwrap().clone()
        };
        for ordinary in [server, project] {
            let mut expected = tools_list(ordinary());
            for name in ["add_workspace_agent", "add_project_agent", "assign_task"] {
                let tool = expected
                    .iter_mut()
                    .find(|tool| tool["name"] == name)
                    .unwrap();
                let properties = &mut tool["inputSchema"]["properties"];
                let harness = if name == "assign_task" {
                    &mut properties["assignee"]["properties"]["harness"]
                } else {
                    &mut properties["harness"]
                };
                let choices = harness["enum"].as_array_mut().unwrap();
                assert!(!choices.contains(&json!("pi_rpc")));
                choices.push(json!("pi_rpc"));
                assert!(!harness["description"].as_str().unwrap().contains("pi_rpc"));
                let description = harness["description"].as_str().unwrap().replace(
                    ". Omit to use the device's choice",
                    "; pi_rpc — Pi. Omit to use the device's choice",
                );
                harness["description"] = json!(description);
            }
            assert_eq!(tools_list(ordinary().with_private_pi_rpc()), expected);
        }
        assert_eq!(
            tools_list(router().with_private_pi_rpc()),
            tools_list(router())
        );
        assert!(!crate::models::provider_catalogs()
            .iter()
            .any(|offer| offer.id == crate::models::AgentProvider::PiRpc));
    }

    #[test]
    fn approval_waits_negotiate_mcp_mutations_with_the_current_daemon() {
        let server = server();
        let list = r#"{"jsonrpc":"2.0","id":0,"method":"tools/list"}"#;
        let request = |id, waiting_on: Value| {
            json!({
                "jsonrpc":"2.0", "id":id, "method":"tools/call", "params":{
                    "name":"create_task", "arguments":{"title":"Dependent task","waiting_on":waiting_on}
                }
            })
        };
        let conditional = request(
            2,
            json!([{"task_id":"task-review","condition":"review_approved"}]),
        );
        let input = format!(
            "{list}\n{}\n{conditional}\n",
            request(1, json!(["task-work"]))
        );
        for capable in [false, true] {
            let mut output = Vec::new();
            let mut forwarded = Vec::new();
            server
                .run_stdio_with_discovery(
                    input.as_bytes(),
                    &mut output,
                    |_| {},
                    |action| {
                        forwarded.push(serde_json::to_value(action).unwrap());
                        Ok(json!({}).into())
                    },
                    |capability| capable && capability == TASK_APPROVAL_EDGES,
                )
                .unwrap();
            let replies = std::str::from_utf8(&output)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                replies[0]["result"].to_string().contains("review_approved"),
                capable
            );
            assert_eq!(forwarded.len(), if capable { 2 } else { 1 });
            assert_eq!(forwarded[0]["waiting_on"], json!(["task-work"]));
            if capable {
                assert_eq!(
                    forwarded[1]["waiting_on"],
                    conditional["params"]["arguments"]["waiting_on"]
                );
            } else {
                assert_eq!(replies[2]["result"]["isError"], true);
                assert!(replies[2]
                    .to_string()
                    .contains(TASK_APPROVAL_EDGES_UNAVAILABLE));
            }
        }
    }

    fn server() -> DoneServer {
        DoneServer::new("task-123")
    }

    fn parse(reply: &str) -> Value {
        serde_json::from_str(reply).expect("reply is valid JSON")
    }

    #[test]
    fn daemon_pr_refusals_retain_codes_and_recovery_details_in_stdio() {
        let refusal = json!({
            "ok":false,"error":"The review changed; fetch its current version",
            "error_code":"stale_version","retryable":false,
            "details":{"task_id":"task-1","current_version":3,"recovery":"Read get_review"}
        });
        let input = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
            "name":"close_review","arguments":{"task_id":"task-1","expected_version":1,"description":"Superseded"}
        }}).to_string();
        let mut output = Vec::new();
        server()
            .run_stdio(
                std::io::Cursor::new(input),
                &mut output,
                |_| {},
                |_| daemon_action_result(refusal.clone()),
            )
            .unwrap();
        let response = parse(std::str::from_utf8(&output).unwrap());
        assert_eq!(response["result"]["isError"], true);
        let text = response["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("review_api_error:"));
        let structured: Value =
            serde_json::from_str(text).expect("PR error is readable structured JSON");
        assert_eq!(structured["error"], refusal["error"]);
        assert_eq!(structured["error_code"], "stale_version");
        assert_eq!(structured["retryable"], false);
        assert_eq!(structured["details"], refusal["details"]);
    }

    #[test]
    fn daemon_action_result_preserves_legacy_error_text_and_success_shapes() {
        assert_eq!(
            daemon_action_result(json!({"ok":true,"result":{"task_id":"task-1"}})),
            Ok(json!({"task_id":"task-1"}))
        );
        assert_eq!(daemon_action_result(json!({"ok":true})), Ok(Value::Null));
        assert_eq!(
            daemon_action_result(json!({"ok":false,"error":"legacy refusal"})),
            Err("legacy refusal".into())
        );
        assert_eq!(
            daemon_action_result(json!({"ok":false})),
            Err("Build daemon rejected the request".into())
        );
    }

    #[test]
    fn initialize_reports_capabilities_and_echoes_version() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#,
        );
        let v = parse(&h.reply.unwrap());
        assert_eq!(v["id"], 1);
        assert_eq!(v["result"]["protocolVersion"], "2024-11-05");
        assert!(v["result"]["capabilities"]["tools"].is_object());
        assert!(v["result"]["serverInfo"]["name"]
            .as_str()
            .unwrap()
            .contains("task-123"));
        assert!(h.report.is_none());
    }

    #[test]
    fn tools_list_exposes_message_search_and_topic_tools() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let tools = v["result"]["tools"].as_array().unwrap();
        assert_eq!(
            tools.len(),
            7 + WORKSPACE_TOOLS.len() + TASK_TOOLS.len() + AFTER_THE_BOARD.len()
        );
        assert_eq!(tools[0]["name"], "post_thread_message");
        assert_eq!(tools[1]["name"], "message_agent");
        assert_eq!(tools[2]["name"], "search_conversation");
        assert_eq!(tools[3]["name"], "set_topic");
        assert_eq!(tools[4]["name"], "compact_self");
        assert_eq!(tools[5]["name"], "set_name");
        assert_eq!(
            tools[0]["inputSchema"]["properties"]["status"]["enum"],
            json!(["Complete", "Blocked", "Waiting", "Working"])
        );
    }

    /// The topic is the agent's own word for what the conversation is about,
    /// and the header wears it in place of the harness name — so it has to
    /// be a short objective, not a sentence. Two to four words is the shape;
    /// anything else comes back as a correctable tool error naming the rule,
    /// never a silently truncated heading.
    #[test]
    fn set_topic_takes_a_two_to_four_word_objective_and_refuses_the_rest() {
        let call = |topic: &str| {
            server().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":40,"method":"tools/call","params":{{"name":"set_topic","arguments":{{"topic":{}}}}}}}"#,
                serde_json::to_string(topic).unwrap()
            ))
        };
        let h = call("  Unify   prompt delivery ");
        assert!(
            h.reply.is_none(),
            "an accepted call is an action, not a reply"
        );
        assert_eq!(
            h.action,
            Some(BridgeAction::SetTopic {
                topic: "Unify prompt delivery".to_string()
            }),
            "trimmed, and the spaces between words folded to one"
        );
        assert_eq!(
            call("Add topic tool now").action,
            Some(BridgeAction::SetTopic {
                topic: "Add topic tool now".to_string()
            })
        );

        for (topic, why) in [
            ("", "empty"),
            ("Refactor", "one word"),
            ("Make the parser handle five", "five words"),
        ] {
            let h = call(topic);
            assert!(h.action.is_none(), "{why}: {topic:?}");
            let reply = parse(&h.reply.expect(why));
            let text = reply["result"]["content"][0]["text"].as_str().unwrap();
            assert!(
                reply["result"]["isError"] == true && text.contains("2") && text.contains("4"),
                "{why}: the refusal names the rule: {text}"
            );
        }
        let missing = server().handle_message(
            r#"{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"set_topic","arguments":{}}}"#,
        );
        assert!(missing.action.is_none());
        assert_eq!(parse(&missing.reply.unwrap())["result"]["isError"], true);
    }

    /// This description outlives context compaction (it rides every
    /// `tools/list`) while the spawn prompt's protocol block does not — so it is
    /// the statement still in context when an ambiguous message lands, and it
    /// has to carry the rule rather than point at one.
    #[test]
    fn post_thread_message_description_carries_the_policy_it_must_survive_on() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let description = v["result"]["tools"][0]["description"].as_str().unwrap();
        let lowered = description.to_lowercase();
        assert!(
            lowered.contains("only way they see what you say")
                && lowered.contains("always call post_thread_message once"),
            "the ambiguity carve-out must be stated here, not deferred to a block \
             that compaction removes: {description}"
        );
        // The contradiction this replaced: a blanket ban on replying to anything
        // read as a directive, which suppresses the carve-out above. Assert the
        // MEANING is gated on ambiguity, not one former spelling of the ban.
        for banned in [
            "not acknowledge directives",
            "never acknowledge directives",
            "do not reply to directives",
        ] {
            assert!(
                !lowered.contains(banned),
                "an unqualified directive ban contradicts the ambiguity carve-out: {description}"
            );
        }
    }

    /// A comment notice alone is no outcome (#414): the final-report rule must
    /// not make a tracker announce it. Coding agents list their tools again
    /// after a compaction or a reconnect, so every listing has to say it.
    #[test]
    fn the_final_report_rule_exempts_a_notice_only_turn_on_every_listing() {
        use crate::test_support::user_involvement::{says, ALREADY_NOTIFIED, FINAL_REPORT};
        let server = server();
        for listing in ["first", "rediscovered"] {
            let h = server.handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
            let v = parse(&h.reply.unwrap());
            let description = v["result"]["tools"][0]["description"].as_str().unwrap();
            for rule in [ALREADY_NOTIFIED, FINAL_REPORT] {
                assert!(says(description, rule), "{listing}: {description}");
            }
            assert_eq!(
                description.matches("with Complete or Blocked").count(),
                1,
                "{listing}: no second, unconditional report rule: {description}"
            );
        }
    }

    /// The message body IS the report: the one thing the reviewer reads, so the
    /// schema asks for the whole of it rather than a sentence with a card
    /// of lists under it. And it is the only place a report is asked for.
    #[test]
    fn message_body_schema_asks_for_the_full_report_and_nothing_else_does() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let schema = &v["result"]["tools"][0]["inputSchema"];
        let desc = schema["properties"]["body"]["description"]
            .as_str()
            .unwrap()
            .to_lowercase();
        assert!(desc.contains("full report"), "{desc}");
        assert!(desc.contains("markdown"), "{desc}");
        for asked in [
            "what changed and where",
            "verified",
            "reverse-engineer",
            "left out",
        ] {
            assert!(desc.contains(asked), "{asked}: {desc}");
        }
        assert!(desc.contains("activity log"), "{desc}");
    }

    /// An agent on an older prompt still sends a phase, structured outputs,
    /// an anchor or links. They are ignored rather than refused: the message
    /// they ride is a real outcome, and nothing of them reaches the record.
    #[test]
    fn a_message_still_carrying_retired_fields_is_accepted_without_them() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"phase":"plan","status":"Complete","body":"addressed the notes","outputs":{"plan_path":".build/plan.md","completion_report":{"decisions":["kept the old name"]}},"anchor":{"artifact":"diff"},"links":[{"kind":"file","path":"src/lib.rs"}]}}}"#,
        );
        let report = h.report.expect("the outcome is kept");
        assert_eq!(
            report,
            DoneReport::new(DoneStatus::Completed, "addressed the notes")
        );
        assert!(matches!(
            h.action,
            Some(BridgeAction::PostThreadMessage { ref body, still_working: false, .. })
                if body == "addressed the notes"
        ));
    }

    #[test]
    fn a_blocked_message_reports_blocked() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Blocked","body":"missing credentials"}}}"#,
        );
        assert!(
            h.reply.is_none(),
            "a posted message is completed by the daemon"
        );
        assert_eq!(
            h.report.unwrap(),
            DoneReport::new(DoneStatus::Blocked, "missing credentials")
        );
    }

    #[test]
    fn notification_initialized_yields_no_reply() {
        let h =
            server().handle_message(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert!(h.reply.is_none());
        assert!(h.report.is_none());
    }

    #[test]
    fn unknown_method_is_a_protocol_error() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":6,"method":"resources/list"}"#);
        let v = parse(&h.reply.unwrap());
        assert_eq!(v["error"]["code"], -32601);
        assert!(h.report.is_none());
    }

    #[test]
    fn unknown_tool_is_a_tool_error() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"ask_user","arguments":{}}}"#,
        );
        let v = parse(&h.reply.unwrap());
        assert_eq!(v["result"]["isError"], true);
        assert!(h.report.is_none());
    }

    /// The whole coding schema: what the agent says, how its turn stands, and
    /// the alert it raises and the files it carries. Nothing about phases,
    /// outputs, anchors or links.
    #[test]
    fn the_message_schema_carries_status_body_alert_and_attachments() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let schema = &v["result"]["tools"][0]["inputSchema"];
        let mut fields: Vec<&str> = schema["properties"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        fields.sort_unstable();
        assert_eq!(fields, ["alert", "attachments", "body", "status"]);
        assert_eq!(schema["required"], json!(["status", "body"]));
    }

    #[test]
    fn agent_attachment_schemas_preserve_evidence_guidance_on_both_working_surfaces() {
        const EVIDENCE_GUIDANCE: &str = "the screenshots, recordings and logs that prove a claim — a before/after, a failing run, a UI you changed";
        for owner in ["agent-evidence", "project-evidence"] {
            let listed = DoneServer::for_owner(owner)
                .handle_message(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#);
            let reply = parse(&listed.reply.unwrap());
            let tools = reply["result"]["tools"].as_array().unwrap();
            for name in [
                "create_task",
                "comment_task",
                "post_thread_message",
                "message_agent",
            ] {
                let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
                let description = tool["inputSchema"]["properties"]["attachments"]["description"]
                    .as_str()
                    .unwrap();
                assert!(
                    description.contains(EVIDENCE_GUIDANCE),
                    "{owner} {name} must request concrete evidence: {description}"
                );
                assert!(
                    description.contains("this message or task"),
                    "{owner} {name} must describe both attachment uses: {description}"
                );
            }
        }
    }

    #[test]
    fn tools_list_offers_search_and_tells_a_cold_session_to_use_it() {
        let h = server().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let tools = v["result"]["tools"].as_array().unwrap();
        let search = tools
            .iter()
            .find(|tool| tool["name"] == "search_conversation")
            .expect("the history query tool is advertised");

        let description = search["description"].as_str().unwrap().to_lowercase();
        // The whole reason the tool exists: a session that lost its context asks
        // a question instead of replaying the log.
        assert!(description.contains("search"), "{description}");
        assert!(
            description.contains("replay") || description.contains("re-read"),
            "the description must say what to do INSTEAD of replaying: {description}"
        );
        let properties = &search["inputSchema"]["properties"];
        for field in [
            "query",
            "file",
            "commit",
            "stage",
            "role",
            "since_sequence",
            "limit",
        ] {
            assert!(properties[field].is_object(), "{field} is missing");
        }
        assert_eq!(properties["limit"]["default"], 20);
        let roles = properties["role"]["enum"].as_array().unwrap();
        assert_eq!(roles, &vec![json!("user"), json!("agent"), json!("event")]);
    }

    #[test]
    fn a_search_call_emits_a_typed_query() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"search_conversation","arguments":{"query":"rename","file":"src/parser.rs","commit":"a1b2c3d","stage":"lexer","role":"agent","since_sequence":4,"limit":5}}}"#,
        );
        let Some(BridgeAction::SearchConversation { query }) = h.action else {
            panic!("expected a search action, got {:?}", h.action);
        };
        assert_eq!(query.text.as_deref(), Some("rename"));
        assert_eq!(query.file.as_deref(), Some("src/parser.rs"));
        assert_eq!(query.commit.as_deref(), Some("a1b2c3d"));
        assert_eq!(query.stage.as_deref(), Some("lexer"));
        assert_eq!(query.role.as_deref(), Some("agent"));
        assert_eq!(query.since_sequence, Some(4));
        assert_eq!(query.limit, 5);
        assert!(
            h.reply.is_none(),
            "the daemon answers a search, not the parser"
        );
    }

    #[test]
    fn a_search_with_no_arguments_is_the_recent_tail() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":31,"method":"tools/call","params":{"name":"search_conversation","arguments":{}}}"#,
        );
        let Some(BridgeAction::SearchConversation { query }) = h.action else {
            panic!("expected a search action");
        };
        assert_eq!(query, crate::thread::ConversationQuery::default());
        assert_eq!(query.limit, 20);
    }

    #[test]
    fn a_search_with_a_role_nobody_has_is_a_tool_error() {
        let h = server().handle_message(
            r#"{"jsonrpc":"2.0","id":32,"method":"tools/call","params":{"name":"search_conversation","arguments":{"role":"reviewer"}}}"#,
        );
        let v = parse(&h.reply.unwrap());
        assert_eq!(v["result"]["isError"], true);
        assert!(v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("role"));
        assert!(h.action.is_none());
    }

    #[test]
    fn a_search_limit_is_clamped_rather_than_honoured_without_bound() {
        for (asked, applied) in [(0, 1), (5_000, 100)] {
            let h = server().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":33,"method":"tools/call","params":{{"name":"search_conversation","arguments":{{"limit":{asked}}}}}}}"#
            ));
            let Some(BridgeAction::SearchConversation { query }) = h.action else {
                panic!("expected a search action");
            };
            assert_eq!(query.effective_limit(), applied, "limit={asked}");
        }
    }

    #[test]
    fn retired_tools_are_rejected_and_reply_emits_a_scoped_bridge_action() {
        let read = server().handle_message(
            r#"{"jsonrpc":"2.0","id":21,"method":"tools/call","params":{"name":"read_unread_messages","arguments":{}}}"#,
        );
        assert!(read.action.is_none());
        assert_eq!(parse(&read.reply.unwrap())["result"]["isError"], true);

        let done = server().handle_message(
            r#"{"jsonrpc":"2.0","id":23,"method":"tools/call","params":{"name":"done","arguments":{}}}"#,
        );
        assert!(done.action.is_none());
        assert_eq!(parse(&done.reply.unwrap())["result"]["isError"], true);

        let post = server().handle_message(
            r#"{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Waiting","body":"Which name should I use?"}}}"#,
        );
        assert!(matches!(
            post.action,
            Some(BridgeAction::PostThreadMessage { ref body, .. })
                if body == "Which name should I use?"
        ));
        assert!(post.reply.is_none());
    }

    #[test]
    fn complete_message_posts_and_reports_completion() {
        let sent = server().handle_message(
            r#"{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"Shipped it."}}}"#,
        );

        assert!(matches!(
            sent.action,
            Some(BridgeAction::PostThreadMessage { ref body, still_working: false, .. })
                if body == "Shipped it."
        ));
        let report = sent.report.expect("Complete advances the lifecycle");
        assert_eq!(report.status, DoneStatus::Completed);
        assert_eq!(report.summary, "Shipped it.");
    }

    #[test]
    fn working_message_keeps_working_without_completing() {
        let sent = server().handle_message(
            r#"{"jsonrpc":"2.0","id":24,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Working","body":"Running the migration tests."}}}"#,
        );

        assert!(matches!(
            sent.action,
            Some(BridgeAction::PostThreadMessage {
                still_working: true,
                ..
            })
        ));
        assert!(sent.report.is_none());
    }

    #[test]
    fn post_thread_message_carries_the_choices_of_its_ask() {
        let post = server().handle_message(
            r#"{"jsonrpc":"2.0","id":25,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Waiting","body":"Which way?","alert":{"kind":"ask","options":[{"label":"Revert it","message":"Revert the commit that turned the tests red."},{"label":"Fix forward"}]}}}}"#,
        );

        let Some(BridgeAction::PostThreadMessage {
            alert: Some(alert),
            waiting: true,
            ..
        }) = post.action
        else {
            panic!("the ask rides the post");
        };
        assert!(alert.is_ask());
        assert_eq!(
            alert.options,
            vec![
                crate::thread::MessageOptionDraft {
                    label: "Revert it".to_string(),
                    message: Some("Revert the commit that turned the tests red.".to_string()),
                },
                crate::thread::MessageOptionDraft {
                    label: "Fix forward".to_string(),
                    message: None,
                },
            ]
        );
        assert!(post.reply.is_none());
    }

    #[test]
    fn an_unchoosable_suggestion_is_refused_rather_than_posted() {
        for arguments in [
            r#"{"body":"Which way?","alert":{"kind":"ask","options":[{"label":"   "}]}}"#,
            r#"{"body":"Which way?","alert":{"kind":"ask","options":[{"label":"a"},{"label":"b"},{"label":"c"},{"label":"d"},{"label":"e"},{"label":"f"},{"label":"g"}]}}"#,
            // An ask sent the old way is refused, not posted without its choices.
            r#"{"body":"Which way?","options":[{"label":"a"}]}"#,
            r#"{"body":"Which way?","alert":{"kind":"ask","options":"revert it"}}"#,
        ] {
            let post = server().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":26,"method":"tools/call","params":{{"name":"post_thread_message","arguments":{arguments}}}}}"#,
            ));
            assert!(post.action.is_none(), "{arguments}");
            assert!(post.reply.is_some(), "{arguments}");
        }
    }

    #[test]
    fn malformed_json_is_a_parse_error() {
        let h = server().handle_message("{not json");
        let v = parse(&h.reply.unwrap());
        assert_eq!(v["error"]["code"], -32700);
    }

    #[test]
    fn comment_task_ignores_empty_optional_review_fields_from_a_harness() {
        for extras in [
            json!({"reply_to": ""}),
            json!({"reply_to": "  \t "}),
            json!({"anchor": {}}),
            json!({"opinion": {}}),
            json!({"anchor": "  ", "opinion": ""}),
        ] {
            let mut arguments = json!({"task_id": "task-1", "body": "A comment"});
            arguments
                .as_object_mut()
                .unwrap()
                .extend(extras.as_object().unwrap().clone());
            let params = json!({"arguments": arguments});
            let action =
                comment_task_action(Some(&params)).expect("empty optional fields are absent");
            assert!(
                matches!(action, BridgeAction::TrackerCommentTask { .. }),
                "{params}"
            );
        }
    }

    #[test]
    fn comment_task_anchor_commit_is_optional_and_advertised() {
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tool = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "comment_task")
                .unwrap();
            let anchor = &tool["inputSchema"]["properties"]["anchor"];
            assert_eq!(anchor["properties"]["commit"]["type"], "string");
            assert!(!anchor["required"]
                .as_array()
                .unwrap()
                .contains(&json!("commit")));
        }
        let anchor = json!({"snapshot_id":"snap-1", "directory_id":"dir-1", "path":"README.md", "side":"new", "line":1,
            "commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});
        let params = json!({"arguments":{"task_id":"task-1", "body":"line", "anchor":anchor}});
        let action = comment_task_action(Some(&params)).unwrap();
        let BridgeAction::TrackerReviewCommentTask {
            anchor: Some(saved),
            ..
        } = action
        else {
            panic!("anchored comment expected");
        };
        assert_eq!(
            serde_json::to_value(saved).unwrap()["commit"],
            anchor["commit"]
        );
    }

    #[test]
    fn comment_task_rejects_unknown_nested_review_fields() {
        for field in ["anchor", "opinion"] {
            let mut arguments = json!({"task_id": "task-1", "body": "A comment"});
            arguments[field] = if field == "anchor" {
                json!({"snapshot_id":"snap-1", "directory_id":"dir-1", "path":"README.md", "side":"new", "line":1, "future":"unknown"})
            } else {
                json!({"snapshot_id":"snap-1", "verdict":"approve", "future":"unknown"})
            };
            let params = json!({"arguments": arguments});
            assert!(comment_task_action(Some(&params)).is_err(), "{params}");
        }
    }

    // ==== the router surface ================================================

    fn router() -> DoneServer {
        DoneServer::for_owner("router-abc")
    }

    fn tool_names(server: &DoneServer) -> Vec<String> {
        let h = server.handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        parse(&h.reply.unwrap())["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap().to_string())
            .collect()
    }

    /// The id decides the surface, so a session cannot be handed the wrong tool
    /// set by anything forgetting to say which one it is.
    #[test]
    fn the_owner_id_decides_which_surface_a_session_is_on() {
        assert_eq!(
            DoneServer::for_owner("router-abc").surface(),
            McpSurface::Router
        );
        assert_eq!(
            DoneServer::for_owner("agent-01H").surface(),
            McpSurface::Coding
        );
        assert_eq!(
            DoneServer::for_owner("project-01H").surface(),
            McpSurface::Project
        );
        assert_eq!(DoneServer::new("router-abc").surface(), McpSurface::Coding);
    }

    /// The workspace tools are the ONE inventory shared between two surfaces:
    /// the same names in the same order on the coding surface and the project
    /// one, because both agents are bound to a project. Everything else is a
    /// surface's own — a coding agent never sees a router tool, a router never
    /// sees a coding one, and the two verbs that change what a project is made
    /// of are the project agent's alone.
    const WORKSPACE_TOOLS: [&str; 12] = [
        "list_workspaces",
        "list_workspace_agents",
        "create_workspace",
        "add_workspace_agent",
        "list_harnesses",
        "remove_workspace_agent",
        "message_workspace_agent",
        "delete_workspace",
        "add_workspace_directory",
        "remove_workspace_directory",
        "list_project_agents",
        "add_project_agent",
    ];

    /// The task tracker and review inventory shared between the two
    /// working surfaces — and for the same reason: both agents are bound to a
    /// project, and a project has one board.
    const TASK_TOOLS: [&str; 26] = [
        "list_tasks",
        "get_task",
        "read_comment",
        "create_task",
        "comment_task",
        "assign_task",
        "move_task",
        "label_task",
        "close_task",
        "link_task",
        "place_task",
        "track_task",
        "untrack_task",
        "unlink_task",
        "list_task_dependents",
        "get_review",
        "read_review",
        "open_review",
        "cancel_review_opening",
        "push_review",
        "merge_review",
        "close_review",
        "reopen_review",
        "retry_review_delivery",
        "refresh_review",
        "update_review_base",
    ];

    /// Offered after the board on both working surfaces: the project's library
    /// (#410), then webhooks since 3.55.0 (#1520).
    const AFTER_THE_BOARD: [&str; 10] = [
        "publish_asset",
        "publish_page",
        "list_project_library",
        "remove_page",
        "list_alerts",
        "answer_alert",
        "surface_alert",
        "clear_alert",
        "create_webhook",
        "delete_webhook",
    ];

    #[test]
    fn task_secret_mcp_attach_contract() {
        let name = "attach_task_secrets";
        for server in [server(), project()] {
            let legacy = server.tools_for_session(false);
            let capable = server.tools_for_session(true);
            let legacy = legacy.as_array().unwrap();
            let capable = capable.as_array().unwrap();
            assert_eq!(capable.len(), legacy.len() + 1);
            let (capable, after) = capable.split_at(capable.len() - AFTER_THE_BOARD.len());
            for (tool, expected) in after.iter().zip(AFTER_THE_BOARD) {
                assert_eq!(tool["name"], expected);
            }
            let task_tools = &capable[capable.len() - 27..];
            for (tool, expected) in task_tools.iter().zip(TASK_TOOLS) {
                assert_eq!(tool["name"], expected);
            }
            let tool = &task_tools[26];
            assert_eq!(tool["name"], name);
            assert_attach_tool_schema(tool);
        }
        let router = router();
        assert_eq!(
            router.tools_for_session(true),
            router.tools_for_session(false)
        );
        assert!(!router.tools_for_session(true).to_string().contains(name));
    }

    fn assert_attach_tool_schema(tool: &Value) {
        let description = tool["description"].as_str().unwrap();
        for text in ["secrets stage-task", "target body", "preserves", "order"] {
            assert!(description.contains(text), "{description}");
        }
        let schema = &tool["inputSchema"];
        let props = schema["properties"].as_object().unwrap();
        assert_eq!(
            schema["required"],
            json!([
                "task_id",
                "secret_ids",
                "expected_secret_ids",
                "draft_id",
                "operation_id"
            ])
        );
        assert_eq!(props.len(), 5);
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(props["secret_ids"]["minItems"], 1);
        assert_eq!(props["secret_ids"]["maxItems"], 10);
        assert_eq!(props["expected_secret_ids"]["minItems"], 0);
        assert_eq!(props["expected_secret_ids"]["maxItems"], 10);
        for key in ["secret_ids", "expected_secret_ids"] {
            assert_eq!(props[key]["uniqueItems"], true);
        }
        for key in ["draft_id", "operation_id"] {
            assert_eq!(props[key]["format"], "uuid");
        }
    }

    #[test]
    fn task_secret_mcp_attach_action_and_parser() {
        let args = json!({
            "task_id": "task-fixture",
            "secret_ids": ["sec_00000000-0000-0000-0000-000000000001"],
            "expected_secret_ids": ["sec_00000000-0000-0000-0000-000000000004"],
            "draft_id": "00000000-0000-0000-0000-000000000002",
            "operation_id": "00000000-0000-0000-0000-000000000003",
        });
        let call = |arguments: &Value| {
            json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":"attach_task_secrets","arguments":arguments}})
            .to_string()
        };
        for server in [server(), project()] {
            let action = server.handle_message(&call(&args)).action.unwrap();
            assert_eq!(action.tool_name(), "attach_task_secrets");
            assert_eq!(
                action.surfaces(),
                &[McpSurface::Coding, McpSurface::Project]
            );
            assert!(action.requires_task_secret_attachments());
            let wire = serde_json::to_value(&action).unwrap();
            assert_eq!(wire["action"], "tracker_attach_task_secrets");
            assert_eq!(
                serde_json::from_value::<BridgeAction>(wire).unwrap(),
                action
            );
        }
        assert!(router().handle_message(&call(&args)).action.is_none());

        for key in args.as_object().unwrap().keys() {
            let mut invalid = args.clone();
            invalid.as_object_mut().unwrap().remove(key);
            assert!(
                project().handle_message(&call(&invalid)).action.is_none(),
                "{key}"
            );
        }
        for (key, value) in [
            ("secret_ids", json!([])),
            ("secret_ids", json!(["noncanonical"])),
            ("expected_secret_ids", json!(["noncanonical"])),
            (
                "expected_secret_ids",
                json!([
                    args["expected_secret_ids"][0],
                    args["expected_secret_ids"][0]
                ]),
            ),
            ("draft_id", json!("noncanonical")),
            ("body", json!("replacement")),
            ("expected_body_hash", json!("forged")),
            ("remove_secret_ids", json!([])),
            ("revoke", json!(true)),
            ("actor", json!({"kind":"user"})),
            ("project_id", json!("forged-project")),
            ("value", json!("synthetic input")),
        ] {
            let mut invalid = args.clone();
            invalid[key] = value;
            assert!(
                project().handle_message(&call(&invalid)).action.is_none(),
                "{key}"
            );
        }
        let mut empty_body_refs = args;
        empty_body_refs["expected_secret_ids"] = json!([]);
        assert!(project()
            .handle_message(&call(&empty_body_refs))
            .action
            .is_some());
    }

    #[test]
    fn task_secret_mcp_create_comment_contract() {
        let router = router();
        assert_eq!(
            router.tools_for_session(false),
            router.tools_for_session(true)
        );

        for server in [server(), project()] {
            let legacy = server.tools_for_session(false);
            let capable = server.tools_for_session(true);
            let names = |tools: &Value| {
                tools
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|tool| tool["name"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>()
            };
            let mut all_names = names(&legacy);
            all_names.insert(
                all_names.len() - AFTER_THE_BOARD.len(),
                "attach_task_secrets".into(),
            );
            assert_eq!(names(&capable), all_names);
            for (name, target, required) in [
                ("create_task", "new_body", json!(["title"])),
                ("comment_task", "comment", json!(["task_id"])),
            ] {
                assert_task_secret_mcp_tool_contract(&legacy, &capable, name, target, required);
            }
        }
    }

    fn assert_task_secret_mcp_tool_contract(
        legacy: &Value,
        capable: &Value,
        name: &str,
        target: &str,
        required: Value,
    ) {
        let find = |tools: &Value| {
            tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap()
                .clone()
        };
        assert!(find(legacy)["inputSchema"]["properties"]["secret_ids"].is_null());
        let tool = find(capable);
        let schema = &tool["inputSchema"];
        let properties = &schema["properties"];
        assert_eq!(schema["required"], required);
        assert_eq!(
            schema["then"]["required"],
            json!(["secret_ids", "draft_id", "operation_id"])
        );
        if name == "comment_task" {
            assert_eq!(schema["else"]["required"], json!(["body"]));
        }
        assert_eq!(properties["secret_ids"]["minItems"], 1);
        assert_eq!(properties["secret_ids"]["maxItems"], 10);
        assert_eq!(properties["draft_id"]["format"], "uuid");
        assert_eq!(properties["operation_id"]["format"], "uuid");
        let description = tool["description"].as_str().unwrap();
        assert!(description.contains("secrets stage-task"));
        assert!(description.contains(target));
    }

    #[test]
    fn task_secret_mcp_refuses_malformed_references_as_invalid() {
        for (server, name, target) in [
            (server(), "create_task", ("title", "Fixture")),
            (project(), "comment_task", ("task_id", "task-fixture")),
        ] {
            let mut valid = json!({
                "secret_ids": ["sec_00000000-0000-0000-0000-000000000001"],
                "draft_id": "00000000-0000-0000-0000-000000000002",
                "operation_id": "00000000-0000-0000-0000-000000000003",
            });
            valid[target.0] = json!(target.1);
            for (field, value) in [
                ("secret_ids", json!("fixture")),
                ("secret_ids", json!(["noncanonical"])),
                ("draft_id", json!(null)),
                ("draft_id", json!("noncanonical")),
                ("operation_id", json!(null)),
                ("operation_id", json!("noncanonical")),
            ] {
                let mut arguments = valid.clone();
                arguments[field] = value;
                let request = json!({
                    "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                    "params": {"name": name, "arguments": arguments},
                });
                let handled = server.handle_message(&request.to_string());
                assert!(handled.action.is_none());
                let reply = parse(&handled.reply.unwrap());
                assert_eq!(reply["result"]["isError"], true);
                assert_eq!(
                    reply["result"]["content"][0]["text"], "invalid MCP task secret arguments",
                    "{name} with malformed {field}"
                );
            }
        }
    }

    #[test]
    fn task_secret_mcp_actions_pin_names_surfaces_and_strict_arguments() {
        let args = json!({
            "secret_ids":["sec_00000000-0000-0000-0000-000000000001"],
            "draft_id":"00000000-0000-0000-0000-000000000002",
            "operation_id":"00000000-0000-0000-0000-000000000003",
        });
        for (name, key, wire_name) in [
            ("create_task", "title", "tracker_create_task_with_secrets"),
            (
                "comment_task",
                "task_id",
                "tracker_comment_task_with_secrets",
            ),
        ] {
            let mut arguments = args.clone();
            arguments[key] = json!("fixture");
            let request = |arguments: &Value| {
                json!({
                    "jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":name,"arguments":arguments},
                })
                .to_string()
            };
            let call = request(&arguments);
            for server in [server(), project()] {
                let action = server.handle_message(&call).action.unwrap();
                assert_eq!(action.tool_name(), name);
                assert_eq!(
                    action.surfaces(),
                    &[McpSurface::Coding, McpSurface::Project]
                );
                assert!(action.requires_task_secret_attachments());
                let wire = serde_json::to_value(&action).unwrap();
                assert_eq!(wire["action"], wire_name);
                assert_eq!(
                    serde_json::from_value::<BridgeAction>(wire).unwrap(),
                    action
                );
            }
            assert!(router().handle_message(&call).action.is_none());
            for field in ["project_id", "actor", "sealed_payload", "value"] {
                let mut invalid = arguments.clone();
                invalid[field] = json!("synthetic input");
                assert!(project()
                    .handle_message(&request(&invalid))
                    .action
                    .is_none());
            }
            for ids in [
                json!([]),
                json!(["noncanonical"]),
                json!([args["secret_ids"][0], args["secret_ids"][0]]),
            ] {
                arguments["secret_ids"] = ids;
                assert!(project()
                    .handle_message(&request(&arguments))
                    .action
                    .is_none());
            }
        }
    }

    /// Every body a person reads says how to link a Build thing in it (#229):
    /// an agent writing a message, a comment or a task sees the shapes where
    /// it is writing, whatever prompt it was started on.
    #[test]
    fn every_readable_body_teaches_the_reference_shapes() {
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tools = tools.as_array().unwrap();
            let mut taught = 0;
            for tool in tools {
                let name = tool["name"].as_str().unwrap();
                if !READABLE_BODIES.contains(&name) {
                    continue;
                }
                let body = tool["inputSchema"]["properties"]["body"]["description"]
                    .as_str()
                    .unwrap();
                assert!(
                    body.ends_with(REFERENCE_SHAPES_NOTE),
                    "{owner} {name}: {body}"
                );
                taught += 1;
            }
            assert!(taught >= 4, "{owner} taught only {taught} bodies");
        }
    }

    /// The shapes named once, so the note cannot drift from what
    /// spa/src/core/markdownRefs.js parses.
    #[test]
    fn the_reference_shapes_note_names_every_shape() {
        for shape in [
            "`#42`",
            "`#42/c/<comment-id>`",
            "`@agent:<agent-id>`",
            "`@workspace:<name or id>`",
            "`@project:<name or id>`",
            "`[[<workspace>:<path>#L10]]`",
            "`[[<workspace>:commit:<sha>]]`",
            "`[[<workspace>:commit:<sha>:<path>#L42]]`",
            "`[[#<task>:r<N>:<range>:<dir>:<path>#L42]]`",
            "`#old-L42`",
            "`%3A`",
            "`%25`",
        ] {
            assert!(REFERENCE_SHAPES_NOTE.contains(shape), "{shape}");
        }
    }

    /// `create_task` files a card on the board, not an entry in the harness's
    /// own task list (#190): the description says so first.
    #[test]
    fn create_task_says_it_files_a_build_task_on_the_board() {
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let create = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == "create_task")
                .unwrap();
            let description = create["description"].as_str().unwrap();
            assert!(
                description.starts_with(
                    "File a Build task: a card on your project's board, not an entry in your \
                     harness's own task or todo list."
                ),
                "{description}"
            );
        }
    }

    #[test]
    fn task_and_review_titles_ask_for_glanceable_wording() {
        let guidance = "Keep the title short and glanceable, aiming for roughly 3–7 words. Lead with the overall idea; add brief context only where necessary. Put details in the body. For example, replace \"Project settings as a full settings view with secrets management (project + agent secrets), per-agent secrets view, editable secrets\" with \"Project Settings Refactor w/ Secrets Editor\".";
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            for (name, expected) in [
                ("create_task", guidance.to_string()),
                (
                    "open_review",
                    format!("{guidance} One nonempty line, at most 200 UTF-8 bytes."),
                ),
            ] {
                let tool = tools
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tool| tool["name"] == name)
                    .unwrap();
                assert_eq!(
                    tool["inputSchema"]["properties"]["title"]["description"], expected,
                    "{owner}: {name}"
                );
            }
        }
    }

    /// When an agent involves the user (#232): each surface states the rules
    /// it carries in the one wording `test_support::user_involvement` holds,
    /// and none still calls the thread the only place the user reads.
    #[test]
    fn every_surface_says_when_to_involve_the_user_in_the_same_words() {
        use crate::test_support::user_involvement::*;
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tool = |name: &str| {
                tools
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tool| tool["name"] == name)
                    .unwrap_or_else(|| panic!("{owner} offers {name}"))
                    .clone()
            };
            let text = |value: &Value| value.as_str().unwrap().to_string();
            let thread = text(&tool("post_thread_message")["description"]);
            let create = tool("create_task");
            let comment = tool("comment_task");
            let assign = tool("assign_task");
            let expectations: Vec<(&str, String, &[&str])> = vec![
                (
                    "post_thread_message",
                    thread,
                    &[
                        ON_A_TASK,
                        TASK_COMMENT_EVENTS,
                        ASKED_IN_THREAD,
                        RESULT_ON_TASK,
                        ALREADY_NOTIFIED,
                        POST_ONLY,
                        PLAIN_UPDATE_OR_ASK,
                        ASK_STAYS_OPEN,
                        WAITING_AND_BLOCKED,
                        COMMENT_RESULT,
                    ],
                ),
                (
                    "post_thread_message.body",
                    text(
                        &tool("post_thread_message")["inputSchema"]["properties"]["body"]
                            ["description"],
                    ),
                    // The coding surface's body is the whole report
                    // (SUMMARY_DESCRIPTION); the project agent's never was.
                    if owner == "agent-01H" {
                        &[RESULT_ON_TASK]
                    } else {
                        &[]
                    },
                ),
                (
                    "track_task",
                    text(&tool("track_task")["description"]),
                    &[ALREADY_NOTIFIED],
                ),
                (
                    "message_agent",
                    text(&tool("message_agent")["description"]),
                    &[ALREADY_NOTIFIED],
                ),
                (
                    "create_task",
                    text(&create["description"]),
                    &[
                        TASK_NOTIFICATION_OPT_IN,
                        WAIT_ON_RESULTS,
                        "post the ask in a comment with an ask alert after filing",
                        "file a sub-task for that work",
                    ],
                ),
                (
                    "link_task",
                    text(&tool("link_task")["description"]),
                    &[WAIT_ON_RESULTS],
                ),
                (
                    "create_task.status",
                    text(&create["inputSchema"]["properties"]["status"]["description"]),
                    &["Done means completed, not released."],
                ),
                (
                    "move_task.status",
                    text(
                        &tool("move_task")["inputSchema"]["properties"]["status"]["description"],
                    ),
                    &["Done means completed, not released."],
                ),
                (
                    "comment_task",
                    text(&comment["description"]),
                    &[
                        ON_A_TASK,
                        TASK_COMMENT_EVENTS,
                        REPLY_THERE,
                        ASKED_IN_THREAD,
                        "The task is also where you ANSWER",
                        BUILD_ON,
                        POST_ONLY,
                        PLAIN_UPDATE_OR_ASK,
                        ASK_STAYS_OPEN,
                        REQUEST_ASK,
                        COMMENT_RESULT,
                        ASK_NEEDS_NO_WAITING,
                        "one self-contained ask per comment",
                        "the exact URL or screen",
                        "the exact command or action and what it touches",
                    ],
                ),
                (
                    "assign_task",
                    text(&assign["description"]),
                    &[
                        "For hands-on work the user must do, post a comment with an ask alert and assign the task to kind: user",
                        "assign a sub-task if only part is theirs",
                        ASSIGNING_FOLLOWS,
                    ],
                ),
                (
                    "move_task",
                    text(&tool("move_task")["description"]),
                    &[
                        "post a comment with an ask alert as soon as you start waiting",
                        "Assign hands-on work to the user before you stop",
                    ],
                ),
            ];
            for (name, description, rules) in &expectations {
                for rule in *rules {
                    assert!(
                        says(description, rule),
                        "{owner} {name} does not say {rule:?}: {description}"
                    );
                }
                for stale in ["only way the user", "only thing the user sees"] {
                    assert!(
                        !description.contains(stale),
                        "{owner} {name} still says {stale:?}: {description}"
                    );
                }
            }
        }
        let project = DoneServer::for_owner("project-01H").tools();
        let add = project
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "add_workspace_agent")
            .unwrap();
        let description = add["description"].as_str().unwrap();
        assert!(says(description, AGENT_STARTS_MUTED), "{description}");
    }

    /// The parameters `fixtures/api/alerts/agent-tools.json` adds and removes,
    /// on every surface that offers the tool.
    #[test]
    fn the_sending_and_creating_tools_take_the_contracts_parameters() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../fixtures/api/alerts/agent-tools.json"))
                .unwrap();
        let added = [
            ("post_thread_message", "alert", alert_tools::alert_schema()),
            ("comment_task", "alert", alert_tools::alert_schema()),
            ("create_task", "level", alert_tools::task_level_schema()),
            (
                "add_workspace_agent",
                "level",
                alert_tools::agent_level_schema(),
            ),
            (
                "add_project_agent",
                "level",
                alert_tools::agent_level_schema(),
            ),
        ];
        let tools = DoneServer::for_owner("project-01H").tools();
        let properties = |name: &str| {
            tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap_or_else(|| panic!("no {name}"))["inputSchema"]["properties"]
                .clone()
        };
        for (tool, parameter, schema) in added {
            assert!(
                !fixture["added_params"][tool][parameter].is_null(),
                "{tool}.{parameter} is not in the contract"
            );
            assert_eq!(properties(tool)[parameter], schema, "{tool}.{parameter}");
        }
        for (tool, removed) in fixture["removed_params"].as_object().unwrap() {
            for parameter in removed.as_array().unwrap() {
                let parameter = parameter.as_str().unwrap();
                assert!(
                    properties(tool)[parameter].is_null(),
                    "{tool} still takes {parameter}"
                );
            }
        }
        let every_tool = tools.to_string();
        for gone in ["mention_user", "notify_user"] {
            assert!(!every_tool.contains(gone), "a tool still names {gone}");
        }
    }

    #[test]
    fn task_status_tools_advertise_closed_and_terminal_comment_guidance() {
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tool = |name: &str| {
                tools
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tool| tool["name"] == name)
                    .unwrap()
            };
            let statuses = json!([
                "backlog",
                "ready",
                "in_progress",
                "in_review",
                "done",
                "closed"
            ]);
            for name in ["list_tasks", "create_task", "move_task"] {
                assert_eq!(
                    tool(name)["inputSchema"]["properties"]["status"]["enum"],
                    statuses
                );
            }
            assert_eq!(
                tool("list_tasks")["inputSchema"]["properties"]["state"]["enum"],
                json!(["open", "closed"])
            );
            assert!(tool("close_task")["description"]
                .as_str()
                .unwrap()
                .contains("status `closed`"));
            let comment = tool("comment_task")["description"].as_str().unwrap();
            for guidance in [
                "Done and Closed refuse new comments and replies",
                "Task #45 is Closed. Change its status to an active status before commenting.",
                crate::alert::words::ASK_STAYS_OPEN,
            ] {
                assert!(comment.contains(guidance), "{owner}: {guidance}");
            }
        }
    }

    #[test]
    fn task_status_tools_forward_closed_and_legacy_arguments() {
        for surface in [server(), project()] {
            let call = |name: &str, arguments: Value| {
                surface
                    .handle_message(
                        &json!({
                            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": { "name": name, "arguments": arguments },
                        })
                        .to_string(),
                    )
                    .action
            };
            assert!(matches!(
                call("list_tasks", json!({ "status": "closed" })),
                Some(BridgeAction::TrackerListTasks { state: None, status: Some(status), .. })
                    if status == "closed"
            ));
            assert!(matches!(
                call("list_tasks", json!({ "state": "closed" })),
                Some(BridgeAction::TrackerListTasks { state: Some(state), status: None, .. })
                    if state == "closed"
            ));
            assert!(matches!(
                call("create_task", json!({ "title": "Discarded work", "status": "closed" })),
                Some(BridgeAction::TrackerCreateTask { status: Some(status), .. })
                    if status == "closed"
            ));
            let Some(BridgeAction::TrackerMoveTask {
                task_id, status, ..
            }) = call(
                "move_task",
                json!({ "task_id": "task-1", "status": "closed" }),
            )
            else {
                panic!("move_task must forward a task move");
            };
            assert_eq!(task_id, "task-1");
            assert_eq!(status, "closed");
            let Some(BridgeAction::TrackerCloseTask {
                task_id, reason, ..
            }) = call(
                "close_task",
                json!({ "task_id": "task-1", "reason": "Superseded" }),
            )
            else {
                panic!("close_task must forward the compatibility action");
            };
            assert_eq!(task_id, "task-1");
            assert_eq!(reason.as_deref(), Some("Superseded"));
        }
    }

    #[test]
    fn task_prompts_put_handoffs_and_retention_decisions_on_active_tasks() {
        use crate::test_support::user_involvement::says;

        let templates = crate::templates::Templates::default();
        for prompt in [&templates.build, &templates.project_agent] {
            for guidance in [
                "Post evidence and handoffs while the task is active",
                "reopen an ordinary task only when work genuinely resumes",
                "Never change a task status to bypass a review rejection",
            ] {
                assert!(says(prompt, guidance), "{guidance}");
            }
        }
        assert!(says(
            crate::templates::MESSAGE_WORKSPACES_QUIET,
            "If it is Done or Closed, file an active task for the decision."
        ));
    }

    /// Every write the tracker offers takes `track`, so following a task is
    /// never a second call — and `create_task` says its default is the other
    /// way round, because a flag that defaults differently in one place has to
    /// say so where it is read.
    #[test]
    fn every_task_write_offers_the_track_flag() {
        let tools = server().tools().as_array().unwrap().clone();
        let named = |name: &str| {
            tools
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap_or_else(|| panic!("{name} is offered"))
                .clone()
        };
        for name in [
            "create_task",
            "comment_task",
            "assign_task",
            "move_task",
            "label_task",
            "close_task",
            "link_task",
            "place_task",
        ] {
            let tool = named(name);
            assert_eq!(
                tool["inputSchema"]["properties"]["track"]["type"], "boolean",
                "{name} does not offer it"
            );
            assert!(
                !tool["inputSchema"]["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("track")),
                "{name} must not require it"
            );
        }
        let filing = named("create_task")["inputSchema"]["properties"]["track"]["description"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(filing.contains("Defaults to TRUE"), "{filing}");
        let moving = named("move_task")["inputSchema"]["properties"]["track"]["description"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(moving.contains("Defaults to false"), "{moving}");

        // The reads take no such flag: nothing to follow is written by them.
        for name in ["list_tasks", "get_task"] {
            assert!(
                named(name)["inputSchema"]["properties"]["track"].is_null(),
                "{name} offers a flag it cannot honour"
            );
        }
    }

    #[test]
    fn workspace_tool_descriptions_explain_where_to_place_agents() {
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tools = tools.as_array().unwrap();
            let named = |name| tools.iter().find(|tool| tool["name"] == name).unwrap();
            let kind = &named("assign_task")["inputSchema"]["properties"]["assignee"]["properties"]
                ["kind"]["description"];
            assert_eq!(
                kind,
                "Use `project_agent` for the Project Builder. Use `agent` with `agent_id` for an existing project worker or workspace agent.",
            );
            for (name, guidance) in [
                (
                    "assign_task",
                    &[
                        "Reuse an idle agent if it fits the work.",
                        "Use `new_workspace` for work that changes files and needs its own branch.",
                        "Use `new_agent` to put an agent in the existing workspace",
                        "Use `new_project_agent` for work that changes no files.",
                    ][..],
                ),
                (
                    "create_workspace",
                    &["Don't create a workspace just to review."],
                ),
                (
                    "add_workspace_agent",
                    &["Use an agent in the existing workspace to help with its work."],
                ),
                (
                    "add_project_agent",
                    &[
                        "Default to a project worker for work that changes no files.",
                        "Choose one for edits only when the work calls for changes in those shared sources.",
                        "For a review, tell the agent to leave the shared sources unchanged",
                    ],
                ),
                (
                    "open_review",
                    &[
                        "Don't create a workspace just to review.",
                        "If no project worker is idle, add one first with `add_project_agent`.",
                        "Use the existing workspace if the reviewer needs to build or run its code or inspect newer or uncommitted changes.",
                    ],
                ),
                (
                    "read_review",
                    &["Uncommitted changes are outside the snapshot."],
                ),
            ] {
                let description = named(name)["description"].as_str().unwrap();
                assert_eq!(
                    description.contains("Reuse an idle agent if it fits the work."),
                    name == "assign_task",
                    "{owner} {name}",
                );
                for sentence in guidance {
                    assert!(description.contains(sentence), "{owner} {name} should say {sentence:?}");
                }
            }
        }
    }

    /// Where a task goes (#1217 S4): an agent reading only the tool
    /// descriptions knows an ask from a sub-task from a later item, when to
    /// file nothing, and who answers a user comment.
    #[test]
    fn task_descriptions_say_where_a_task_goes_and_who_answers() {
        use crate::test_support::user_involvement::says;
        for owner in ["agent-01H", "project-01H"] {
            let tools = DoneServer::for_owner(owner).tools();
            let tool = |name: &str| {
                tools
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tool| tool["name"] == name)
                    .unwrap_or_else(|| panic!("{owner} offers {name}"))
                    .clone()
            };
            let text = |value: &Value| value.as_str().unwrap().to_string();
            let create = tool("create_task");
            let place = tool("place_task");
            let expectations: Vec<(&str, String, &[&str])> = vec![
                (
                    "create_task",
                    text(&create["description"]),
                    &[
                        "A top-level task is one direct ask from the user",
                        "Work that serves an existing ask is a sub-task: pass parent_task_id.",
                        "pass later: true, with parent_task_id when it belongs to a task.",
                        "File nothing for a step you will finish in this turn",
                        "one filed by any other agent goes to Later unless you pass later: false; the answer says where it went.",
                    ],
                ),
                (
                    "comment_task",
                    text(&tool("comment_task")["description"]),
                    &[
                        "When the user comments on a task an agent holds, that agent answers.",
                        "a short notice that the comment is not for you; leave the answer to the holder unless the user replied to your comment.",
                    ],
                ),
                (
                    "assign_task",
                    text(&tool("assign_task")["description"]),
                    &[
                        "Assigning a sub-task to an agent does not put it in front of the user.",
                        "The assignee of a review task becomes its deciding reviewer.",
                    ],
                ),
                (
                    "comment_task.opinion",
                    text(&tool("comment_task")["inputSchema"]["properties"]["opinion"]["description"]),
                    &[
                        "Opinion on one saved snapshot.",
                        "Only the review task's assignee and the user decide",
                        "other agents' opinions are advisory",
                        "Use assign_task to become the deciding reviewer",
                    ],
                ),
                (
                    "track_task",
                    text(&tool("track_task")["description"]),
                    &["A comment from the user on a task another agent holds arrives as a short notice that it is not for you; the holder answers it unless the user replied to your comment."],
                ),
                (
                    "open_review",
                    text(&tool("open_review")["description"]),
                    &[
                        "Pass for_task_id naming the open, non-review task this work is for: the review becomes its sub-task, not a separate top-level task.",
                        "Use the optional reviewer parameter to assign the user or an agent in this project as the deciding reviewer.",
                    ],
                ),
                (
                    "merge_review",
                    text(&tool("merge_review")["description"]),
                    &[
                        "Agent calls require the current review status to be Approved.",
                        "Only the review task's assignee and the user decide",
                        "other agents' opinions are advisory",
                    ],
                ),
            ];
            for (name, description, rules) in &expectations {
                for rule in *rules {
                    assert!(
                        says(description, rule),
                        "{owner} {name} does not say {rule:?}: {description}"
                    );
                }
            }
            // The filing default is create_task's to state; `later` is
            // shared with place_task, which applies no default.
            for later in [&create, &place] {
                let later = text(&later["inputSchema"]["properties"]["later"]["description"]);
                assert!(!later.contains("coordinator"), "{owner}: {later}");
                // The Later list is S6's; until then say what is true.
                assert!(!later.contains("Later list"), "{owner}: {later}");
                assert!(
                    says(&later, "It stays out of the board's top-level view until someone promotes it with place_task."),
                    "{owner}: {later}"
                );
            }
            let comment = text(&tool("comment_task")["description"]);
            assert!(
                !comment.contains("Ask about a sub-task on that sub-task"),
                "{owner}: {comment}"
            );
            for stale in ["Two things it is for", "Optionally link this review"] {
                for name in ["create_task", "open_review"] {
                    let description = text(&tool(name)["description"]);
                    assert!(
                        !description.contains(stale),
                        "{owner} {name}: {description}"
                    );
                }
            }
        }
    }

    /// `link_task` says what assignment does NOT do for you, so an agent that
    /// read "assignment links your workspace" does not conclude the tool is
    /// redundant and leave every commit unlinked.
    #[test]
    fn link_task_says_what_assignment_leaves_for_it() {
        let described = server()
            .tools()
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "link_task")
            .expect("link_task is offered")
            .clone();
        let description = described["description"].as_str().unwrap();
        assert!(
            description.contains("Assigning a task already links"),
            "{description}"
        );
        assert!(
            description.contains("each commit that lands for it"),
            "{description}"
        );
    }

    #[test]
    fn mcp_project_surface_lists_environment_source_tools() {
        for (name, arguments) in [
            ("list_project_sources", json!({})),
            (
                "add_environment_source",
                json!({"path":"/assets", "remote":"https://example.com/repo", "name":"assets", "base_branch":"main"}),
            ),
            ("remove_environment_source", json!({"source_id":"source-2"})),
        ] {
            assert!(tool_names(&project()).contains(&name.to_string()), "{name}");
            assert!(!tool_names(&server()).contains(&name.to_string()), "{name}");
            assert!(!tool_names(&router()).contains(&name.to_string()), "{name}");
            let call = json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":name,"arguments":arguments}})
            .to_string();
            let handled = project().handle_message(&call);
            let action = handled.action.expect("project tool parses an action");
            assert_eq!(action.tool_name(), name);
            assert!(action.allowed_on(McpSurface::Project));
            assert!(!action.allowed_on(McpSurface::Coding));
            assert!(!action.allowed_on(McpSurface::Router));
            let mut expected = arguments;
            expected["action"] = json!(name);
            assert_eq!(serde_json::to_value(action).unwrap(), expected);
            for surface in [server(), router()] {
                let refused = surface.handle_message(&call);
                assert!(refused.action.is_none());
                assert_eq!(parse(&refused.reply.unwrap())["result"]["isError"], true);
            }
        }
        let missing = project().handle_message(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/call",
            "params":{"name":"remove_environment_source","arguments":{}}})
            .to_string(),
        );
        assert!(missing.action.is_none());
        assert_eq!(parse(&missing.reply.unwrap())["result"]["isError"], true);
    }

    #[test]
    fn set_agent_model_has_the_same_surface_as_compact_agent() {
        for server in [project(), server(), router()] {
            let names = tool_names(&server);
            let offered = names.iter().any(|name| name == "compact_agent");
            assert_eq!(names.iter().any(|name| name == "set_agent_model"), offered);
            let handled = server.handle_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                "params":{"name":"set_agent_model","arguments":{
                    "agent_id":"agent-2", "model":"gpt-6-astra", "effort":"high"
                }}})
                .to_string(),
            );
            if offered {
                let action = handled.action.expect("project tool parses an action");
                assert_eq!(action.tool_name(), "set_agent_model");
                assert_eq!(action.surfaces(), &[McpSurface::Project]);
                assert_eq!(
                    serde_json::to_value(action).unwrap(),
                    json!({"action":"set_agent_model", "agent_id":"agent-2",
                           "model":"gpt-6-astra", "effort":"high"})
                );
            } else {
                assert!(handled.action.is_none());
                assert_eq!(parse(&handled.reply.unwrap())["result"]["isError"], true);
            }
        }
    }

    #[test]
    fn set_agent_model_refuses_invalid_tool_arguments() {
        for (arguments, error) in [
            (json!({"model":"gpt-6-astra"}), "agent_id is required"),
            (json!({"agent_id":"agent-2"}), "model is required"),
            (
                json!({"agent_id":"agent-2","model":"gpt-6-astra","effort":1}),
                "invalid effort",
            ),
            (
                json!({"agent_id":"agent-2","model":"gpt-6-astra","effort":{}}),
                "invalid effort",
            ),
            (
                json!({"agent_id":"agent-2","model":"gpt-6-astra","harness":"claude"}),
                "locked to its harness",
            ),
            (
                json!({"agent_id":"agent-2","model":"gpt-6-astra","provider":"claude"}),
                "locked to its harness",
            ),
        ] {
            let handled = project().handle_message(
                &json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
                    "params":{"name":"set_agent_model","arguments":arguments}})
                .to_string(),
            );
            assert!(handled.action.is_none());
            let reply = parse(&handled.reply.unwrap());
            assert_eq!(reply["result"]["isError"], true);
            assert!(
                reply["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains(error),
                "{reply}"
            );
        }
    }

    #[test]
    fn every_surface_advertises_its_exact_tool_inventory() {
        assert_eq!(
            tool_names(&router()),
            vec![
                "list_projects",
                "list_work",
                "read_conversation",
                "dispatch_branch",
                "ask_user",
                "post_thread_message",
            ]
        );
        let conversation = [
            "post_thread_message",
            "message_agent",
            "search_conversation",
            "set_topic",
            "compact_self",
        ];
        assert_eq!(
            tool_names(&server()),
            [
                &conversation[..],
                // A coding agent names ITSELF; the project's agent is named by
                // its project and is offered no such tool.
                &["set_name", "set_workspace_name"][..],
                &WORKSPACE_TOOLS[..],
                &TASK_TOOLS[..],
                &AFTER_THE_BOARD[..],
            ]
            .concat(),
            "a coding agent has its conversation, the workspaces of its project, and its board"
        );
        assert_eq!(
            tool_names(&project()),
            [
                &WORKSPACE_TOOLS[..],
                &[
                    "list_project_sources",
                    "add_project_source",
                    "remove_project_source",
                    "add_environment_source",
                    "remove_environment_source",
                    "reclaim_workspace",
                    "suspend_workspace",
                    "resume_workspace",
                    "set_workspace_auto_suspend",
                    "compact_agent",
                    "set_agent_model"
                ][..],
                &conversation[..],
                &TASK_TOOLS[..],
                &AFTER_THE_BOARD[..],
            ]
            .concat(),
            "and the project agent has the same three, plus the project's own sources"
        );
        for surface in [McpSurface::Coding, McpSurface::Project] {
            for tool in WORKSPACE_TOOLS.iter().chain(TASK_TOOLS.iter()) {
                assert!(
                    DoneServer::tool_names_of(surface).contains(&tool.to_string()),
                    "{tool} missing from {surface:?}"
                );
            }
        }
        for project_only in [
            "list_project_sources",
            "add_project_source",
            "remove_project_source",
            "add_environment_source",
            "remove_environment_source",
            "reclaim_workspace",
            "suspend_workspace",
            "resume_workspace",
            "compact_agent",
            "set_agent_model",
        ] {
            assert!(
                !tool_names(&server()).contains(&project_only.to_string()),
                "{project_only} is the project agent's alone"
            );
        }
        // The router works no project, so it carries no board. `create_task`
        // is the exception it always was: the router's own, and the plan
        // flow's, sharing a name on a surface nothing else here reaches.
        for tool in TASK_TOOLS.iter().filter(|tool| **tool != "create_task") {
            assert!(
                !tool_names(&router()).contains(&tool.to_string()),
                "the router is shown {tool}"
            );
        }
    }

    /// The two tools that hand out a checkout say, in the description itself,
    /// that this is how a checkout is obtained in Build and that git's own
    /// worktrees are not.
    ///
    /// The coding prompt says it too (`WORKSPACE_NOTE` in `templates.rs`), and
    /// that is the point of saying it twice: a description is re-sent on every
    /// tools/list, so it is still in front of the agent after the compaction
    /// that ate the cold prompt — which is exactly when an agent reaches for
    /// the worktree command it already knows.
    #[test]
    fn the_checkout_tools_forbid_git_worktree_in_the_description_itself() {
        for surface in [&server(), &project()] {
            let listed =
                surface.handle_message(r#"{"jsonrpc":"2.0","id":74,"method":"tools/list"}"#);
            let value = parse(&listed.reply.unwrap());
            for tool in ["create_workspace", "add_workspace_directory"] {
                let description = value["result"]["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|listed| listed["name"] == tool)
                    .unwrap_or_else(|| panic!("{tool} is advertised"))["description"]
                    .as_str()
                    .unwrap()
                    .to_string();
                assert!(
                    description.contains("how a separate checkout is obtained in Build"),
                    "{tool} does not say where a checkout comes from: {description}"
                );
                assert!(
                    description.contains("never `git worktree add`"),
                    "{tool} does not forbid git's own worktrees: {description}"
                );
            }
        }
    }

    /// The three task tools whose descriptions had to change say, in the
    /// description itself, when to reach for them: file and assign rather than
    /// message, file and self-assign to plan your own work, and ask on the
    /// task you were handed.
    ///
    /// Said here as well as in the prompt for the reason the checkout tools say
    /// their rule twice — a description survives the compaction that eats a
    /// cold prompt, and the moment an agent reaches for a message instead of a
    /// task is long after that prompt is gone.
    #[test]
    fn the_task_tools_say_when_to_reach_for_them_in_the_description_itself() {
        for surface in [&server(), &project()] {
            let listed =
                surface.handle_message(r#"{"jsonrpc":"2.0","id":75,"method":"tools/list"}"#);
            let value = parse(&listed.reply.unwrap());
            let described = |tool: &str| -> String {
                value["result"]["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|listed| listed["name"] == tool)
                    .unwrap_or_else(|| panic!("{tool} is advertised"))["description"]
                    .as_str()
                    .unwrap()
                    .to_string()
            };
            for (tool, said) in [
                // Rule 1: the threshold and the reason.
                (
                    "assign_task",
                    "anything beyond a quick question or a one-line correction is filed and assigned rather than sent as a message",
                ),
                // Rule 2: where a task goes (#1217 S4).
                (
                    "create_task",
                    "Work that serves an existing ask is a sub-task: pass `parent_task_id`.",
                ),
                // Rule 3: the task is where you ask, not only where you report.
                (
                    "comment_task",
                    "a question about a task that came from outside your conversation goes here",
                ),
            ] {
                let description = described(tool);
                assert!(
                    description.contains(said),
                    "{tool} no longer says, verbatim: {said}\n\nit says: {description}"
                );
            }
        }
    }

    /// A workspace tool call parses to the same action whoever sent it: one
    /// parser, so the arguments and the refusals cannot drift between surfaces.
    #[test]
    fn a_workspace_tool_parses_the_same_way_on_both_surfaces() {
        for tool in WORKSPACE_TOOLS {
            assert!(
                workspace_tool_action(tool, None).is_some(),
                "{tool} is not parsed as a workspace tool"
            );
        }
        assert!(workspace_tool_action("add_project_source", None).is_none());

        let arguments = r#"{"workspace_id":"ws-1","body":"start on the rail"}"#;
        let frame = format!(
            r#"{{"jsonrpc":"2.0","id":73,"method":"tools/call","params":{{"name":"message_workspace_agent","arguments":{arguments}}}}}"#
        );
        let from_project = project().handle_message(&frame).action;
        let from_coding = server().handle_message(&frame).action;
        assert_eq!(
            format!("{from_project:?}"),
            format!("{from_coding:?}"),
            "the surfaces disagree about what the call means"
        );
        assert!(matches!(
            from_coding,
            Some(BridgeAction::MessageWorkspaceAgent { ref workspace_id, agent_id: None, ref body })
                if workspace_id == "ws-1" && body == "start on the rail"
        ));
    }

    #[test]
    fn review_tools_expose_only_reads_and_pr_lifecycle() {
        for surface in [&server(), &project()] {
            let listed = tool_names(surface);
            for name in ["get_review", "read_review"] {
                assert!(listed.contains(&name.to_string()), "{name} absent");
            }
            for verb in ["snapshot", "act", "complete"] {
                let name = format!("{verb}_review");
                assert!(!listed.contains(&name), "retired tool {name} listed");
                let frame = json!({"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":name,"arguments":{}}});
                assert!(surface.handle_message(&frame.to_string()).action.is_none());
            }
        }
        let routed = tool_names(&router());
        for name in ["get_review", "read_review"] {
            assert!(!routed.contains(&name.to_string()), "router sees {name}");
        }
    }

    #[test]
    fn review_calls_carry_saved_ids_and_typed_arguments() {
        for surface in [server(), project()] {
            let call = |name: &str, arguments: &str| {
                surface.handle_message(&format!(
                    r#"{{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{{"name":"{name}","arguments":{arguments}}}}}"#
                ))
            };
            assert!(matches!(
                call("get_review", r#"{"task_id":"task-1"}"#).action,
                Some(BridgeAction::TrackerGetReview { ref task_id }) if task_id == "task-1"
            ));
            assert!(matches!(
                call("read_review", r#"{"task_id":"task-1","snapshot_id":"snap-2","directory_id":"dir-1","mode":"blob","path":"src/lib.rs","range":{"offset":10,"bytes":4096,"raw":true}}"#).action,
                Some(BridgeAction::TrackerReadReview { ref task_id, ref snapshot_id, ref directory_id, mode: crate::reviews::read::ReviewReadMode::Blob, path: Some(ref path), range: Some(crate::body_page::FileRange { offset: 10, bytes: 4096, raw: Some(true) }), .. })
                    if task_id == "task-1" && snapshot_id == "snap-2" && directory_id == "dir-1" && path == "src/lib.rs"
            ));
        }
    }

    #[test]
    fn malformed_review_calls_stop_at_the_mcp_boundary() {
        for (name, args) in [
            (
                "read_review",
                r#"{"task_id":"task-1","snapshot_id":"snap-1","directory_id":"dir-1","mode":"blob"}"#,
            ),
            (
                "read_review",
                r#"{"task_id":"task-1","snapshot_id":"snap-1","directory_id":"dir-1","mode":"bogus"}"#,
            ),
            (
                "read_review",
                r#"{"task_id":"task-1","snapshot_id":"snap-1","directory_id":"dir-1","range":{"offset":0,"bytes":4096,"raw":true}}"#,
            ),
        ] {
            let handled = server().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":78,"method":"tools/call","params":{{"name":"{name}","arguments":{args}}}}}"#
            ));
            assert!(handled.action.is_none(), "{name}: {args}");
            assert_eq!(parse(&handled.reply.unwrap())["result"]["isError"], true);
        }
    }

    // ==== the project surface ===============================================

    fn project() -> DoneServer {
        DoneServer::for_owner("project-01H")
    }

    /// One project tool call, as a harness writes it.
    fn project_call(name: &str, arguments: &str) -> Handled {
        project().handle_message(&format!(
            r#"{{"jsonrpc":"2.0","id":70,"method":"tools/call","params":{{"name":"{name}","arguments":{arguments}}}}}"#
        ))
    }

    /// What the surface reads of the project, and the conversation tools every
    /// agent with a conversation has.
    #[test]
    fn every_project_read_emits_its_typed_action() {
        let call = project_call;

        assert!(matches!(
            call("list_workspaces", "{}").action,
            Some(BridgeAction::ListWorkspaces)
        ));
        assert!(matches!(
            call("list_workspace_agents", r#"{"workspace_id":"ws-1"}"#).action,
            Some(BridgeAction::ListWorkspaceAgents { ref workspace_id }) if workspace_id == "ws-1"
        ));
        assert!(matches!(
            call("set_topic", r#"{"topic":"Cut a workspace"}"#).action,
            Some(BridgeAction::SetTopic { ref topic }) if topic == "Cut a workspace"
        ));
        assert!(matches!(
            call("search_conversation", r#"{"query":"workspace"}"#).action,
            Some(BridgeAction::SearchConversation { .. })
        ));
    }

    /// What the surface changes about the project.
    #[test]
    fn every_project_write_emits_its_typed_action() {
        let call = project_call;

        assert!(matches!(
            call("create_workspace", r#"{"name":"read the router","isolation":"rift"}"#).action,
            Some(BridgeAction::CreateWorkspace { ref name, ref isolation })
                if name == "read the router" && isolation.as_deref() == Some("rift")
        ));
        assert!(matches!(
            call("remove_workspace_agent", r#"{"workspace_id":"ws-1","agent_id":"agent-2"}"#).action,
            Some(BridgeAction::RemoveWorkspaceAgent { ref workspace_id, ref agent_id })
                if workspace_id == "ws-1" && agent_id == "agent-2"
        ));
        assert!(matches!(
            call("message_workspace_agent", r#"{"workspace_id":"ws-1","body":"start on the rail"}"#).action,
            Some(BridgeAction::MessageWorkspaceAgent { ref workspace_id, agent_id: None, ref body })
                if workspace_id == "ws-1" && body == "start on the rail"
        ));
    }

    #[test]
    fn set_workspace_auto_suspend_reads_booleans_from_tool_arguments() {
        for enabled in [true, false] {
            let args = json!({"workspace_id":"ws-1", "enabled":enabled});
            let handled = project_call("set_workspace_auto_suspend", &args.to_string());
            assert!(
                matches!(
                    handled.action,
                    Some(BridgeAction::SetWorkspaceAutoSuspend {
                        ref workspace_id,
                        enabled: parsed,
                    }) if workspace_id == "ws-1" && parsed == enabled
                ),
                "enabled={enabled}: {:?}",
                handled.reply
            );
        }
    }

    #[test]
    fn set_workspace_auto_suspend_refuses_missing_or_non_boolean_arguments() {
        for args in [
            r#"{"workspace_id":"ws-1"}"#,
            r#"{"workspace_id":"ws-1","enabled":"false"}"#,
        ] {
            let handled = project_call("set_workspace_auto_suspend", args);
            assert!(handled.action.is_none(), "{args}");
            let reply = parse(&handled.reply.unwrap());
            assert_eq!(reply["result"]["isError"], true, "{args}");
            assert_eq!(
                reply["result"]["content"][0]["text"], "enabled must be a boolean.",
                "{args}"
            );
        }
    }

    /// No write names a project. A project id in the arguments is not a field
    /// of any of these actions, so it cannot travel past the parser: the owner
    /// binding is the only thing that says which project a write lands in.
    #[test]
    fn a_project_id_in_a_write_call_goes_no_further_than_the_parser() {
        let call = project_call;

        assert!(matches!(
            call("create_workspace", r#"{"name":"one","project_id":"proj-9"}"#).action,
            Some(BridgeAction::CreateWorkspace { ref name, isolation: None }) if name == "one"
        ));
        assert!(matches!(
            call("add_workspace_agent", r#"{"workspace_id":"ws-1","harness":"codex","project_id":"proj-9","name":"Flaky test fixer"}"#).action,
            Some(BridgeAction::AddWorkspaceAgent { ref workspace_id, ref harness, model: None, effort: None, name: Some(ref name), .. })
                if workspace_id == "ws-1" && harness.as_deref() == Some("codex") && name == "Flaky test fixer"
        ));
    }

    #[test]
    fn subagent_arguments_preserve_a_dynamic_selection_across_the_mcp_boundary() {
        let args = json!({
            "workspace_id": "ws-1", "name": "Fixture agent",
            "harness": "opencode", "model": "mock/@org/répertoire/model@20250514", "effort": "meditative",
        });
        let action = project_call("add_workspace_agent", &args.to_string())
            .action
            .unwrap();
        let encoded = serde_json::to_value(action).unwrap();
        let decoded: BridgeAction = serde_json::from_value(encoded.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), encoded);
        for field in ["harness", "model", "effort"] {
            assert_eq!(encoded[field], args[field]);
        }
    }

    /// Nor does one say where a workspace is stored: that is the operator's to
    /// set, with `buildctl`.
    #[test]
    fn a_path_in_a_create_workspace_call_goes_no_further_than_the_parser() {
        for field in ["path", "root", "location"] {
            let arguments = json!({ "name": "one", field: "/elsewhere" }).to_string();
            assert!(matches!(
                project_call("create_workspace", &arguments).action,
                Some(BridgeAction::CreateWorkspace { ref name, isolation: None }) if name == "one"
            ));
        }
    }

    #[test]
    fn every_agent_creation_tool_requires_a_name() {
        let tools = project().tools();
        let tools = tools.as_array().unwrap();
        let named = |name: &str| tools.iter().find(|tool| tool["name"] == name).unwrap();
        assert!(named("add_workspace_agent")["inputSchema"]["required"]
            .as_array()
            .unwrap()
            .contains(&json!("name")));
        let assignee = &named("assign_task")["inputSchema"]["properties"]["assignee"];
        assert_eq!(
            assignee["allOf"][0]["then"]["required"],
            json!(["agent_name"])
        );
        assert_eq!(
            assignee["allOf"][1]["then"]["required"],
            json!(["agent_name"])
        );
        assert_eq!(
            assignee["allOf"][2]["then"]["required"],
            json!(["agent_name"])
        );

        for (tool, args) in [
            ("add_workspace_agent", r#"{"workspace_id":"ws-1"}"#),
            ("add_project_agent", r#"{}"#),
            ("add_project_agent", r#"{"name":" "}"#),
            (
                "assign_task",
                r#"{"task_id":"task-1","assignee":{"kind":"new_project_agent"}}"#,
            ),
            (
                "add_workspace_agent",
                r#"{"workspace_id":"ws-1","name":"  "}"#,
            ),
            (
                "assign_task",
                r#"{"task_id":"task-1","assignee":{"kind":"new_agent","workspace_id":"ws-1"}}"#,
            ),
            (
                "assign_task",
                r#"{"task_id":"task-1","assignee":{"kind":"new_agent","workspace_id":"ws-1","agent_name":" "}}"#,
            ),
            (
                "assign_task",
                r#"{"task_id":"task-1","assignee":{"kind":"new_workspace","name":"workspace"}}"#,
            ),
            (
                "assign_task",
                r#"{"task_id":"task-1","assignee":{"kind":"new_workspace","agent_name":" "}}"#,
            ),
        ] {
            for server in [project(), server()] {
                let refused = server.handle_message(&format!(
                    r#"{{"jsonrpc":"2.0","id":71,"method":"tools/call","params":{{"name":"{tool}","arguments":{args}}}}}"#
                ));
                assert!(refused.action.is_none(), "{tool}: {args}");
                let reply = parse(&refused.reply.unwrap());
                assert_eq!(reply["result"]["isError"], true, "{tool}: {args}");
                assert_eq!(
                    reply["result"]["content"][0]["text"],
                    "Build cannot start an agent without a name."
                );
            }
        }
    }

    /// A call the parser cannot act on is a tool error and no action, so the
    /// daemon is never asked to guess what the agent meant.
    #[test]
    fn a_project_tool_missing_an_argument_is_refused_before_the_daemon_sees_it() {
        for (tool, arguments, why) in [
            (
                "list_workspace_agents",
                "{}",
                "a workspace read with no workspace named is a tool error",
            ),
            (
                "create_workspace",
                r#"{"project_id":"proj-9"}"#,
                "a workspace with no name is a tool error, project id or not",
            ),
            (
                "add_workspace_agent",
                r#"{"harness":"codex"}"#,
                "an agent added to no workspace is a tool error",
            ),
            (
                "remove_workspace_agent",
                r#"{"workspace_id":"ws-1"}"#,
                "removing nobody in particular is a tool error",
            ),
            (
                "message_workspace_agent",
                r#"{"workspace_id":"ws-1","agent_id":"agent-2"}"#,
                "a message with nothing in it is a tool error",
            ),
        ] {
            let missing = project_call(tool, arguments);
            assert_eq!(
                parse(&missing.reply.unwrap())["result"]["isError"],
                true,
                "{why}"
            );
            assert!(missing.action.is_none(), "{why}");
        }
    }

    /// The project agent has no phases — it builds nothing — so its message
    /// asks for none, and a terminal one reports no lifecycle outcome.
    #[test]
    fn a_project_message_carries_a_status_and_never_a_phase() {
        let h = project().handle_message(r#"{"jsonrpc":"2.0","id":71,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let message = v["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "post_thread_message")
            .expect("the project surface carries the message tool")
            .clone();
        let schema = &message["inputSchema"];
        assert!(schema["properties"]["phase"].is_null(), "{schema}");
        assert_eq!(
            schema["properties"]["status"]["enum"],
            json!(["Complete", "Blocked", "Waiting", "Working"])
        );

        let done = project().handle_message(
            r#"{"jsonrpc":"2.0","id":72,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"two workspaces, both idle"}}}"#,
        );
        assert!(done.report.is_none(), "a project agent reports no phase");
        assert!(matches!(
            done.action,
            Some(BridgeAction::PostThreadMessage { still_working: false, ref body, .. })
                if body == "two workspaces, both idle"
        ));

        let working = project().handle_message(
            r#"{"jsonrpc":"2.0","id":73,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Working","body":"reading the workspaces"}}}"#,
        );
        assert!(matches!(
            working.action,
            Some(BridgeAction::PostThreadMessage {
                still_working: true,
                ..
            })
        ));

        let empty = project().handle_message(
            r#"{"jsonrpc":"2.0","id":74,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"  "}}}"#,
        );
        assert_eq!(parse(&empty.reply.unwrap())["result"]["isError"], true);
        assert!(empty.action.is_none());
    }

    /// The router's completion message reports the one phase a router has, so the schema
    /// cannot invite it to claim it built something.
    #[test]
    fn the_routers_completion_message_reports_only_routing() {
        let h = router().handle_message(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let v = parse(&h.reply.unwrap());
        let schema = &v["result"]["tools"][5]["inputSchema"];
        assert!(schema["properties"]["phase"].is_null(), "{schema}");
        assert_eq!(
            schema["properties"]["status"]["enum"],
            json!(["Complete", "Blocked", "Waiting", "Working"])
        );

        let routed = router().handle_message(
            r#"{"jsonrpc":"2.0","id":40,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"filed a task on the bridge"}}}"#,
        );
        let report = routed.report.expect("a routing report");
        assert_eq!(
            report,
            DoneReport::new(DoneStatus::Completed, "filed a task on the bridge")
        );
    }

    /// The parser's whole job on this surface: turn a tool call into the typed
    /// action the daemon executes, and refuse one it cannot act on.
    #[test]
    #[allow(clippy::cognitive_complexity)] // ratchet: every_router_tool_emits_its_typed_action is at 17, threshold 15 — bring it under, then remove
    fn every_router_tool_emits_its_typed_action() {
        let call = |name: &str, arguments: &str| {
            router().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":50,"method":"tools/call","params":{{"name":"{name}","arguments":{arguments}}}}}"#
            ))
        };

        assert!(matches!(
            call("list_projects", "{}").action,
            Some(BridgeAction::ListProjects)
        ));
        assert!(matches!(
            call("list_work", "{}").action,
            Some(BridgeAction::ListWork)
        ));
        assert!(matches!(
            call("read_conversation", r#"{"entity_id":"run-1","agent_id":"agent-2","limit":5}"#).action,
            Some(BridgeAction::ReadConversation { ref entity_id, ref agent_id, limit })
                if entity_id == "run-1" && agent_id.as_deref() == Some("agent-2") && limit == 5
        ));
        assert!(matches!(
            call("dispatch_branch", r#"{"project_id":"proj-1","branch":"build/login","name":"Branch Worker","instruction":"finish the toast"}"#).action,
            Some(BridgeAction::DispatchBranch { ref project_id, ref branch, ref name, ref instruction, rationale: None })
                if project_id == "proj-1" && branch.as_deref() == Some("build/login")
                    && name == "Branch Worker" && instruction == "finish the toast"
        ));
        for name in [None, Some(""), Some("x")] {
            let arguments = serde_json::json!({
                "project_id": "proj-1", "name": name, "instruction": "finish the toast"
            });
            let refused = router().handle_message(
                &serde_json::json!({
                    "jsonrpc": "2.0", "id": 51, "method": "tools/call",
                    "params": { "name": "dispatch_branch", "arguments": arguments }
                })
                .to_string(),
            );
            assert!(refused.action.is_none(), "{name:?}");
            assert_eq!(parse(&refused.reply.unwrap())["result"]["isError"], true);
        }
        assert!(matches!(
            call("ask_user", r#"{"question":"which project?"}"#).action,
            Some(BridgeAction::AskUser { ref question, ref options })
                if question == "which project?" && options.is_empty()
        ));
        let retired = call(
            "create_task",
            r#"{"project_id":"proj-1","goal":"fix the redirect"}"#,
        );
        assert!(retired.action.is_none());
        assert_eq!(parse(&retired.reply.unwrap())["result"]["isError"], true);
    }

    /// The options a router offers beside its question reach the daemon whole:
    /// what the user taps, and where that tap would send the capture.
    #[test]
    fn ask_user_carries_the_options_the_router_offered() {
        let handled = router().handle_message(
            r#"{"jsonrpc":"2.0","id":53,"method":"tools/call","params":{"name":"ask_user","arguments":{
                "question":"which project?",
                "options":[
                    {"label":"New branch on Build","project_id":"proj-1","kind":"branch"},
                    {"label":"New branch on Do","project_id":"proj-2","kind":"branch","branch":"do/login"}
                ]}}}"#,
        );
        let Some(BridgeAction::AskUser { question, options }) = handled.action else {
            panic!("expected an ask action: {:?}", handled.reply);
        };
        assert_eq!(question, "which project?");
        assert_eq!(
            options,
            vec![
                crate::capture::CaptureOptionDraft {
                    label: "New branch on Build".to_string(),
                    project_id: Some("proj-1".to_string()),
                    kind: Some(crate::capture::CaptureTarget::Branch),
                    branch: None,
                },
                crate::capture::CaptureOptionDraft {
                    label: "New branch on Do".to_string(),
                    project_id: Some("proj-2".to_string()),
                    kind: Some(crate::capture::CaptureTarget::Branch),
                    branch: Some("do/login".to_string()),
                },
            ]
        );
    }

    /// An offer the parser cannot read is a tool error the router can fix,
    /// never a question that reaches the user with a choice missing off it.
    #[test]
    fn an_option_the_parser_cannot_read_is_a_tool_error() {
        for arguments in [
            r#"{"question":"which?","options":[{"kind":"task"}]}"#,
            r#"{"question":"which?","options":[{"label":"file it","kind":"task"}]}"#,
            r#"{"question":"which?","options":[{"label":"go","kind":"pull_request"}]}"#,
            r#"{"question":"which?","options":"the first one"}"#,
        ] {
            let handled = router().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":54,"method":"tools/call","params":{{"name":"ask_user","arguments":{arguments}}}}}"#
            ));
            let reply = parse(&handled.reply.unwrap());
            assert_eq!(reply["result"]["isError"], true, "{arguments}");
            assert!(handled.action.is_none(), "{arguments}");
        }
    }

    /// The one shape that means "no options": a question with none offered is
    /// the question this surface started with.
    #[test]
    fn a_question_with_no_options_asks_the_same_way_it_always_did() {
        for arguments in [
            r#"{"question":"which?"}"#,
            r#"{"question":"which?","options":[]}"#,
            r#"{"question":"which?","options":null}"#,
        ] {
            let handled = router().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":55,"method":"tools/call","params":{{"name":"ask_user","arguments":{arguments}}}}}"#
            ));
            assert!(
                matches!(handled.action, Some(BridgeAction::AskUser { ref options, .. }) if options.is_empty()),
                "{arguments}"
            );
        }
    }

    /// The tool the router reads has to say the offer is bounded and optional,
    /// or a router with four good ideas will send all four.
    #[test]
    fn the_ask_tool_states_the_shape_of_the_offer() {
        let tools = DoneServer::router_tools();
        let ask = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "ask_user")
            .expect("the router can ask");
        let options = &ask["inputSchema"]["properties"]["options"];
        assert_eq!(options["type"], "array");
        assert_eq!(options["maxItems"], crate::capture::MAX_CAPTURE_OPTIONS);
        assert_eq!(options["items"]["required"], json!(["label"]));
        assert_eq!(
            options["items"]["properties"]["kind"]["enum"],
            json!(["branch"])
        );
        assert_eq!(
            ask["inputSchema"]["required"],
            json!(["question"]),
            "a question with no options is still a question"
        );
    }

    #[test]
    fn a_router_tool_call_missing_what_it_needs_is_a_tool_error() {
        for (name, arguments, wanted) in [
            ("read_conversation", "{}", "entity_id"),
            ("dispatch_branch", r#"{"instruction":"go"}"#, "project_id"),
            ("ask_user", r#"{"question":"   "}"#, "question"),
        ] {
            let h = router().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":51,"method":"tools/call","params":{{"name":"{name}","arguments":{arguments}}}}}"#
            ));
            let v = parse(&h.reply.unwrap());
            assert_eq!(v["result"]["isError"], true, "{name}");
            assert!(
                v["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains(wanted),
                "{name}: {v}"
            );
            assert!(h.action.is_none(), "{name}");
        }
    }

    #[test]
    fn a_read_conversation_limit_is_clamped_rather_than_honoured_without_bound() {
        for (asked, applied) in [(0, 1), (5_000, 200)] {
            let h = router().handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":52,"method":"tools/call","params":{{"name":"read_conversation","arguments":{{"entity_id":"run-1","limit":{asked}}}}}}}"#
            ));
            let Some(BridgeAction::ReadConversation { limit, .. }) = h.action else {
                panic!("expected a read action");
            };
            assert_eq!(limit, applied, "limit={asked}");
        }
    }

    /// Neither surface can reach the other's tools by naming them.
    #[test]
    fn each_surface_refuses_the_others_tools() {
        let coding_asking_for_router = server().handle_message(
            r#"{"jsonrpc":"2.0","id":60,"method":"tools/call","params":{"name":"list_projects","arguments":{}}}"#,
        );
        assert_eq!(
            parse(&coding_asking_for_router.reply.unwrap())["result"]["isError"],
            true
        );
        assert!(coding_asking_for_router.action.is_none());

        let router_asking_for_coding = router().handle_message(
            r#"{"jsonrpc":"2.0","id":61,"method":"tools/call","params":{"name":"search_conversation","arguments":{}}}"#,
        );
        assert_eq!(
            parse(&router_asking_for_coding.reply.unwrap())["result"]["isError"],
            true
        );
        assert!(router_asking_for_coding.action.is_none());

        for (server, tool) in [
            (project(), "dispatch_branch"),
            (project(), "list_projects"),
            (server(), "add_project_source"),
            (server(), "remove_project_source"),
            (server(), "reclaim_workspace"),
            (server(), "suspend_workspace"),
            (server(), "resume_workspace"),
            (router(), "suspend_workspace"),
            (router(), "resume_workspace"),
            (server(), "set_workspace_auto_suspend"),
            (router(), "set_workspace_auto_suspend"),
            (router(), "list_workspace_agents"),
        ] {
            let refused = server.handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":62,"method":"tools/call","params":{{"name":"{tool}","arguments":{{}}}}}}"#
            ));
            assert_eq!(
                parse(&refused.reply.unwrap())["result"]["isError"],
                true,
                "{tool}"
            );
            assert!(refused.action.is_none(), "{tool}");
        }
    }

    /// An agent resumed across the rename (#190) calls the names its
    /// transcript remembers. The refusal names the tool as it is called now,
    /// on a surface that has it, rather than leave the agent to guess.
    #[test]
    fn a_tool_from_before_tasks_were_renamed_is_answered_with_its_new_name() {
        let refusal = |server: DoneServer, name: &str| {
            let called = server.handle_message(&format!(
                r#"{{"jsonrpc":"2.0","id":64,"method":"tools/call","params":{{"name":"{name}","arguments":{{}}}}}}"#
            ));
            parse(&called.reply.expect("a refusal"))["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_string()
        };
        for server in [server as fn() -> DoneServer, project] {
            assert_eq!(
                refusal(server(), "comment_issue"),
                "unknown tool: comment_issue; it is now called comment_task"
            );
            assert_eq!(
                refusal(server(), "list_issues"),
                "unknown tool: list_issues; it is now called list_tasks"
            );
            assert_eq!(refusal(server(), "open_issue"), "unknown tool: open_issue");
        }
        assert_eq!(
            refusal(router(), "comment_issue"),
            "unknown tool: comment_issue",
            "the router has no task tools to point at"
        );
    }

    /// A tool a surface lists is a tool its dispatcher routes. `set_name` sat
    /// on the coding surface's list for a whole release answering "unknown
    /// tool", because the list and the dispatcher are two places to add it.
    #[test]
    fn every_listed_tool_is_one_its_surface_dispatches() {
        for (surface, server) in [
            ("coding", server as fn() -> DoneServer),
            ("project", project),
            ("router", router),
        ] {
            for tool in tool_names(&server()) {
                let called = server().handle_message(&format!(
                    r#"{{"jsonrpc":"2.0","id":63,"method":"tools/call","params":{{"name":"{tool}","arguments":{{}}}}}}"#
                ));
                if let Some(reply) = called.reply {
                    let text = parse(&reply)["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string();
                    assert!(
                        !text.starts_with("unknown tool"),
                        "{surface} lists {tool} but does not route it"
                    );
                }
            }
        }
    }

    /// A workspace agent names itself from the coding surface, and the name
    /// is shaped there the way it is on the project surface.
    #[test]
    fn set_workspace_name_is_scoped_to_coding_and_normalizes_its_only_argument() {
        let call = |server: DoneServer, args: Value| {
            server.handle_message(
                &json!({
                    "jsonrpc":"2.0", "id":80, "method":"tools/call",
                    "params":{"name":"set_workspace_name","arguments":args}
                })
                .to_string(),
            )
        };
        let named = call(server(), json!({"name":"  Fix   workspace names "}));
        assert_eq!(
            serde_json::to_value(named.action.unwrap()).unwrap(),
            json!({"action":"set_workspace_name","name":"Fix workspace names"})
        );
        for args in [
            json!({"name":""}),
            json!({"name":"  "}),
            json!({"name":"é".repeat(41)}),
            json!({"name":"Label","workspace_id":"other"}),
        ] {
            assert!(call(server(), args).action.is_none());
        }
        for surface in [project(), router()] {
            assert!(call(surface, json!({"name":"Own workspace"}))
                .action
                .is_none());
        }
    }

    #[test]
    fn set_name_on_the_coding_surface_is_a_rename() {
        let named = server().handle_message(
            r#"{"jsonrpc":"2.0","id":64,"method":"tools/call","params":{"name":"set_name","arguments":{"name":"  Rail   scroll "}}}"#,
        );
        assert!(named.reply.is_none());
        let Some(BridgeAction::SetName { name }) = named.action else {
            panic!("expected a rename");
        };
        assert_eq!(name, "Rail scroll");

        let empty = server().handle_message(
            r#"{"jsonrpc":"2.0","id":65,"method":"tools/call","params":{"name":"set_name","arguments":{"name":""}}}"#,
        );
        assert!(empty.action.is_none());
        let refused = parse(&empty.reply.unwrap());
        assert_eq!(refused["result"]["isError"], true);
        assert!(refused["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("An agent's name needs at least"));
    }

    /// An agent picks its name from what the tool says, so the tool gives the
    /// one limit there is, length, and never a number of words.
    #[test]
    fn set_name_asks_for_a_length_and_not_a_word_count() {
        let schema = DoneServer::set_name_input_schema();
        let field = schema["properties"]["name"]["description"]
            .as_str()
            .unwrap();
        assert!(field.contains("2 to 24 characters"), "{field}");
        for guidance in [
            field,
            SET_NAME_DESCRIPTION,
            crate::templates::MESSAGE_AGENT_NAME,
        ] {
            assert!(!guidance.contains("words"), "{guidance}");
        }
    }

    /// The socket enforces the same split on the frames themselves, so it needs
    /// each action to say which surface it belongs to.
    #[test]
    fn every_action_names_its_tool_and_its_surface() {
        // A conversation tool is on every surface that has a conversation, and
        // a workspace tool on every surface whose agent is bound to a project;
        // what is on exactly one surface is the rest.
        for (action, surface, allowed) in [
            (
                BridgeAction::SetTopic { topic: "T".into() },
                McpSurface::Coding,
                true,
            ),
            (
                BridgeAction::SetTopic { topic: "T".into() },
                McpSurface::Project,
                true,
            ),
            (
                BridgeAction::SetTopic { topic: "T".into() },
                McpSurface::Router,
                false,
            ),
            (BridgeAction::ListWorkspaces, McpSurface::Project, true),
            (BridgeAction::ListWorkspaces, McpSurface::Coding, true),
            (BridgeAction::ListWorkspaces, McpSurface::Router, false),
            (
                BridgeAction::AddProjectSource {
                    path: None,
                    remote: None,
                    name: None,
                    base_branch: None,
                },
                McpSurface::Project,
                true,
            ),
            (
                BridgeAction::AddProjectSource {
                    path: None,
                    remote: None,
                    name: None,
                    base_branch: None,
                },
                McpSurface::Coding,
                false,
            ),
            (BridgeAction::ListProjects, McpSurface::Project, false),
        ] {
            assert_eq!(
                action.allowed_on(surface),
                allowed,
                "{} on {}",
                action.tool_name(),
                surface.as_str()
            );
        }
        assert_eq!(BridgeAction::ListWorkspaces.tool_name(), "list_workspaces");
        assert_eq!(
            BridgeAction::ListWorkspaceAgents {
                workspace_id: "ws-1".into()
            }
            .tool_name(),
            "list_workspace_agents"
        );
        assert_eq!(BridgeAction::ListWorkspaces.surface_name(), "project");

        for (action, name, surface) in [
            (
                BridgeAction::SetTopic {
                    topic: "routing".to_string(),
                },
                "set_topic",
                McpSurface::Coding,
            ),
            (
                BridgeAction::ListProjects,
                "list_projects",
                McpSurface::Router,
            ),
            (BridgeAction::ListWork, "list_work", McpSurface::Router),
            (
                BridgeAction::AskUser {
                    question: "which?".to_string(),
                    options: Vec::new(),
                },
                "ask_user",
                McpSurface::Router,
            ),
        ] {
            assert_eq!(action.tool_name(), name);
            assert!(action.allowed_on(surface), "{name}");
        }
    }

    #[test]
    fn run_stdio_forwards_reports_and_skips_blank_lines() {
        let input = concat!(
            "\n",
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"addressed comments"}}}"#,
            "\n",
        );
        let mut out = Vec::new();
        let mut reports = Vec::new();
        server()
            .run_stdio(
                input.as_bytes(),
                &mut out,
                |r| reports.push(r),
                |_| Ok(json!({ "message_id": "m-1" })),
            )
            .unwrap();

        // One report (the completion message), and two response lines (initialize + tools/call;
        // the notification produces none).
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0].summary, "addressed comments");
        assert_eq!(reports[0].message_id.as_deref(), Some("m-1"));
        let lines: Vec<&str> = std::str::from_utf8(&out).unwrap().lines().collect();
        assert_eq!(lines.len(), 2);
    }

    #[test]
    fn run_stdio_does_not_complete_when_the_message_cannot_be_posted() {
        let input = concat!(
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"post_thread_message","arguments":{"status":"Complete","body":"finished"}}}"#,
            "\n",
        );
        let mut out = Vec::new();
        let mut reports = Vec::new();
        server()
            .run_stdio(
                input.as_bytes(),
                &mut out,
                |report| reports.push(report),
                |_| Err("invalid link".into()),
            )
            .unwrap();

        assert!(reports.is_empty());
        let reply: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(reply["result"]["isError"], true);
    }
}

#[cfg(test)]
mod task_list_tests;

fn workspace_suspension_tool(name: &str, description: &str) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": { "workspace_id": { "type": "string", "description": "From list_workspaces in your project." } },
            "required": ["workspace_id"]
        }
    })
}
