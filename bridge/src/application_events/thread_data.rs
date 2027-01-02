//! Convert complete published message tails into the v2 GET representation.

use super::Delta;
use crate::{
    api::v2::threads::{Changes, Identity, Seek},
    changes::ThreadTip,
    thread::ThreadItem,
};
use serde_json::Value;

pub(super) struct ThreadData {
    before: String,
    after: String,
    body: Value,
}

impl ThreadData {
    pub(super) fn delta(&self) -> Option<Delta<'_>> {
        Delta::complete(&self.before, &self.after, &self.body)
    }
}

pub(super) fn complete(database: &str, thread: &str, tip: &Value) -> Option<ThreadData> {
    let tip: ThreadTip = serde_json::from_value(tip.clone()).ok()?;
    let before = tip.since_sequence?;
    let after = tip.last_sequence;
    if tip.thread_id.as_deref()? != thread
        || before >= after
        || before
            < tip
                .history_start_sequence
                .unwrap_or_default()
                .saturating_sub(1)
    {
        return None;
    }
    let rows: Vec<ThreadItem> = tip
        .items
        .into_iter()
        .map(serde_json::from_value)
        .collect::<Result<_, _>>()
        .ok()?;
    if rows.is_empty() || rows.iter().any(|row| row.latest_sequence() > after) {
        return None;
    }
    let identity = Identity {
        database,
        thread,
        generation: tip.thread_generation_revision?,
    };
    let changes = Changes::messages(&rows);
    Some(ThreadData {
        before: identity.encode(Seek::Change { after: before }),
        after: identity.encode(Seek::Change { after }),
        body: serde_json::to_value(changes).ok()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application_events::{
        watch::{Install, Target, ThreadChange, Watches},
        Queue, Top,
    };
    use futures_util::FutureExt;
    use serde_json::json;

    #[test]
    fn thread_watch_carries_small_complete_changes_in_the_get_projection() {
        let mut thread = crate::thread::Thread::for_agent("agent");
        thread.post_user("review", None, "2026-01-01T00:00:00Z");
        thread.post_agent("ready", None, "2026-01-01T00:00:01Z");
        let watches = Watches::default();
        let queue = Queue::new(8, 65536);
        let target = Target::Thread {
            thread_id: thread.id.clone(),
            kinds: vec![ThreadChange::Messages],
        };
        let Install::New(token) = watches
            .begin("chat", target.clone(), Some("owner".into()))
            .unwrap()
        else {
            panic!("watch occupied")
        };
        let tip = ThreadTip {
            thread_id: Some(thread.id.clone()),
            thread_generation_revision: Some(0),
            last_sequence: 2,
            since_sequence: Some(1),
            agent_id: "agent".into(),
            items: vec![serde_json::to_value(&thread.items[1]).unwrap()],
            ..Default::default()
        };
        let notification = json!({"type": "changes", "subscription_id": token, "items": [{"entity_id": "owner", "thread": [tip]}]});
        assert!(watches.publish_with_data(&notification, &queue, Some("db")));
        let Some(Top::Frame(frame)) = queue.next().now_or_never() else {
            panic!("no update")
        };
        let payload: Value = serde_json::from_str(frame.text()).unwrap();
        let identity = Identity {
            database: "db",
            thread: &thread.id,
            generation: 0,
        };
        assert_eq!(
            payload["before"],
            identity.encode(Seek::Change { after: 1 })
        );
        assert_eq!(payload["after"], identity.encode(Seek::Change { after: 2 }));
        assert_eq!(
            payload["data"],
            serde_json::to_value(Changes::messages(&thread.items[1..])).unwrap()
        );
    }
}
