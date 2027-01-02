use super::*;
use crate::application_events::Frame;
use serde_json::json;

#[test]
fn flush_before_install_reply_is_kept_even_if_no_other_change_arrives() {
    let watches = Watches::default();
    let queue = Queue::new(8, 4096);
    let target = Target::Task {
        task_id: "last".into(),
    };
    let Install::New(token) = watches.begin("task", target.clone(), None).unwrap() else {
        panic!("watch occupied")
    };
    let notification = json!({
        "type": "changes", "subscription_id": token,
        "items": [{"entity_id": "project", "tasks": {"task_ids": ["last"], "truncated": false}}],
    });
    assert!(watches.publish(&notification, &queue));
    assert!(matches!(
        watches.begin("task", target.clone(), None),
        Err(WatchError::Conflict)
    ));
    watches.confirm("task");
    assert!(matches!(
        watches.begin("task", target, None),
        Ok(Install::Existing)
    ));
    let Top::Frame(frame) = queue.take() else {
        panic!("the change raced ahead of the reply")
    };
    assert_eq!(
        serde_json::from_str::<Value>(frame.text()).unwrap(),
        json!({
            "type": "changed", "subscription": "task", "resource": "/v2/tasks/last/timeline?include=task",
        })
    );
}

#[test]
fn truncation_invalidates_an_open_task_omitted_from_the_first_two_hundred_ids() {
    let watches = Watches::default();
    let queue = Queue::new(8, 4096);
    let Install::New(token) = watches
        .begin(
            "task",
            Target::Task {
                task_id: "201".into(),
            },
            None,
        )
        .unwrap()
    else {
        panic!("watch occupied")
    };
    let mut notification = json!({
        "type": "changes", "subscription_id": token,
        "items": [{"entity_id": "project", "tasks": {"task_ids": (1..=200).map(|id| id.to_string()).collect::<Vec<_>>(), "truncated": false}}],
    });
    watches.confirm("task");
    assert!(watches.publish(&notification, &queue));
    assert!(matches!(queue.take(), Top::Empty));
    notification["items"][0]["tasks"]["truncated"] = true.into();
    assert!(watches.publish(&notification, &queue));
    assert!(matches!(queue.take(), Top::Frame(_)));
}

#[test]
fn removed_watch_ids_are_not_reused_and_late_bus_events_are_ignored() {
    let watches = Watches::default();
    let queue = Queue::new(8, 4096);
    let target = Target::Agent {
        agent_id: "agent".into(),
    };
    let Install::New(token) = watches
        .begin("agent", target.clone(), Some("owner".into()))
        .unwrap()
    else {
        panic!("watch occupied")
    };
    watches.confirm("agent");
    assert!(queue.push(Frame::changed("agent", "/v2/agents/agent", None)));
    assert_eq!(watches.remove("agent").as_deref(), Some(token.as_str()));
    queue.remove_watch("agent");
    assert!(matches!(
        watches.begin("agent", target, Some("owner".into())),
        Err(WatchError::Conflict)
    ));
    assert!(watches.publish(&json!({"type":"changes", "subscription_id":token, "items":[{"entity_id":"agent", "state":{}}]}), &queue));
    assert!(matches!(queue.take(), Top::Empty));
}
