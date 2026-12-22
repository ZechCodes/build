use super::AppState;
use crate::orchestrator::ActiveRun;
use crate::session_summary::{message_millis, SessionSummary, UserSession};
use crate::thread::ThreadItem;
use std::sync::Arc;

/// The device session has a single timeline. Every task read context shares
/// this cell, even when a producer installs metadata captured before arrival.
#[derive(Clone, Default)]
pub(super) struct Presence(Arc<arc_swap::ArcSwap<UserSession>>);

impl Presence {
    pub(super) fn snapshot(&self) -> UserSession {
        **self.0.load()
    }

    /// Only boot recovery and fixture setup may replace the timeline.
    pub(super) fn restore(&mut self, session: UserSession) {
        self.0.store(Arc::new(session));
    }

    /// Competing actions can arrive out of timestamp order. Fold against
    /// the winning predecessor, then notify once, outside the retry loop.
    pub(super) fn observe(&self, ts: i64, boundary: impl FnOnce()) -> Option<UserSession> {
        let before = *self.0.rcu(|session| session.updated(ts));
        let updated = before.updated(ts);
        if updated == before {
            return None;
        }
        if updated.session_started_ms != before.session_started_ms
            || updated.previous_session_ended_ms != before.previous_session_ended_ms
        {
            boundary();
        }
        Some(updated)
    }

    pub(super) fn view(&self) -> crate::api::v1::tasks::UserSessionView {
        let session = self.snapshot();
        crate::api::v1::tasks::UserSessionView {
            session_started_ms: session.session_started_ms,
            last_activity_ms: session.last_activity_ms,
            previous_session_ended_ms: session.previous_session_ended_ms,
            gap_ms: crate::session_summary::USER_SESSION_GAP_MS,
            now_ms: now_ms(),
        }
    }
}

pub(super) fn now_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}

/// A slower producer may finish after a later observation. Never move the
/// stored row or its sync projection back to an earlier session.
pub(super) fn persist_activity(store: Option<&crate::store::Store>, updated: Option<UserSession>) {
    if let Some((store, updated)) = store.zip(updated) {
        if let Err(error) = store.save_user_session_if_newer(&updated) {
            eprintln!("user session persist failed: {error}");
        }
    }
}

pub(super) struct UserActivityWrite {
    store: crate::store::Store,
    session: UserSession,
}

impl UserActivityWrite {
    pub(super) fn capture(
        store: Option<&crate::store::Store>,
        session: Option<UserSession>,
    ) -> Option<Self> {
        let (store, session) = store.zip(session)?;
        Some(Self {
            store: store.clone(),
            session,
        })
    }

    pub(super) fn persist(activity: Option<Self>) {
        if let Some(Self { store, session }) = activity {
            persist_activity(Some(&store), Some(session));
        }
    }
}

impl AppState {
    /// Observe only newly appended words. An in-place edit of an older item
    /// keeps its creation sequence and therefore cannot move an inbox row.
    pub(in crate::app) fn note_run_messages(&mut self, run_id: &str, active: &ActiveRun) {
        let project_id = self.projects.project_id_of(run_id).map(str::to_owned);
        for agent in active.agents.agents() {
            let key = (run_id.to_owned(), agent.id.clone());
            let seen = self.session_seen.get(&key).copied().unwrap_or(0);
            let mut newest = seen;
            let mut fresh = Vec::new();
            for item in agent.thread.items.iter().rev() {
                if item.sequence() <= seen {
                    break;
                }
                newest = newest.max(item.sequence());
                if let ThreadItem::Message(message) = item {
                    if !message.from_build {
                        if let Some(ts) = message_millis(&message.created_at) {
                            fresh.push(ts);
                        }
                    }
                }
            }
            for ts in fresh.into_iter().rev() {
                self.note_owner_message(run_id, project_id.as_deref(), ts);
            }
            self.session_seen.insert(key, newest);
        }
    }

    /// Every conversation owner keeps its own summary — the project's own
    /// conversation included, whose board row the inbox orders by it (#103)
    /// — and the project pools them all.
    fn note_owner_message(&mut self, owner_id: &str, project_id: Option<&str>, ts: i64) {
        let summary = self
            .session_summaries
            .entry(owner_id.to_owned())
            .or_default();
        *summary = summary.updated(ts);
        if let Some(project_id) = project_id {
            let summary = self
                .session_summaries
                .entry(project_id.to_owned())
                .or_default();
            *summary = summary.updated(ts);
        }
    }

    /// A deleted conversation, or a deleted project, keeps no summary: the
    /// map lives as long as the bridge does.
    pub(in crate::app) fn forget_session_owner(&mut self, owner_id: &str) {
        self.session_summaries.remove(owner_id);
        self.session_seen.retain(|(owner, _), _| owner != owner_id);
    }

    pub(in crate::app) fn session_summary(&self, id: &str) -> SessionSummary {
        self.session_summaries.get(id).copied().unwrap_or_default()
    }

    /// The store's message index, ordered by timestamp, repairs any late
    /// message that could have connected to a session older than the live
    /// summary held. Mapping is ready after runs and projects are restored.
    pub(in crate::app) fn rebuild_session_summaries(&mut self) -> Result<(), String> {
        let Some(store) = self.store.as_ref() else {
            return Ok(());
        };
        let rows = store
            .session_message_times()
            .map_err(|error| format!("session rebuild: {error}"))?;
        let pools = store
            .device_session_summaries()
            .map_err(|error| format!("session pool rebuild: {error}"))?;
        self.replace_session_summaries(rows);
        self.apply_device_session_summaries(pools);
        Ok(())
    }

    /// Explicit reset already captured its history rows before the write;
    /// restore independent compact authority without another transcript replay.
    pub(in crate::app) fn restore_device_session_summaries(&mut self) -> Result<(), String> {
        let Some(store) = self.store.as_ref() else {
            return Ok(());
        };
        let pools = store
            .device_session_summaries()
            .map_err(|error| format!("session pool restore: {error}"))?;
        self.apply_device_session_summaries(pools);
        Ok(())
    }
    fn apply_device_session_summaries(&mut self, pools: Vec<(String, String, SessionSummary)>) {
        // Until an old store resolves registry IDs to stable keys, its live
        // and retained pools may be separate. The exact timestamp replay above
        // remains authoritative until mapping reconciliation joins them.
        let unresolved = pools
            .iter()
            .filter(|(kind, _, _)| kind == "project")
            .filter_map(|(_, key, _)| key.strip_prefix("@registry:").map(str::to_owned))
            .collect::<std::collections::HashSet<_>>();
        // Durable pool boundaries survive reclaimed transcript prefixes. The
        // history replay above still restores exact per-agent seen cursors.
        for (kind, key, summary) in pools {
            let id = if kind == "owner" {
                Some(key)
            } else if let Some(id) = key.strip_prefix("@registry:") {
                Some(id.to_owned())
            } else {
                self.project_by_key(&key).map(|project| project.id.clone())
            };
            if let Some(id) = id {
                if kind == "project" && unresolved.contains(&id) {
                    continue;
                }
                self.session_summaries.insert(id, summary);
            }
        }
    }

    pub(in crate::app) fn replace_session_summaries(
        &mut self,
        rows: Vec<crate::store::SessionMessageTime>,
    ) {
        self.session_summaries.clear();
        self.session_seen.clear();
        for (owner, retained_project_id, agent, sequence, ts) in rows {
            if let Some(owner) = owner {
                let project_id = self.projects.project_id_of(&owner).map(str::to_owned);
                self.note_owner_message(&owner, project_id.as_deref(), ts);
                self.session_seen
                    .entry((owner, agent))
                    .and_modify(|seen| *seen = (*seen).max(sequence))
                    .or_insert(sequence);
            } else if let Some(project_id) = retained_project_id {
                self.session_summaries
                    .entry(project_id)
                    .and_modify(|summary| *summary = summary.updated(ts))
                    .or_insert_with(|| SessionSummary::default().updated(ts));
            }
        }
    }

    /// The user did something, now. Only the verbs that are the user acting
    /// call this, so an agent working through the night never starts a
    /// session. A write that fails is logged rather than failing the verb:
    /// the next action rewrites the whole row, and a boot replays the actions
    /// the store already holds.
    ///
    /// A new session is pushed to every client as an `tasks` change on every
    /// project, because the list answer carries the session: a laptop holding
    /// the old one reads the new start rather than inferring an absence the
    /// user spent on their phone. Activity inside a session pushes nothing;
    /// no client decides anything from `last_activity_ms` alone for long.
    pub(in crate::app) fn note_user_activity(&mut self, ts: i64) {
        let updated = self.observe_user_activity(ts);
        persist_activity(self.store.as_ref(), updated);
    }

    pub(in crate::app) fn observe_user_activity(&self, ts: i64) -> Option<UserSession> {
        self.user_session.observe(ts, || {
            for project in self.projects.iter() {
                self.changes.note_tasks(&project.id, &[]);
            }
        })
    }

    #[cfg(test)]
    pub(in crate::app) fn user_session(&self) -> UserSession {
        self.user_session.snapshot()
    }

    pub(in crate::app) fn user_session_json(&self) -> serde_json::Value {
        serde_json::json!(self.user_session.view())
    }

    /// `user.present` — the user arrived at a client: its window came to the
    /// front, or they touched or navigated it. Recorded on this bridge's
    /// clock, so a reload, or another client, reads the same arrival.
    pub(crate) fn user_present(&mut self) -> serde_json::Value {
        self.note_user_activity(now_ms());
        serde_json::json!({ "user_session": self.user_session_json() })
    }

    /// The persisted summary, then every stored user action after it.
    ///
    /// The summary is authoritative for the interval it covers: it is
    /// rewritten on every change, and much of what made it (read marks, which
    /// keep only their latest) is not in the store to replay. Replaying only
    /// its endpoints would split a session sustained by read marks. The
    /// actions after its last activity are the ones a failed write missed; a
    /// store with no summary (a bridge from before this shipped) replays them
    /// all.
    pub(in crate::app) fn rebuild_user_session(&mut self) -> Result<(), String> {
        let Some(store) = self.store.as_ref() else {
            return Ok(());
        };
        let times = store
            .user_action_times()
            .map_err(|error| format!("user session rebuild: {error}"))?;
        let saved = store
            .load_user_session()
            .map_err(|error| format!("user session rebuild: {error}"))?
            .unwrap_or_default();
        let replay_after = saved.last_activity_ms.unwrap_or(i64::MIN);
        let rebuilt = times
            .into_iter()
            .filter(|ts| *ts > replay_after)
            .fold(saved, UserSession::updated);
        self.user_session.restore(rebuilt);
        if rebuilt != saved {
            store
                .save_user_session(&rebuilt)
                .map_err(|error| format!("user session rebuild: {error}"))?;
        }
        Ok(())
    }
}
