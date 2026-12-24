//! A store from before alerts, opened by a bridge that has them.

use super::*;
use crate::thread::MessageOption;
use crate::tracker::Assignee;

/// Take away everything alerts wrote, as if this store had never known them.
const BEFORE_ALERTS: &str = "
DELETE FROM alerts; DELETE FROM alert_watches; DELETE FROM alert_notices;
DELETE FROM alert_conditions; DELETE FROM meta WHERE key='alerts_backfill';";

impl World {
    fn offers(&mut self, agent_id: &str) -> String {
        let thread = &mut self.found(agent_id).thread;
        let options = ["Yes", "No"].iter().enumerate();
        let options = options
            .map(|(at, label)| MessageOption {
                id: format!("option-{}", at + 1),
                label: (*label).into(),
                message: None,
            })
            .collect();
        let id = thread.post_agent_offering("Ship it?", options, NOW, false);
        self.save();
        id
    }

    fn comment(&self, task: &Task, id: &str, pending: bool) {
        let comment = serde_json::json!({
            "id": id, "task_id": task.id, "author": by("agent-1"), "body": "Which one?",
            "mentions_user": true, "ask_pending": pending, "created_at": NOW,
        });
        self.store.connection().execute(
            "INSERT OR REPLACE INTO tracker_comments(id,task_id,created_at,record) VALUES(?1,?2,?3,?4)",
            rusqlite::params![id, task.id, NOW, comment.to_string()],
        ).unwrap();
    }

    fn forget_alerts(&self) {
        self.store
            .connection()
            .execute_batch(BEFORE_ALERTS)
            .unwrap();
    }

    fn open_ids(&self) -> Vec<String> {
        let connection = self.store.connection();
        let mut statement = connection
            .prepare("SELECT id FROM alerts WHERE state='open' ORDER BY id")
            .unwrap();
        let ids = statement.query_map([], |row| row.get(0)).unwrap();
        ids.collect::<Result<_, _>>().unwrap()
    }

    fn silent_and_the_users(&self) {
        for id in self.open_ids() {
            assert_eq!(self.alert(&id).holder, AlertHolder::User, "{id}");
            assert_eq!(self.store.alert_push(&id).unwrap(), None, "{id}");
        }
        for kind in [AlertNoticeKind::Handed, AlertNoticeKind::Taken] {
            assert_eq!(self.told(kind), [""; 0]);
        }
    }
}

/// An open offer on a muted agent, a pending ask on a muted task beside an
/// answered one, and a task assigned to the user.
fn before_alerts() -> (World, Vec<String>) {
    let mut world = World::new();
    world.agent("agent-1", Some("project-1"), AttentionLevel::Muted);
    world.agent("agent-2", None, AttentionLevel::Messages);
    world.agent("agent-3", None, AttentionLevel::Messages);
    let offer = world.offers("agent-1");
    world.offers("agent-2");
    let thread = &mut world.found("agent-2").thread;
    thread.post_user("Something else.", None, NOW);
    world.found("agent-3").start_error = Some("No such binary.".into());
    world.save();
    let asked = world.task(by("agent-1"), AttentionLevel::Muted, LevelSetBy::Build);
    let mut mine = Task::drafted(PROJECT, "Try it", Actor::User, NOW);
    mine.assignee = Some(Assignee::User);
    let mine = world.store.create_tracker_task(mine, &[]).unwrap();
    world.forget_alerts();
    world.comment(&asked, "tc-1", true);
    world.comment(&asked, "tc-2", false);
    let mut expected = vec![
        format!("al-agent-1-{offer}"),
        format!("al-hands-on-{}-1", mine.id),
        "al-tc-1".to_string(),
    ];
    expected.sort();
    (world, expected)
}

#[test]
fn what_was_waiting_becomes_an_alert_and_nothing_else_does() {
    let (world, expected) = before_alerts();
    let world = world.reopened();
    assert_eq!(world.open_ids(), expected);
    world.silent_and_the_users();
}

#[test]
fn opening_again_repeats_nothing_and_reopens_nothing() {
    let (world, _) = before_alerts();
    let world = world.reopened();
    let ask = world.alert("al-tc-1");
    world.end(&ask, "op", &Actor::User, cleared()).unwrap();
    let left = world.open_ids();

    let world = world.reopened();

    assert_eq!(world.open_ids(), left);
    assert_eq!(world.alert("al-tc-1").state, AlertState::Cleared);
}

#[test]
fn an_upgrade_stopped_after_any_batch_finishes_without_losing_a_question() {
    for batches in 1..4 {
        let (world, expected) = before_alerts();
        for _ in 0..batches {
            world.store.migrate_one_alert_batch().unwrap();
        }
        let world = world.reopened();
        assert_eq!(world.open_ids(), expected, "stopped after {batches}");
        world.silent_and_the_users();
    }
}

#[test]
fn a_failure_from_before_the_upgrade_is_not_news_after_it() {
    let (world, _) = before_alerts();
    let mut world = world.reopened();
    world.save();
    assert!(world
        .store
        .load_alert("al-start-failed-agent-3-1")
        .unwrap()
        .is_none());

    world.found("agent-3").start_error = None;
    world.save();
    world.found("agent-3").start_error = Some("Gone again.".into());
    world.save();
    let raised = world.alert("al-start-failed-agent-3-2");
    assert_eq!(
        world.store.alert_push(&raised.id).unwrap(),
        Some(AlertPush::Raised)
    );
}

#[test]
fn a_migrated_alert_follows_its_next_level_change() {
    let (world, _) = before_alerts();
    let mut world = world.reopened();
    let offer = world
        .open_ids()
        .into_iter()
        .find(|id| id.starts_with("al-agent-1-"));
    let offer = offer.unwrap();

    world.set_level("agent-1", AttentionLevel::Messages);
    assert_eq!(world.alert(&offer).holder, AlertHolder::User);
    world.set_level("agent-1", AttentionLevel::Muted);
    assert_eq!(world.alert(&offer).holder, agent_holder("project-1"));
}
