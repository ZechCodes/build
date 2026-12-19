//! The lane's reconcile waiters: a refused subscribe leaves nothing behind,
//! a later request for the same subscription is never withdrawn by an
//! earlier one's expiry, and the tracking empties as waiters are settled.

use super::*;
use crate::app::AppMutex;
use crate::execution::session::Opening;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver as Replies};

const WAIT: Duration = Duration::from_millis(300);
const PROMPT: Duration = Duration::from_secs(5);

struct Fixture {
    _temp: tempfile::TempDir,
    state: Arc<AppMutex>,
    control: Arc<SessionControl>,
    released: Arc<AtomicBool>,
}

impl Fixture {
    /// A lane whose reconcile passes stop until [`Self::release`].
    fn holding_passes() -> Self {
        Self::with_wait(WAIT)
    }
    fn with_wait(wait: Duration) -> Self {
        let temp = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(temp.path(), "main", true, "unused.sock").shared();
        let released = Arc::new(AtomicBool::new(false));
        let held = Arc::clone(&released);
        let services = {
            let app = state.lock().unwrap();
            app.watchers().hold_passes(Arc::new(move || {
                while !held.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }));
            app.session_control_services(&state)
        };
        let control = SessionControl::start_with(services, 8, wait);
        Self {
            _temp: temp,
            state,
            control,
            released,
        }
    }

    fn passing() -> Self {
        let fixture = Self::with_wait(2 * PROMPT);
        fixture.release();
        fixture
    }

    fn release(&self) {
        self.released.store(true, Ordering::Release);
    }

    fn send(&self, sender: &SessionSender, id: &str, method: &str, params: Value) {
        let frame = Frame {
            session_id: sender.session_id().into(),
            message_id: id.into(),
            frame_type: "data".into(),
            sender: "client".into(),
            created_at: String::new(),
            payload: json!({"id": id, "method": method, "params": params}),
        };
        assert!(self
            .control
            .offer(sender, &frame, WaitTimer::start())
            .is_ok());
    }

    fn held(&self, session_id: &str) -> Vec<(String, bool)> {
        let bus = self.state.lock().unwrap().changes();
        bus.list(session_id)
            .into_iter()
            .map(|spec| (spec.id.clone(), spec.kinds.needs_worktree()))
            .collect()
    }

    fn tracked(&self) -> usize {
        let waiting = self.control.reconciles.waiting.lock().unwrap();
        waiting.latest.len() + waiting.len()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.release();
    }
}

/// A session with an event binding, whose replies arrive on the receiver.
fn session(session_id: &str, binding: u64) -> (SessionSender, Replies<Value>) {
    let (replies, received) = channel();
    let replies = Mutex::new(replies);
    let sender = SessionSender::legacy(
        session_id,
        Opening::new(),
        Arc::new(move |payload| replies.lock().unwrap().send(payload).is_ok()),
    )
    .bound(binding, Arc::new(|| true), Arc::new(Mutex::new(())));
    (sender, received)
}

fn subscription(id: &str, kind: &str) -> Value {
    json!({
        "subscription_id": id,
        "scope": {"kind": "all"},
        "kinds": [kind],
        "mode": "realtime",
    })
}

fn reply(received: &Replies<Value>, id: &str) -> Value {
    loop {
        let reply = received
            .recv_timeout(PROMPT)
            .unwrap_or_else(|_| panic!("{id} was not answered within {PROMPT:?}"));
        if reply["id"] == id {
            return reply;
        }
    }
}

fn is_busy(reply: &Value) -> bool {
    reply["ok"] == false && reply["error_code"] == "busy"
}

#[test]
fn an_expired_waiter_is_refused_busy_and_its_registration_withdrawn() {
    let fixture = Fixture::holding_passes();
    let (client, received) = session("client", 1);

    fixture.send(
        &client,
        "sub",
        "changes.subscribe",
        subscription("s-git", "git"),
    );
    let refused = reply(&received, "sub");

    assert!(is_busy(&refused), "{refused}");
    assert_eq!(
        fixture.held("client"),
        vec![],
        "a refused subscribe holds nothing"
    );
    assert_eq!(fixture.tracked(), 0, "the expired waiter is forgotten");
}

#[test]
fn expiry_keeps_a_registration_the_same_binding_made_again() {
    let fixture = Fixture::holding_passes();
    let (client, received) = session("client", 1);

    fixture.send(
        &client,
        "first",
        "changes.subscribe",
        subscription("s", "git"),
    );
    fixture.send(
        &client,
        "again",
        "changes.subscribe",
        subscription("s", "state"),
    );
    assert_eq!(reply(&received, "again")["ok"], true);
    let refused = reply(&received, "first");

    assert!(is_busy(&refused), "{refused}");
    assert_eq!(fixture.held("client"), vec![("s".to_string(), false)]);
    assert_eq!(fixture.tracked(), 0);
}

#[test]
fn expiry_keeps_a_registration_a_newer_binding_made() {
    let fixture = Fixture::holding_passes();
    let (old, old_replies) = session("client", 1);
    let (new, new_replies) = session("client", 2);

    fixture.send(&old, "old", "changes.subscribe", subscription("s", "git"));
    fixture.send(&new, "new", "changes.subscribe", subscription("s", "state"));
    assert_eq!(reply(&new_replies, "new")["ok"], true);
    let refused = reply(&old_replies, "old");

    assert!(is_busy(&refused), "{refused}");
    assert!(
        fixture.held("client").contains(&("s".to_string(), false)),
        "{:?}",
        fixture.held("client")
    );
    assert_eq!(fixture.tracked(), 0);
}

#[test]
fn an_answered_pass_forgets_its_waiters() {
    let fixture = Fixture::passing();
    let (client, received) = session("client", 1);

    fixture.send(
        &client,
        "sub",
        "changes.subscribe",
        subscription("s-git", "git"),
    );
    let answered = reply(&received, "sub");

    assert_eq!(answered["ok"], true, "{answered}");
    assert_eq!(answered["result"]["subscription_id"], "s-git");
    assert_eq!(fixture.held("client"), vec![("s-git".to_string(), true)]);
    assert_eq!(fixture.tracked(), 0);
}

#[test]
fn a_panicking_request_does_not_stop_the_next_greeting() {
    let fixture = Fixture::passing();
    let (client, received) = session("client", 1);
    let first = AtomicBool::new(true);
    let client = client.bound(
        1,
        Arc::new(move || {
            assert!(!first.swap(false, Ordering::AcqRel), "failed event check");
            true
        }),
        Arc::new(Mutex::new(())),
    );
    fixture.send(
        &client,
        "bad",
        "changes.subscribe",
        subscription("s", "state"),
    );
    assert_eq!(reply(&received, "bad")["error"], "handler failed");
    fixture.send(&client, "next", "session.hello", json!({}));
    assert_eq!(reply(&received, "next")["ok"], true);
}

#[test]
fn a_panicking_pass_withdraws_the_subscription_and_the_next_pass_succeeds() {
    let fixture = Fixture::passing();
    let (client, received) = session("client", 1);
    let first = AtomicBool::new(true);
    fixture
        .state
        .lock()
        .unwrap()
        .watchers()
        .hold_passes(Arc::new(move || {
            assert!(!first.swap(false, Ordering::AcqRel), "failed pass");
        }));
    fixture.send(
        &client,
        "bad",
        "changes.subscribe",
        subscription("s", "git"),
    );
    assert!(is_busy(&reply(&received, "bad")));
    assert!(fixture.held("client").is_empty());
    assert_eq!(fixture.tracked(), 0);

    fixture.send(
        &client,
        "next",
        "changes.subscribe",
        subscription("s", "git"),
    );
    assert_eq!(reply(&received, "next")["ok"], true);
    assert_eq!(fixture.held("client"), vec![("s".to_string(), true)]);
}

#[tokio::test]
async fn greetings_do_not_wake_worktree_watchers() {
    let fixture = Fixture::passing();
    let watchers = fixture.state.lock().unwrap().watchers();
    watchers.take_wake();
    let (client, received) = session("client", 1);
    for id in ["first", "second"] {
        fixture.send(&client, id, "session.hello", json!({}));
        assert_eq!(reply(&received, id)["ok"], true);
    }
    assert!(!watchers.take_wake());
}

#[test]
fn failed_pass_preserves_a_superseding_subscription() {
    let fixture = Fixture::passing();
    let (sender, received) = session("client", 1);
    let (started, entered) = channel();
    let (release, resume) = channel();
    let resume = Mutex::new(resume);
    fixture
        .state
        .lock()
        .unwrap()
        .watchers()
        .hold_passes(Arc::new(move || {
            started.send(()).unwrap();
            resume.lock().unwrap().recv_timeout(PROMPT).unwrap();
            panic!("pass failed after replacement");
        }));
    fixture.send(
        &sender,
        "old",
        "changes.subscribe",
        subscription("s", "git"),
    );
    entered.recv_timeout(PROMPT).unwrap();
    fixture.send(
        &sender,
        "new",
        "changes.subscribe",
        subscription("s", "state"),
    );
    assert_eq!(reply(&received, "new")["ok"], true);
    release.send(()).unwrap();
    assert!(is_busy(&reply(&received, "old")));
    assert_eq!(fixture.held("client"), vec![("s".to_string(), false)]);
    assert_eq!(fixture.tracked(), 0);
}

#[test]
fn poisoned_waiter_bookkeeping_does_not_stop_reconnects() {
    let fixture = Fixture::passing();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = fixture.control.reconciles.waiting.lock().unwrap();
        panic!("interrupted waiter");
    }));
    let (client, received) = session("client", 1);
    fixture.send(
        &client,
        "next",
        "changes.subscribe",
        subscription("s", "git"),
    );
    assert_eq!(reply(&received, "next")["ok"], true);
}
