//! The board family: the feed and the archive (`board.list`,
//! `archived.list`), the project surface (`project.*` less the diff reads the
//! git family owns), the capture surface (`capture.*`), and what the Account
//! page reads and writes (`settings.*`, `models.list`), and the user
//! arriving at a client (`user.present`).
//!
//! Same shape as `git.rs`: the implementations under `app/` are untouched —
//! each handler resolves its typed params, hands them to the implementation
//! that already exists, and names the shape that implementation answers in.
//! `project.list` and the five project mutations defer their git to the
//! off-lock drain, so what those handlers return is the placeholder
//! [`Answer`] documents; everything else here answers inline.
//!
//! Rows that belong to another family's entity — a run view, a feed item —
//! are carried here as [`RunRow`] and [`FeedItemRow`]: the keys the board
//! itself is read by are named and typed, and the rest of the entity's shape
//! rides in `rest` rather than being restated (and left to drift) in a second
//! place.

use super::lifecycle::RunAgentChoiceParams;
use super::{answer, Answer, Handler, NoParams, WireParams};
use crate::api::ApiError;
use crate::app::AppState;
use crate::capture::Capture;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The verbs this family serves.
pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!(
            "project.rename",
            project_rename,
            ProjectRenameParams,
            ProjectRow
        ),
        v1_method!(
            "project.set_compaction",
            set_compaction,
            SetCompactionParams,
            ProjectRow
        ),
        v1_method!("board.list", board_list, NoParams, BoardListResult),
        v1_method!("archived.list", archived_list, NoParams, ArchivedListResult),
        v1_method!(
            "project.delete_preview",
            project_delete_preview,
            ProjectParams,
            ProjectDeletePreview
        ),
        v1_method!(
            "project.delete",
            project_delete,
            ProjectDeleteParams,
            ProjectDeleteResult
        ),
        v1_method!(
            "project.discard_unused",
            project_discard_unused,
            ProjectDiscardUnusedParams,
            EmptyResult
        ),
        v1_method!(
            "project.archive",
            project_archive,
            ProjectParams,
            ProjectArchiveResult
        ),
        v1_method!(
            "project.restore",
            project_restore,
            ProjectParams,
            ProjectArchiveResult
        ),
        v1_method!("project.list", project_list, NoParams, ProjectListResult),
        v1_method!(
            "project.create",
            project_create,
            ProjectCreateParams,
            ProjectRow
        ),
        v1_method!(
            "project.init_git",
            project_init_git,
            ProjectParams,
            ProjectRow
        ),
        v1_method!(
            "project.set_remote",
            project_set_remote,
            ProjectSetRemoteParams,
            ProjectRow
        ),
        v1_method!(
            "project.add_source",
            project_add_source,
            ProjectAddSourceParams,
            ProjectRow
        ),
        v1_method!(
            "project.remove_source",
            project_remove_source,
            ProjectRemoveSourceParams,
            ProjectRow
        ),
        v1_method!(
            "project.update_source",
            project_update_source,
            ProjectUpdateSourceParams,
            ProjectSourceUpdated
        ),
        v1_method!(
            "project.sync_source",
            project_sync_source,
            ProjectSyncSourceParams,
            SourceSyncRequested
        ),
        v1_method!(
            "project.set_isolation",
            project_set_isolation,
            ProjectSetIsolationParams,
            ProjectRow
        ),
        v1_method!(
            "project.set_task_stall_thresholds",
            project_set_task_stall_thresholds,
            ProjectSetTaskStallThresholdsParams,
            ProjectRow
        ),
        v1_method!(
            "project.ensure_conversation",
            project_ensure_conversation,
            ProjectEnsureConversationParams,
            ProjectConversation
        ),
        v1_method!(
            "capture.create",
            capture_create,
            CaptureCreateParams,
            Capture
        ),
        v1_method!("capture.get", capture_get, CaptureParams, Capture),
        v1_method!(
            "capture.answer",
            capture_answer,
            CaptureAnswerParams,
            Capture
        ),
        v1_method!(
            "capture.reroute",
            capture_reroute,
            CaptureRerouteParams,
            Capture
        ),
        v1_method!(
            "capture.cancel",
            capture_cancel,
            CaptureParams,
            CaptureCancelled
        ),
        v1_method!("settings.get", settings_get, NoParams, SettingsResult),
        v1_method!(
            "settings.set",
            settings_set,
            SettingsSetParams,
            SettingsResult
        ),
        v1_method!(
            "models.list",
            models_list,
            ModelsListParams,
            ModelsListResult
        ),
        v1_method!("user.present", user_present, NoParams, UserPresent),
    ]
}

// ---------------------------------------------------------------- params ---

#[derive(Debug, Deserialize, Serialize)]
pub struct SetCompactionParams {
    pub project_id: String,
    pub compaction_thresholds: serde_json::Value,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ModelsListParams {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub include_dynamic: bool,
}

/// What `user.present` answers: the user's session after the arrival, the
/// same object `tasks.list` carries.
#[derive(Debug, Deserialize, Serialize)]
pub struct UserPresent {
    pub user_session: super::tasks::UserSessionView,
}

/// Delete a project and its workspaces after explicit confirmation.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectDeleteParams {
    pub project_id: String,
    #[serde(default)]
    pub confirm: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks: Option<ProjectDeleteTasks>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ProjectDeletePreview {
    Progress {
        project_id: String,
        phase: String,
        active: bool,
    },
    Preview {
        project_id: String,
        project_name: String,
        confirmation: Option<String>,
        workspaces: Vec<serde_json::Value>,
        agents: Vec<serde_json::Value>,
        tasks: usize,
        conversations: usize,
        cancelled_creations: usize,
        kept_paths: Vec<String>,
        blockers: Vec<String>,
        retryable: bool,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectDeleteTasks {
    Delete,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectDeleteResult {
    pub project_id: String,
    pub deleted: bool,
}

/// A verb that names one project and nothing else: `project.init_git`.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectParams {
    pub project_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSetTaskStallThresholdsParams {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_progress_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_review_secs: Option<u64>,
}

/// Give this project a conversation owner, and name what the agents on it run.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectEnsureConversationParams {
    pub project_id: String,
    /// The model the conversation is minted with. Only read the first time —
    /// a project that already owns a conversation answers with it.
    #[serde(flatten)]
    pub choice: RunAgentChoiceParams,
}

/// One directory a multi-source project is opened over: a host path already
/// on this device, or a remote to clone into the project's own folder —
/// exactly one of the two.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSourceParams {
    /// Absolute or `~`-relative. Mutually exclusive with `remote`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// A clone url. Mutually exclusive with `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The directory's own last segment (or the url's repo name) when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The source's own checked-out branch when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

/// Make a project's repository, or open one over several directories the way
/// [`ProjectAddParams`] describes. `sources`, when present, is what is used
/// and the rest of these are ignored.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectCreateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    /// The multi-source form. Takes precedence over `parent`/`remote`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<ProjectSourceParams>>,
    /// `main` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// The directory to make the repository in; the projects folder when
    /// absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Wired as `origin` at creation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSetRemoteParams {
    pub project_id: String,
    /// An empty url clears `origin`.
    pub url: String,
}

/// One more directory on a project that already exists: a host path on this
/// device, or a remote to clone into the project's own sources folder —
/// exactly one of the two, the way `project.create`'s sources name themselves.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectAddSourceParams {
    pub project_id: String,
    /// Absolute or `~`-relative. Mutually exclusive with `remote`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// A clone url. Mutually exclusive with `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// The directory's own last segment (or the url's repo name) when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The source's own checked-out branch when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

/// Take a source off a project. Forward-looking: the folder stays where it is
/// and every workspace already cut from it keeps its directory.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectRemoveSourceParams {
    pub project_id: String,
    pub source_id: String,
}

/// Edit one source in place (since 3.2.0). Each part is optional, and at
/// least one must be named.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectUpdateSourceParams {
    pub project_id: String,
    pub source_id: String,
    /// The label shown for the source. Its folder name inside workspaces
    /// (`mount`) does not change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Another folder for the source to stand on. Refused for the first
    /// source, which is the project's home.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// A branch the source's checkout has, locally or on `origin`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// The checkout's new `origin`; empty takes it off. Written to the
    /// source's checkout, and to each workspace checkout with a repository of
    /// its own that still named the old one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// Keep the source's base branch in step with its remote, fast-forward
    /// only (since 3.3.0, `sources.syncBase`). Turning it on syncs at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_base: Option<bool>,
}

/// Sync one source's base branch with its remote now (since 3.3.0), whatever
/// its setting says. The service does it; the source's row says how it went.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSyncSourceParams {
    pub project_id: String,
    pub source_id: String,
    /// Captured source location, announced by sources.syncBasePath.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

/// The sync is on its way; the project list is noted changed when it lands.
#[derive(Debug, Deserialize, Serialize)]
pub struct SourceSyncRequested {
    pub pending: bool,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSetIsolationParams {
    pub project_id: String,
    /// `worktree` or `cow`, and `null` to go back to inheriting the account's
    /// choice. Required — naming no isolation at all is a missing param while
    /// naming `null` is the clear, which is why it reads through
    /// [`required_nullable`] (serde would otherwise let a missing field pass
    /// as `None`) and is not skipped when it serialises.
    #[serde(deserialize_with = "required_nullable")]
    pub isolation: Option<String>,
}

/// A field that must be there and may be `null`. Serde reads a missing
/// `Option` field as `None`, which would turn "you forgot to say" into "clear
/// it"; a `deserialize_with` field is required, so the two stay distinct.
pub(super) fn required_nullable<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::deserialize(deserializer)
}

#[derive(Debug, Deserialize, Serialize)]
pub struct CaptureCreateParams {
    /// What the user said. Kept before anything routes it.
    pub text: String,
}

/// A verb that names one capture and nothing else: `capture.get`,
/// `capture.cancel`.
#[derive(Debug, Deserialize, Serialize)]
pub struct CaptureParams {
    pub capture_id: String,
}

/// The user's answer to the router's question: words they typed, or one of
/// the options it offered — by id, or by the position it was offered in.
#[derive(Debug, Deserialize, Serialize)]
pub struct CaptureAnswerParams {
    pub capture_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    /// Counting from the first option offered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub option_index: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct CaptureRerouteParams {
    pub capture_id: String,
    /// Where the user is sending it. With no project the router is asked
    /// again, which is what the one-tap retry on a failed route is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// `task` (the default) or `branch`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// The branch a branch reroute continues; named after what was said when
    /// absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

/// One `settings.set`: field-wise, so a client sets what it names and leaves
/// the rest of the account exactly as it was. Naming nothing at all is
/// refused rather than answered as a no-op.
///
/// Every field is a [`Named`]: absence and `null` are different requests
/// here, and only the account itself gets to say which of the two it will
/// take, so a `null` is carried to it rather than quietly dropped on the way.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct SettingsSetParams {
    /// Where clones land. The folder is made, or the set is refused.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub projects_dir: Named<String>,
    /// `claude_adk`, `claude`, `codex`, `codex_app_server` or `pi`.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_harness: Named<String>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub agent_modes: Named<AgentModesPatch>,
    /// The whole list, replacing whatever stood before. Not a patch of one
    /// row: the ORDER is the user's preference, and a merge rule that had to
    /// preserve an order across two lists is one nobody could guess.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub role_models: Named<serde_json::Value>,
    /// Deprecated alias: names the concrete harness the Claude family opens
    /// on. Read after `default_harness`, so the newer word wins.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub claude_mode: Named<String>,
    /// Deprecated alias, as `claude_mode` is.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub codex_mode: Named<String>,
    /// `worktree` or `cow`.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub isolation: Named<String>,
    /// What a project's agent starts on. Partial like the set around it: a
    /// word the object leaves out stands, a `null` word clears that one, and a
    /// `null` object clears all three.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub project_agent: Named<ProjectAgentPatch>,
    /// Whether a task an AGENT files reaches the user's inbox without the
    /// agent asking (spec: Tasks → Watching). On until the device says
    /// otherwise.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub watch_agent_filed_tasks: Named<bool>,
    /// The context size an agent's next warm turn is preceded by a compaction
    /// at, unless the conversation sets its own. Must be a positive safe integer.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub compact_above_tokens: Named<u64>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub compaction_thresholds: Named<serde_json::Value>,
    /// How long a workspace goes without activity before the project agent
    /// hears about it, in seconds above 0 (1.25.0,
    /// `settings.workspaceLifecycle`). `BRIDGE_WORKSPACE_IDLE_SECS`, where
    /// set, still decides.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_idle_secs: Named<u64>,
    /// Whether a quiet workspace nothing holds loses its build output (1.25.0,
    /// `settings.workspaceLifecycle`). `BRIDGE_WORKSPACE_PRUNE`, where set,
    /// still decides.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_prune: Named<bool>,
    /// Whether the daily check may automatically suspend quiet workspaces.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_auto_suspend: Named<bool>,
    /// The time of day, `HH:MM` on the device's clock, each project agent
    /// gets its daily list of quiet workspaces (#958). `09:00` until chosen.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub workspace_idle_digest_at: Named<String>,
}

/// The three words a device says about its project agents, each of them
/// optional twice over: the client need not mention one, and mentioning it as
/// `null` is how it says the device should hold no preference.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct ProjectAgentPatch {
    /// `claude_adk`, `claude`, `codex`, `codex_app_server` or `pi`.
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub provider: Named<String>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub model: Named<String>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub effort: Named<String>,
}

/// A field a client either did not mention (`None`) or named — with a value,
/// or with `null`. Serde reads both a missing field and a `null` one as
/// `None`, which would make "leave this alone" and "here is a null" the same
/// request; read through [`named`] they stay distinct, and the `null` reaches
/// the implementation that refuses it.
pub type Named<T> = Option<Option<T>>;

/// The read [`Named`] needs: a `deserialize_with` field is required unless it
/// carries a default, so the default is what says "not mentioned" and this is
/// only ever called on a field that WAS mentioned.
pub(super) fn named<'de, D, T>(deserializer: D) -> Result<Named<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer).map(Some)
}

/// The families a `settings.set` may re-open: each `headless` or `tui`, and
/// the ones left unnamed keep what the account holds.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct AgentModesPatch {
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub claude: Named<String>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub codex: Named<String>,
}

// --------------------------------------------------------------- results ---

/// What this volume can make, and the sentence a control shows when it
/// cannot. Always both keys: `reason` is `null` when nothing is locked.
///
/// One isolation is named, and it is `rift`: the copy-on-write checkout the
/// `cow` key stood for was replaced by Rift, so the key was too.
#[derive(Debug, Deserialize, Serialize)]
pub struct IsolationAvailabilityView {
    pub rift: bool,
    pub reason: Option<String>,
}

/// The conversation owner a project has, or the one it just minted. The same
/// shape `workspace.ensure_conversation` answers in, with the project named
/// where the workspace was.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectConversation {
    pub project_id: String,
    pub entity_id: String,
    /// The same id, under the name the run verbs take.
    pub run_id: String,
}

/// A project as every project verb answers with it: what it is, and the whole
/// isolation picture a control paints from.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectRow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "named",
        skip_serializing_if = "Option::is_none"
    )]
    pub archived_at: Named<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_sources: Option<Vec<ProjectSourceRow>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diverged: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_thresholds: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_stall_thresholds: Option<crate::reclaim::TaskStallThresholds>,

    pub project_id: String,
    pub name: String,
    pub path: String,
    pub base_branch: String,
    pub is_git: bool,
    /// `origin`, or `null` where there is none.
    pub remote: Option<String>,
    /// What this project chose; `null` while it inherits the account's.
    pub isolation: Option<String>,
    pub isolation_default: String,
    /// What this project's next checkout will actually be.
    pub isolation_effective: String,
    pub isolation_available: IsolationAvailabilityView,
}

/// One source of a project. `remote` is its checkout's `origin`, read from
/// the checkout; `null` for a folder, or a checkout with none.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSourceRow {
    pub id: String,
    pub name: String,
    pub mount: String,
    pub path: String,
    pub is_git: bool,
    pub base_branch: String,
    pub remote: Option<String>,
    /// Whether the base branch is kept in step with its remote (since 3.3.0).
    #[serde(default)]
    pub sync_base: bool,
    /// What the last sync concluded; `null` before the first (since 3.3.0).
    #[serde(default)]
    pub sync: Option<SourceSyncView>,
}

/// What the last sync of a source's base branch concluded (#267).
#[derive(Debug, Deserialize, Serialize)]
pub struct SourceSyncView {
    /// `synced`, `skipped`, `failed` or `no_remote`.
    pub state: String,
    /// Why it was skipped or failed, in a sentence, credentials taken out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    /// How far the last sync moved the base forward.
    pub commits: u64,
    /// The remote said it wanted a person (a password, a passphrase);
    /// the timer leaves the source until it is synced by hand. A fetch that
    /// only timed out is retried, backing off if it keeps timing out.
    pub needs_you: bool,
    pub last_attempt_ms: i64,
    pub last_synced_ms: Option<i64>,
    pub last_fetched_ms: Option<i64>,
}

/// `project.update_source`'s answer: the project row with its sources, how
/// many existing workspace checkouts had their `origin` moved with the
/// source's, and which ones git could not move. Those are left on the old
/// remote; the source's own change stands.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectSourceUpdated {
    #[serde(flatten)]
    pub project: ProjectRow,
    pub sources: Vec<ProjectSourceRow>,
    pub checkouts_updated: u64,
    pub checkouts_failed: Vec<CheckoutLeftBehind>,
}

/// A workspace checkout that still names the source's old remote because
/// git refused to change it, with git's reason.
#[derive(Debug, Deserialize, Serialize)]
pub struct CheckoutLeftBehind {
    pub workspace_id: String,
    pub path: String,
    pub reason: String,
}

/// A project as `project.list` answers for it: the row above, and the
/// conversation owner the project has right now — `null` on a project nobody
/// has talked to yet. Only the list carries it, and only because a surface
/// that shows a project's agent must be able to learn there is none without
/// `project.ensure_conversation` minting one to answer.
#[derive(Debug, Deserialize, Serialize)]
pub struct ListedProjectRow {
    pub environment_id: String,
    pub environment_name: String,
    pub project_key: String,
    pub device: String,
    pub open_tasks: u64,
    pub total_tasks: u64,
    pub workspaces: usize,
    pub sources: Vec<ProjectSourceRow>,
    #[serde(flatten)]
    pub project: ProjectRow,
    pub entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_started_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_ms: Option<i64>,
    /// The same id, under the name the run verbs take.
    pub run_id: Option<String>,
    /// Every conversation belonging to the project's own agent rail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversations: Option<Vec<super::thread::ConversationActivity>>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectListResult {
    pub projects: Vec<ListedProjectRow>,
}

/// The board's own thinner project row: enough to name and group by, without
/// the isolation picture `project.list` is read for.
#[derive(Debug, Deserialize, Serialize)]
pub struct BoardProjectRow {
    pub project_id: String,
    pub name: String,
    pub path: String,
    pub base_branch: String,
    pub is_git: bool,
}

/// The keys of an entity view that the board is read by, over the rest of its
/// shape.
pub type OtherKeys = BTreeMap<String, serde_json::Value>;

/// One run on the board.
#[derive(Debug, Deserialize, Serialize)]
pub struct RunRow {
    pub run_id: String,
    pub branch: String,
    pub state: String,
    pub project_id: String,
    pub project: String,
    pub worktree_path: String,
    pub muted: bool,
    pub dismissed: bool,
    pub unread: bool,
    #[serde(flatten)]
    pub rest: OtherKeys,
}

/// One row of the feed: a branch, a task, or a capture still deciding where
/// it goes.
#[derive(Debug, Deserialize, Serialize)]
pub struct FeedItemRow {
    /// `branch`, `task` or `capture`.
    pub kind: String,
    pub title: Option<String>,
    pub state: Option<String>,
    pub project_id: String,
    pub project: String,
    pub muted: bool,
    pub dismissed: bool,
    pub unread: bool,
    /// Where the row sits in the list: the moment the work was first said.
    pub anchor: Option<String>,
    pub resume_at: Option<String>,
    pub last_activity: Option<String>,
    /// A conversation row's own message session, #98's rule (since 1.28.0).
    /// The inbox orders the project agent's row by it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_started_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_ms: Option<i64>,
    #[serde(flatten)]
    pub rest: OtherKeys,
}

/// One watched task in the inbox (spec: Tasks → Watching).
///
/// Every key is named: this row is the whole of what the inbox draws for a
/// task, and an undeclared one would be dropped on its way out of the facade
/// rather than reach the client.
#[derive(Debug, Deserialize, Serialize)]
pub struct TrackerTaskRow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stalled: Option<String>,
    /// Since 3.92.0 (`inbox.pin`). Omitted when unpinned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox_pinned_at: Option<String>,
    /// Since 3.62.0 (`inbox.snooze`). Present while the user has this snoozed,
    /// Watch or not; over once its `until` has passed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze: Option<crate::snooze::Snooze>,
    /// Since 3.69.0 (`alerts.v1`): how much of this task reaches
    /// the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<crate::alert::AttentionLevel>,
    /// Always `tracker_task`. Not `task`, which the feed already spends on
    /// the multi-stage kind and routes to another page.
    pub kind: String,
    pub task_id: String,
    /// Per-project and sequential, for `#12`.
    pub number: u64,
    pub project_id: String,
    pub title: String,
    /// The column slug — one of `tasks.columns`' ids.
    pub status: String,
    /// `{"kind":"user"}`, `{"kind":"agent","agent_id":…}` or `null`.
    pub assignee: Option<serde_json::Value>,
    /// The row is the user's own work to do, which pins it above the rest.
    pub assigned_to_user: bool,
    /// Authoritative bounded graph and saved public assignment facts (3.21.0).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<crate::api::v1::tasks::TaskDependenciesView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_assignment: Option<crate::api::v1::tasks::DeferredAssignmentView>,
    pub last_event: TrackerTaskEventView,
    /// Both the instant the last event happened, as the rows beside this one
    /// send them, so the interleave needs no special case.
    pub anchor: String,
    pub last_activity: String,
    /// The same 8h activity streak `tasks.list` and `tasks.get` carry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_started_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_activity_ms: Option<i64>,
    /// How many events are past the user's read mark, their own left out. A
    /// COUNT here, where a work row sends a flag: a task's badge is how much
    /// has happened, and the client shows the number it is given.
    pub unread: u64,
    /// Always false. Mute is unwatch on a task, and an unwatched task sends
    /// no row at all.
    pub muted: bool,
    /// The user cleared the row and nothing has happened since.
    pub done_until_next: bool,
    /// The same durable PR discovery link the task detail carries (3.15.0).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_summary: Option<crate::reviews::records::ReviewSummary>,
}

/// What last happened to a watched task, in the reader's voice.
#[derive(Debug, Deserialize, Serialize)]
pub struct TrackerTaskEventView {
    /// The line the row draws under the title, composed by the bridge. The
    /// same facts as the notice an agent gets, said to a person: no comment
    /// id, no tool to call.
    pub text: String,
    /// Who did it, as the text names them — `you` for the user.
    pub actor: String,
    pub at: String,
}

/// One row of the feed: a piece of work, or a watched task beside it.
///
/// Untagged rather than one struct with everything optional: the two shapes
/// share a list and nothing else, and a row that half-parsed as the other
/// would reach a client missing exactly the keys it needed.
#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum FeedItem {
    TrackerTask(Box<TrackerTaskRow>),
    Work(Box<FeedItemRow>),
}

/// One external checkout the rail's scan found.
#[derive(Debug, Deserialize, Serialize)]
pub struct ExternalWorktreeRow {
    pub worktree_id: String,
    pub project_id: String,
    pub project: String,
    pub path: String,
    pub base_branch: String,
    pub isolation: String,
    /// `null` on a detached checkout.
    pub branch: Option<String>,
    pub adoptable: bool,
    pub agent_working: bool,
    pub can_finish: bool,
    #[serde(flatten)]
    pub rest: OtherKeys,
}

/// A lifecycle verb whose git is running right now, under the id the row it
/// is making will settle as.
#[derive(Debug, Deserialize, Serialize)]
pub struct PendingRow {
    pub entity_id: String,
    pub project_id: String,
    pub project: String,
    pub title: String,
    pub branch: Option<String>,
    pub state: String,
    pub checkout_id: Option<String>,
    /// The task this checkout is being cut for, where there is one.
    pub implements: Option<String>,
    /// How the checkout being made is isolated; `null` where the verb makes
    /// none.
    pub isolation: Option<String>,
    /// How long this row has stood. Older than a scan interval reads as stuck
    /// rather than as work in flight.
    pub pending_seconds: u64,
}

/// The feed, and every ride-along a client would otherwise ask for one call
/// later.
#[derive(Debug, Deserialize, Serialize)]
pub struct BoardListResult {
    pub items: Vec<FeedItem>,
    pub projects: Vec<BoardProjectRow>,
    pub environments: Vec<super::environment::EnvironmentRow>,
    pub runs: Vec<RunRow>,
    pub external_worktrees: Vec<ExternalWorktreeRow>,
    pub pending: Vec<PendingRow>,
    /// The rail has not finished looking: an empty list under this flag is a
    /// board still working, not a project with no checkouts.
    pub scanning: bool,
    /// One entry per workspace, whatever project it belongs to.
    pub workspace_summaries: Vec<WorkspaceSummaryRow>,
    /// One entry per harness out of usage on this device; empty when none is.
    /// Since 1.11.0.
    #[serde(default)]
    pub usage_limits: Vec<UsageLimitRow>,
}

/// A harness on this device that has run out of usage (task #58). Present
/// from the first turn that stopped at the limit until a turn on that harness
/// runs again.
#[derive(Debug, Deserialize, Serialize)]
pub struct UsageLimitRow {
    /// The provider's wire id, as an agent digest's `provider` names it.
    pub harness: String,
    /// When this device first saw the limit, RFC 3339.
    pub since: String,
    /// When the harness says it lifts, RFC 3339; `null` when it said nothing
    /// that could be resolved to an instant.
    pub resets_at: Option<String>,
    /// The harness's own words.
    pub said: String,
}

/// What a workspace has done, across every git directory in it. `null` while
/// the off-lock walk has not answered yet, and for a workspace holding no
/// repository at all.
#[derive(Debug, Deserialize, Serialize)]
pub struct WorkspaceSummaryRow {
    pub workspace_id: String,
    pub work_summary: Option<WorkSummaryView>,
    /// Whether Done is offered on this workspace right now.
    #[serde(default)]
    pub can_finish: bool,
    /// Why it is not, in the words the client says back: `unpushed`, `dirty`,
    /// `agent_working`, `unknown`.
    #[serde(default)]
    pub finish_blockers: Vec<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct WorkSummaryView {
    pub pushes: u64,
    /// Commits waiting in configured push destinations across the workspace.
    #[serde(default)]
    pub behind: u64,
    pub additions: u64,
    pub deletions: u64,
    /// Something in a working tree is not committed anywhere: what `dirty`
    /// blocks Done for.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dirty: bool,
    /// True only after the complete Git status and unpublished-commit checks
    /// succeed for every repository in the workspace.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clean: bool,
}

/// One finished thing, in the one shape the archive lists every kind of
/// finished thing in: the keys another kind fills are `null` here.
#[derive(Debug, Deserialize, Serialize)]
pub struct ArchivedItem {
    /// `task`, `branch`, or `workspace`.
    pub kind: String,
    pub project_id: Option<String>,
    pub project: Option<String>,
    pub title: Option<String>,
    pub branch: Option<String>,
    pub state: Option<String>,
    pub action: Option<String>,
    pub finished_at: Option<String>,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub stages: Option<u64>,
    pub worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub worktree_path: Option<String>,
    pub head_sha: Option<String>,
    pub upstream: Option<String>,
    pub unpushed: Option<u64>,
    pub dirty_files: Option<u64>,
}

/// Everything finished, across every project, newest first.
#[derive(Debug, Deserialize, Serialize)]
pub struct ArchivedListResult {
    pub items: Vec<ArchivedItem>,
}

/// What a cancelled capture leaves behind: the id, and that it is gone.
#[derive(Debug, Deserialize, Serialize)]
pub struct CaptureCancelled {
    pub capture_id: String,
    pub cancelled: bool,
}

/// Which mode each agent family opens in.
#[derive(Debug, Deserialize, Serialize)]
pub struct AgentModesView {
    pub claude: String,
    pub codex: String,
}

/// Every account setting this bridge holds — what `settings.get` reads and
/// what `settings.set` answers with, so a client repaints from the set's own
/// reply.
#[derive(Debug, Deserialize, Serialize)]
pub struct SettingsResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_thresholds: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction: Option<serde_json::Value>,

    pub projects_dir: String,
    pub default_harness: String,
    pub project_agent: ProjectAgentView,
    pub agent_modes: AgentModesView,
    /// Deprecated alias, describing the concrete default harness.
    pub claude_mode: String,
    /// Deprecated alias, as `claude_mode` is.
    pub codex_mode: String,
    pub isolation: String,
    pub isolation_available: IsolationAvailabilityView,
    /// Which models this device has declared for which roles, in the user's
    /// own preference order. Empty is a device that has chosen nothing, and
    /// then every create falls to `default_harness` as it always did.
    #[serde(default)]
    pub role_models: Vec<RoleModelView>,
    /// Whether a task an agent files reaches the user's inbox without the
    /// agent asking (spec: Tasks → Watching). On until the device says
    /// otherwise, so a device that has never been asked behaves as it did
    /// before watching existed: the user sees what was filed.
    #[serde(default)]
    pub watch_agent_filed_tasks: bool,
    /// The context size an agent's next warm turn is preceded by a compaction
    /// at, unless its conversation sets its own. Legacy zero loads as 200000.
    pub compact_above_tokens: u64,
    /// The idle threshold the reclaim service sweeps by now, in seconds
    /// (1.25.0, `settings.workspaceLifecycle`). Absent from older bridges.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_idle_secs: Option<u64>,
    /// Whether the reclaim service drops quiet workspaces' build output now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_prune: Option<bool>,
    /// Whether the daily check suspends quiet workspaces. Absent on older bridges.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_auto_suspend: Option<bool>,
    /// The time of day the reclaim service sends its daily digest of quiet
    /// workspaces (#958). Absent from older bridges.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_idle_digest_at: Option<String>,
    /// Which lifecycle settings an environment variable sets on this machine, by
    /// their names here: a set changes the device's choice, not what it does.
    #[serde(default)]
    pub workspace_pinned: Vec<String>,
}

/// One model the user has declared, and what they declared it for.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct RoleModelView {
    /// Absent means the device's default harness runs it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub model: String,
    /// `planner`, `implementer`, `reviewer`, `executor`. A model declared for
    /// none stays in the list and is never chosen by role.
    #[serde(default)]
    pub roles: Vec<String>,
    /// `generalist`, `scoped` or `step_by_step` — how much direction this
    /// model needs from whoever hands it work.
    pub capability: String,
}

/// What a project's agent starts on, as this device chose it. Every word may
/// be absent, and each absent one names a default that already stands: no
/// provider is `default_harness`, no model or effort is that harness's own.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct ProjectAgentView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// One model a harness can be opened on.
#[derive(Debug, Deserialize, Serialize)]
pub struct ModelRow {
    pub id: String,
    pub label: String,
    pub supports_effort: bool,
    pub efforts: Vec<String>,
    /// The most tokens the model holds in context; absent where Build does
    /// not know it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// Whether a recording sent to an agent on this model reaches it as
    /// sound; written only when it does.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub audio_input: bool,
}

/// One harness and everything it can be asked for.
#[derive(Debug, Deserialize, Serialize)]
pub struct ProviderCatalog {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    pub models: Vec<ModelRow>,
    /// The program this harness runs, and whether it is on this machine's
    /// PATH. A client that offers a harness nothing can start is offering a
    /// failure minutes later with nothing to point at.
    #[serde(default)]
    pub binary: String,
    #[serde(default)]
    pub installed: bool,
    /// What a person calls that program: "Claude Code", "Codex".
    #[serde(default)]
    pub cli_name: String,
    /// The installed program's version, where it said one (#203). `models`
    /// is what that version runs; absent, it is the whole catalog.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    /// Catalogued models the installed program is too old for.
    #[serde(default)]
    pub unavailable: Vec<UnavailableModelRow>,
}

/// A model the installed program is too old for, and the version it needs.
#[derive(Debug, Deserialize, Serialize)]
pub struct UnavailableModelRow {
    pub id: String,
    pub label: String,
    pub requires_cli: String,
}

/// What a new agent can be started on. `models`/`efforts` are the default
/// harness's catalog, repeated at the top level for clients that predate
/// `providers`.
#[derive(Debug, Deserialize, Serialize)]
pub struct ModelsListResult {
    pub models: Vec<ModelRow>,
    pub efforts: Vec<String>,
    pub default_provider: String,
    /// Which models this device has declared for which roles, in the user's
    /// preference order — beside the catalog because every surface offering a
    /// model already reads this one.
    #[serde(default)]
    pub role_models: Vec<RoleModelView>,
    pub agent_modes: AgentModesView,
    pub providers: Vec<ProviderCatalog>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dynamic_harnesses: Option<Vec<crate::harness::dynamic_catalog::DynamicOffer>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dynamic_harnesses_with_completeness:
        Option<Vec<crate::harness::dynamic_catalog::DynamicOffer>>,
}

// ----------------------------------------------------------------- codes ---

/// The refusals this family can name, over the ones
/// [`ApiError::classify`](crate::api::ApiError::classify) already reads out of
/// the sentence. Board verbs refuse in prose written long before there were
/// codes, so the phrases are matched here rather than the sentences rewritten:
/// a message is the wire's, and changing one to win a code would be a change
/// to what every existing client shows its user.
const CONFLICTS: [&str; 18] = [
    "a project must have at least one source",
    "an environment must have at least one source",
    " belongs to environment ",
    "environment has a pending creation",
    "already included in this project",
    "source overlaps",
    "source remote is already registered",
    "is already a git repository",
    "is not a git repository",
    "already became",
    "has already been answered",
    "the router has not asked anything",
    "Wait for workspace provisioning",
    "Finish its workspaces before deleting tasks",
    "Stop running agents before deleting",
    "while its workers are working in them",
    "Cannot delete a workspace containing",
    "Cannot delete a workspace whose source checkout",
];

/// A refusal the client can fix by asking differently: a value that is not
/// one of the ones on offer, or a request that names nothing to do. The three
/// harness names read alike because the two aliases and the harness itself
/// are one setting.
const INVALID: [&str; 15] = [
    "each source must specify exactly one of path or remote",
    "duplicate source remote",
    "invalid project name",
    "project.delete requires confirm: true",
    "nothing to set",
    "text is empty",
    "no option was offered at position",
    "was offered with that question",
    "is not a destination",
    "unknown isolation ",
    "unknown agent_modes",
    "unknown claude_mode",
    "unknown codex_mode",
    "unknown default_harness",
    "unknown compaction provider",
];

/// A refusal a client cannot act on and a retry cannot fix: the volume, not
/// the request.
const UNAVAILABLE: [&str; 1] = ["isolation is unavailable"];

fn says(message: &str, phrases: &[&str]) -> bool {
    phrases.iter().any(|phrase| message.contains(phrase))
}

fn environment_deletion_conflict(message: &str) -> bool {
    message.starts_with("Delete its ")
        && (message.ends_with(" project first") || message.ends_with(" projects first"))
}

/// Name the refusal this family raised, where the sentence says what
/// [`ApiError::classify`](crate::api::ApiError::classify) cannot read from
/// its general rules. Anything unmatched keeps the code classify gave it.
pub(crate) fn refine(error: ApiError) -> ApiError {
    let message = error.message();
    if says(message, &UNAVAILABLE) {
        return ApiError::unavailable(message);
    }
    if says(message, &CONFLICTS) || environment_deletion_conflict(message) {
        return ApiError::conflict(message, None);
    }
    if says(message, &INVALID) {
        return ApiError::invalid_params(message);
    }
    error
}

// -------------------------------------------------------------- handlers ---

fn board_list(app: &mut AppState, _params: NoParams) -> Result<Answer<BoardListResult>, ApiError> {
    answer(Ok(app.board_list()))
}

fn archived_list(
    app: &mut AppState,
    _params: NoParams,
) -> Result<Answer<ArchivedListResult>, ApiError> {
    answer(Ok(app.archived_list()))
}

fn project_list(
    app: &mut AppState,
    _params: NoParams,
) -> Result<Answer<ProjectListResult>, ApiError> {
    answer(Ok(app.defer_project_list()))
}

fn project_create(
    app: &mut AppState,
    params: ProjectCreateParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_create(&params.wire())).map_err(refine)
}

fn project_init_git(
    app: &mut AppState,
    params: ProjectParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_init_git(&params.wire())).map_err(refine)
}

fn project_set_remote(
    app: &mut AppState,
    params: ProjectSetRemoteParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_set_remote(&params.wire())).map_err(refine)
}

fn project_delete_preview(
    app: &mut AppState,
    params: ProjectParams,
) -> Result<Answer<ProjectDeletePreview>, ApiError> {
    answer(app.project_delete_preview(&params.project_id)).map_err(refine)
}

fn project_delete(
    app: &mut AppState,
    params: ProjectDeleteParams,
) -> Result<Answer<ProjectDeleteResult>, ApiError> {
    answer(app.project_delete(&params.wire())).map_err(refine)
}

/// The open or the clone runs off the app mutex, so this answers the
/// placeholder and the drain publishes the project row itself.
fn project_add_source(
    app: &mut AppState,
    params: ProjectAddSourceParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_add_source(&params.wire())).map_err(refine)
}

fn project_remove_source(
    app: &mut AppState,
    params: ProjectRemoveSourceParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_remove_source(&params.wire())).map_err(refine)
}

/// The git runs off the app mutex, so this answers the placeholder and the
/// drain publishes the edited row.
fn project_update_source(
    app: &mut AppState,
    params: ProjectUpdateSourceParams,
) -> Result<Answer<ProjectSourceUpdated>, ApiError> {
    answer(app.project_update_source(&params.wire())).map_err(refine)
}

fn project_sync_source(
    app: &mut AppState,
    params: ProjectSyncSourceParams,
) -> Result<Answer<SourceSyncRequested>, ApiError> {
    answer(app.project_sync_source(&params.wire())).map_err(refine)
}

fn project_set_isolation(
    app: &mut AppState,
    params: ProjectSetIsolationParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_set_isolation(&params.wire())).map_err(refine)
}

fn project_set_task_stall_thresholds(
    app: &mut AppState,
    params: ProjectSetTaskStallThresholdsParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(Ok(app.project_set_task_stall_thresholds(params)?))
}

fn project_ensure_conversation(
    app: &mut AppState,
    params: ProjectEnsureConversationParams,
) -> Result<Answer<ProjectConversation>, ApiError> {
    answer(app.project_ensure_conversation(&params.wire())).map_err(refine)
}

fn capture_create(
    app: &mut AppState,
    params: CaptureCreateParams,
) -> Result<Answer<Capture>, ApiError> {
    answer(app.capture_create(&params.wire())).map_err(refine)
}

fn capture_get(app: &mut AppState, params: CaptureParams) -> Result<Answer<Capture>, ApiError> {
    answer(app.capture_get(&params.wire())).map_err(refine)
}

fn capture_answer(
    app: &mut AppState,
    params: CaptureAnswerParams,
) -> Result<Answer<Capture>, ApiError> {
    answer(app.capture_answer(&params.wire())).map_err(refine)
}

fn capture_reroute(
    app: &mut AppState,
    params: CaptureRerouteParams,
) -> Result<Answer<Capture>, ApiError> {
    answer(app.capture_reroute(&params.wire())).map_err(refine)
}

fn capture_cancel(
    app: &mut AppState,
    params: CaptureParams,
) -> Result<Answer<CaptureCancelled>, ApiError> {
    answer(app.capture_cancel(&params.wire())).map_err(refine)
}

fn settings_get(app: &mut AppState, _params: NoParams) -> Result<Answer<SettingsResult>, ApiError> {
    answer(Ok(app.settings_get()))
}

fn settings_set(
    app: &mut AppState,
    params: SettingsSetParams,
) -> Result<Answer<SettingsResult>, ApiError> {
    answer(app.settings_set(&params.wire())).map_err(refine)
}

fn models_list(
    app: &mut AppState,
    params: ModelsListParams,
) -> Result<Answer<ModelsListResult>, ApiError> {
    let listed = app.models_list(params.include_dynamic);
    app.models_were_listed();
    answer(Ok(listed))
}

fn user_present(app: &mut AppState, _params: NoParams) -> Result<Answer<UserPresent>, ApiError> {
    answer(Ok(app.user_present()))
}

fn set_compaction(
    app: &mut AppState,
    params: SetCompactionParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    crate::compaction::CompactionThresholds::default()
        .patched(&params.compaction_thresholds)
        .map_err(ApiError::invalid_params)?;
    answer(app.set_project_compaction(&params.project_id, &params.compaction_thresholds)).map_err(
        |error| {
            if error.message() == "unknown compaction policy owner" {
                ApiError::not_found(error.message())
            } else {
                error
            }
        },
    )
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectDiscardUnusedParams {
    pub project_id: String,
    pub creation_operation_id: String,
}
#[derive(Debug, Deserialize, Serialize)]
pub struct EmptyResult {}
fn project_discard_unused(
    app: &mut AppState,
    params: ProjectDiscardUnusedParams,
) -> Result<Answer<EmptyResult>, ApiError> {
    let value = app
        .project_discard_unused(&params.wire())
        .map_err(discard_unused_error)?;
    answer(Ok(value))
}

pub(super) fn discard_unused_error(message: String) -> ApiError {
    if message == "discard needs a durable store" {
        return ApiError::unavailable(message);
    }
    if message == "creation attempt not found" {
        return ApiError::not_found(message);
    }
    if message.starts_with("creation is still") {
        return ApiError::busy(message);
    }
    if message.starts_with("project has ")
        || message == "project was not created by this attempt"
        || message.starts_with("environment has ")
        || message == "environment was not created by this attempt"
    {
        return ApiError::conflict(message, None);
    }
    ApiError::classify(message)
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectRenameParams {
    pub project_id: String,
    pub name: String,
}
fn project_rename(
    app: &mut AppState,
    params: ProjectRenameParams,
) -> Result<Answer<ProjectRow>, ApiError> {
    answer(app.project_rename(&params.wire())).map_err(refine)
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ProjectArchiveResult {
    pub project: ProjectRow,
}

fn project_archive(
    app: &mut AppState,
    params: ProjectParams,
) -> Result<Answer<ProjectArchiveResult>, ApiError> {
    answer(Ok(app.project_archive(&params.project_id)?))
}

fn project_restore(
    app: &mut AppState,
    params: ProjectParams,
) -> Result<Answer<ProjectArchiveResult>, ApiError> {
    answer(Ok(app.project_restore(&params.project_id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trips(method: &str) {
        crate::api::v1::testing::fixture_round_trips(methods(), method);
    }

    #[test]
    fn the_board_list_fixture_round_trips() {
        round_trips("board.list");
    }

    #[test]
    fn the_archived_list_fixture_round_trips() {
        round_trips("archived.list");
    }

    #[test]
    fn the_project_list_fixture_round_trips() {
        round_trips("project.list");
    }

    #[test]
    fn the_project_create_fixture_round_trips() {
        round_trips("project.create");
    }

    #[test]
    fn the_project_init_git_fixture_round_trips() {
        round_trips("project.init_git");
    }

    #[test]
    fn the_project_set_remote_fixture_round_trips() {
        round_trips("project.set_remote");
    }

    #[test]
    fn the_project_delete_fixture_round_trips() {
        round_trips("project.delete_preview");
        round_trips("project.delete");
    }

    #[test]
    fn the_project_add_source_fixture_round_trips() {
        round_trips("project.add_source");
    }

    #[test]
    fn the_project_remove_source_fixture_round_trips() {
        round_trips("project.remove_source");
    }

    #[test]
    fn the_project_update_source_fixture_round_trips() {
        round_trips("project.update_source");
    }

    #[test]
    fn the_project_set_isolation_fixture_round_trips() {
        round_trips("project.set_isolation");
    }

    #[test]
    fn the_project_ensure_conversation_fixture_round_trips() {
        round_trips("project.ensure_conversation");
    }

    #[test]
    fn the_capture_create_fixture_round_trips() {
        round_trips("capture.create");
    }

    #[test]
    fn the_capture_get_fixture_round_trips() {
        round_trips("capture.get");
    }

    #[test]
    fn the_capture_answer_fixture_round_trips() {
        round_trips("capture.answer");
    }

    #[test]
    fn the_capture_reroute_fixture_round_trips() {
        round_trips("capture.reroute");
    }

    #[test]
    fn the_capture_cancel_fixture_round_trips() {
        round_trips("capture.cancel");
    }

    #[test]
    fn the_settings_get_fixture_round_trips() {
        round_trips("settings.get");
    }

    #[test]
    fn the_settings_set_fixture_round_trips() {
        round_trips("settings.set");
    }

    #[test]
    fn the_models_list_fixture_round_trips() {
        round_trips("models.list");
    }

    /// Clearing a project's isolation is `null`, and it has to reach the
    /// implementation as `null` rather than as an absent key — which is what
    /// leaving `skip_serializing_if` off this one field buys.
    #[test]
    fn a_cleared_isolation_reaches_the_implementation_as_null() {
        let params: ProjectSetIsolationParams = serde_json::from_value(
            serde_json::json!({ "project_id": "proj-1", "isolation": null }),
        )
        .expect("a clear parses");
        assert_eq!(
            params.wire(),
            serde_json::json!({ "project_id": "proj-1", "isolation": null })
        );
        let named: ProjectSetIsolationParams = serde_json::from_value(
            serde_json::json!({ "project_id": "proj-1", "isolation": "cow" }),
        )
        .expect("a choice parses");
        assert_eq!(
            named.wire(),
            serde_json::json!({ "project_id": "proj-1", "isolation": "cow" })
        );
    }

    /// Naming no isolation at all is a missing param, not a clear.
    #[test]
    fn an_unnamed_isolation_is_a_missing_param() {
        let refused = super::super::parse_params::<ProjectSetIsolationParams>(
            &serde_json::json!({ "project_id": "proj-1" }),
        )
        .expect_err("naming nothing is refused");
        assert_eq!(refused.message(), "missing required param: isolation");
        assert_eq!(refused.code(), "invalid_params");
    }

    /// A settings patch carries what the client named and nothing else, so a
    /// set of one field cannot quietly rewrite the rest of the account.
    #[test]
    fn a_settings_patch_carries_only_what_it_named() {
        let params: SettingsSetParams =
            super::super::parse_params(&serde_json::json!({ "isolation": "worktree" }))
                .expect("a patch of one field");
        assert_eq!(
            params.wire(),
            serde_json::json!({ "isolation": "worktree" })
        );
    }

    /// A `null` a client named is not the same as a field it left out: the
    /// account refuses the first and ignores the second, and the params type
    /// has to carry the difference that far.
    #[test]
    fn a_settings_patch_keeps_a_null_the_client_named() {
        let params: SettingsSetParams = serde_json::from_value(
            serde_json::json!({ "agent_modes": null, "isolation": "worktree" }),
        )
        .expect("a named null parses");
        assert_eq!(
            params.wire(),
            serde_json::json!({ "agent_modes": null, "isolation": "worktree" })
        );
    }

    #[test]
    fn environment_deletion_gate_refusal_requires_complete_phrase() {
        for (message, code) in [
            ("Delete its 1 project first", "conflict"),
            ("Delete its 2 projects first", "conflict"),
            ("Delete its backup first", "internal"),
            ("Delete its 2 projects later", "internal"),
            ("Delete its 2 projects first, then restart", "internal"),
            ("Cannot continue: Delete its 2 projects first", "internal"),
        ] {
            let named = refine(ApiError::classify(message.to_owned()));
            assert_eq!(named.code(), code, "{message}");
            assert_eq!(named.message(), message);
        }
    }

    #[test]
    fn a_refusal_this_family_can_name_gets_its_code() {
        let cases = [
            ("project is already a git repository", "conflict"),
            (
                "project is not a git repository; initialize Git first",
                "conflict",
            ),
            (
                "capture.cancel: this capture already became task; cancel that instead",
                "conflict",
            ),
            (
                "the router has not asked anything about this capture",
                "conflict",
            ),
            ("invalid project name: \"a/b\"", "invalid_params"),
            ("settings.set: nothing to set", "invalid_params"),
            (
                "capture.create: text is empty — there is nothing to keep",
                "invalid_params",
            ),
            (
                "unknown isolation \"btrfs\" (expected \"worktree\" or \"cow\")",
                "invalid_params",
            ),
            (
                "unknown default_harness \"gpt\" (expected \"claude_adk\", \"claude\")",
                "invalid_params",
            ),
            (
                "copy-on-write isolation is unavailable: no reflink here; locked to worktrees",
                "unavailable",
            ),
            ("unknown project: proj-9", "not_found"),
            ("unknown capture_id: capture-9", "not_found"),
            ("the store is gone", "internal"),
        ];
        for (message, code) in cases {
            let named = refine(ApiError::classify(message.to_string()));
            assert_eq!(named.code(), code, "{message}");
            assert_eq!(named.message(), message, "a code never rewrites the wire");
        }
    }
}
