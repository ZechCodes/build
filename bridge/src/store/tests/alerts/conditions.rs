//! What Build raises itself, and when it takes it back.

use super::*;
use crate::store::DeliveryIntent;
use crate::thread::{git_action_failure, SessionLoss, ThreadEventKind};
use crate::tracker::Assignee;
use serde_json::json;

const LATER: &str = "2026-08-21T10:05:00Z";

fn watched_agent() -> World {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Messages);
    world
}

impl World {
    fn event(&mut self, kind: ThreadEventKind, said: &str) {
        let thread = &mut self.found("agent-1").thread;
        thread.push_event(kind, Some(said.into()), None, None, NOW);
        self.save();
    }

    fn start_error(&mut self, error: Option<&str>) {
        self.found("agent-1").start_error = error.map(Into::into);
        self.save();
    }

    fn state(&self, id: &str) -> Option<AlertState> {
        self.store.load_alert(id).unwrap().map(|alert| alert.state)
    }

    fn clear(&self, id: &str) {
        let alert = self.alert(id);
        self.end(&alert, "op-clear", &Actor::User, cleared())
            .unwrap();
    }

    /// A muted task an agent filed, assigned to the user.
    fn users_task(&self, set_by: LevelSetBy) -> Task {
        let mut task = Task::drafted(PROJECT, "Try the build", by("agent-1"), NOW);
        task.set_level(AttentionLevel::Muted, set_by);
        task.assignee = Some(Assignee::User);
        self.store.create_tracker_task(task, &[]).unwrap()
    }

    fn save_task(&self, task: &Task) {
        self.store
            .save_tracker_task_activity(task, &[], &[])
            .unwrap();
    }

    /// Write a review's rows the way the review code does: touch, then write.
    fn review_row(&self, task: &Task, sql: &str, values: &[&str]) {
        let write = self.store.in_transaction(|tx| {
            crate::store::sync::touch_task(tx, &task.id, false)?;
            tx.execute(sql, rusqlite::params_from_iter(values))?;
            Ok(())
        });
        write.unwrap();
    }

    fn review_status(&self, task: &Task, status: &str) {
        let record = json!({"mode": "pull_request", "pull_request": {"status": status}});
        self.review_row(
            task,
            "INSERT OR REPLACE INTO reviews VALUES(?1,'workspace',1,?2)",
            &[&task.id, &record.to_string()],
        );
    }
}

fn withdrawn_because(alert: &Alert, reason: WithdrawReason) -> bool {
    let resolution = alert.resolution.as_ref();
    resolution.is_some_and(|it| it.reason == Some(reason) && it.by == Actor::Build)
}

#[test]
fn a_crash_is_an_update_that_ends_when_the_agent_runs_again() {
    let mut world = watched_agent();
    world.event(ThreadEventKind::RunFailed, "The harness exited with 1.");

    let crash = world.alert("al-crashed-agent-1-1");
    assert_eq!(crash.kind, AlertKind::Update);
    assert_eq!(crash.raised_by, Actor::Build);
    assert_eq!(crash.text, "The harness exited with 1.");
    assert_eq!(
        world.store.alert_push(&crash.id).unwrap(),
        Some(AlertPush::Raised)
    );

    world.event(ThreadEventKind::RunStarted, "");
    let ended = world.alert(&crash.id);
    assert!(withdrawn_because(&ended, WithdrawReason::ConditionEnded));
}

#[test]
fn a_session_dying_mid_turn_is_a_crash_and_one_build_ended_is_not() {
    let mut world = watched_agent();
    for ended in [
        "Build restarted; the agent can pick this up again.",
        SessionLoss::Closed.summary(),
        SessionLoss::BuildStopped.summary(),
    ] {
        world.event(ThreadEventKind::Interrupted, ended);
        assert_eq!(world.state("al-crashed-agent-1-1"), None, "{ended}");
    }
    world.event(ThreadEventKind::Interrupted, SessionLoss::Died.summary());
    let crash = world.alert("al-crashed-agent-1-1");
    assert_eq!(crash.text, SessionLoss::Died.summary());
}

#[test]
fn a_git_action_that_failed_is_not_the_agent_crashing() {
    let mut world = watched_agent();
    let said = git_action_failure("push", "remote rejected");
    world.event(ThreadEventKind::RunFailed, &said);
    assert_eq!(world.state("al-crashed-agent-1-1"), None);
}

#[test]
fn work_that_began_after_a_crash_ends_it_and_the_crashed_turn_does_not() {
    let mut world = watched_agent();
    world.found("agent-1").working_since = Some(NOW.into());
    world.event(ThreadEventKind::RunFailed, "Lost.");
    world.save();
    assert_eq!(world.state("al-crashed-agent-1-1"), Some(AlertState::Open));

    world.found("agent-1").working_since = Some(LATER.into());
    world.save();
    assert_eq!(
        world.state("al-crashed-agent-1-1"),
        Some(AlertState::Withdrawn)
    );
}

#[test]
fn a_cleared_condition_stays_cleared_until_it_ends_and_comes_back() {
    let mut world = watched_agent();
    world.start_error(Some("No such binary."));
    world.clear("al-start-failed-agent-1-1");
    let mut world = world.reopened();
    world.start_error(Some("No such binary, again."));
    assert_eq!(world.state("al-start-failed-agent-1-2"), None);

    world.start_error(None);
    assert_eq!(
        world.state("al-start-failed-agent-1-1"),
        Some(AlertState::Cleared)
    );
    world.start_error(Some("No such binary."));
    assert_eq!(
        world.state("al-start-failed-agent-1-2"),
        Some(AlertState::Open)
    );
}

#[test]
fn a_start_declined_because_the_work_is_over_is_no_failure() {
    let mut world = watched_agent();
    world.start_error(Some(crate::agent::START_DECLINED_SESSION_OVER));
    assert_eq!(world.state("al-start-failed-agent-1-1"), None);
}

#[test]
fn a_usage_limit_is_raised_once_and_never_beside_a_crash() {
    let mut world = watched_agent();
    world.event(ThreadEventKind::RunFailed, "Limit reached.");
    for _ in 0..2 {
        world
            .store
            .usage_exhausted(RUN, "agent-1", "Limit reached.")
            .unwrap();
    }
    world.event(ThreadEventKind::RunFailed, "Limit reached.");

    assert_eq!(
        world.state("al-crashed-agent-1-1"),
        Some(AlertState::Withdrawn)
    );
    assert_eq!(world.state("al-crashed-agent-1-2"), None);
    assert_eq!(
        world.state("al-usage-exhausted-agent-1-1"),
        Some(AlertState::Open)
    );

    world.store.usage_restored("agent-1").unwrap();
    assert_eq!(
        world.state("al-usage-exhausted-agent-1-1"),
        Some(AlertState::Withdrawn)
    );
}

#[test]
fn changing_the_agents_model_ends_its_usage_limit() {
    let mut world = watched_agent();
    world
        .store
        .usage_exhausted(RUN, "agent-1", "Limit reached.")
        .unwrap();
    world.save();
    assert_eq!(
        world.state("al-usage-exhausted-agent-1-1"),
        Some(AlertState::Open)
    );

    world.found("agent-1").choice.model = Some("another".into());
    world.save();
    assert_eq!(
        world.state("al-usage-exhausted-agent-1-1"),
        Some(AlertState::Withdrawn)
    );
}

#[test]
fn a_task_assigned_to_the_user_is_theirs_on_a_muted_task_and_pushes() {
    let world = watched_agent();
    let task = world.users_task(LevelSetBy::Agent);

    let ask = world.alert(&format!("al-hands-on-{}-1", task.id));

    assert_eq!(ask.kind, AlertKind::Ask);
    assert!(ask.options.is_empty());
    assert_eq!(ask.holder, AlertHolder::User);
    assert_eq!(
        world.store.alert_push(&ask.id).unwrap(),
        Some(AlertPush::Raised)
    );
}

#[test]
fn a_task_the_user_muted_is_still_theirs_but_silent() {
    let world = watched_agent();
    let task = world.users_task(LevelSetBy::User);
    let ask = world.alert(&format!("al-hands-on-{}-1", task.id));
    assert_eq!(ask.holder, AlertHolder::User);
    assert_eq!(world.store.alert_push(&ask.id).unwrap(), None);
}

#[test]
fn finishing_or_reassigning_a_task_takes_builds_ask_back() {
    let world = watched_agent();
    for finish in [true, false] {
        let mut task = world.users_task(LevelSetBy::Agent);
        if finish {
            task.status = "done".into();
        } else {
            task.assignee = Some(Assignee::Agent {
                agent_id: "agent-1".into(),
            });
        }
        world.save_task(&task);
        let ask = world.alert(&format!("al-hands-on-{}-1", task.id));
        assert!(withdrawn_because(&ask, WithdrawReason::ConditionEnded));
    }
}

#[test]
fn a_review_waits_for_the_user_until_they_give_a_verdict() {
    let world = watched_agent();
    let task = world.users_task(LevelSetBy::Agent);
    world.review_status(&task, "open");
    let first = format!("al-review-waits-{}-1", task.id);
    assert_eq!(world.state(&first), Some(AlertState::Open));
    assert_eq!(
        world.state(&format!("al-hands-on-{}-1", task.id)),
        Some(AlertState::Withdrawn)
    );

    world.review_status(&task, "changes_requested");
    assert_eq!(world.state(&first), Some(AlertState::Withdrawn));

    world.review_status(&task, "open");
    let second = format!("al-review-waits-{}-2", task.id);
    assert_eq!(world.state(&second), Some(AlertState::Open));
}

#[test]
fn a_verdict_that_could_not_be_delivered_is_raised_until_it_is() {
    let world = watched_agent();
    let task = world.task(by("agent-1"), AttentionLevel::Messages, LevelSetBy::Agent);
    world.review_status(&task, "changes_requested");
    let deliver = |state: &str| {
        let record = json!({"revision": 1, "error": "The author is gone."});
        world.review_row(
            &task,
            "INSERT OR REPLACE INTO review_verdict_deliveries
             VALUES('tc-9','op-9',?1,?2,'2026-08-21','2026-08-21',?3)",
            &[&task.id, state, &record.to_string()],
        );
    };
    let id = format!("al-review-undelivered-{}-1", task.id);
    deliver("pending");
    assert_eq!(world.state(&id), None);
    deliver("failed");
    assert_eq!(world.alert(&id).text, "The author is gone.");
    assert_eq!(world.alert(&id).kind, AlertKind::Update);
    deliver("delivered");
    assert_eq!(world.state(&id), Some(AlertState::Withdrawn));

    deliver("failed");
    deliver("pending");
    let again = format!("al-review-undelivered-{}-2", task.id);
    assert_eq!(
        world.state(&again),
        Some(AlertState::Open),
        "trying again is not delivering it"
    );
    deliver("failed");
    world.review_status(&task, "closed");
    assert_eq!(world.state(&again), Some(AlertState::Withdrawn));
}

#[test]
fn a_revision_that_could_not_be_delivered_is_raised_too() {
    let world = watched_agent();
    let task = world.task(by("agent-1"), AttentionLevel::Messages, LevelSetBy::Agent);
    world.review_status(&task, "open");
    world.review_row(
        &task,
        "INSERT INTO review_revision_dispatches(task_id,snapshot_id,previous_snapshot_id,number,state,error)
         VALUES(?1,'snap-2','snap-1',2,'failed','No reviewer.')",
        &[&task.id],
    );
    let id = format!("al-review-undelivered-{}-1", task.id);
    assert_eq!(world.alert(&id).text, "No reviewer.");
}

#[test]
fn removing_an_agent_forgets_its_conditions_and_leaves_what_build_said() {
    let mut world = watched_agent();
    world.start_error(Some("No such binary."));
    world.remove("agent-1");
    assert_eq!(
        world.state("al-start-failed-agent-1-1"),
        Some(AlertState::Open)
    );
    let connection = world.store.connection();
    let left: i64 = connection
        .query_row("SELECT COUNT(*) FROM alert_conditions", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(left, 0);
}

/// A task handed to an agent Build could not start.
struct Handed {
    world: World,
    task: Task,
}

impl Handed {
    fn new() -> Self {
        let world = watched_agent();
        let task = world.task(by("agent-1"), AttentionLevel::Messages, LevelSetBy::Agent);
        Self { world, task }
    }

    fn assign(&self) -> DeliveryIntent {
        let intent = DeliveryIntent {
            id: String::new(),
            task_id: self.task.id.clone(),
            project_path: self.task.project_path.clone(),
            generation: 0,
            target: json!({"kind": "new_workspace"}),
            actor: Actor::User,
            sender: None,
            note: None,
            operation_id: String::new(),
            state: "queued".into(),
            reservation: json!(null),
            admitted: None,
            error: None,
        };
        let accepted = self
            .world
            .store
            .accept_delivery_intent(&self.task, &[], intent);
        accepted.unwrap()
    }

    fn fail(&self, intent: &DeliveryIntent, why: &str) {
        let store = &self.world.store;
        assert!(store
            .fail_delivery_intent(&intent.id, intent.generation, why)
            .unwrap());
    }

    fn alert_id(&self, episode: usize) -> String {
        format!("al-start-failed-{}-{episode}", self.task.id)
    }
}

#[test]
fn a_start_with_no_agent_to_show_for_it_is_raised_on_the_task() {
    let handed = Handed::new();
    let intent = handed.assign();
    handed.fail(&intent, "No such binary.");

    let alert = handed.world.alert(&handed.alert_id(1));
    assert_eq!(alert.text, "No such binary.");
    assert_eq!(alert.kind, AlertKind::Update);
    assert!(
        matches!(&alert.source, AlertSource::Task { task_id, .. } if *task_id == handed.task.id)
    );

    let retried = handed
        .world
        .store
        .retry_delivery_intent(&intent.id)
        .unwrap();
    assert_eq!(
        handed.world.state(&alert.id),
        Some(AlertState::Open),
        "it has not started"
    );
    handed.fail(&retried, "Still no such binary.");
    assert_eq!(handed.world.state(&handed.alert_id(2)), None);

    handed.assign();
    let ended = handed.world.alert(&alert.id);
    assert!(withdrawn_because(&ended, WithdrawReason::ConditionEnded));
}

#[test]
fn a_start_that_failed_after_its_agent_was_made_is_raised_on_the_agent() {
    let handed = Handed::new();
    let intent = handed.assign();
    let made = json!({"agent_id": "agent-1"});
    let store = &handed.world.store;
    store
        .checkpoint_delivery_intent(&intent.id, intent.generation, made, None)
        .unwrap();
    handed.fail(&intent, "The workspace is gone.");
    let alert = handed.world.alert(&handed.alert_id(1));
    assert!(matches!(&alert.source, AlertSource::Agent { agent_id, .. } if agent_id == "agent-1"));
}
