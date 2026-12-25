//! An agent passes up an alert it holds: the same alert, moved towards the user
//! once, whose ending reaches everyone who passed it on.

use super::*;
use crate::store::AlertRefusal;

/// Muted agents 2 and 1 are above `agent-3`, then the project agent.
fn muted_chain() -> World {
    let mut world = World::new();
    world.agent("agent-1", Some("project-1"), AttentionLevel::Muted);
    world.agent("agent-2", Some("agent-1"), AttentionLevel::Muted);
    world.agent("agent-3", Some("agent-2"), AttentionLevel::Muted);
    world
}

/// `agent-3` asked, and `agent-2` has it.
fn chain() -> (World, Alert) {
    let world = muted_chain();
    let alert = world.ask("agent-3");
    assert_eq!(alert.holder, agent_holder("agent-2"));
    world.deliver();
    (world, alert)
}

/// The whole chain passed it up, and the user has it.
fn with_the_user() -> (World, Alert) {
    let (world, alert) = chain();
    for agent_id in ["agent-2", "agent-1", "project-1"] {
        world.surface(&alert, agent_id).unwrap();
    }
    world.deliver();
    let alert = world.alert(&alert.id);
    assert_eq!(alert.holder, AlertHolder::User);
    (world, alert)
}

fn refusal(result: Ended) -> AlertRefusal {
    match result {
        Err(StoreError::Alert(refusal)) => refusal,
        other => panic!("not refused: {other:?}"),
    }
}

#[test]
fn it_stays_the_same_alert_where_it_was_raised() {
    let (world, held) = chain();
    let note = Some("It blocks\nthe release.");
    let passed = world
        .store
        .surface_alert(&held.id, "agent-2", note, NOW)
        .unwrap()
        .alert;
    assert_eq!(passed.surfaced.len(), 1);
    let by = &passed.surfaced[0];
    assert_eq!(by.agent_id, "agent-2");
    assert_eq!(by.name, "Agent 3");
    assert_eq!(by.note.as_deref(), Some("It blocks the release."));
    let moved = Alert {
        holder: held.holder.clone(),
        surfaced: Vec::new(),
        revision: held.revision,
        ..passed
    };
    assert_eq!(moved, held);
}

#[test]
fn only_the_agent_holding_it_can_pass_it_up() {
    let (world, alert) = chain();
    for other in ["agent-1", "agent-3", "project-1", "stranger"] {
        let refused = refusal(world.surface(&alert, other));
        assert_eq!(refused, AlertRefusal::NotYoursToSurface, "{other}");
    }
    assert_eq!(world.alert(&alert.id), alert);

    let (world, alert) = with_the_user();
    let refused = refusal(world.surface(&alert, "agent-3"));
    assert_eq!(refused, AlertRefusal::NotYoursToSurface);

    let unknown = world.store.surface_alert("al-9", "agent-2", None, NOW);
    assert!(matches!(
        unknown,
        Err(StoreError::Alert(AlertRefusal::Unknown))
    ));
}

#[test]
fn passing_it_up_twice_changes_nothing_more() {
    let (world, alert) = chain();
    let (once, applied) = world.surface(&alert, "agent-2").unwrap();
    assert!(applied);
    let (twice, applied) = world.surface(&alert, "agent-2").unwrap();
    assert!(!applied);
    assert_eq!(twice, once);
    assert_eq!(world.told(AlertNoticeKind::Handed), ["agent-1"]);
}

#[test]
fn an_alert_that_ended_first_is_given_back_as_it_stands() {
    let (world, alert) = chain();
    world
        .end(&alert, "op-1", &by("agent-3"), withdrawn())
        .unwrap();
    let (stands, applied) = world.surface(&alert, "agent-2").unwrap();
    assert!(!applied);
    assert_eq!(stands.state, AlertState::Withdrawn);
    assert!(stands.surfaced.is_empty());
}

#[test]
fn an_ended_alert_is_given_back_only_to_an_agent_that_had_to_do_with_it() {
    let (world, alert) = chain();
    world.surface(&alert, "agent-2").unwrap();
    world
        .end(&alert, "op-1", &Actor::User, chosen(&["option-1"], None))
        .unwrap();
    let ended = world.alert(&alert.id);
    assert_eq!(ended.holder, agent_holder("agent-1"));
    // The raiser, the agent that passed it up, and the one that held it last.
    for agent_id in ["agent-3", "agent-2", "agent-1"] {
        let as_it_stands = Some((ended.clone(), false));
        for ending in [chosen(&[], Some("Yes")), cleared(), withdrawn()] {
            let given = world.end(&alert, "op-2", &by(agent_id), ending);
            assert_eq!(given.ok(), as_it_stands, "{agent_id}");
        }
        let given = world.surface(&alert, agent_id).ok();
        assert_eq!(given, as_it_stands, "{agent_id}");
    }
    for other in ["project-1", "stranger"] {
        for ending in [chosen(&[], Some("Yes")), cleared(), withdrawn()] {
            let refused = refusal(world.end(&alert, "op-2", &by(other), ending));
            assert_eq!(refused, AlertRefusal::Unknown, "{other}");
        }
        let refused = refusal(world.surface(&alert, other));
        assert_eq!(refused, AlertRefusal::Unknown, "{other}");
    }
}

#[test]
fn once_passed_up_its_old_holder_cannot_answer_it() {
    let (world, alert) = with_the_user();
    let refused = refusal(world.end(&alert, "op-1", &by("agent-2"), chosen(&["option-1"], None)));
    assert_eq!(refused, AlertRefusal::NotHeld);
}

#[test]
fn a_failed_write_leaves_it_with_its_holder() {
    let (world, alert) = chain();
    world.store.fail_next_write();
    assert!(world.surface(&alert, "agent-2").is_err());
    assert_eq!(world.alert(&alert.id), alert);
    assert!(world.told(AlertNoticeKind::Handed).is_empty());
}

#[test]
fn a_long_note_is_refused_and_nothing_moves() {
    let (world, alert) = chain();
    let note = "x".repeat(crate::alert::MAX_ALERT_TEXT_CHARS + 1);
    let refused = world
        .store
        .surface_alert(&alert.id, "agent-2", Some(&note), NOW);
    assert!(matches!(
        refused,
        Err(StoreError::Alert(AlertRefusal::Invalid(_)))
    ));
    assert_eq!(world.alert(&alert.id), alert);
}

#[test]
fn an_owner_that_is_gone_is_passed_over() {
    let (mut world, alert) = chain();
    world.remove("agent-1");
    let (passed, _) = world.surface(&alert, "agent-2").unwrap();
    assert_eq!(passed.holder, agent_holder("project-1"));
}

#[test]
fn an_alert_whose_conversation_is_gone_cannot_be_passed_up() {
    let (mut world, alert) = chain();
    world.remove("agent-3");
    let refused = refusal(world.surface(&alert, "agent-2"));
    assert_eq!(refused, AlertRefusal::SourceGone);
    assert!(refused.to_string().contains("Raise your own"));
}

#[test]
fn a_source_removed_later_leaves_it_with_the_user_unless_they_removed_it() {
    let (mut world, alert) = with_the_user();
    world.remove("agent-3");
    let detached = world.alert(&alert.id);
    assert!(detached.detached.is_some());
    assert_eq!(detached.holder, AlertHolder::User);

    let (mut world, alert) = with_the_user();
    world.user_removes("agent-3");
    assert_eq!(world.alert(&alert.id).state, AlertState::Withdrawn);
}

#[test]
fn an_answer_goes_to_the_raiser_and_once_to_each_that_passed_it_up() {
    let (world, alert) = with_the_user();
    world
        .end(&alert, "op-1", &Actor::User, chosen(&["option-1"], None))
        .unwrap();
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-3"]);
    let told = world.told(AlertNoticeKind::Taken);
    assert_eq!(told, ["agent-2", "agent-1", "project-1"]);
}

#[test]
fn an_agent_that_ends_it_is_not_told_what_it_did() {
    let (world, alert) = chain();
    world.surface(&alert, "agent-2").unwrap();
    world.deliver();
    world
        .end(&alert, "op-1", &by("agent-1"), chosen(&["option-1"], None))
        .unwrap();
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-3"]);
    assert_eq!(world.told(AlertNoticeKind::Taken), ["agent-2"]);
}

#[test]
fn clearing_and_withdrawing_reach_everyone_who_passed_it_up() {
    for (ender, ending) in [(Actor::User, cleared()), (by("agent-3"), withdrawn())] {
        let (world, alert) = with_the_user();
        world.end(&alert, "op-1", &ender, ending).unwrap();
        let told = world.told(AlertNoticeKind::Taken);
        assert_eq!(told, ["agent-2", "agent-1", "project-1"]);
    }
}

#[test]
fn an_agent_standing_in_for_the_raiser_hears_the_answer_once() {
    let (mut world, alert) = with_the_user();
    world.remove("agent-3");
    world
        .end(&alert, "op-1", &Actor::User, chosen(&["option-1"], None))
        .unwrap();
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
    assert_eq!(world.told(AlertNoticeKind::Taken), ["agent-1", "project-1"]);
}

#[test]
fn it_survives_a_restart_and_is_not_routed_again() {
    let (world, alert) = with_the_user();
    let world = world.reopened();
    assert_eq!(world.alert(&alert.id), alert);
    world.save();
    assert_eq!(world.alert(&alert.id), alert);
}

#[test]
fn an_alert_nobody_passed_up_says_nothing_of_it() {
    let (_, alert) = chain();
    let sent = serde_json::to_value(&alert).unwrap();
    assert!(sent.get("surfaced").is_none());
}

#[test]
fn an_agent_removed_after_passing_it_up_is_told_nothing_and_nothing_fails() {
    let (mut world, alert) = chain();
    world.surface(&alert, "agent-2").unwrap();
    world.deliver();
    world.remove("agent-2");
    assert_eq!(world.alert(&alert.id).holder, agent_holder("agent-1"));
    world
        .end(&alert, "op-1", &by("agent-1"), chosen(&["option-1"], None))
        .unwrap();
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-3"]);
    assert!(world.told(AlertNoticeKind::Taken).is_empty());
}

#[test]
fn one_asked_on_a_muted_task_shows_on_that_task_once_passed_up() {
    let mut world = muted_chain();
    let task = world.task(by("agent-3"), AttentionLevel::Muted, LevelSetBy::Build);
    let alert = world.raise(on_task(&task, by("agent-3"), ask()));
    assert_eq!(alert.holder, agent_holder("agent-2"));
    assert_eq!(alert.place.agent_id.as_deref(), Some("agent-3"));

    let (passed, _) = world.surface(&alert, "agent-2").unwrap();
    assert_eq!(passed.place.agent_id, None);
    assert_eq!(passed.place.task_ids, [task.id]);

    world.set_level("agent-3", AttentionLevel::Messages);
    let shown = world.alert(&alert.id);
    assert_eq!(shown.holder, AlertHolder::User);
    assert_eq!(shown.place, passed.place);
}
