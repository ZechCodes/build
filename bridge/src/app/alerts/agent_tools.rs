//! The alert tools an agent calls: what it raised and what it holds.

use super::{AppState, PAGE_BYTES};
use crate::agent::new_ulid_body;
use crate::alert::words::WAITING_WITHOUT_ASK;
use crate::alert::{AlertDraft, AlertState};
use crate::mcp::BridgeAction;
use crate::store::{
    AlertEnding, AlertFilter, AlertPageBounds, AlertParty, AlertRefusal, ReadTransaction,
    ResolvedAlert, StoreError,
};
use crate::tracker::Actor;
use serde_json::{json, Value};

/// An agent reads every row into its context, so a page is short.
const AGENT_PAGE: usize = 50;

const EVERY_STATE: [AlertState; 4] = [
    AlertState::Open,
    AlertState::Answered,
    AlertState::Cleared,
    AlertState::Withdrawn,
];

/// What `list_alerts` was asked for.
struct Asked<'a> {
    caller: &'a str,
    held: bool,
    agent_id: Option<&'a str>,
    task_id: Option<&'a str>,
    all: bool,
}

impl Asked<'_> {
    fn filter(&self, read: &ReadTransaction<'_>) -> Result<AlertFilter, StoreError> {
        let everything_there = !self.held && self.owns_what_it_names(read)?;
        Ok(AlertFilter {
            project_id: None,
            agent_id: self.agent_id.map(str::to_owned),
            task_id: self.task_id.map(str::to_owned),
            party: (!everything_there).then(|| AlertParty {
                agent_id: self.caller.into(),
                raised: !self.held,
            }),
            states: if self.all {
                EVERY_STATE.to_vec()
            } else {
                vec![AlertState::Open]
            },
        })
    }

    /// Whether it named an agent or a task, and owns each one it named.
    fn owns_what_it_names(&self, read: &ReadTransaction<'_>) -> Result<bool, StoreError> {
        let mut named = self.agent_id.into_iter().chain(self.task_id).peekable();
        if named.peek().is_none() {
            return Ok(false);
        }
        for source in named {
            if !read.owns_alert_source(self.caller, source)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

impl AppState {
    pub(in crate::app) fn alert_tool_action(
        &self,
        agent_id: &str,
        action: &BridgeAction,
    ) -> Option<Result<Value, String>> {
        Some(match action {
            BridgeAction::ListAlerts {
                held,
                agent_id: named_agent,
                task_id,
                all,
                cursor,
            } => self.list_alerts_for_agent(
                &Asked {
                    caller: agent_id,
                    held: *held,
                    agent_id: named_agent.as_deref(),
                    task_id: task_id.as_deref(),
                    all: *all,
                },
                cursor.as_deref(),
            ),
            BridgeAction::AnswerAlert { alert_id, answer } => {
                self.end_alert_as_agent(agent_id, alert_id, &AlertEnding::Answer(answer.clone()))
            }
            BridgeAction::SurfaceAlert { alert_id, note } => {
                self.surface_alert_as_agent(agent_id, alert_id, note.as_deref())
            }
            BridgeAction::ClearAlert { alert_id, reason } => {
                self.clear_alert_as_agent(agent_id, alert_id, reason.clone())
            }
            _ => return None,
        })
    }

    /// Refuse a post that says Waiting while nobody was asked for anything.
    pub(in crate::app) fn require_an_open_ask(
        &self,
        agent_id: &str,
        attached: Option<&AlertDraft>,
    ) -> Result<(), String> {
        if attached.is_some_and(AlertDraft::is_ask) {
            return Ok(());
        }
        let asked = self
            .tracker_store()?
            .agent_has_open_ask(agent_id)
            .map_err(|error| error.to_string())?;
        asked
            .then_some(())
            .ok_or_else(|| WAITING_WITHOUT_ASK.into())
    }

    fn list_alerts_for_agent(
        &self,
        asked: &Asked<'_>,
        cursor: Option<&str>,
    ) -> Result<Value, String> {
        let bounds = AlertPageBounds {
            rows: AGENT_PAGE,
            bytes: PAGE_BYTES,
        };
        let mut page = self
            .tracker_store()?
            .read_task_projection(|read| {
                asked
                    .filter(read)
                    .and_then(|filter| read.alert_page(&filter, cursor, bounds))
                    .map_err(|error| error.to_string())
            })?
            .ok_or("cursor is not one this list gave out")?;
        for alert in &mut page.alerts {
            alert.snooze = None;
        }
        Ok(json!({ "alerts": page.alerts, "next_cursor": page.next_cursor }))
    }

    fn surface_alert_as_agent(
        &self,
        agent_id: &str,
        alert_id: &str,
        note: Option<&str>,
    ) -> Result<Value, String> {
        let now = crate::store::now_rfc3339();
        self.tracker_store()?
            .surface_alert(alert_id, agent_id, note, &now)
            .map(tool_result)
            .map_err(|error| error.to_string())
    }

    /// Its own alert is taken back; one it was handed is dismissed.
    fn clear_alert_as_agent(
        &self,
        agent_id: &str,
        alert_id: &str,
        reason: Option<String>,
    ) -> Result<Value, String> {
        let alert = self
            .tracker_store()?
            .load_alert(alert_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| AlertRefusal::Unknown.to_string())?;
        let ending = if alert.raised_by.agent_id() == Some(agent_id) {
            AlertEnding::Withdraw { reason }
        } else {
            AlertEnding::Clear { reason }
        };
        self.end_alert_as_agent(agent_id, alert_id, &ending)
    }

    fn end_alert_as_agent(
        &self,
        agent_id: &str,
        alert_id: &str,
        ending: &AlertEnding,
    ) -> Result<Value, String> {
        let by = Actor::Agent {
            agent_id: agent_id.into(),
        };
        let now = crate::store::now_rfc3339();
        self.tracker_store()?
            .end_alert(alert_id, &new_ulid_body(), &by, ending, &now)
            .map(tool_result)
            .map_err(|error| error.to_string())
    }
}

fn tool_result(mut acted: ResolvedAlert) -> Value {
    acted.alert.snooze = None;
    json!({ "alert": acted.alert, "applied": acted.applied })
}
