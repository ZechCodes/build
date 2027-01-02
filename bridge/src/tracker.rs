//! The per-project task tracker's records (spec: Tasks).
//!
//! A task, a comment on one, and an event about one. Small, bounded values
//! that are read and written whole — which is why the store keeps each one's
//! serde shape in a `record` column rather than normalizing it into a table.
//!
//! NOT the plan flow. Build's `tasks` table and its `task.*` / `plan.*` verbs
//! are the retired plan-and-stages document flow, which shares the English word
//! and nothing else. Everything here is namespaced `tracker_*` in the store and
//! `tasks.*` on the wire so the two can never be reached for each other.

mod given_to_user;
pub mod placement;
pub(crate) mod summary;
pub use placement::{record_parent_move, ParentChange, Placement};

use crate::alert::{AttentionLevel, LevelSetBy, RecordedLevel};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A tracker task's id. Free of the plan flow, whose ids are `plan-`.
pub const TASK_ID_PREFIX: &str = "task-";
/// A comment's.
pub const COMMENT_ID_PREFIX: &str = "tc-";
/// An event's.
pub const EVENT_ID_PREFIX: &str = "te-";

/// The longest title a task may carry. A title is a line; a paragraph belongs
/// in the body.
pub const MAX_TITLE_BYTES: usize = 200;
/// The longest body or comment. The bound a thread message already carries, so
/// a task delivered into a conversation cannot be longer than the message
/// that carries it.
pub const MAX_BODY_BYTES: usize = 32_000;
/// How many labels one task holds, and how long each may be.
pub const MAX_LABELS: usize = 20;
pub const MAX_LABEL_BYTES: usize = 40;
/// How many entries one of a task's four link lists holds.
pub const MAX_LINKS_PER_KIND: usize = 20;

/// How many agents may watch one task.
///
/// A bound rather than a belief that fifty is the right number: every change to
/// a tracked task delivers one message per tracker, so an unbounded list is an
/// unbounded write and an unbounded number of agents woken by one edit.
pub const MAX_TRACKERS: usize = 50;

/// The `by` an `untracked` event carries when the task finishing took the
/// tracker off (#444), rather than the agent asking.
pub const FINISHED_UNTRACK: &str = "finished";

/// The `by` a `placed` event carries when the one-time triage moved the task
/// into Later (#1217 S8), rather than anybody placing it.
pub const TRIAGE_PLACEMENT: &str = "triage";

/// A fresh id: the ULID rule every other Build id uses, under this record's
/// own prefix, and **monotonic within this process**.
///
/// The plain rule is only time-ordered to the millisecond, and that is not
/// enough here. A timeline is ordered by `(when, id)`, and one write routinely
/// produces several events sharing one timestamp — an update that relabels and
/// moves stamps both with the same `now`. With 80 random bits as the tie-break,
/// those two would come back in a different order on different reads of the
/// same database, and a reader told not to re-sort would draw the move before
/// the relabel.
///
/// So a mint that lands in a millisecond already used keeps that millisecond
/// and increments the random half instead, which is the standard monotonic
/// ULID rule: ids minted later in this process always sort later, and the
/// tie-break is real.
fn mint_id(prefix: &str) -> String {
    use std::sync::Mutex;
    static LAST: Mutex<(u128, u128)> = Mutex::new((0, 0));
    let now = crate::agent::now_ms();
    let fresh = uuid::Uuid::new_v4().as_u128() & ((1u128 << 80) - 1);
    let mut last = LAST.lock().unwrap_or_else(|held| held.into_inner());
    let (at, randomness) = match *last {
        // Same millisecond, or a clock that stepped back: keep the reading the
        // last id used and take the next value after it, so the order a caller
        // minted in is the order the ids sort in either way.
        (stamped, previous) if now <= stamped => (stamped, previous.saturating_add(1)),
        _ => (now, fresh),
    };
    *last = (at, randomness);
    drop(last);
    format!("{prefix}{}", crate::agent::ulid_body_of(at, randomness))
}

pub fn new_task_id() -> String {
    mint_id(TASK_ID_PREFIX)
}

pub fn new_comment_id() -> String {
    mint_id(COMMENT_ID_PREFIX)
}

pub fn new_event_id() -> String {
    mint_id(EVENT_ID_PREFIX)
}

/// Compatibility state. Only the Closed board status projects to Closed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    #[default]
    Open,
    Closed,
}

impl TaskState {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskState::Open => "open",
            TaskState::Closed => "closed",
        }
    }

    /// The state a wire word names, or `None` for a word that is neither.
    pub fn parse(word: &str) -> Option<TaskState> {
        match word {
            "open" => Some(TaskState::Open),
            "closed" => Some(TaskState::Closed),
            _ => None,
        }
    }
}

/// How much this task matters. `None` is a value and not an absence: a task
/// nobody has prioritized says so.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskPriority {
    #[default]
    None,
    Low,
    Medium,
    High,
    Urgent,
}

impl TaskPriority {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskPriority::None => "none",
            TaskPriority::Low => "low",
            TaskPriority::Medium => "medium",
            TaskPriority::High => "high",
            TaskPriority::Urgent => "urgent",
        }
    }

    pub fn parse(word: &str) -> Option<TaskPriority> {
        [
            TaskPriority::None,
            TaskPriority::Low,
            TaskPriority::Medium,
            TaskPriority::High,
            TaskPriority::Urgent,
        ]
        .into_iter()
        .find(|priority| priority.as_str() == word)
    }
}

/// Who did something: the human, or one agent by id.
///
/// A project agent is an `Agent` here like any other — its id already says what
/// it is (the `project-` prefix), so there is no second spelling for a reader to
/// have to reconcile. [`Assignee`] is the shape that has a third arm, because
/// "this project's agent" is a destination that may not exist yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Actor {
    User,
    Agent {
        agent_id: String,
    },
    /// Build itself, for what the bridge records without being asked: a
    /// workspace going quiet, its build output being dropped (#135).
    Build,
}

impl Actor {
    /// The agent that acted, when one did rather than the human.
    pub fn agent_id(&self) -> Option<&str> {
        match self {
            Actor::User | Actor::Build => None,
            Actor::Agent { agent_id } => Some(agent_id),
        }
    }
}

/// Who holds a task. Assignment is dispatch, so this is also where the work
/// runs — see the spec's "Assignment is dispatch".
///
/// `ProjectAgent` is a destination rather than an identity: a project may not
/// have a conversation, let alone an agent on it, when the task is handed to
/// it. The two creating kinds (`new_workspace`, `new_agent`) are not here at
/// all — they are how `tasks.assign` is ASKED, and they resolve to `Agent`
/// before anything is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Assignee {
    User,
    ProjectAgent,
    Agent { agent_id: String },
}

impl Assignee {
    pub fn agent_id(&self) -> Option<&str> {
        match self {
            Assignee::Agent { agent_id } => Some(agent_id),
            _ => None,
        }
    }
}

/// What a task is about, in the repository and in Build.
///
/// Every list is ordered by when its entry was added, deduped, and capped at
/// [`MAX_LINKS_PER_KIND`]. `conversation_ids` holds conversation OWNER ids
/// (`run-…`), which is what `thread.page` and the agent verbs are addressed by, so
/// a task page can open the conversation working it without a second lookup.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskLinks {
    #[serde(default)]
    pub workspace_ids: Vec<String>,
    #[serde(default)]
    pub branches: Vec<String>,
    #[serde(default)]
    pub commits: Vec<String>,
    #[serde(default)]
    pub conversation_ids: Vec<String>,
    #[serde(default)]
    pub parent_task_id: Option<String>,
}

impl TaskLinks {
    /// Add one entry to one list, answering whether it was not already there.
    /// Full is not an error: a link list is a convenience, and refusing the
    /// twenty-first would refuse the whole call that carried it.
    pub fn add(list: &mut Vec<String>, value: &str) -> bool {
        if list.iter().any(|existing| existing == value) || list.len() >= MAX_LINKS_PER_KIND {
            return false;
        }
        list.push(value.to_string());
        true
    }

    pub fn links_workspace(&self, workspace_id: &str) -> bool {
        self.workspace_ids.iter().any(|id| id == workspace_id)
    }

    pub fn links_conversation(&self, entity_id: &str) -> bool {
        self.conversation_ids.iter().any(|id| id == entity_id)
    }

    pub fn links_commit(&self, sha: &str) -> bool {
        self.commits.iter().any(|commit| commit == sha)
    }
}

/// The last known identity of an agent mentioned by a task. Optional facts
/// are absent on old records when the agent cannot be found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskAgentIdentity {
    pub agent_id: String,
    pub name: Option<String>,
    /// A project agent's durable purpose, independent of its optional name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_role: Option<crate::project_roster::ProjectRole>,
    pub ordinal: Option<u32>,
    pub workspace_id: Option<String>,
    pub workspace_name: Option<String>,
    pub provider: Option<String>,
    /// Whether the workspace and conversation can currently be opened.
    pub available: bool,
}

/// The SQLite version a mutable task snapshot was read at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TaskRowVersion(pub(crate) i64);

/// One tracker task.
///
/// `project_path` and not a `proj-N` id, for the reason [`PersistedPlan`] and
/// [`PersistedRun`] carry a path too: an id is minted per boot from the config
/// that restored it, and the same repository can come back wearing another one.
/// The wire only ever carries `project_id`; the boundary resolves it both ways.
///
/// [`PersistedPlan`]: crate::store::PersistedPlan
/// [`PersistedRun`]: crate::store::PersistedRun
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Task {
    #[serde(skip)]
    pub(crate) row_version: Option<TaskRowVersion>,
    pub id: String,
    pub project_path: String,
    /// Per-project, sequential from 1, minted inside the insert's own
    /// transaction. Never reused: nothing deletes a task.
    pub number: u64,
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub state: TaskState,
    /// The kanban column, as a slug — see [`COLUMNS`]. A string and not an
    /// enum, so a per-project column set later is a record change rather than a
    /// migration.
    pub status: String,
    /// When Build observed an idle task. A task without a marker omits it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stalled: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub priority: TaskPriority,
    #[serde(default)]
    pub assignee: Option<Assignee>,
    #[serde(default)]
    pub links: TaskLinks,
    /// The agents watching this task (spec: Tasks → Tracking).
    ///
    /// Ordered by when each started, deduped, capped at [`MAX_TRACKERS`].
    /// `default` because every task filed before tracking existed has none,
    /// and an empty list is the right answer for them.
    #[serde(default)]
    pub trackers: Vec<String>,
    /// Agent identities observed while this task was written. A workspace
    /// can be finished and its conversation removed; the task still needs to
    /// name the people in its timeline after that happens.
    #[serde(default)]
    pub identities: std::collections::BTreeMap<String, TaskAgentIdentity>,
    /// The files filed WITH the task (spec: Tasks → Attachments).
    ///
    /// The same record a message carries, because they are the same thing seen
    /// twice: a screenshot handed to an agent in a conversation and one handed
    /// to it on a task are one kind of object, and two shapes for it would be
    /// two readers, two renders and two ways to get the mime wrong.
    ///
    /// `default` because every task filed before attachments existed has none,
    /// and an empty list is the right answer for them.
    #[serde(default)]
    pub attachments: Vec<crate::thread::MessageAttachment>,
    /// Whether the USER is watching this task (spec: Tasks → Watching).
    ///
    /// Beside `trackers` rather than in it. An agent tracker gets every change
    /// delivered into its conversation and its turn started; the user's watch
    /// puts a row in the inbox. Two delivery mechanisms in one list would be a
    /// list every reader has to branch on, and `trackers` is already on the
    /// wire as agent ids that clients match by string.
    ///
    /// `default` false: a task nobody has watched is one the inbox says
    /// nothing about, which is the point — an agent filing a task for
    /// another agent must not put a row in front of the user.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub watched: bool,
    /// How much of this task reaches the user, read with [`Task::level`].
    #[serde(flatten)]
    pub recorded_level: RecordedLevel,
    /// The user's request for no alerts from this task. The watch and the
    /// unread records stand as they were.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze: Option<crate::snooze::Snooze>,
    /// The user's Inbox placement, independent of the notification level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inbox_pinned_at: Option<String>,
    /// Non-essential: backlog kept for later rather than work the task (or
    /// its parent) needs before it is done (#1217). A Later task with no
    /// parent sits in the project's Later list, off the board.
    ///
    /// `default` false: every task filed before Later existed is required,
    /// and a required task writes no key, so old readers see the record they
    /// always did.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub later: bool,
    /// The timeline entry before this watch's unread news starts. Kept apart
    /// from the read cursor: starting a watch does not claim history was read.
    /// Tasks watched from creation have no lower bound. Older records recover
    /// their latest watch event from the persisted timeline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_started_after: Option<String>,
    /// The last event the user has read on this task, as an event id.
    ///
    /// Ids are time-ordered, so "after the mark" is a string comparison and
    /// needs no timestamps. `None` is a task the user has never opened, and
    /// then everything since they started watching is unread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_through: Option<String>,
    /// The last event the user cleared this task's inbox row through.
    ///
    /// Done means "clear it until something else happens", which is what a
    /// conversation row's Done already means. Anything after this mark brings
    /// the row back, so the field is a point in the timeline rather than a
    /// flag somebody has to remember to unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismissed_through: Option<String>,
    /// The last transient mention from a previous active period. Ordinary
    /// unread history uses the independent read cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_attention_after: Option<String>,
    /// Activity checkpoint for silent title/body/priority edits. Read marks
    /// never update it. A read folds later meaningful timeline entries over
    /// this saved interval, preserving edit-sustained streaks after restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity_session: Option<crate::session_summary::SessionSummary>,
    pub created_by: Actor,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub closed_at: Option<String>,
    /// When this task last moved into Done, while it is there. Cleared when
    /// it leaves, so a reader never has to ask the status whether it counts.
    /// Tasks written before the field existed get it from their timeline the
    /// next time they are listed ([`done_at_from_timeline`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_at: Option<String>,
}

/// When a task in Done got there: its latest move into Done, or when it was
/// filed if it was filed there. `None` for a task somewhere else.
pub fn done_at_from_timeline(task: &Task, timeline: &[TimelineEntry]) -> Option<String> {
    if task.status != DONE_STATUS {
        return None;
    }
    let moved = timeline.iter().rev().find_map(|entry| match entry {
        TimelineEntry::Event(event)
            if event.kind == TaskEventKind::Moved
                && event.payload.get("to").and_then(Value::as_str) == Some(DONE_STATUS) =>
        {
            Some(event.at.clone())
        }
        _ => None,
    });
    Some(moved.unwrap_or_else(|| task.created_at.clone()))
}

impl Task {
    /// Start watching, answering whether this changed anything.
    ///
    /// A set: an agent already watching is not added twice, and saying so again
    /// is not a second fact for a timeline to carry. Past [`MAX_TRACKERS`] the
    /// request is refused rather than dropped — a tracker that was not added
    /// would believe it is being told about a task it will never hear from
    /// again, which is worse than being told no.
    pub fn track(&mut self, agent_id: &str) -> Result<bool, String> {
        if self.trackers.iter().any(|tracking| tracking == agent_id) {
            return Ok(false);
        }
        if self.trackers.len() >= MAX_TRACKERS {
            return Err(format!(
                "task #{} already has the most trackers it can carry ({MAX_TRACKERS})",
                self.number
            ));
        }
        self.trackers.push(agent_id.to_string());
        Ok(true)
    }

    /// Stop watching, answering whether this changed anything.
    pub fn untrack(&mut self, agent_id: &str) -> bool {
        let before = self.trackers.len();
        self.trackers.retain(|tracking| tracking != agent_id);
        self.trackers.len() != before
    }

    /// Tracking ends with the work (#444): a write that takes this task from
    /// live (`before`) to Done or closed takes every tracker off it, and
    /// answers one `untracked` event each, by Build and `by: "finished"`, for
    /// the write to carry. The notice that write delivers still reaches them:
    /// it reads who to tell from these events as well as from what is left.
    ///
    /// A transition rather than a state, so an agent that tracks a finished
    /// task on purpose afterwards keeps following it.
    pub fn end_tracking_on_finish(&mut self, before: &Task, now: &str) -> Vec<TaskEvent> {
        if before.is_finished() || !self.is_finished() {
            return Vec::new();
        }
        self.end_tracking(now)
    }

    /// Take every tracker off, answering the `untracked` events that say so.
    ///
    /// Build is the actor: nobody asked for it, and a timeline that said the
    /// user who moved the card had untracked an agent would be wrong.
    pub fn end_tracking(&mut self, now: &str) -> Vec<TaskEvent> {
        std::mem::take(&mut self.trackers)
            .into_iter()
            .map(|agent_id| {
                TaskEvent::new(
                    &self.id,
                    Actor::Build,
                    TaskEventKind::Untracked,
                    serde_json::json!({ "agent_id": agent_id, "by": FINISHED_UNTRACK }),
                    now,
                )
            })
            .collect()
    }

    /// Whether the one-time triage (#1217 S8, Sub-tasks Plan 3.8.3) moves this
    /// task into Later: open backlog (not in progress, in review or Done),
    /// parentless, still required, filed by an agent that is not the
    /// project's coordinator, and neither held by nor watched by the user. `is_coordinator` answers for the pins the store knows; the
    /// identity the task recorded at filing answers too, so either is enough
    /// to keep a coordinator's filing on the board.
    pub fn is_stray_agent_filing(&self, is_coordinator: impl Fn(&str) -> bool) -> bool {
        let Actor::Agent { agent_id } = &self.created_by else {
            return false;
        };
        !self.is_finished()
            && !self.is_being_worked()
            && !self.later
            && self.level() != AttentionLevel::Messages
            && self.links.parent_task_id.is_none()
            && self.assignee != Some(Assignee::User)
            && !self.recorded_as_coordinator(agent_id)
            && !is_coordinator(agent_id)
    }

    fn is_being_worked(&self) -> bool {
        [IN_PROGRESS_STATUS, IN_REVIEW_STATUS].contains(&self.status.as_str())
    }

    fn recorded_as_coordinator(&self, agent_id: &str) -> bool {
        self.identities
            .get(agent_id)
            .and_then(|identity| identity.project_role)
            == Some(crate::project_roster::ProjectRole::Coordinator)
    }

    /// Move this task into Later for the triage, answering the one `placed`
    /// event that says so: by Build, because nobody asked, and `by: "triage"`,
    /// so the timeline says why and Promote reads as undoing it.
    pub fn triage_into_later(&mut self, now: &str) -> TaskEvent {
        self.later = true;
        TaskEvent::new(
            &self.id,
            Actor::Build,
            TaskEventKind::Placed,
            serde_json::json!({ "later": true, "by": TRIAGE_PLACEMENT }),
            now,
        )
    }

    /// How much of this task reaches the user, and who chose that.
    pub fn level(&self) -> AttentionLevel {
        self.level_and_chooser().0
    }

    pub fn level_and_chooser(&self) -> (AttentionLevel, LevelSetBy) {
        self.recorded_level
            .read(self.watched, AttentionLevel::watches_task)
    }

    /// Choose the level. Answers whether anything changed, so a caller can skip
    /// writing an event for a level that already stood.
    pub fn set_level(&mut self, level: AttentionLevel, set_by: LevelSetBy) -> bool {
        if self.level_and_chooser() == (level, set_by) {
            return false;
        }
        self.recorded_level = RecordedLevel::new(level, set_by);
        if self.watched != level.watches_task() {
            self.watched = level.watches_task();
            self.watch_started_after = None;
        }
        true
    }

    /// Start or stop the user watching, as an app without levels asks for it.
    pub fn set_watched(&mut self, watching: bool) -> bool {
        self.set_level(AttentionLevel::from_watch(watching), LevelSetBy::User)
    }

    pub fn is_tracked_by(&self, agent_id: &str) -> bool {
        self.trackers.iter().any(|tracking| tracking == agent_id)
    }

    /// Everyone to tell about a change, which is every tracker except whoever
    /// made it.
    ///
    /// The exclusion is the rule the whole feature rests on: an agent woken to
    /// be told what it just did would answer its own message, and two agents
    /// each tracking the other's task would do it forever.
    pub fn trackers_to_notify(&self, actor: &Actor) -> Vec<String> {
        let acted = actor.agent_id();
        self.trackers
            .iter()
            .filter(|tracking| Some(tracking.as_str()) != acted)
            .cloned()
            .collect()
    }

    /// A newly filed task, before the store mints its number.
    pub fn drafted(project_path: &str, title: &str, created_by: Actor, now: &str) -> Task {
        Task {
            row_version: None,
            id: new_task_id(),
            project_path: project_path.to_string(),
            number: 0,
            title: title.to_string(),
            body: String::new(),
            state: TaskState::Open,
            status: DEFAULT_STATUS.to_string(),
            stalled: None,
            labels: Vec::new(),
            priority: TaskPriority::None,
            assignee: None,
            links: TaskLinks::default(),
            trackers: Vec::new(),
            identities: std::collections::BTreeMap::new(),
            attachments: Vec::new(),
            watched: false,
            recorded_level: RecordedLevel::default(),
            inbox_pinned_at: None,
            snooze: None,
            later: false,
            watch_started_after: None,
            read_through: None,
            dismissed_through: None,
            ask_attention_after: None,
            activity_session: None,
            created_by,
            created_at: now.to_string(),
            updated_at: now.to_string(),
            closed_at: None,
            done_at: None,
        }
    }

    pub fn is_open(&self) -> bool {
        !matches!(self.terminal_status(), Some(CLOSED_STATUS))
    }

    pub fn set_status(&mut self, status: &str, now: &str) {
        self.status = status.into();
        self.state = if status == CLOSED_STATUS {
            TaskState::Closed
        } else {
            TaskState::Open
        };
        self.closed_at = (status == CLOSED_STATUS).then(|| now.into());
        self.done_at = (status == DONE_STATUS).then(|| now.into());
    }

    /// Done or closed: a task no total counts (#183), whatever its unread.
    /// The SPA's `isFinished` (`core/trackerAgentTasks.js`) says the same.
    pub fn is_finished(&self) -> bool {
        self.terminal_status().is_some()
    }

    pub fn terminal_status(&self) -> Option<&'static str> {
        terminal_status(&self.status, self.state == TaskState::Closed)
    }

    pub(crate) fn require_commentable(&self) -> Result<(), String> {
        let status = match self.terminal_status() {
            Some(DONE_STATUS) => "Done",
            Some(_) => "Closed",
            None => return Ok(()),
        };
        Err(format!(
            "Task #{} is {status}. Change its status to an active status before commenting.",
            self.number
        ))
    }
}

/// One member of a recorded comment audience. A late reader joins at
/// first read. A departed agent keeps the name from their audience entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentReader {
    pub agent_id: String,
    pub name: String,
    pub read_at: Option<String>,
}

impl CommentReader {
    pub(crate) fn display_name<'a>(
        id: &'a str,
        name: Option<&'a str>,
        workspace: Option<&'a str>,
        project_role: Option<crate::project_roster::ProjectRole>,
    ) -> &'a str {
        use crate::project_roster::ProjectRole;
        name.or(workspace).unwrap_or_else(|| match project_role {
            Some(ProjectRole::Coordinator) => "Project Builder",
            Some(ProjectRole::Worker) => "Project worker",
            None if crate::agent::is_project_agent(id) => "Project agent",
            None => id,
        })
    }
}

/// One comment on one task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskComment {
    /// Structured bridge review reminder; ordinary Build comments carry none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_notice: Option<ReviewNoticeKind>,
    pub id: String,
    pub task_id: String,
    pub author: Actor,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<Box<ReviewCommentAnchor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_quote: Option<Box<TaskReplyQuote>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opinion: Option<Box<ReviewOpinion>>,
    /// Whether this comment carried an ask when it was written, for clients
    /// that know mentions and not alerts.
    #[serde(default, skip_serializing_if = "is_false")]
    pub mentions_user: bool,
    /// Pending attention for an agent's explicit ask, independent of the read cursor.
    #[serde(default, skip_serializing_if = "is_false")]
    pub ask_pending: bool,
    /// The alert storing this comment raises. The alerts table keeps it, so
    /// neither the record nor the wire carries it.
    #[serde(skip)]
    pub raises: Option<Box<crate::alert::AlertDraft>>,
    /// Typed references, fenced twice: shape by `validate_thread_links`, then
    /// ownership by the task. See the spec's "Typed references".
    #[serde(default)]
    pub refs: Vec<crate::thread::ThreadLink>,
    /// The files said WITH the comment. `default` for the same reason the
    /// task's are: every comment written before attachments existed has none.
    #[serde(default)]
    pub attachments: Vec<crate::thread::MessageAttachment>,
    pub created_at: String,
    /// How full the authoring AGENT's context was when it wrote this (#68),
    /// snapshotted at write time. Absent on the user's comments, on an agent's
    /// written before it had a reading, and on every comment before #68.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_context: Option<crate::thread::ContextReading>,
}

/// The quoted comment's preview as it appeared when the reply was written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskReplyQuote {
    pub author: String,
    pub excerpt: String,
}

impl TaskComment {
    /// Whether an agent asked for more than its words to be posted.
    pub fn raises_an_alert(&self) -> bool {
        self.mentions_user || self.raises.is_some()
    }
}

/// Review service comments that deliberately ask the user for attention.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewNoticeKind {
    RevisionReady,
    VerdictUndelivered,
    RevisionUndelivered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewCommentAnchor {
    pub snapshot_id: String,
    pub directory_id: String,
    pub path: String,
    pub side: ReviewCommentSide,
    pub line: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

/// A comment request's strict shape. Stored comments use the corresponding
/// permissive type above so an older bridge can still decode future fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewCommentAnchorInput {
    pub snapshot_id: String,
    pub directory_id: String,
    pub path: String,
    pub side: ReviewCommentSide,
    pub line: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

impl From<ReviewCommentAnchorInput> for ReviewCommentAnchor {
    fn from(input: ReviewCommentAnchorInput) -> Self {
        Self {
            snapshot_id: input.snapshot_id,
            directory_id: input.directory_id,
            path: input.path,
            side: input.side,
            line: input.line,
            commit: input.commit,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewCommentSide {
    Old,
    New,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewOpinion {
    pub snapshot_id: String,
    pub verdict: ReviewVerdict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewOpinionInput {
    pub snapshot_id: String,
    pub verdict: ReviewVerdict,
}

impl From<ReviewOpinionInput> for ReviewOpinion {
    fn from(input: ReviewOpinionInput) -> Self {
        Self {
            snapshot_id: input.snapshot_id,
            verdict: input.verdict,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Approve,
    RequestChanges,
    Reject,
}

fn is_false(value: &bool) -> bool {
    !value
}

/// What happened to a task. Comments and events interleave into the one
/// timeline `tasks.get` answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskEventKind {
    Created,
    Assigned,
    Unassigned,
    Moved,
    Labelled,
    Linked,
    Unlinked,
    Blocked,
    Unblocked,
    Closed,
    Reopened,
    Dispatched,
    DispatchDeferred,
    DispatchFailed,
    /// An agent started watching this task — by asking, or by being assigned
    /// it. The payload says which.
    Tracked,
    Untracked,
    /// The USER started or stopped watching. Separate from `tracked`, which is
    /// an agent: one puts a row in the inbox, the other wakes an agent, and a
    /// timeline that called both the same would be hiding which happened.
    Watched,
    Unwatched,
    /// Done took the local branch the task's work was on. The payload names
    /// the branch and the workspace that was finished.
    BranchDeleted,
    /// A reclaim left the local branch its workspace carried, because it
    /// could not safely go (#167). The payload names the branch and the
    /// workspace, and says why in `reason`.
    BranchKept,
    /// A linked workspace went a day without activity and the project agent
    /// was told (#135). Written by Build, once per quiet stretch.
    WorkspaceIdle,
    /// Build dropped a quiet linked workspace's build output (#135).
    WorkspacePruned,
    /// A linked workspace was reclaimed: removed through `workspace.reclaim`.
    WorkspaceReclaimed,
    /// Build observed a task with no agent activity for the configured period.
    Stalled,
    /// Activity or a board change ended a stalled period.
    StallCleared,
    /// A review was explicitly completed, with the actor and action taken in
    /// its payload. This is distinct from task closure.
    ReviewCompleted,
    /// The task was put somewhere else: under a parent, back to the top, or
    /// in or out of Later (#1217). The payload carries only what changed:
    /// `parent_task_id` (an id, or null for top-level) with
    /// `from_parent_task_id` when it left a parent, and `later`.
    Placed,
    /// On the parent: a task was put under it (#1217). Payload
    /// `{task_id, number, later}`. Written in the child's transaction; not
    /// unread and no tracker notice, so a watched parent does not light up
    /// for each child.
    SubtaskAdded,
    /// On the parent: a child reached Done or was closed (#1217). Payload
    /// `{task_id, number, outcome: "done"|"closed"}`. Quiet like
    /// `SubtaskAdded`.
    SubtaskFinished,
}

impl TaskEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskEventKind::Created => "created",
            TaskEventKind::Assigned => "assigned",
            TaskEventKind::Unassigned => "unassigned",
            TaskEventKind::Moved => "moved",
            TaskEventKind::Labelled => "labelled",
            TaskEventKind::Linked => "linked",
            TaskEventKind::Unlinked => "unlinked",
            TaskEventKind::Blocked => "blocked",
            TaskEventKind::Unblocked => "unblocked",
            TaskEventKind::Closed => "closed",
            TaskEventKind::Reopened => "reopened",
            TaskEventKind::Dispatched => "dispatched",
            TaskEventKind::DispatchDeferred => "dispatch_deferred",
            TaskEventKind::DispatchFailed => "dispatch_failed",
            TaskEventKind::Tracked => "tracked",
            TaskEventKind::Untracked => "untracked",
            TaskEventKind::Watched => "watched",
            TaskEventKind::Unwatched => "unwatched",
            TaskEventKind::BranchDeleted => "branch_deleted",
            TaskEventKind::BranchKept => "branch_kept",
            TaskEventKind::WorkspaceIdle => "workspace_idle",
            TaskEventKind::WorkspacePruned => "workspace_pruned",
            TaskEventKind::WorkspaceReclaimed => "workspace_reclaimed",
            TaskEventKind::Stalled => "stalled",
            TaskEventKind::StallCleared => "stall_cleared",
            TaskEventKind::ReviewCompleted => "review_completed",
            TaskEventKind::Placed => "placed",
            TaskEventKind::SubtaskAdded => "subtask_added",
            TaskEventKind::SubtaskFinished => "subtask_finished",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskEvent {
    pub id: String,
    pub task_id: String,
    pub at: String,
    pub actor: Actor,
    pub kind: TaskEventKind,
    /// A created task that asks the user to read or answer its body.
    #[serde(default, skip_serializing_if = "is_false")]
    pub mentions_user: bool,
    /// What this kind needs said. An empty object where the kind is the whole
    /// fact.
    #[serde(default)]
    pub payload: Value,
}

impl TaskEvent {
    pub fn new(
        task_id: &str,
        actor: Actor,
        kind: TaskEventKind,
        payload: Value,
        now: &str,
    ) -> TaskEvent {
        TaskEvent {
            id: new_event_id(),
            task_id: task_id.to_string(),
            at: now.to_string(),
            actor,
            kind,
            mentions_user: false,
            payload,
        }
    }
}

/// One entry of a task's timeline: something said, or something that
/// happened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TimelineEntry {
    Comment(TaskComment),
    Event(TaskEvent),
}

impl TimelineEntry {
    /// What a timeline is ordered by: when it happened, then the id — which is
    /// time-ordered itself, so two things stamped in the same second still have
    /// one order every reader agrees on.
    pub fn ordering_key(&self) -> (&str, &str) {
        match self {
            TimelineEntry::Comment(comment) => (&comment.created_at, &comment.id),
            TimelineEntry::Event(event) => (&event.at, &event.id),
        }
    }
}

/// One kanban column: the slug that is stored, and the name that is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Column {
    pub id: &'static str,
    pub name: &'static str,
}

/// Phase 1's fixed columns, in board order.
pub const COLUMNS: [Column; 6] = [
    Column {
        id: "backlog",
        name: "Backlog",
    },
    Column {
        id: "ready",
        name: "Ready",
    },
    Column {
        id: "in_progress",
        name: "In progress",
    },
    Column {
        id: "in_review",
        name: "In review",
    },
    Column {
        id: DONE_STATUS,
        name: "Done",
    },
    Column {
        id: CLOSED_STATUS,
        name: "Closed",
    },
];

/// Where a new task starts.
pub const DEFAULT_STATUS: &str = "backlog";
/// Where an agent's Complete moves the task it holds.
pub const IN_REVIEW_STATUS: &str = "in_review";
/// Successful completion.
pub const DONE_STATUS: &str = "done";
/// Discarded without completion.
pub const CLOSED_STATUS: &str = "closed";

pub(crate) fn terminal_status(status: &str, legacy_closed: bool) -> Option<&'static str> {
    match status {
        DONE_STATUS => Some(DONE_STATUS),
        CLOSED_STATUS => Some(CLOSED_STATUS),
        _ if legacy_closed => Some(CLOSED_STATUS),
        _ => None,
    }
}
/// Where a dispatch moves a task that has not started.
pub const IN_PROGRESS_STATUS: &str = "in_progress";

/// The columns a dispatch may move a task out of. Anywhere further along was
/// set deliberately, and a reassignment is not a reason to rewind it.
pub const DISPATCH_MOVES_FROM: [&str; 2] = [DEFAULT_STATUS, "ready"];

/// The columns in which a task is still the assignee's to finish.
///
/// In review is NOT one of them. In review means the agent has reported
/// Complete and the work is ready to be looked at; whether it is done is
/// somebody else's call, so a task sitting there is waiting on a reviewer
/// and not on the agent. Done and closed are finished with for the same
/// reason and more obviously.
pub const STILL_TO_FINISH: [&str; 3] = [DEFAULT_STATUS, "ready", IN_PROGRESS_STATUS];

/// The column a word names, by slug or by display name, case-insensitively.
/// `None` is a word that names no column this project has.
pub fn normalize_status(word: &str) -> Option<&'static str> {
    let word = word.trim();
    COLUMNS
        .iter()
        .find(|column| {
            column.id.eq_ignore_ascii_case(word) || column.name.eq_ignore_ascii_case(word)
        })
        .map(|column| column.id)
}

/// Every column's name, for a refusal that has to say what there was to choose
/// from.
pub fn column_names() -> String {
    COLUMNS
        .iter()
        .map(|column| column.id)
        .collect::<Vec<_>>()
        .join(", ")
}

/// Labels as they are stored: trimmed, empties dropped, deduped
/// case-insensitively keeping the first spelling, and refused past the caps.
pub fn normalize_labels(labels: &[String]) -> Result<Vec<String>, String> {
    let mut kept: Vec<String> = Vec::new();
    for label in labels {
        let label = label.trim();
        if label.is_empty() {
            continue;
        }
        if label.len() > MAX_LABEL_BYTES {
            return Err(format!("label exceeds {MAX_LABEL_BYTES} bytes: {label}"));
        }
        if kept.iter().any(|seen| seen.eq_ignore_ascii_case(label)) {
            continue;
        }
        kept.push(label.to_string());
    }
    if kept.len() > MAX_LABELS {
        return Err(format!("a task carries at most {MAX_LABELS} labels"));
    }
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_task_id_is_time_ordered_and_cannot_be_read_as_a_plan() {
        let first = new_task_id();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let second = new_task_id();
        assert!(first.starts_with(TASK_ID_PREFIX));
        assert!(!first.starts_with("plan-"), "{first}");
        assert!(first < second, "{first} then {second}");
        assert_ne!(new_comment_id()[..3].to_string(), new_event_id()[..3]);
    }

    /// The property a timeline's tie-break rests on: a burst minted inside one
    /// millisecond still sorts in the order it was minted. Without it, two
    /// events stamped with the same `now` come back in a different order on
    /// different reads of the same database.
    #[test]
    fn a_burst_of_ids_minted_in_one_millisecond_still_sorts_in_mint_order() {
        let burst: Vec<String> = (0..500).map(|_| new_event_id()).collect();
        let mut sorted = burst.clone();
        sorted.sort();
        assert_eq!(burst, sorted, "ids minted later must sort later");
        let unique: std::collections::BTreeSet<&String> = burst.iter().collect();
        assert_eq!(unique.len(), burst.len(), "and none of them repeats");
    }

    /// The rule holds across the three prefixes too: a comment and an event
    /// written in one breath interleave by the order they were minted in.
    #[test]
    fn comments_and_events_minted_together_interleave_in_mint_order() {
        let comment = new_comment_id();
        let event = new_event_id();
        assert!(
            comment[COMMENT_ID_PREFIX.len()..] < event[EVENT_ID_PREFIX.len()..],
            "{comment} then {event}"
        );
    }

    #[test]
    fn a_column_is_named_by_its_slug_or_by_what_it_says() {
        assert_eq!(normalize_status("in_progress"), Some("in_progress"));
        assert_eq!(normalize_status("In progress"), Some("in_progress"));
        assert_eq!(normalize_status("  IN PROGRESS "), Some("in_progress"));
        assert_eq!(normalize_status("Backlog"), Some("backlog"));
        assert_eq!(normalize_status("icebox"), None);
        assert_eq!(normalize_status(""), None);
    }

    #[test]
    fn labels_keep_the_first_spelling_and_refuse_past_their_caps() {
        let kept = normalize_labels(&[
            "  bug ".into(),
            "".into(),
            "Bug".into(),
            "ui".into(),
            "   ".into(),
        ])
        .expect("ordinary labels normalize");
        assert_eq!(kept, vec!["bug".to_string(), "ui".to_string()]);

        let too_long = vec!["x".repeat(MAX_LABEL_BYTES + 1)];
        assert!(normalize_labels(&too_long).is_err());

        let too_many: Vec<String> = (0..MAX_LABELS + 1).map(|n| format!("label-{n}")).collect();
        assert!(normalize_labels(&too_many).is_err());
    }

    #[test]
    fn a_link_list_takes_each_entry_once_and_stops_at_its_cap() {
        let mut list = Vec::new();
        assert!(TaskLinks::add(&mut list, "ws-1"));
        assert!(!TaskLinks::add(&mut list, "ws-1"), "added twice");
        for n in 0..MAX_LINKS_PER_KIND {
            TaskLinks::add(&mut list, &format!("ws-fill-{n}"));
        }
        assert_eq!(list.len(), MAX_LINKS_PER_KIND);
        assert!(!TaskLinks::add(&mut list, "ws-over"), "past the cap");
    }

    fn task() -> Task {
        Task::drafted("/repo", "one", Actor::User, "2026-09-20T15:00:00Z")
    }

    /// Tracking is a set, and saying a thing twice is not a second fact.
    #[test]
    fn tracking_twice_adds_one_tracker_and_reports_the_second_as_no_change() {
        let mut task = task();
        assert_eq!(task.track("agent-1"), Ok(true));
        assert_eq!(task.track("agent-1"), Ok(false), "already watching");
        assert_eq!(task.track("agent-2"), Ok(true));
        assert_eq!(task.trackers, vec!["agent-1".to_string(), "agent-2".into()]);
        assert!(task.is_tracked_by("agent-2"));
    }

    /// Untracking what was never tracked changes nothing and says so.
    #[test]
    fn untracking_someone_who_was_not_watching_is_no_change() {
        let mut task = task();
        task.track("agent-1").unwrap();
        assert!(!task.untrack("agent-nobody"));
        assert!(task.untrack("agent-1"));
        assert!(task.trackers.is_empty());
        assert!(!task.untrack("agent-1"), "and again is no change");
    }

    /// Past the cap the request is REFUSED rather than dropped: a tracker that
    /// was silently not added would believe it is being told about a task it
    /// will never hear from again.
    #[test]
    fn the_tracker_list_refuses_past_its_cap_rather_than_dropping_quietly() {
        let mut task = task();
        for n in 0..MAX_TRACKERS {
            task.track(&format!("agent-{n}")).expect("under the cap");
        }
        let refused = task.track("agent-over").expect_err("past the cap");
        assert!(refused.contains(&MAX_TRACKERS.to_string()), "{refused}");
        assert_eq!(task.trackers.len(), MAX_TRACKERS);
    }

    /// The rule the whole feature rests on: nobody is told what they just did.
    #[test]
    fn an_agents_own_change_is_never_delivered_back_to_it() {
        let mut task = task();
        task.track("agent-1").unwrap();
        task.track("agent-2").unwrap();

        let told = task.trackers_to_notify(&Actor::Agent {
            agent_id: "agent-1".into(),
        });
        assert_eq!(told, vec!["agent-2".to_string()], "not the actor");

        let by_user = task.trackers_to_notify(&Actor::User);
        assert_eq!(
            by_user,
            vec!["agent-1".to_string(), "agent-2".into()],
            "the human is no tracker, so every tracker hears a human's change"
        );
    }

    /// An actor and an assignee are two shapes on purpose: only a destination
    /// can be a project's agent, because the project may have no agent yet.
    #[test]
    fn an_assignee_may_be_the_projects_agent_and_an_actor_may_not() {
        let assigned = serde_json::to_value(Assignee::ProjectAgent).unwrap();
        assert_eq!(assigned, serde_json::json!({ "kind": "project_agent" }));
        let actor: Result<Actor, _> =
            serde_json::from_value(serde_json::json!({ "kind": "project_agent" }));
        assert!(actor.is_err(), "{actor:?}");
        assert_eq!(
            serde_json::to_value(Actor::Agent {
                agent_id: "agent-1".into()
            })
            .unwrap(),
            serde_json::json!({ "kind": "agent", "agent_id": "agent-1" })
        );
    }

    /// A timeline entry says which of the two it is on the wire, so a client
    /// reading one list never has to guess by looking for a field.
    #[test]
    fn a_timeline_entry_names_its_own_kind() {
        let event = TimelineEntry::Event(TaskEvent::new(
            "task-1",
            Actor::User,
            TaskEventKind::Created,
            Value::Null,
            "2026-09-19T10:00:00Z",
        ));
        let wire = serde_json::to_value(&event).unwrap();
        assert_eq!(wire["type"], "event");
        assert_eq!(wire["kind"], "created");
        assert_eq!(event.ordering_key().0, "2026-09-19T10:00:00Z");
    }
}
