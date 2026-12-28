//! Alerts and attention levels on the wire (#423): one bounded list, answering
//! or clearing one alert, and setting how much of an agent or task reaches the
//! user. `planning/v2/Alerts and Levels Contract.md` has the rules.
//!
//! [`ALERTS_ENABLED`] turns all of it off: every verb and every `level`
//! parameter refuses as unsupported, `alerts.v1` leaves the greeting, and the
//! user holds every alert. The store behind them keeps working.

use super::thread::ConversationLevel;
use super::{Answer, Handler};
use crate::alert::{Alert, AlertAnswer, AlertState, AttentionLevel};
use crate::api::ApiError;
use crate::app::AppState;
use crate::store::AlertEnding;
use crate::{v1_method, v1_methods};
use serde::{Deserialize, Serialize};

/// The feature a client checks before it shows alerts and levels.
pub const ALERTS_CAPABILITY: &str = "alerts.v1";

/// Everything the capability turns on, withheld with it, in manifest order.
pub const ALERT_METHODS: [&str; 5] = [
    "alerts.answer",
    "alerts.clear",
    "alerts.list",
    "conversation.set_level",
    "tasks.set_level",
];

/// One switch for the advertised capability, its verbs, its event and
/// rerouting. On since agents can hold and answer alerts (#426).
pub(crate) const ALERTS_ENABLED: bool = true;

/// The most alerts one `alerts.changed` carries. Past it the push is
/// `truncated`: the client lists the project's open alerts again.
pub const ALERTS_PER_PUSH: usize = 50;

pub fn methods() -> &'static [(&'static str, Handler)] {
    v1_methods![
        v1_method!("alerts.list", list, AlertsListParams, AlertsListed),
        v1_method!("alerts.answer", answer, AlertsAnswerParams, AlertResolved),
        v1_method!("alerts.clear", clear, AlertsClearParams, AlertResolved),
        v1_method!("alerts.snooze", snooze, AlertSnoozeParams, AlertSnoozed),
        v1_method!(
            "alerts.unsnooze",
            unsnooze,
            AlertUnsnoozeParams,
            AlertSnoozed
        ),
        v1_method!(
            "conversation.set_level",
            conversation_set_level,
            ConversationSetLevelParams,
            ConversationLevel
        ),
        v1_method!(
            "tasks.set_level",
            tasks_set_level,
            TasksSetLevelParams,
            super::tasks::TaskAnswer
        ),
    ]
}

/// `alerts.list`: newest first. The filters combine; none means the device.
#[derive(Debug, Deserialize, Serialize)]
pub struct AlertsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Open ones when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub states: Option<Vec<AlertState>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// 1 to 200; 100 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AlertsListed {
    pub alerts: Vec<Alert>,
    pub next_cursor: Option<String>,
    /// The newest alert revision when the first page was read. Later pages
    /// repeat it, so a client can drop what the whole list no longer names.
    pub revision: u64,
}

/// `alerts.answer`: options by id, words of the user's own, or both on a
/// multi-select ask.
#[derive(Debug, Deserialize, Serialize)]
pub struct AlertsAnswerParams {
    pub alert_id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub option_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The client's name for this press; a retry sends the same one.
    pub operation_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AlertsClearParams {
    pub alert_id: String,
    pub operation_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AlertSnoozeParams {
    pub alert_id: String,
    /// A future RFC3339 time, or explicit null to snooze indefinitely.
    #[serde(deserialize_with = "Option::deserialize")]
    pub until: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AlertUnsnoozeParams {
    pub alert_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct AlertSnoozed {
    pub alert: Alert,
}

/// The alert as it now stands. Losing a race is an answer, not an error.
#[derive(Debug, Deserialize, Serialize)]
pub struct AlertResolved {
    pub alert: Alert,
    /// Whether this operation resolved it, on this call or an earlier try.
    pub applied: bool,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct ConversationSetLevelParams {
    pub entity_id: String,
    pub agent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub level: AttentionLevel,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct TasksSetLevelParams {
    #[serde(deserialize_with = "crate::renamed_ids::current")]
    pub task_id: String,
    pub level: AttentionLevel,
}

pub(crate) fn enabled() -> bool {
    ALERTS_ENABLED
}

pub(crate) fn require_enabled() -> Result<(), ApiError> {
    if enabled() {
        return Ok(());
    }
    Err(ApiError::UnsupportedFeature {
        message: "Alerts and levels are not supported",
    })
}

/// A creation that names a level is refused while levels are off, rather than
/// made at another one.
pub(super) fn check_level(level: Option<AttentionLevel>) -> Result<(), ApiError> {
    level.map_or(Ok(()), |_| require_enabled())
}

fn typed<T: Serialize + serde::de::DeserializeOwned>(result: T) -> Result<Answer<T>, ApiError> {
    super::answer(Ok(serde_json::json!(result)))
}

fn list(app: &mut AppState, params: AlertsListParams) -> Result<Answer<AlertsListed>, ApiError> {
    require_enabled()?;
    typed(app.alerts_list(params)?)
}

fn answer(
    app: &mut AppState,
    params: AlertsAnswerParams,
) -> Result<Answer<AlertResolved>, ApiError> {
    require_enabled()?;
    let answer = AlertAnswer {
        option_ids: params.option_ids,
        text: params.text,
    };
    let ending = AlertEnding::Answer(answer);
    let resolved = app.end_alert_as_user(&params.alert_id, &params.operation_id, ending)?;
    typed(resolved)
}

fn clear(app: &mut AppState, params: AlertsClearParams) -> Result<Answer<AlertResolved>, ApiError> {
    require_enabled()?;
    let ending = AlertEnding::Clear { reason: None };
    let resolved = app.end_alert_as_user(&params.alert_id, &params.operation_id, ending)?;
    typed(resolved)
}

fn snooze(app: &mut AppState, params: AlertSnoozeParams) -> Result<Answer<AlertSnoozed>, ApiError> {
    require_enabled()?;
    let snooze = app.requested_snooze(params.until.as_deref())?;
    let alert = app.set_alert_snooze(&params.alert_id, Some(snooze))?;
    typed(AlertSnoozed { alert })
}

fn unsnooze(
    app: &mut AppState,
    params: AlertUnsnoozeParams,
) -> Result<Answer<AlertSnoozed>, ApiError> {
    require_enabled()?;
    let alert = app.set_alert_snooze(&params.alert_id, None)?;
    typed(AlertSnoozed { alert })
}

fn conversation_set_level(
    app: &mut AppState,
    params: ConversationSetLevelParams,
) -> Result<Answer<ConversationLevel>, ApiError> {
    require_enabled()?;
    super::thread::guard_conversation_mutation(app, &params.entity_id, &params)?;
    app.set_conversation_level(&params.entity_id, &params.agent_id, params.level)
        .map_err(ApiError::classify)
        .map_err(super::thread::refine)?;
    typed(ConversationLevel {
        agent_id: params.agent_id,
        level: params.level,
    })
}

fn tasks_set_level(
    app: &mut AppState,
    params: TasksSetLevelParams,
) -> Result<Answer<super::tasks::TaskAnswer>, ApiError> {
    require_enabled()?;
    super::answer(app.tasks_set_level(&params.task_id, params.level)).map_err(super::tasks::refine)
}

/// The whole of an `alerts.changed` push: each alert that was raised, moved,
/// changed hands or ended, in full.
#[derive(Debug, Serialize)]
pub struct AlertsChanged<'a> {
    #[serde(rename = "type")]
    event: &'static str,
    project_id: &'a str,
    revision: u64,
    alerts: &'a [Alert],
    /// Too many to carry, so none are: the client lists them again.
    truncated: bool,
}

impl<'a> AlertsChanged<'a> {
    pub fn new(project_id: &'a str, revision: u64, alerts: &'a [Alert]) -> Self {
        let truncated = alerts.len() > ALERTS_PER_PUSH;
        Self {
            event: crate::changes::ALERTS_CHANGED_EVENT,
            project_id,
            revision,
            alerts: if truncated { &[] } else { alerts },
            truncated,
        }
    }

    /// Changes this session never got: only that the project's list is stale.
    pub fn missed(project_id: &'a str, revision: u64) -> Self {
        Self {
            truncated: true,
            ..Self::new(project_id, revision, &[])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::v1::testing::fixture_round_trips;
    use serde_json::{json, Value};

    #[test]
    fn the_fixtures_match_the_typed_verbs() {
        for method in ALERT_METHODS
            .into_iter()
            .chain(["alerts.snooze", "alerts.unsnooze"])
        {
            fixture_round_trips(methods(), method);
        }
    }

    #[test]
    fn a_creation_may_name_a_level() {
        assert!(check_level(None).is_ok());
        assert!(check_level(Some(AttentionLevel::Muted)).is_ok());
    }

    #[test]
    fn a_push_past_its_bound_carries_no_alerts_and_says_so() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../../fixtures/api/v1/alerts.list.json"))
                .unwrap();
        let alert: Alert = serde_json::from_value(fixture["result"]["alerts"][0].clone()).unwrap();
        let full = vec![alert.clone(); ALERTS_PER_PUSH];
        let push = json!(AlertsChanged::new("proj-1", 9, &full));
        assert_eq!(push["alerts"].as_array().unwrap().len(), ALERTS_PER_PUSH);
        assert_eq!(push["truncated"], false);
        let past = vec![alert; ALERTS_PER_PUSH + 1];
        let push = json!(AlertsChanged::new("proj-1", 9, &past));
        assert_eq!(push["alerts"], json!([]));
        assert_eq!(push["truncated"], true);
    }
}
