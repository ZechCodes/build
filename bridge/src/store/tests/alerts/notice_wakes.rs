//! Which stored notices still owe their agent a wake.

use super::*;
use crate::thread::NoticeWake;

const OWNER: &str = "project-1";

impl World {
    /// Build tells `agent` about these alerts, or about something else.
    fn notify(&mut self, agent: &str, body: &str, about: &[AlertNotice]) {
        let thread = &mut self.found(agent).thread;
        thread.post_user_from_build(body, NOW);
        thread.settle_alert_notices(about.iter().map(AlertNotice::receipt).collect());
        thread.wake_for_last_message(NoticeWake::settled(agent));
        self.save();
    }

    /// Tell the owner everything of `kind` it is owed.
    fn notify_owner(&mut self, kind: AlertNoticeKind, body: &str) {
        let owed = self.store.alert_notices(kind, 0).unwrap();
        assert!(!owed.is_empty());
        self.notify(OWNER, body, &owed);
    }

    /// `worker-1` is muted, so what it asks goes to the owner.
    fn with_muted_worker() -> Self {
        let mut world = Self::new();
        world.agent("worker-1", Some(OWNER), AttentionLevel::Muted);
        world
    }

    fn hand_over(&mut self, id: &str) -> Alert {
        let ask = in_thread("worker-1", by("worker-1"), ask());
        let alert = self.raise(NewAlert {
            id: id.into(),
            ..ask
        });
        assert_eq!(alert.holder, agent_holder(OWNER));
        alert
    }

    fn user_clears(&self, alert: &Alert, operation: &str) {
        self.end(alert, operation, &Actor::User, cleared()).unwrap();
    }

    fn reads(&mut self, agent: &str) {
        self.found(agent).thread.read_unread(NOW);
        self.save();
    }

    fn waiting(&self) -> Vec<(String, String)> {
        let waiting = self.store.waiting_notices().unwrap().into_iter();
        waiting
            .map(|notice| (notice.wake.agent_id, notice.message.body))
            .collect()
    }

    fn rows(&self) -> i64 {
        let connection = self.store.writer_for_test();
        connection
            .query_row("SELECT COUNT(*) FROM notice_wakes", [], |row| row.get(0))
            .unwrap()
    }
}

fn owner_waits_for(body: &str) -> Vec<(String, String)> {
    vec![(OWNER.into(), body.into())]
}

#[test]
fn a_notice_waits_until_its_agent_reads_it() {
    let mut world = World::new();
    world.notify(OWNER, "Task #1 moved.", &[]);
    let mut world = world.reopened();
    assert_eq!(world.waiting(), owner_waits_for("Task #1 moved."));

    world.reads(OWNER);
    assert_eq!(world.waiting(), []);
    world.store.prune_delivered_notice_wakes().unwrap();
    assert_eq!(world.rows(), 0, "what was given is forgotten");
}

#[test]
fn a_message_that_wakes_nobody_is_not_kept() {
    let mut world = World::new();
    let thread = &mut world.found(OWNER).thread;
    thread.post_user_from_build("The bridge restarted.", NOW);
    world.save();
    assert_eq!(world.waiting(), []);
    assert_eq!(world.rows(), 0);
}

#[test]
fn saving_a_conversation_again_keeps_one_row_for_a_notice() {
    let mut world = World::new();
    world.notify(OWNER, "Task #1 moved.", &[]);
    world.save();
    assert_eq!(world.rows(), 1);
}

#[test]
fn an_awaited_notice_is_still_awaited_after_a_restart() {
    let mut world = World::new();
    let thread = &mut world.found(OWNER).thread;
    thread.post_user_from_build("Yes.", NOW);
    thread.wake_for_last_message(NoticeWake::at_once(OWNER));
    world.save();
    let waiting = world.reopened().store.waiting_notices().unwrap();
    assert_eq!(waiting[0].wake, NoticeWake::at_once(OWNER));
}

#[test]
fn an_ask_waits_only_while_its_owner_holds_it() {
    let mut world = World::with_muted_worker();
    let alert = world.hand_over("al-1");
    world.notify_owner(AlertNoticeKind::Handed, "An ask for you.");
    assert_eq!(world.waiting(), owner_waits_for("An ask for you."));

    world.user_clears(&alert, "op-1");
    assert_eq!(world.waiting(), []);

    world.notify_owner(AlertNoticeKind::Taken, "It ended.");
    assert_eq!(world.waiting(), [], "told both at once, nothing is left");
}

#[test]
fn an_owner_that_read_the_ask_waits_to_hear_it_ended() {
    let mut world = World::with_muted_worker();
    let alert = world.hand_over("al-1");
    world.notify_owner(AlertNoticeKind::Handed, "An ask for you.");
    world.reads(OWNER);
    world.user_clears(&alert, "op-1");
    world.notify_owner(AlertNoticeKind::Taken, "It ended.");
    assert_eq!(world.waiting(), owner_waits_for("It ended."));
}

#[test]
fn a_notice_of_two_asks_waits_while_one_is_held() {
    let mut world = World::with_muted_worker();
    let first = world.hand_over("al-1");
    let second = world.hand_over("al-2");
    world.notify_owner(AlertNoticeKind::Handed, "Two asks for you.");
    world.user_clears(&first, "op-1");
    assert_eq!(world.waiting(), owner_waits_for("Two asks for you."));
    world.user_clears(&second, "op-2");
    assert_eq!(world.waiting(), []);
}

#[test]
fn the_agent_that_asked_waits_to_hear_the_answer() {
    let mut world = World::new();
    let alert = world.ask(OWNER);
    world.user_clears(&alert, "op-1");
    let owed = world.owed();
    world.notify(OWNER, "The user dismissed it.", &owed);
    assert_eq!(world.waiting(), owner_waits_for("The user dismissed it."));
}
