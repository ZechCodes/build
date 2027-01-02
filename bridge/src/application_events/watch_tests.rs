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

#[test]
fn application_event_watch_keeps_accepting_ids_after_hundreds_of_rotations() {
    let watches = Watches::default();
    let queue = Queue::new(8, 4096);
    let target = Target::Task {
        task_id: "task".into(),
    };
    let anchor = "watch-seq:1";
    watches.begin(anchor, target.clone(), None).unwrap();
    watches.confirm(anchor);
    let mut retired_token = None;
    for sequence in 2..=600 {
        let id = format!("watch-seq:{sequence}");
        let Install::New(token) = watches.begin(&id, target.clone(), None).unwrap() else {
            panic!("the new watch should have its own registration");
        };
        watches.confirm(&id);
        assert_eq!(watches.remove(&id), Some(token.clone()));
        assert!(matches!(
            watches.begin(&id, target.clone(), None),
            Err(WatchError::Conflict)
        ));
        retired_token = Some(token);
    }
    {
        let retained = watches.0.lock().unwrap();
        assert_eq!(retained.active.len(), 1);
        assert!(retained.opaque_retired.is_empty());
        assert!(retained.recent_retired.len() <= RETIRED_SEQUENCE_WINDOW as usize);
    }
    assert!(matches!(
        watches.begin(anchor, target.clone(), None),
        Ok(Install::Existing)
    ));
    assert!(matches!(
        watches.begin("watch-seq:2", target.clone(), None),
        Err(WatchError::Conflict)
    ));
    watches.begin("watch-seq:601", target, None).unwrap();
    watches.confirm("watch-seq:601");
    let stale = json!({"type":"changes","subscription_id":retired_token,
        "items":[{"entity_id":"project","tasks":{"task_ids":["task"]}}]});
    assert!(watches.publish(&stale, &queue));
    assert!(matches!(queue.take(), Top::Empty));
}

#[test]
fn application_event_watch_handles_out_of_order_registrations_and_fences_retired_ids() {
    let watches = Watches::default();
    let target = Target::Task {
        task_id: "task".into(),
    };
    watches.begin("watch-seq:4", target.clone(), None).unwrap();
    watches.confirm("watch-seq:4");
    assert!(watches.remove("watch-seq:4").is_some());
    assert!(watches.remove("watch-seq:900").is_none());
    assert!(matches!(
        watches.begin("watch-seq:3", target.clone(), None),
        Ok(Install::New(_))
    ));
    assert!(matches!(
        watches.begin("watch-seq:5", target, None),
        Ok(Install::New(_))
    ));
}

#[test]
fn application_event_watch_keeps_opaque_id_and_active_watch_limits() {
    let watches = Watches::default();
    let target = Target::Task {
        task_id: "task".into(),
    };
    for number in 0..MAX_IDS_PER_BINDING {
        let id = format!("opaque-{number}");
        watches.begin(&id, target.clone(), None).unwrap();
        assert!(watches.remove(&id).is_some());
    }
    assert!(matches!(
        watches.begin("opaque-extra", target.clone(), None),
        Err(WatchError::Full)
    ));
    assert!(matches!(
        watches.begin("opaque-0", target.clone(), None),
        Err(WatchError::Conflict)
    ));
    for sequence in 1..=MAX_WATCHES_PER_BINDING {
        let id = format!("watch-seq:{sequence}");
        watches.begin(&id, target.clone(), None).unwrap();
    }
    let full = format!("watch-seq:{}", MAX_WATCHES_PER_BINDING + 1);
    assert!(matches!(
        watches.begin(&full, target, None),
        Err(WatchError::Full)
    ));
}
