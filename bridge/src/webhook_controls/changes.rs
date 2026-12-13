//! The registry's change feed, behind the `webhooks.changed` push. Every
//! committed hook change is published once, naming what changed and the
//! registry revision it left; a listener that falls behind hears one
//! truncated change instead of the ones it missed, and re-reads every scope.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::broadcast;

use crate::changes::WEBHOOKS_CHANGED_EVENT;

/// How many changes a slow listener may fall behind before it is truncated.
const BACKLOG: usize = 64;

/// What moved: the hooks of one project, or with `truncated`, anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebhookChange {
    pub project_id: Option<String>,
    pub hook_ids: Vec<String>,
    pub revision: u64,
    pub truncated: bool,
}

impl WebhookChange {
    fn truncated(revision: u64) -> Self {
        Self {
            project_id: None,
            hook_ids: Vec::new(),
            revision,
            truncated: true,
        }
    }

    /// The whole `webhooks.changed` push for a session of `bridge_epoch`.
    pub fn payload(&self, bridge_epoch: &str) -> Value {
        json!({
            "type": WEBHOOKS_CHANGED_EVENT,
            "project_id": self.project_id,
            "hook_ids": self.hook_ids,
            "revision": self.revision,
            "truncated": self.truncated,
            "bridge_epoch": bridge_epoch,
        })
    }
}

pub struct WebhookChangeFeed {
    sender: broadcast::Sender<WebhookChange>,
    latest: Arc<AtomicU64>,
}

impl Default for WebhookChangeFeed {
    fn default() -> Self {
        Self {
            sender: broadcast::channel(BACKLOG).0,
            latest: Arc::default(),
        }
    }
}

impl WebhookChangeFeed {
    pub(super) fn publish(&self, project_id: &str, hook_ids: Vec<String>, revision: u64) {
        self.latest.fetch_max(revision, Ordering::Relaxed);
        let _ = self.sender.send(WebhookChange {
            project_id: Some(project_id.to_owned()),
            hook_ids,
            revision,
            truncated: false,
        });
    }

    /// Changes published from now on.
    pub fn subscribe(&self) -> WebhookChanges {
        WebhookChanges {
            receiver: self.sender.subscribe(),
            latest: Arc::clone(&self.latest),
        }
    }
}

pub struct WebhookChanges {
    receiver: broadcast::Receiver<WebhookChange>,
    latest: Arc<AtomicU64>,
}

impl WebhookChanges {
    /// The next change, or `None` once the feed is gone.
    pub async fn next(&mut self) -> Option<WebhookChange> {
        match self.receiver.recv().await {
            Ok(change) => Some(change),
            Err(broadcast::error::RecvError::Lagged(_)) => {
                self.receiver = self.receiver.resubscribe();
                Some(WebhookChange::truncated(
                    self.latest.load(Ordering::Relaxed),
                ))
            }
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_listener_that_falls_behind_hears_one_truncated_change() {
        let feed = WebhookChangeFeed::default();
        let mut slow = feed.subscribe();
        for revision in 1..=(BACKLOG as u64 + 5) {
            feed.publish("proj-1", vec!["hk_1".into()], revision);
        }

        let caught_up = slow.next().await.unwrap();
        assert_eq!(caught_up, WebhookChange::truncated(BACKLOG as u64 + 5));
        feed.publish("proj-1", vec!["hk_2".into()], 100);
        assert_eq!(slow.next().await.unwrap().hook_ids, ["hk_2"]);
    }

    #[test]
    fn the_payload_matches_the_settings_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../fixtures/webhooks/settings-v1.json"))
                .unwrap();
        let events = fixture["events"].as_array().unwrap();
        let epoch = events[0]["bridge_epoch"].as_str().unwrap();
        let named = WebhookChange {
            project_id: Some("project-synthetic".into()),
            hook_ids: vec!["hook-synthetic-1".into()],
            revision: 8,
            truncated: false,
        };
        assert_eq!(named.payload(epoch), events[0]);
        assert_eq!(WebhookChange::truncated(1001).payload(epoch), events[1]);
    }

    #[tokio::test]
    async fn a_dropped_feed_ends_its_listeners() {
        let feed = WebhookChangeFeed::default();
        let mut listener = feed.subscribe();
        drop(feed);
        assert_eq!(listener.next().await, None);
    }
}
