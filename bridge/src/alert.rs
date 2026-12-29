//! Alerts and attention levels: the shapes agents, the bridge and the app share.
//!
//! An alert is an update to notice or an ask to answer, raised on an agent's
//! conversation or a task. A level says how much of an agent or task reaches
//! the user. The rules are in `planning/v2/Alerts and Levels Contract.md`; this
//! module holds the records and the checks that need no other state.

pub(crate) mod words;

use serde::{Deserialize, Serialize};

use crate::thread::{
    numbered_message_options, MessageOption, MessageOptionDraft, MAX_OPTION_MESSAGE_BYTES,
};
use crate::tracker::Actor;

/// How long an alert's own line may be. The message carries the detail.
pub const MAX_ALERT_TEXT_CHARS: usize = 200;

/// How much of one agent or task reaches the user. The rest goes to its owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionLevel {
    /// Messages and alerts.
    Messages,
    /// Alerts only.
    Alerts,
    /// Neither.
    Muted,
}

impl AttentionLevel {
    /// The level of an agent or task recorded before levels existed.
    pub fn from_watch(watched: bool) -> Self {
        if watched {
            Self::Messages
        } else {
            Self::Muted
        }
    }

    /// `watched` on an agent, for a client that only knows Watch.
    pub fn watches_agent(self) -> bool {
        self != Self::Muted
    }

    /// `watched` on a task, for a client that only knows Watch. Alerts alone do
    /// not put a task among those the user follows.
    pub fn watches_task(self) -> bool {
        self == Self::Messages
    }
}

/// A level as an agent or task records it: beside `watched`, which older bridges
/// read and write. When the two disagree an older bridge wrote last, so
/// `watched` stands and the level is the one it maps to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordedLevel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    level: Option<AttentionLevel>,
    #[serde(default, skip_serializing_if = "LevelSetBy::is_build")]
    level_set_by: LevelSetBy,
}

impl RecordedLevel {
    pub fn new(level: AttentionLevel, set_by: LevelSetBy) -> Self {
        Self {
            level: Some(level),
            level_set_by: set_by,
        }
    }

    /// The level and who chose it, given `watched` and what `watched` would be
    /// at a level.
    pub fn read(
        self,
        watched: bool,
        watches: impl Fn(AttentionLevel) -> bool,
    ) -> (AttentionLevel, LevelSetBy) {
        match self.level.filter(|level| watches(*level) == watched) {
            Some(level) => (level, self.level_set_by),
            None => (AttentionLevel::from_watch(watched), LevelSetBy::Build),
        }
    }
}

/// Who chose a level. It is stored beside the level, because muted by default
/// must not read as the user asking for silence.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LevelSetBy {
    User,
    /// The agent that created it asked for this level.
    Agent,
    /// A starting level, or one migrated from Watch.
    #[default]
    Build,
}

impl LevelSetBy {
    /// Who a level chosen by `actor` is recorded as set by.
    pub fn of(actor: &Actor) -> Self {
        match actor {
            Actor::User => Self::User,
            Actor::Agent { .. } => Self::Agent,
            Actor::Build => Self::Build,
        }
    }

    fn is_build(&self) -> bool {
        *self == Self::Build
    }
}

/// A thread or task as routing sees it: its level, and the one agent that gets
/// what the level keeps from the user. `None` is a project agent's own thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertVenue {
    pub level: AttentionLevel,
    #[serde(default)]
    pub level_set_by: LevelSetBy,
    pub owner: Option<String>,
}

impl AlertVenue {
    fn muted(&self) -> bool {
        self.level == AttentionLevel::Muted
    }
}

/// Everything that decides who a new alert is with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertRouting {
    /// The task commented on, or the thread posted in.
    pub raised_in: AlertVenue,
    /// The agents above the owner of `raised_in`: that agent's owner, then its
    /// owner, ending with the project agent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub above_owner: Vec<String>,
    pub raised_by: Actor,
    /// The raising agent's own thread. Absent when Build raised it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raiser_thread: Option<AlertVenue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertRoute {
    pub holder: AlertHolder,
    /// Whether the phone hears of it.
    pub push: bool,
    /// Whether it counts in the raiser's thread instead of on the task.
    pub in_raiser_thread: bool,
}

/// Who gets an alert next when the agent holding it passes it up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertSurfacing {
    /// The level of the passing agent's own thread.
    pub level: AttentionLevel,
    /// The agents above it that can be told, nearest first.
    pub above: Vec<String>,
    /// Who the alert came from and who passed it up before. It never goes back
    /// to any of them.
    pub passed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertHandover {
    pub holder: AlertHolder,
    /// Whether the phone hears of it.
    pub push: bool,
}

impl AlertSurfacing {
    /// As if it had been raised in the passing agent's own thread. With nobody
    /// left above a muted agent the user has it.
    pub fn next(&self) -> AlertHandover {
        let muted = self.level == AttentionLevel::Muted;
        let mut above = self.above.iter().filter(|id| !self.passed.contains(id));
        let holder = match above.next() {
            Some(agent_id) if muted => AlertHolder::Agent {
                agent_id: agent_id.clone(),
            },
            _ => AlertHolder::User,
        };
        AlertHandover {
            holder,
            push: !muted,
        }
    }
}

impl AlertRouting {
    /// One step, never more: the agent that gets an alert decides whether it
    /// goes further up ([`AlertSurfacing`]).
    pub fn route(&self) -> AlertRoute {
        let own_thread = self.own_thread();
        let venue = own_thread.unwrap_or(&self.raised_in);
        let holder = match &venue.owner {
            Some(agent_id) if venue.muted() => AlertHolder::Agent {
                agent_id: agent_id.clone(),
            },
            _ => AlertHolder::User,
        };
        AlertRoute {
            holder,
            push: !venue.muted(),
            in_raiser_thread: own_thread.is_some(),
        }
    }

    /// Whether the thread or task it counts in is muted.
    pub fn counted_in_muted(&self) -> bool {
        self.own_thread().unwrap_or(&self.raised_in).muted()
    }

    /// The raiser's own thread, when the alert counts there.
    fn own_thread(&self) -> Option<&AlertVenue> {
        self.raiser_thread
            .as_ref()
            .filter(|_| self.owner_is_no_higher())
    }

    /// The muted task's owner is the raiser, or an agent below it. Handing the
    /// alert over would send it back or down, away from the user.
    fn owner_is_no_higher(&self) -> bool {
        let Some(raiser) = self.raised_by.agent_id() else {
            return false;
        };
        let mut owner_and_above = self.raised_in.owner.iter().chain(&self.above_owner);
        self.raised_in.muted() && owner_and_above.any(|agent_id| agent_id == raiser)
    }
}

/// Who hears of a task comment. Levels decide only what reaches the user and what
/// is handed to the owner: the agents working on the task are told regardless.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentDelivery {
    pub task: AlertVenue,
    pub author: Actor,
    /// The agents told at any level: the task's holder, its trackers and anyone
    /// the comment addresses.
    pub audience: Vec<String>,
    /// Who the comment's alert is with. Absent on a plain comment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_holder: Option<AlertHolder>,
    /// Whether that alert was announced to the user. On a muted task it still
    /// is when it counts in the raiser's own thread and that is not muted.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub alert_announced: bool,
}

impl CommentDelivery {
    /// Each agent that gets a notice, once, and never the author.
    pub fn agents(&self) -> Vec<&str> {
        let mut told = Vec::new();
        let everyone = self.audience.iter().map(String::as_str);
        for agent_id in everyone.chain(self.handed_to()) {
            if Some(agent_id) != self.author.agent_id() && !told.contains(&agent_id) {
                told.push(agent_id);
            }
        }
        told
    }

    /// The agent that gets it because the level keeps it from the user.
    pub fn handed_to(&self) -> Option<&str> {
        match &self.alert_holder {
            Some(AlertHolder::Agent { agent_id }) => Some(agent_id),
            Some(AlertHolder::User) => None,
            None if self.task.level == AttentionLevel::Messages => None,
            // The user's comments and Build's are never handed on.
            None => self.author.agent_id().and(self.task.owner.as_deref()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertKind {
    /// Something important happened. It can be cleared, not answered.
    Update,
    /// The raiser needs an answer.
    Ask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertState {
    Open,
    Answered,
    /// Dismissed by its reader: the user, or the owner of a muted child.
    Cleared,
    /// Taken back by its raiser, or the user removed the agent it is about.
    Withdrawn,
}

/// Where an alert was raised. It lives there and nowhere else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AlertSource {
    Agent {
        entity_id: String,
        agent_id: String,
        /// Absent when Build raised it about the agent, with no message.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message_id: Option<String>,
    },
    Task {
        task_id: String,
        number: u64,
        /// Absent when Build raised it about the task, with no comment.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        comment_id: Option<String>,
    },
}

/// Every row this alert's bubble shows on. The bridge keeps it current, so a
/// client rolls bubbles up without loading the rows in between.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertPlace {
    pub project_id: String,
    /// The workspace the agent, or the agent holding the task, works in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    /// The agent whose thread it counts in: the one it was raised in, or the
    /// raiser's own when the muted task it commented on belongs to it or to an
    /// agent below it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// The task and then its parents, nearest first. Empty with `agent_id`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub task_ids: Vec<String>,
}

/// An open alert whose thread can no longer be opened, because something other
/// than the user removed the agent. The list is then the only place to read it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetachedAlert {
    /// The whole message that carried it. Absent when Build raised it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
}

/// Who the alert is with now. Exactly one reader at a time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AlertHolder {
    User,
    Agent { agent_id: String },
}

impl AlertHolder {
    /// The agent to tell that an alert it held ended or went back to the user.
    /// It may have raised an ask of its own about it, which is now moot.
    pub fn told_when_taken(&self, changed_by: &Actor) -> Option<&str> {
        match self {
            Self::Agent { agent_id } if changed_by.agent_id() != Some(agent_id.as_str()) => {
                Some(agent_id)
            }
            _ => None,
        }
    }
}

/// What a message delivers from the store's queues, settled as the message is
/// stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlertNoticeReceipt {
    Notice {
        seq: i64,
        /// The alert whose holding the message speaks of, checked once more
        /// then.
        holding: Option<String>,
    },
    /// Another agent's post, handed to its owner.
    Post { seq: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertSelection {
    Single,
    Multi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WithdrawReason {
    /// The agent that raised it took it back.
    ByRaiser,
    /// The user removed the agent whose thread it was raised in.
    AgentRemoved,
    /// What Build raised it about is over.
    ConditionEnded,
}

/// How an alert ended. The first resolution stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertResolution {
    pub by: Actor,
    pub at: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub option_ids: Vec<String>,
    /// What whoever ended it said: the custom answer, or why an agent cleared
    /// it or took it back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<WithdrawReason>,
}

/// One agent that held the alert and passed it up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertSurfacer {
    pub agent_id: String,
    /// Its name then. The alert outlives the agent.
    pub name: String,
    /// One line of context in its own words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub at: String,
}

/// The one line a passing agent adds, or nothing.
pub fn checked_surface_note(note: Option<&str>) -> Result<Option<String>, String> {
    let words = note.unwrap_or_default().split_whitespace();
    let line = words.collect::<Vec<_>>().join(" ");
    if line.chars().count() > MAX_ALERT_TEXT_CHARS {
        return Err(format!(
            "a note is at most {MAX_ALERT_TEXT_CHARS} characters"
        ));
    }
    Ok(nonempty(Some(&line)))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Alert {
    pub id: String,
    /// Device-wide and rising; a client keeps the copy with the higher one.
    pub revision: u64,
    pub kind: AlertKind,
    pub state: AlertState,
    pub source: AlertSource,
    pub place: AlertPlace,
    /// The agent's name or the task's title, for a list away from the source.
    pub title: String,
    pub raised_by: Actor,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<MessageOption>,
    /// Present exactly when there are options.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<AlertSelection>,
    pub holder: AlertHolder,
    /// The agents that passed it up, first to last. With the user as holder it
    /// is why they have an alert from a muted source.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub surfaced: Vec<AlertSurfacer>,
    pub created_at: String,
    /// Present exactly when `source` can no longer be opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached: Option<DetachedAlert>,
    /// Present exactly when the alert is no longer open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<AlertResolution>,
    /// The user's own attention setting for this open alert.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snooze: Option<crate::snooze::Snooze>,
}

impl Alert {
    /// Whether it is open and this agent's to deal with.
    pub fn is_held_by(&self, agent_id: &str) -> bool {
        self.state == AlertState::Open
            && matches!(&self.holder, AlertHolder::Agent { agent_id: holder } if holder == agent_id)
    }

    pub fn was_passed_up_by(&self, agent_id: &str) -> bool {
        self.surfaced.iter().any(|by| by.agent_id == agent_id)
    }

    /// Whether this agent raised it, passed it up, or has or last had it. The
    /// holder stays as it was when the alert ends.
    pub fn concerns(&self, agent_id: &str) -> bool {
        self.raised_by.agent_id() == Some(agent_id)
            || self.was_passed_up_by(agent_id)
            || matches!(&self.holder, AlertHolder::Agent { agent_id: holder } if holder == agent_id)
    }

    /// The answer as the raiser reads it: what each chosen option says, then
    /// the words beside them.
    pub fn answer_words(&self) -> String {
        let Some(resolution) = &self.resolution else {
            return String::new();
        };
        let chosen = self
            .options
            .iter()
            .filter(|option| resolution.option_ids.contains(&option.id))
            .map(MessageOption::reply_text);
        let parts: Vec<_> = chosen.chain(resolution.text.as_deref()).collect();
        parts.join("\n\n")
    }

    /// Whether removing `agent_id` ends this alert. Only the user's own removal
    /// does, and only for alerts in that agent's thread: the user decides when
    /// an alert goes, so another agent or a cleanup leaves it open.
    pub fn ends_with_removal(&self, agent_id: &str, removed_by: &Actor) -> bool {
        let in_its_thread = matches!(
            &self.source,
            AlertSource::Agent { agent_id: source, .. } if source == agent_id
        );
        self.state == AlertState::Open && in_its_thread && *removed_by == Actor::User
    }

    /// Check an answer against what this alert offers and trim its text.
    pub fn checked_answer(&self, answer: &AlertAnswer) -> Result<AlertAnswer, String> {
        if self.kind == AlertKind::Update {
            return Err("an update can be cleared, not answered".into());
        }
        let text = nonempty(answer.text.as_deref());
        if text
            .as_ref()
            .is_some_and(|text| text.len() > MAX_OPTION_MESSAGE_BYTES)
        {
            return Err(format!(
                "an answer is at most {MAX_OPTION_MESSAGE_BYTES} bytes"
            ));
        }
        self.check_option_ids(&answer.option_ids)?;
        let choices = answer.option_ids.len() + usize::from(text.is_some());
        match (choices, self.selection) {
            (0, _) => Err("an answer names an option or says something".into()),
            (1, _) | (_, Some(AlertSelection::Multi)) => Ok(AlertAnswer {
                option_ids: answer.option_ids.clone(),
                text,
            }),
            _ => Err("this ask takes one option or one custom answer".into()),
        }
    }

    fn check_option_ids(&self, option_ids: &[String]) -> Result<(), String> {
        for (index, id) in option_ids.iter().enumerate() {
            if !self.options.iter().any(|option| &option.id == id) {
                return Err(format!("this ask offers no option {id:?}"));
            }
            if option_ids[..index].contains(id) {
                return Err(format!("option {id:?} is named twice"));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AlertAnswer {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub option_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// The `alert` an agent attaches to a message or comment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AlertDraft {
    pub kind: AlertKind,
    /// One line for the alert panel. Absent, the message's first line is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<MessageOptionDraft>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
}

/// A draft that passed its checks: what a new alert is made of.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedAlertDraft {
    pub kind: AlertKind,
    pub text: String,
    pub options: Vec<MessageOption>,
    pub selection: Option<AlertSelection>,
}

impl AlertDraft {
    /// Something important happened; the line is the message's own.
    pub fn update() -> Self {
        Self::plain(AlertKind::Update)
    }

    /// An answer is needed; the line is the message's own.
    pub fn ask() -> Self {
        Self::plain(AlertKind::Ask)
    }

    fn plain(kind: AlertKind) -> Self {
        Self {
            kind,
            text: None,
            options: Vec::new(),
            multi_select: None,
        }
    }

    pub fn is_ask(&self) -> bool {
        self.kind == AlertKind::Ask
    }

    /// Check the draft against `body`, the message or comment that carries it.
    pub fn checked(&self, body: &str) -> Result<CheckedAlertDraft, String> {
        if self.kind == AlertKind::Update && !self.options.is_empty() {
            return Err("an update has no options; raise an ask to offer a choice".into());
        }
        if self.multi_select.is_some() && self.options.is_empty() {
            return Err("multi_select needs options to choose from".into());
        }
        let options = numbered_message_options(&self.options)?;
        let selection = (!options.is_empty()).then_some(if self.multi_select == Some(true) {
            AlertSelection::Multi
        } else {
            AlertSelection::Single
        });
        Ok(CheckedAlertDraft {
            kind: self.kind,
            text: self.line(body)?,
            options,
            selection,
        })
    }

    fn line(&self, body: &str) -> Result<String, String> {
        if let Some(text) = nonempty(self.text.as_deref()) {
            if text.chars().count() > MAX_ALERT_TEXT_CHARS {
                return Err(format!(
                    "alert text is at most {MAX_ALERT_TEXT_CHARS} characters; put the detail in the message"
                ));
            }
            return Ok(text);
        }
        let first = body.lines().map(str::trim).find(|line| !line.is_empty());
        first
            .map(|line| line.chars().take(MAX_ALERT_TEXT_CHARS).collect())
            .ok_or_else(|| "an alert needs text or a message to take its line from".into())
    }
}

fn nonempty(text: Option<&str>) -> Option<String> {
    text.map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn ask(selection: Option<AlertSelection>) -> Alert {
        let labels: &[&str] = if selection.is_some() {
            &["Yes", "No"]
        } else {
            &[]
        };
        Alert {
            id: "al-1".into(),
            revision: 1,
            kind: AlertKind::Ask,
            state: AlertState::Open,
            source: AlertSource::Agent {
                entity_id: "run-1".into(),
                agent_id: "agent-1".into(),
                message_id: Some("m-1".into()),
            },
            place: AlertPlace {
                project_id: "proj-1".into(),
                workspace_id: None,
                agent_id: Some("agent-1".into()),
                task_ids: vec![],
            },
            title: "Agent".into(),
            raised_by: Actor::Agent {
                agent_id: "agent-1".into(),
            },
            text: "Ship it?".into(),
            options: labels
                .iter()
                .enumerate()
                .map(|(index, label)| MessageOption {
                    id: format!("option-{}", index + 1),
                    label: (*label).into(),
                    message: None,
                })
                .collect(),
            selection,
            holder: AlertHolder::User,
            created_at: "2026-12-23T09:00:00Z".into(),
            surfaced: Vec::new(),
            detached: None,
            resolution: None,
            snooze: None,
        }
    }

    fn answer(option_ids: &[&str], text: Option<&str>) -> AlertAnswer {
        AlertAnswer {
            option_ids: option_ids.iter().map(|id| (*id).into()).collect(),
            text: text.map(Into::into),
        }
    }

    #[test]
    fn an_asks_option_labels_are_trimmed() {
        let draft: AlertDraft = serde_json::from_value(json!({
            "kind": "ask", "options": [{ "label": "  Fix forward  " }]
        }))
        .unwrap();
        let checked = draft.checked("Which way?").unwrap();
        assert_eq!(checked.options[0].label, "Fix forward");
    }

    #[test]
    fn a_single_select_ask_takes_one_option_or_one_custom_answer() {
        let ask = ask(Some(AlertSelection::Single));
        assert!(ask.checked_answer(&answer(&["option-1"], None)).is_ok());
        let custom = ask.checked_answer(&answer(&[], Some("  Later. "))).unwrap();
        assert_eq!(custom.text.as_deref(), Some("Later."));
        for refused in [
            answer(&[], Some("  ")),
            answer(&["option-1", "option-2"], None),
            answer(&["option-1"], Some("Later.")),
            answer(&["option-9"], None),
        ] {
            assert!(ask.checked_answer(&refused).is_err(), "{refused:?}");
        }
    }

    #[test]
    fn a_multi_select_ask_takes_several_options_and_a_custom_answer() {
        let ask = ask(Some(AlertSelection::Multi));
        let both = answer(&["option-1", "option-2"], Some("And later."));
        assert_eq!(ask.checked_answer(&both).unwrap(), both);
        assert!(ask
            .checked_answer(&answer(&["option-1", "option-1"], None))
            .is_err());
        assert!(ask.checked_answer(&answer(&[], None)).is_err());
    }

    #[test]
    fn an_ask_without_options_takes_words_and_an_update_takes_no_answer() {
        let mut alert = ask(None);
        assert!(alert.checked_answer(&answer(&[], Some("Go."))).is_ok());
        let long = "x".repeat(MAX_OPTION_MESSAGE_BYTES + 1);
        assert!(alert.checked_answer(&answer(&[], Some(&long))).is_err());
        alert.kind = AlertKind::Update;
        assert!(alert.checked_answer(&answer(&[], Some("Go."))).is_err());
    }

    #[test]
    fn watch_maps_onto_levels_both_ways() {
        for watched in [true, false] {
            let level = AttentionLevel::from_watch(watched);
            assert_eq!(level.watches_agent(), watched);
            assert_eq!(level.watches_task(), watched);
        }
        assert_eq!(AttentionLevel::from_watch(false), AttentionLevel::Muted);
        assert!(AttentionLevel::Alerts.watches_agent());
        assert!(!AttentionLevel::Alerts.watches_task());
    }

    #[test]
    fn a_level_an_older_bridge_overwrote_reads_as_its_watch() {
        let read = |record: Value, watched| {
            serde_json::from_value::<RecordedLevel>(record)
                .unwrap()
                .read(watched, AttentionLevel::watches_task)
        };
        let chosen = json!({"level": "muted", "level_set_by": "user"});
        assert_eq!(
            read(chosen.clone(), false),
            (AttentionLevel::Muted, LevelSetBy::User)
        );
        assert_eq!(
            read(chosen, true),
            (AttentionLevel::Messages, LevelSetBy::Build)
        );
        assert_eq!(
            read(json!({}), false),
            (AttentionLevel::Muted, LevelSetBy::Build)
        );
        assert_eq!(json!(RecordedLevel::default()), json!({}));
    }

    fn rules_fixture() -> Value {
        serde_json::from_str(include_str!("../../fixtures/api/alerts/rules.json")).unwrap()
    }

    fn check_route(step: &Value) -> AlertRoute {
        let routing: AlertRouting = serde_json::from_value(step["alert"].clone()).unwrap();
        let route = routing.route();
        assert_eq!(json!(route), step["route"], "{step}");
        route
    }

    #[test]
    fn a_muted_alert_goes_to_its_owner_and_stays_with_the_user_without_one() {
        for case in rules_fixture()["routing"].as_array().unwrap() {
            check_route(case);
        }
    }

    #[test]
    fn a_comment_tells_the_agents_on_the_task_and_its_owner_once() {
        for case in rules_fixture()["comments"].as_array().unwrap() {
            let comment: CommentDelivery = serde_json::from_value(case["comment"].clone()).unwrap();
            assert_eq!(json!(comment.agents()), case["agents"], "{}", case["case"]);
        }
    }

    #[test]
    fn an_alert_passed_up_goes_to_whoever_each_case_names() {
        for case in rules_fixture()["surfacing"].as_array().unwrap() {
            let surfacing: AlertSurfacing =
                serde_json::from_value(case["surfacing"].clone()).unwrap();
            let next: AlertHandover = serde_json::from_value(case["next"].clone()).unwrap();
            assert_eq!(surfacing.next(), next, "{}", case["case"]);
        }
    }

    #[test]
    fn a_surfacing_note_is_one_short_line() {
        let note = |words: &str| checked_surface_note(Some(words));
        assert_eq!(checked_surface_note(None), Ok(None));
        assert_eq!(note(" \n "), Ok(None));
        assert_eq!(
            note(" It blocks\nthe release. "),
            Ok(Some("It blocks the release.".into()))
        );
        assert!(note(&"é".repeat(MAX_ALERT_TEXT_CHARS)).is_ok());
        assert!(note(&"é".repeat(MAX_ALERT_TEXT_CHARS + 1)).is_err());
    }

    #[test]
    fn an_ask_climbs_one_agent_at_a_time_and_ends_with_the_user() {
        for chain in rules_fixture()["chains"].as_array().unwrap() {
            let mut holder = None;
            for step in chain["steps"].as_array().unwrap() {
                if let Some(AlertHolder::Agent { agent_id }) = &holder {
                    assert_eq!(step["alert"]["raised_by"]["agent_id"], json!(agent_id));
                }
                holder = Some(check_route(step).holder);
            }
            assert_eq!(holder, Some(AlertHolder::User), "{}", chain["case"]);
        }
    }

    #[test]
    fn only_the_user_removing_an_agent_ends_the_alerts_in_its_thread() {
        for case in rules_fixture()["removal"].as_array().unwrap() {
            let mut alert = ask(None);
            alert.source = serde_json::from_value(case["source"].clone()).unwrap();
            let removed_by: Actor = serde_json::from_value(case["removed_by"].clone()).unwrap();
            let ends = alert.ends_with_removal(case["removed"].as_str().unwrap(), &removed_by);
            assert_eq!(json!(ends), case["withdrawn"], "{case}");
        }
    }

    #[test]
    fn the_agent_holding_an_alert_is_told_when_somebody_else_takes_it() {
        for case in rules_fixture()["held"].as_array().unwrap() {
            let holder: AlertHolder = serde_json::from_value(case["holder"].clone()).unwrap();
            let changed_by: Actor = serde_json::from_value(case["changed_by"].clone()).unwrap();
            let told = holder.told_when_taken(&changed_by);
            assert_eq!(json!(told), case["told"], "{}", case["case"]);
        }
    }

    fn agent_tools_fixture() -> Value {
        serde_json::from_str(include_str!("../../fixtures/api/alerts/agent-tools.json")).unwrap()
    }

    fn agent_tool(name: &str) -> Value {
        let fixture = agent_tools_fixture();
        let mut tools = fixture["tools"].as_array().unwrap().iter();
        tools.find(|tool| tool["name"] == name).unwrap().clone()
    }

    fn typed_alert(example: &Value) -> Alert {
        let alert: Alert = serde_json::from_value(example.clone()).unwrap();
        assert_eq!(json!(alert), *example);
        alert
    }

    fn listed(result: &Value) -> Vec<Alert> {
        let alerts = result["alerts"].as_array().unwrap();
        alerts.iter().map(typed_alert).collect()
    }

    #[test]
    fn listing_without_a_filter_shows_raised_and_held_alerts_and_held_narrows_it() {
        let tool = agent_tool("list_alerts");
        let all = listed(&tool["result"]);
        let raised = all.iter().find(|alert| alert.holder == AlertHolder::User);
        let caller = raised.unwrap().raised_by.agent_id().unwrap();
        let is_held = |alert: &&Alert| matches!(&alert.holder, AlertHolder::Agent { agent_id } if agent_id == caller);
        let held: Vec<Alert> = all.iter().filter(is_held).cloned().collect();
        assert!(!held.is_empty() && held.len() < all.len());
        let example = &tool["examples"][0];
        assert_eq!(example["params"], json!({"held": true}));
        assert_eq!(listed(&example["result"]), held);
    }

    #[test]
    fn a_reason_for_clearing_is_kept_in_the_resolution() {
        typed_alert(&agent_tool("answer_alert")["result"]["alert"]);
        let surfaced = typed_alert(&agent_tool("surface_alert")["result"]["alert"]);
        assert_eq!(surfaced.surfaced.len(), 1);
        let cleared = typed_alert(&agent_tool("clear_alert")["result"]["alert"]);
        assert_eq!(cleared.state, AlertState::Cleared);
        assert!(cleared.resolution.unwrap().text.is_some());
    }

    /// The tool shapes #426 builds. Every accepted and refused `alert` in the
    /// fixture goes through the check the tools will use.
    #[test]
    fn the_agent_tool_fixture_states_what_a_draft_accepts() {
        let fixture = agent_tools_fixture();
        let check = |example: &Value| -> Result<CheckedAlertDraft, String> {
            serde_json::from_value::<AlertDraft>(example["alert"].clone())
                .map_err(|error| error.to_string())?
                .checked(example["body"].as_str().unwrap())
        };
        for example in fixture["alert_examples"]["accepted"].as_array().unwrap() {
            let checked = check(example).unwrap_or_else(|error| panic!("{example}: {error}"));
            assert_eq!(json!(checked.text), example["text"], "{example}");
            assert_eq!(json!(checked.options), example["options"], "{example}");
            assert_eq!(json!(checked.selection), example["selection"], "{example}");
        }
        for example in fixture["alert_examples"]["refused"].as_array().unwrap() {
            assert!(check(example).is_err(), "{example}");
        }
    }

    #[test]
    fn the_agent_tool_fixture_lists_the_limits_the_bridge_enforces() {
        let fixture = agent_tools_fixture();
        let alert = &fixture["definitions"]["alert"]["properties"];
        assert_eq!(alert["text"]["maxLength"], MAX_ALERT_TEXT_CHARS);
        assert_eq!(
            alert["options"]["maxItems"],
            crate::thread::MAX_MESSAGE_OPTIONS
        );
        let option = &alert["options"]["items"]["properties"];
        assert_eq!(
            option["label"]["maxLength"],
            crate::thread::MAX_OPTION_LABEL_CHARS
        );
    }
}
