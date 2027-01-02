use super::*;
use serde_json::json;

fn change(watch: &str, resource: &str, size: usize) -> Frame {
    Frame::changed(
        watch,
        resource,
        Delta::complete(
            "before",
            "after",
            &json!({"items": ["é".repeat(size)], "removed": []}),
        ),
    )
}

fn decode(frame: &PendingFrame) -> Value {
    serde_json::from_str(frame.text()).unwrap()
}

#[test]
fn complete_delta_is_bounded_by_encoded_utf8_and_advances_both_cursors() {
    let body = |len| json!({"items": ["x".repeat(len)], "removed": []});
    let overhead = serde_json::to_vec(&body(0)).unwrap().len();
    let exact = body(MAX_DATA_BYTES - overhead);
    let oversized = body(MAX_DATA_BYTES - overhead + 1);
    assert!(Delta::complete("before", "after", &exact).is_some());
    assert!(Delta::complete("before", "after", &oversized).is_none());
    assert!(Delta::complete("", "after", &exact).is_none());
    let queue = Queue::new(4, 128 * 1024);
    assert!(queue.push(change("task", "/v2/tasks/t9/timeline", 1)));
    assert!(queue.push(change(
        "chat",
        "/v2/threads/t9/messages",
        MAX_DATA_BYTES / 2
    )));
    let Top::Frame(first) = queue.take() else {
        panic!("first frame missing")
    };
    assert_eq!(decode(&first)["before"], "before");
    assert_eq!(decode(&first)["after"], "after");
    assert_eq!(decode(&first)["data"]["items"], json!(["é"]));
    let Top::Frame(second) = queue.take() else {
        panic!("second frame missing")
    };
    assert_eq!(
        decode(&second),
        json!({
            "type": "changed", "subscription": "chat", "resource": "/v2/threads/t9/messages",
        })
    );
}

#[test]
fn overlapping_pending_changes_collapse_to_a_link_in_fifo_order() {
    let queue = Queue::new(3, 1024);
    assert!(queue.push(change("first", "/a", 300)));
    assert!(queue.push(change("second", "/a", 1)));
    assert!(queue.push(change("first", "/a", 300)));
    assert!(queue.push(change("first", "/a", 300)));
    // The displaced large frame releases its bytes, and the second watch is independent.
    assert!(queue.push(change("first", "/b", 300)));
    let Top::Frame(first) = queue.take() else {
        panic!("first frame missing")
    };
    assert_eq!(
        decode(&first),
        json!({"type": "changed", "subscription": "first", "resource": "/a"})
    );
    let Top::Frame(second) = queue.take() else {
        panic!("second frame missing")
    };
    assert_eq!(decode(&second)["subscription"], "second");
    assert!(decode(&second).get("data").is_some());
}

#[test]
fn stalled_frame_keeps_its_charge_and_only_its_own_queue_resets() {
    let queues: Vec<_> = (0..10).map(|_| Queue::new(1, 1024)).collect();
    let slow = &queues[0];
    assert!(slow.push(change("watch", "/a", 1)));
    let Top::Frame(stalled) = slow.take() else {
        panic!("frame missing")
    };
    assert!(!slow.push(change("watch", "/b", 1)));
    assert!(matches!(slow.take(), Top::Reset));
    assert!(matches!(slow.take(), Top::Closed));
    for queue in &queues[1..] {
        assert!(queue.push(change("watch", "/a", 1)));
        let Top::Frame(frame) = queue.take() else {
            panic!("other connection did not advance")
        };
        assert_eq!(decode(&frame)["resource"], "/a");
    }
    drop(stalled);
}

#[test]
fn removing_a_watch_releases_pending_bytes_and_fences_tombstoned_output() {
    let queue = Queue::new(3, 1024);
    assert!(queue.push(change("removed", "/a", 300)));
    assert!(queue.push(change("kept", "/b", 1)));
    queue.remove_watch("removed");
    assert!(queue.push(change("kept", "/c", 300)));
    let Top::Frame(first) = queue.take() else {
        panic!("frame missing")
    };
    assert_eq!(decode(&first)["resource"], "/b");
    queue.close();
    assert!(matches!(queue.take(), Top::Closed));
    assert!(!queue.push(change("kept", "/d", 1)));
}
