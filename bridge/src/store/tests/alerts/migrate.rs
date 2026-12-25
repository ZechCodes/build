//! A store from before alerts, opened by a bridge that has them.

use super::*;
use crate::thread::{MessageOption, ThreadEventKind};
use crate::tracker::{Assignee, TaskEvent, TaskEventKind};

const LATER: &str = "2026-08-21T10:05:00Z";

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
/// answered one, and a task assigned to the user, which is no question.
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
    world.store.create_tracker_task(mine, &[]).unwrap();
    world.forget_alerts();
    world.comment(&asked, "tc-1", true);
    world.comment(&asked, "tc-2", false);
    let mut expected = vec![format!("al-agent-1-{offer}"), "al-tc-1".to_string()];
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

/// The upgrade writes an old unwatch down as the user's choice (#559). The task
/// was muted already, so what was waiting there stays with the user, silently.
#[test]
fn recording_an_old_unwatch_leaves_a_migrated_alert_with_the_user() {
    let (world, expected) = before_alerts();
    let world = world.reopened();
    let ask = world.alert("al-tc-1");
    let AlertSource::Task { task_id, .. } = &ask.source else {
        panic!("{ask:?}");
    };
    let stored = || world.store.load_tracker_task(task_id).unwrap().unwrap();
    let kind = TaskEventKind::Unwatched;
    let unwatched = TaskEvent::new(task_id, Actor::User, kind, serde_json::json!({}), NOW);
    world
        .store
        .save_tracker_task_activity(&stored(), &[], &[unwatched])
        .unwrap();
    // `before_alerts` also leaves a task of the user's, which the move takes.
    world.store.follow_work_for_the_user().unwrap();

    let chosen = (AttentionLevel::Muted, LevelSetBy::User);
    assert_eq!(stored().level_and_chooser(), chosen);
    assert_eq!(world.open_ids(), expected);
    world.silent_and_the_users();
}

/// What only the newer bridge writes.
const ALERT_TABLES: [&str; 4] = [
    "alerts",
    "alert_watches",
    "alert_notices",
    "alert_conditions",
];

impl World {
    /// Do `work` as an older bridge would: every row is written but none of the
    /// alert tables, then the store is opened by this one again.
    fn through_an_older_bridge(mut self, work: impl FnOnce(&mut Self)) -> Self {
        self.each_alert_table(|table| {
            format!("CREATE TEMP TABLE kept_{table} AS SELECT * FROM main.{table};")
        });
        work(&mut self);
        self.each_alert_table(|table| {
            format!(
                "DELETE FROM main.{table}; INSERT INTO main.{table} SELECT * FROM kept_{table};
                 DROP TABLE temp.kept_{table};"
            )
        });
        self.reopened()
    }

    fn each_alert_table(&self, sql: impl Fn(&str) -> String) {
        let connection = self.store.connection();
        for table in ALERT_TABLES {
            connection.execute_batch(&sql(table)).unwrap();
        }
    }

    fn state_of(&self, id: &str) -> AlertState {
        self.alert(id).state
    }
}

fn already_upgraded() -> World {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Messages);
    world
}

#[test]
fn a_question_an_older_bridge_took_becomes_an_alert_that_can_be_dismissed() {
    let world = already_upgraded();
    let task = world.task(by("agent-1"), AttentionLevel::Muted, LevelSetBy::Build);
    let mut offer = String::new();
    let world = world.through_an_older_bridge(|world| {
        world.comment(&task, "tc-1", true);
        offer = world.offers("agent-1");
    });

    let mut expected = [format!("al-agent-1-{offer}"), "al-tc-1".to_string()];
    expected.sort();
    assert_eq!(world.open_ids(), expected);
    world.silent_and_the_users();
    let dismissed = world.store.dismiss_task_ask(PROJECT, &task.id, "tc-1", NOW);
    dismissed.unwrap();
    assert_eq!(world.state_of("al-tc-1"), AlertState::Cleared);
}

#[test]
fn a_question_that_ended_under_an_older_bridge_is_closed_quietly() {
    let mut world = already_upgraded();
    let task = world.task(by("agent-1"), AttentionLevel::Messages, LevelSetBy::User);
    let offer = world.offers("agent-1");
    let world = world.through_an_older_bridge(|world| world.comment(&task, "tc-1", true));
    let offered = format!("al-agent-1-{offer}");
    assert_eq!(world.open_ids().len(), 2);

    let world = world.through_an_older_bridge(|world| {
        world.comment(&task, "tc-1", false);
        let choice = crate::thread::OptionChoice {
            message_id: offer,
            option_ids: vec!["option-2".into()],
        };
        let thread = &mut world.found("agent-1").thread;
        thread.post_option_reply(&choice, NOW).unwrap();
        thread.post_agent("On it.", None, NOW);
        world.save();
    });

    assert_eq!(world.open_ids(), [""; 0]);
    assert_eq!(world.state_of("al-tc-1"), AlertState::Cleared);
    let answered = world.alert(&offered);
    assert_eq!(answered.state, AlertState::Answered);
    assert_eq!(answered.resolution.unwrap().option_ids, ["option-2"]);
    assert_eq!(world.told(AlertNoticeKind::Resolved), [""; 0]);
}

#[test]
fn a_crash_the_agent_came_back_from_under_an_older_bridge_ends() {
    let mut world = already_upgraded();
    let thread = &mut world.found("agent-1").thread;
    thread.push_event(
        ThreadEventKind::RunFailed,
        Some("Lost.".into()),
        None,
        None,
        NOW,
    );
    world.save();
    let crash = "al-crashed-agent-1-1";
    let world = world.reopened();
    assert_eq!(world.state_of(crash), AlertState::Open, "nothing changed");

    let world = world.through_an_older_bridge(|world| {
        let thread = &mut world.found("agent-1").thread;
        thread.push_event(ThreadEventKind::RunStarted, None, None, None, LATER);
        world.save();
    });
    assert_eq!(world.state_of(crash), AlertState::Withdrawn);
}

/// Older bridges raised these beside every assignment to the user (#533).
#[test]
fn an_older_bridges_asks_about_assigned_work_are_taken_back_and_nobody_is_told() {
    let world = already_upgraded();
    let task = world.task(by("agent-1"), AttentionLevel::Messages, LevelSetBy::Agent);
    let own = world.raise(on_task(&task, by("agent-1"), ask()));
    let ids = ["hands-on", "review-waits"].map(|kind| format!("al-{kind}-{}-1", task.id));

    for (kind, id) in ["hands-on", "review-waits"].iter().zip(&ids) {
        let mut raised = on_task(&task, Actor::Build, ask());
        raised.id = id.clone();
        world.raise(raised);
        world
            .store
            .connection()
            .execute(
                "INSERT INTO alert_conditions VALUES(?1,?2,1,1,?3,NULL)",
                [task.id.as_str(), kind, NOW],
            )
            .unwrap();
    }
    let world = world.reopened();

    for id in &ids {
        let taken_back = world.alert(id);
        assert_eq!(taken_back.state, AlertState::Withdrawn);
        assert_eq!(taken_back.resolution.unwrap().by, Actor::Build);
    }
    assert_eq!(world.state_of(&own.id), AlertState::Open, "an agent's own");
    assert_eq!(world.told(AlertNoticeKind::Resolved), [""; 0]);
    let left: i64 = world
        .store
        .connection()
        .query_row("SELECT COUNT(*) FROM alert_conditions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(left, 0);
}

#[test]
fn an_older_bridges_new_title_shows_on_the_alerts_raised_there() {
    let world = already_upgraded();
    let task = world.task(Actor::User, AttentionLevel::Messages, LevelSetBy::User);
    let asked = world.raise(on_task(&task, by("agent-1"), ask()));
    let world = world.through_an_older_bridge(|world| {
        let mut task = world.store.load_tracker_task(&task.id).unwrap().unwrap();
        task.title = "Cut the second release".into();
        world
            .store
            .save_tracker_task_activity(&task, &[], &[])
            .unwrap();
    });
    assert_eq!(world.alert(&asked.id).title, "Cut the second release");
}

#[test]
fn opening_with_nothing_to_catch_up_on_writes_nothing() {
    let (world, expected) = before_alerts();
    let world = world.reopened();
    assert_eq!(world.open_ids(), expected);
    let revision = world.store.alert_revision().unwrap();
    let before = world.store.total_changes();
    world.store.migrate_one_alert_batch().unwrap();
    world.store.catch_up_alerts().unwrap();
    assert_eq!(world.store.total_changes(), before);
    assert_eq!(world.store.alert_revision().unwrap(), revision);
}

/// The pages in the frames a write-ahead log has from `start` on.
fn pages_logged(wal: &[u8], start: usize) -> Vec<u32> {
    let number = |at: usize| u32::from_be_bytes(wal[at..at + 4].try_into().unwrap());
    let frame = number(8) as usize + 24;
    (start..wal.len()).step_by(frame).map(number).collect()
}

/// A save always writes its run and agents again. With nothing new in them,
/// SQLite leaves the rows' pages alone and logs only pages of the indexes those
/// two tables had before alerts: 3 pages here, 12,360 bytes. Alerts add none.
#[test]
fn a_save_or_an_open_that_changes_nothing_adds_no_alert_pages() {
    let (world, _) = before_alerts();
    let world = world.reopened();
    let wal = world.dir.path().join("build.db-wal");
    world.save();
    let settled = std::fs::read(&wal).unwrap().len();
    world.save();
    let log = std::fs::read(&wal).unwrap();
    let written = pages_logged(&log, settled);
    assert!(!written.is_empty(), "the log was started over");

    let written_to: std::collections::BTreeSet<String> = {
        let connection = world.store.connection();
        let mut owner = connection
            .prepare("SELECT name FROM dbstat WHERE pageno=?1")
            .unwrap();
        let named = |page: &u32| owner.query_row([page], |row| row.get(0)).unwrap();
        written.iter().map(named).collect()
    };
    let before_alerts = [
        "agents",
        "agents_by_conversation",
        "agents_by_owner",
        "implementations",
        "implementations_by_task",
    ];
    assert!(
        written_to
            .iter()
            .all(|name| before_alerts.contains(&name.as_str())),
        "{written_to:?}"
    );
    world.store.catch_up_alerts().unwrap();
    let after = std::fs::read(&wal).unwrap().len();
    assert_eq!(after, log.len(), "an idle catch-up");
}
