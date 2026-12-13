//! The copy a durable write takes of a conversation's own record must not
//! carry its resident items: those are written row by row, and copying a
//! since-boot history on every commit grew each owner commit with uptime.
use super::*;

fn resident_thread() -> Thread {
    let mut thread = Thread::new("run-copy");
    thread.post_user("please look", None, "2026-12-13T12:00:00Z");
    for n in 0..5 {
        thread.push_event(
            ThreadEventKind::ToolUse,
            Some(format!("tool {n}")),
            None,
            None,
            "2026-12-13T12:01:00Z",
        );
    }
    thread.post_agent("done looking", None, "2026-12-13T12:02:00Z");
    thread.adopt_stored_tail(thread.items[2..].to_vec(), 9, thread.last_sequence());
    thread
}

#[test]
fn an_item_free_copy_keeps_every_other_field() {
    let thread = resident_thread();
    let mut expected = thread.clone();
    expected.items.clear();

    let copy = thread.clone_without_items();

    assert!(copy.items.is_empty());
    assert_eq!(copy, expected);
}
