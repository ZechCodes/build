//! Exact agent evidence used by the stalled-task service.

use crate::agent::{Agent, AgentLifecycle};
use crate::app::transactions::AgentWrite;
use crate::app::{AppState, TabKey};
use crate::harness::{AgentSession, AgentStatus, SessionStatusSnapshot};
use crate::session_summary::message_millis;
use crate::thread::{MessageRole, ThreadItem, ThreadMessage};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Debug, PartialEq, Eq)]
pub(in crate::app) struct StallAgentActivity {
    /// Current provider work. A queued delivery prevents a new stalled mark
    /// but clears an existing mark only once genuine work starts.
    pub working: bool,
    pub active: bool,
    pub last_activity_ms: Option<i64>,
    pub name: Option<String>,
    pub state: &'static str,
}

impl StallAgentActivity {
    fn include(&mut self, other: Self) {
        if (other.working, other.active) > (self.working, self.active) {
            self.state = other.state;
        }
        self.working |= other.working;
        self.active |= other.active;
        self.last_activity_ms = self.last_activity_ms.max(other.last_activity_ms);
        if self.name.is_none() {
            self.name = other.name;
        }
    }
}

impl AppState {
    pub(super) fn record_agent_stall_activity_ms(
        &mut self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
    ) {
        AgentWrite::inline(self).record_agent_stall_activity_ms(owner, agent_id, at_ms);
    }

    /// Read the current roster and runtime under the same app guard as the
    /// task sweep. A missing id is an unavailable agent, with no live work.
    pub(in crate::app) fn stall_agent_activity(
        &self,
        agent_ids: &HashSet<String>,
    ) -> HashMap<String, StallAgentActivity> {
        let mut result: HashMap<String, StallAgentActivity> = HashMap::new();
        let rosters = self
            .plans
            .iter()
            .map(|(owner, plan)| (owner, &plan.agents))
            .chain(self.runs.iter().map(|(owner, run)| (owner, &run.agents)));
        for (owner, roster) in rosters {
            let mut agents = roster
                .iter()
                .filter(|agent| agent_ids.contains(&agent.id))
                .peekable();
            if agents.peek().is_none() {
                continue;
            }
            let root = self.entity_agent_snapshot_root(owner);
            for agent in agents {
                let key = root.as_ref().map(|root| TabKey::agent(root, &agent.id));
                let activity = self.stall_activity_of(owner, agent, key);
                match result.entry(agent.id.clone()) {
                    std::collections::hash_map::Entry::Occupied(mut entry) => {
                        entry.get_mut().include(activity)
                    }
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        entry.insert(activity);
                    }
                }
            }
        }
        result
    }

    /// Project membership has already been resolved by the custody watcher.
    pub(in crate::app) fn custody_agent_activity(
        &self,
        owner: &str,
        id: &str,
    ) -> Option<StallAgentActivity> {
        let agent = self.entity_agents(owner).ok()?.by_id(id)?;
        let key = self
            .entity_agent_snapshot_root(owner)
            .map(|root| TabKey::agent(&root, id));
        let resuming = key
            .as_ref()
            .is_some_and(|key| self.delivery_queue.agent_is_resuming(key));
        let mut activity = self.stall_activity_of(owner, agent, key);
        activity.active |= resuming || activity.state == "starting";
        Some(activity)
    }

    fn stall_activity_of(
        &self,
        owner: &str,
        agent: &Agent,
        key: Option<TabKey>,
    ) -> StallAgentActivity {
        let session = key
            .as_ref()
            .and_then(|key| self.session_registry.agent_snapshot(key))
            .filter(|tab| tab.live && tab.role.agent() == Some((owner, agent.id.as_str())));
        let snapshot = session
            .as_ref()
            .and_then(|tab| status_snapshot(tab.session.as_ref()));
        let stall_nudge =
            self.session_registry
                .stall_nudge_only(owner, &agent.id, snapshot.as_ref());
        let live =
            session.map(|tab| live_activity(tab.session.as_ref(), snapshot.as_ref(), stall_nudge));
        let pending = key.as_ref().is_some_and(|key| self.has_stall_wake(key))
            || (!stall_nudge
                && (self.usage_limits.has_pending_retry(owner, &agent.id)
                    || self.compactions.has_pending_request(owner, &agent.id)))
            || self.run_recovery_reserved(owner);
        let state = if pending {
            "wake pending"
        } else if self.usage_limits.stopped(owner, &agent.id) {
            "usage limited"
        } else {
            live.as_ref()
                .map(|live| live.state)
                .unwrap_or_else(|| resting_state(agent))
        };
        let working = live.as_ref().is_some_and(|live| live.active);
        StallAgentActivity {
            working,
            active: pending || working,
            last_activity_ms: live
                .and_then(|live| live.last_activity_ms)
                .max(last_recorded_activity(agent)),
            name: self.displayed_agent_name(agent),
            state,
        }
    }

    fn has_stall_wake(&self, key: &TabKey) -> bool {
        self.delivery_queue.has_pending_wake(key)
            || (!self.delivery_queue.agent_in_flight(key)
                && self.session_registry.claim_is_held(key))
    }

    /// Freeze the last real activity before a maintenance prompt can cause a
    /// provider status update or a conversation receipt.
    pub(in crate::app) fn begin_stall_nudge(
        &mut self,
        owner: &str,
        agent_id: &str,
        session: &Arc<dyn AgentSession>,
        spawned: crate::app::Spawned,
    ) {
        let snapshot = status_snapshot(session.as_ref());
        let only_nudge = self
            .session_registry
            .stall_nudge_only(owner, agent_id, snapshot.as_ref());
        if spawned == crate::app::Spawned::Warm
            && live_activity(session.as_ref(), snapshot.as_ref(), only_nudge).active
        {
            return;
        }
        let Some(agent) = self
            .entity_agents(owner)
            .ok()
            .and_then(|roster| roster.by_id(agent_id))
        else {
            return;
        };
        if agent.last_turn_activity_ms.is_none() {
            let prior_activity = last_recorded_activity(agent)
                .or_else(|| message_millis(&agent.created_at))
                .unwrap_or_default();
            self.edit_agent_record("freeze pre-nudge activity", owner, agent_id, |agent| {
                agent.last_turn_activity_ms = Some(prior_activity);
            });
        }
        self.session_registry.remember_stall_nudge(
            owner,
            agent_id,
            Some(session),
            snapshot.as_ref(),
        );
        self.publish_live_roster_for(owner);
    }

    /// A genuine input accepted during or after a maintenance wake makes the
    /// interval genuine again, even if the provider has no turn counters.
    pub(in crate::app) fn record_work_after_stall_maintenance(
        &mut self,
        owner: &str,
        agent_id: &str,
        at: &str,
    ) {
        if self.session_registry.forget_stall_nudge(owner, agent_id) {
            self.record_agent_stall_activity_at(owner, agent_id, at);
            self.publish_work_after_stall_maintenance(owner);
        }
    }

    pub(in crate::app) fn publish_work_after_stall_maintenance(&self, owner: &str) {
        self.publish_live_roster_for(owner);
        self.nudge_stall_sweep();
    }
}

impl AgentWrite<'_> {
    /// Keep the private stall clock durable without publishing the roster
    /// ahead of status attention.
    pub(super) fn record_agent_stall_activity_ms(
        &mut self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
    ) {
        self.save_agent_stall_activity_ms(owner, agent_id, at_ms, false);
    }

    /// Returns false only if the writer is occupied and the observation can be retried.
    pub(super) fn try_record_agent_stall_activity_ms(
        &mut self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
    ) -> bool {
        self.save_agent_stall_activity_ms(owner, agent_id, at_ms, true)
    }

    fn save_agent_stall_activity_ms(
        &mut self,
        owner: &str,
        agent_id: &str,
        at_ms: i64,
        skip_busy_writer: bool,
    ) -> bool {
        let Some((agent, _)) = self.agent_and_store_for_update(owner, agent_id) else {
            return true;
        };
        if agent.last_turn_activity_ms >= Some(at_ms) {
            return true;
        }
        let saved = self.with_store(|store| {
            store.save_agent_stall_activity(owner, agent_id, at_ms, skip_busy_writer)
        });
        match saved {
            Some(Ok(false)) => return false,
            Some(Err(error)) => {
                eprintln!("record agent activity {owner}/{agent_id}: {error}");
                return true;
            }
            Some(Ok(true)) | None => {}
        }
        let Some((agent, _)) = self.agent_and_store_for_update(owner, agent_id) else {
            return true;
        };
        agent.last_turn_activity_ms = Some(at_ms);
        if saved.is_some() {
            self.committed_entities
                .apply_agent_stall_activity(owner, agent_id, at_ms);
        }
        self.nudge_stall_sweep();
        true
    }
}

struct LiveActivity {
    active: bool,
    last_activity_ms: Option<i64>,
    state: &'static str,
}

fn status_snapshot(session: &dyn AgentSession) -> Option<SessionStatusSnapshot> {
    session.status_changed().map(|watch| watch.borrow().clone())
}

fn live_activity(
    session: &dyn AgentSession,
    snapshot: Option<&SessionStatusSnapshot>,
    stall_nudge: bool,
) -> LiveActivity {
    let (status, turn_open) = session.work_state();
    if stall_nudge {
        return LiveActivity {
            active: false,
            last_activity_ms: None,
            state: if status == AgentStatus::Working {
                "reading Build notice"
            } else {
                "waiting"
            },
        };
    }
    let state = match status {
        AgentStatus::Ended { .. } => "ended",
        AgentStatus::Starting => "starting",
        AgentStatus::Working if turn_open => "working",
        AgentStatus::Working => "background work",
        AgentStatus::Waiting if session_has_background_work(session) => "background work",
        AgentStatus::Waiting => "waiting",
    };
    // The runtime clock can be ahead of the asynchronous status pump. A
    // coalesced start/finish is still activity, even before the durable write.
    let last_activity_ms = snapshot.and_then(|snapshot| {
        snapshot
            .last_worked_at
            .as_deref()
            .and_then(message_millis)
            .max(snapshot.working_since.as_deref().and_then(message_millis))
    });
    LiveActivity {
        active: matches!(state, "working" | "background work"),
        last_activity_ms,
        state,
    }
}

pub(super) fn session_has_background_work(session: &dyn AgentSession) -> bool {
    session
        .surfaces()
        .is_some_and(|surfaces| surfaces.has_background_work())
}

fn resting_state(agent: &Agent) -> &'static str {
    if agent.start_error.is_some() {
        "start failed"
    } else if agent.state == AgentLifecycle::Ended {
        "ended"
    } else {
        "idle"
    }
}

fn last_recorded_activity(agent: &Agent) -> Option<i64> {
    agent.last_turn_activity_ms.or_else(|| {
        // Records written before the turn clock have conversation receipts
        // and context readings. Shared conversations cannot attribute their
        // messages to the implementation agent.
        agent
            .last_context_at
            .as_deref()
            .and_then(message_millis)
            .max(legacy_message_activity(agent))
            .max(agent.working_since.as_deref().and_then(message_millis))
    })
}

fn legacy_message_activity(agent: &Agent) -> Option<i64> {
    agent.thread.items.iter().rev().find_map(|item| match item {
        ThreadItem::Message(message) if message.role == MessageRole::Agent => {
            message_millis(&message.created_at)
        }
        ThreadItem::Message(message) if is_stall_maintenance_message(message) => None,
        ThreadItem::Message(message) => message.seen_at.as_deref().and_then(message_millis),
        ThreadItem::Event(_) => None,
    })
}

pub(in crate::app) fn is_stall_maintenance_message(message: &ThreadMessage) -> bool {
    message.from_build
        && message.from_webhook.is_none()
        && message.from_task.is_none()
        && (message
            .body
            .starts_with(crate::templates::LEGACY_STALLED_TASKS_MESSAGE_PREFIX)
            || message
                .body
                .ends_with(crate::templates::STALLED_TASKS_MESSAGE_FOOTER)
            || message
                .body
                .starts_with(crate::templates::LEGACY_CUSTODY_MESSAGE_PREFIX)
            || message
                .body
                .ends_with(crate::templates::CUSTODY_MESSAGE_FOOTER)
            || message
                .body
                .starts_with(crate::templates::RESTART_MESSAGE_PREFIX))
}
