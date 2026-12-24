//! The change feed behind the `alerts.changed` push. The alert service
//! publishes each committed change once; a session that falls behind is told
//! which projects to list again instead of what it missed.

use crate::alert::Alert;
use crate::api::v1::alerts::AlertsChanged;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::broadcast;

/// How many changes a slow session may fall behind before it lists again.
const BACKLOG: usize = 64;

/// The newest revision published for each project.
type Latest = Arc<Mutex<BTreeMap<String, u64>>>;

pub(in crate::app) struct AlertFeed {
    sender: broadcast::Sender<Arc<Value>>,
    latest: Latest,
    /// How many open alerts the user holds on each agent's row, so building a
    /// row reads no database.
    open: Mutex<BTreeMap<String, u64>>,
}

impl Default for AlertFeed {
    fn default() -> Self {
        Self {
            sender: broadcast::channel(BACKLOG).0,
            latest: Arc::default(),
            open: Mutex::default(),
        }
    }
}

impl AlertFeed {
    pub(in crate::app) fn open_on(&self, agent_id: &str) -> u64 {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.get(agent_id).copied().unwrap_or_default()
    }

    /// Take the counts as they are now. The agents whose count moved.
    pub(super) fn recount(&self, now: BTreeMap<String, u64>) -> Vec<String> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        let before = std::mem::replace(&mut *open, now);
        let agents: BTreeSet<&String> = before.keys().chain(open.keys()).collect();
        agents
            .into_iter()
            .filter(|agent| before.get(*agent) != open.get(*agent))
            .cloned()
            .collect()
    }

    pub(super) fn publish(&self, project_id: &str, revision: u64, alerts: &[Alert]) {
        self.latest
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(project_id.to_owned(), revision);
        let push = serde_json::json!(AlertsChanged::new(project_id, revision, alerts));
        let _ = self.sender.send(Arc::new(push));
    }

    /// The pushes published from now on.
    pub(in crate::app) fn subscribe(&self) -> AlertPushes {
        AlertPushes {
            receiver: self.sender.subscribe(),
            latest: Arc::clone(&self.latest),
            missed: VecDeque::new(),
        }
    }
}

pub(in crate::app) struct AlertPushes {
    receiver: broadcast::Receiver<Arc<Value>>,
    latest: Latest,
    missed: VecDeque<Value>,
}

impl AlertPushes {
    /// The next push, or `None` once the feed is gone.
    pub(in crate::app) async fn next(&mut self) -> Option<Value> {
        if let Some(missed) = self.missed.pop_front() {
            return Some(missed);
        }
        match self.receiver.recv().await {
            Ok(push) => Some(Value::clone(&push)),
            Err(broadcast::error::RecvError::Lagged(_)) => {
                self.receiver = self.receiver.resubscribe();
                self.missed = self.everything_missed();
                self.missed.pop_front()
            }
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }

    fn everything_missed(&self) -> VecDeque<Value> {
        self.latest
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .map(|(project, revision)| serde_json::json!(AlertsChanged::missed(project, *revision)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_session_that_falls_behind_is_told_to_list_each_project_again() {
        let feed = AlertFeed::default();
        let mut slow = feed.subscribe();
        for revision in 1..=(BACKLOG as u64 + 5) {
            feed.publish("proj-1", revision, &[]);
        }
        feed.publish("proj-2", 100, &[]);

        for (project, revision) in [("proj-1", BACKLOG as u64 + 5), ("proj-2", 100)] {
            let push = slow.next().await.unwrap();
            assert_eq!(push["project_id"], project);
            assert_eq!(push["revision"], revision);
            assert_eq!(push["truncated"], true);
        }
        feed.publish("proj-1", 101, &[]);
        let push = slow.next().await.unwrap();
        assert_eq!(
            (&push["revision"], &push["truncated"]),
            (&101.into(), &false.into())
        );
    }

    #[test]
    fn a_recount_names_the_agents_whose_number_moved() {
        let feed = AlertFeed::default();
        let counts = |rows: &[(&str, u64)]| {
            rows.iter()
                .map(|(agent, count)| ((*agent).to_owned(), *count))
                .collect::<BTreeMap<_, _>>()
        };
        assert_eq!(feed.recount(counts(&[("a", 1), ("b", 2)])), ["a", "b"]);
        assert_eq!(feed.recount(counts(&[("b", 2), ("c", 1)])), ["a", "c"]);
        assert_eq!((feed.open_on("a"), feed.open_on("b")), (0, 2));
    }

    #[tokio::test]
    async fn a_dropped_feed_ends_its_sessions() {
        let feed = AlertFeed::default();
        let mut session = feed.subscribe();
        drop(feed);
        assert_eq!(session.next().await, None);
    }
}
