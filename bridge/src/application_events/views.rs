//! Complete, bounded deltas of authorized application views.

use std::{collections::BTreeMap, sync::Arc};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{watch::Target, Delta};

pub(crate) type ReadView = Arc<dyn Fn(&Target) -> Option<ReadSnapshot> + Send + Sync>;

pub(crate) struct ReadSnapshot {
    view: Arc<Snapshot>,
    valid: Box<dyn Fn() -> bool + Send + Sync>,
}

impl ReadSnapshot {
    pub(crate) fn new(view: Snapshot, valid: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self {
            view: Arc::new(view),
            valid: Box::new(valid),
        }
    }

    pub(crate) fn current(&self) -> Option<Arc<Snapshot>> {
        (self.valid)().then(|| self.view.clone())
    }
}

pub(crate) struct Snapshot {
    cursor: String,
    items: Vec<Value>,
    task: Option<Value>,
    older: Option<Value>,
    has_more: Option<bool>,
    incarnation: Option<Value>,
}

impl Snapshot {
    pub(crate) fn task(snapshot: &Value) -> Option<Self> {
        if snapshot["status"] != "ok" || snapshot.get("next_page").is_some() {
            return None;
        }
        let record = snapshot["records"].as_array()?.first()?;
        if record["kind"] != "task_head" || record["member"] == false {
            return None;
        }
        let row = &record["row"];
        Some(Self {
            cursor: snapshot["cursor"].as_str()?.to_owned(),
            items: row["timeline"].as_array()?.clone(),
            task: Some(row.get("task")?.clone()),
            older: row.get("next_cursor").cloned(),
            has_more: row["has_more"].as_bool(),
            incarnation: row.get("timeline_incarnation").cloned(),
        })
    }

    pub(crate) fn agent(agent: &str, row: &Value) -> Option<Self> {
        let record = row["agents"]
            .as_array()?
            .iter()
            .find(|record| record["id"] == agent)?;
        let raw = serde_json::to_vec(record).ok()?;
        let cursor = format!("agent-{:x}", Sha256::digest(raw));
        Some(Self {
            cursor,
            items: vec![record.clone()],
            task: None,
            older: None,
            has_more: None,
            incarnation: None,
        })
    }

    pub(crate) fn response(self) -> Value {
        let mut value = json!({"items":self.items,"sync_cursor":self.cursor});
        if let Some(task) = self.task {
            value["task"] = task;
            value["next_cursor"] = self.older.unwrap_or(Value::Null);
            value["has_more"] = json!(self.has_more.unwrap_or(false));
            value["timeline_incarnation"] = self.incarnation.unwrap_or(Value::Null);
        }
        value
    }

    pub(crate) fn delta<'a>(&'a self, next: &'a Self) -> Option<Delta<'a>> {
        if self.older != next.older
            || self.has_more != next.has_more
            || self.incarnation != next.incarnation
        {
            return None;
        }
        let old = index(&self.items)?;
        let new = index(&next.items)?;
        let items: Vec<_> = next
            .items
            .iter()
            .filter(|row| old.get(row["id"].as_str().unwrap_or_default()).copied() != Some(*row))
            .collect();
        let removed: Vec<_> = old
            .keys()
            .filter(|id| !new.contains_key(*id))
            .copied()
            .collect();
        let mut data = json!({"items":items,"removed":removed});
        if let Some(task) = &next.task {
            data["task"] = task.clone();
        }
        Delta::complete(&self.cursor, &next.cursor, &data)
    }
}

fn index(rows: &[Value]) -> Option<BTreeMap<&str, &Value>> {
    let mut indexed = BTreeMap::new();
    for row in rows {
        if indexed.insert(row["id"].as_str()?, row).is_some() {
            return None;
        }
    }
    Some(indexed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn application_event_task_view_carries_the_new_comment_and_removes_displaced_rows() {
        let make = |cursor, timeline| {
            Snapshot::task(&json!({"status":"ok","cursor":cursor,"records":[{
                "kind":"task_head","member":true,"row":{"task":{"id":"task"},"timeline":timeline},
            }]}))
            .unwrap()
        };
        let before = make("t1", json!([{"id":"old"}, {"id":"held"}]));
        let after = make(
            "t2",
            json!([{"id":"held"}, {"id":"new","body":"Looks good"}]),
        );
        let delta = before.delta(&after).unwrap();
        let frame = crate::application_events::Frame::changed(
            "task",
            "/v2/tasks/task/timeline?include=task",
            Some(delta),
        )
        .into_payload();
        assert_eq!(frame["before"], "t1");
        assert_eq!(frame["after"], "t2");
        assert_eq!(
            frame["data"],
            json!({"items":[{"id":"new","body":"Looks good"}], "removed":["old"], "task":{"id":"task"}})
        );
    }

    #[test]
    fn application_event_task_head_sends_a_link_when_the_oldest_row_moves() {
        let make = |first: u64, last: u64, older: Option<&str>, cursor: &str| {
            let timeline: Vec<_> = (first..=last)
                .map(|row| json!({"id": row.to_string()}))
                .collect();
            Snapshot::task(&json!({"status":"ok","cursor":cursor,"records":[{
                "kind":"task_head","member":true,"row":{
                    "task":{"id":"task"},"timeline":timeline,"has_more":older.is_some(),"next_cursor":older,
                    "timeline_incarnation":"timeline",
                },
            }]}))
            .unwrap()
        };
        for (before, after) in [
            (make(1, 50, None, "t1"), make(2, 51, Some("older-2"), "t2")),
            (
                make(2, 51, Some("older-2"), "t2"),
                make(3, 52, Some("older-3"), "t3"),
            ),
        ] {
            assert!(before.delta(&after).is_none());
        }
    }

    #[test]
    fn application_event_agent_view_carries_the_exact_status_read_row() {
        let old = Snapshot::agent(
            "agent",
            &json!({"agents":[{"id":"agent","state":"working"}]}),
        )
        .unwrap();
        let current = json!({"id":"agent","state":"waiting"});
        let next = Snapshot::agent("agent", &json!({"agents":[current]})).unwrap();
        let event = crate::application_events::Frame::changed(
            "agent",
            "/v2/agents/agent",
            old.delta(&next),
        )
        .into_payload();
        assert_eq!(event["data"]["items"], json!([current]));
        assert_eq!(event["after"], next.response()["sync_cursor"]);
    }
}
