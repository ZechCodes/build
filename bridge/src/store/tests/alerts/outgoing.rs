//! What a commit leaves to be sent, and when it stops being due.

use super::*;

#[test]
fn a_new_alert_is_due_on_the_phone_once() {
    let world = World::new();
    let alert = world.ask("project-1");

    let unsent = world.store.alerts_unsent().unwrap();
    assert_eq!(unsent.len(), 1);
    assert_eq!(unsent[0].alert, alert);

    let revision = world.store.alert_revision().unwrap();
    assert_eq!(
        world.store.claim_alert_pushes(unsent.clone()).unwrap(),
        unsent
    );
    assert_eq!(world.store.claim_alert_pushes(unsent).unwrap(), []);
    assert_eq!(world.store.alerts_unsent().unwrap(), []);
    // Sending one changes nothing an app shows.
    assert_eq!(world.store.alert_revision().unwrap(), revision);
}

#[test]
fn an_alert_that_ended_after_it_was_read_is_not_sent() {
    let world = World::new();
    let alert = world.ask("project-1");
    let unsent = world.store.alerts_unsent().unwrap();

    world.end(&alert, "op-1", &Actor::User, cleared()).unwrap();

    assert_eq!(world.store.claim_alert_pushes(unsent).unwrap(), []);
}

#[test]
fn a_push_not_yet_sent_survives_a_restart() {
    let world = World::new();
    world.ask("project-1");

    let world = world.reopened();

    assert_eq!(world.store.alerts_unsent().unwrap().len(), 1);
}

#[test]
fn a_notice_settles_with_the_message_that_carries_it() {
    let mut world = World::new();
    let alert = world.ask("project-1");
    let answer = chosen(&["option-1"], None);
    world.end(&alert, "op-1", &Actor::User, answer).unwrap();
    let notices = world
        .store
        .alert_notices(AlertNoticeKind::Resolved, 0)
        .unwrap();
    assert_eq!(notices.len(), 1);

    let thread = &mut world.found("project-1").thread;
    thread.post_alert_answer("message-39", &["option-1".into()], "Yes".into(), NOW);
    thread.settle_alert_notices(vec![notices[0].receipt()]);
    world.save();

    assert_eq!(world.told(AlertNoticeKind::Resolved), Vec::<String>::new());
    assert_eq!(
        world.alert(&alert.id).resolution.unwrap().option_ids,
        ["option-1"]
    );
}

#[test]
fn muting_before_the_phone_heard_leaves_nothing_to_send() {
    let mut world = World::new();
    let alert = world.ask("project-1");
    world.set_level("project-1", AttentionLevel::Muted);
    assert_eq!(world.alert(&alert.id).holder, AlertHolder::User);
    assert_eq!(world.store.alert_push(&alert.id).unwrap(), None);
    assert_eq!(world.store.alerts_unsent().unwrap(), []);
}

#[test]
fn muting_a_task_given_to_the_user_before_the_phone_heard_cancels_it() {
    let world = World::new();
    let mut task = Task::drafted(PROJECT, "Try the build", by("project-1"), NOW);
    task.set_level(AttentionLevel::Muted, LevelSetBy::Build);
    task.assignee = Some(crate::tracker::Assignee::User);
    let mut task = world.store.create_tracker_task(task, &[]).unwrap();
    let id = format!("al-hands-on-{}-1", task.id);
    assert_eq!(
        world.store.alert_push(&id).unwrap(),
        Some(AlertPush::Raised)
    );

    task.set_level(AttentionLevel::Muted, LevelSetBy::User);
    world
        .store
        .save_tracker_task_activity(&task, &[], &[])
        .unwrap();

    assert_eq!(world.alert(&id).state, AlertState::Open);
    assert_eq!(world.store.alert_push(&id).unwrap(), None);
}
