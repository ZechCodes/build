//! Each way an alert ends or changes hands, and what the agents are owed.

use super::*;

/// `agent-2` belongs to `agent-1`, which the user watches.
fn pair(level: AttentionLevel) -> World {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Messages);
    world.agent("agent-2", Some("agent-1"), level);
    world
}

#[test]
fn an_answer_ends_the_ask_and_is_owed_to_its_raiser() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let answer = chosen(&["option-2"], None);

    let (ended, applied) = world.end(&alert, "op-1", &Actor::User, answer).unwrap();

    assert!(applied);
    assert_eq!(ended.state, AlertState::Answered);
    assert!(ended.revision > alert.revision);
    assert_eq!(ended.resolution.unwrap().option_ids, ["option-2"]);
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
    assert_eq!(world.told(AlertNoticeKind::Taken), [""; 0]);
}

#[test]
fn a_multi_select_ask_keeps_every_choice_and_the_words_beside_them() {
    let world = pair(AttentionLevel::Messages);
    let several = draft(AlertKind::Ask, &["Web", "Desktop", "Phone"], Some(true));
    let alert = world.raise(in_thread("agent-2", by("agent-2"), several));
    let answer = chosen(&["option-1", "option-3"], Some(" Phone first. "));

    let (ended, _) = world.end(&alert, "op-1", &Actor::User, answer).unwrap();

    let resolution = ended.resolution.unwrap();
    assert_eq!(resolution.option_ids, ["option-1", "option-3"]);
    assert_eq!(resolution.text.as_deref(), Some("Phone first."));
}

#[test]
fn an_answer_the_ask_does_not_take_changes_nothing() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    for refused in [
        chosen(&["option-9"], None),
        chosen(&["option-1", "option-2"], None),
        chosen(&[], None),
    ] {
        assert!(world.end(&alert, "op-1", &Actor::User, refused).is_err());
    }
    assert_eq!(world.alert(&alert.id), alert);
}

#[test]
fn the_first_resolution_stands_and_a_retry_of_it_still_counts_as_applied() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let answer = || chosen(&["option-1"], None);
    let (first, _) = world.end(&alert, "op-1", &Actor::User, answer()).unwrap();

    let retried = world.end(&alert, "op-1", &Actor::User, answer()).unwrap();
    let late = world.end(&alert, "op-2", &Actor::User, cleared()).unwrap();
    let withdrawn = world.end(&alert, "op-3", &by("agent-2"), withdrawn());

    assert_eq!(retried, (first.clone(), true));
    assert_eq!(late, (first.clone(), false));
    assert_eq!(withdrawn.unwrap(), (first, false));
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
}

#[test]
fn of_many_concurrent_answers_exactly_one_is_applied() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let applied: Vec<bool> = std::thread::scope(|scope| {
        let answers: Vec<_> = (0..8)
            .map(|n| {
                let (store, id) = (&world.store, &alert.id);
                let option = format!("option-{}", n % 2 + 1);
                scope.spawn(move || {
                    let answer = chosen(&[&option], None);
                    let operation = format!("op-{n}");
                    let ended = store.end_alert(id, &operation, &Actor::User, &answer, NOW);
                    ended.unwrap().applied
                })
            })
            .collect();
        answers.into_iter().map(|it| it.join().unwrap()).collect()
    });
    assert_eq!(applied.iter().filter(|applied| **applied).count(), 1);
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
}

#[test]
fn a_resolution_and_what_is_owed_for_it_survive_a_restart() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let answer = chosen(&["option-1"], None);
    let (ended, _) = world
        .end(&alert, "op-1", &Actor::User, answer.clone())
        .unwrap();

    let world = world.reopened();

    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
    let retried = world.end(&alert, "op-1", &Actor::User, answer).unwrap();
    assert_eq!(retried, (ended, true));
}

#[test]
fn a_failed_write_ends_nothing_and_owes_nothing() {
    let world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    world.store.fail_next_write();
    assert!(world.end(&alert, "op-1", &Actor::User, cleared()).is_err());
    assert_eq!(world.alert(&alert.id), alert);
    assert_eq!(world.told(AlertNoticeKind::Resolved), [""; 0]);
}

#[test]
fn a_dismissed_ask_is_owed_to_its_raiser_and_a_dismissed_update_is_not() {
    for (draft, told) in [(ask(), vec!["agent-2"]), (update(), vec![])] {
        let world = pair(AttentionLevel::Messages);
        let alert = world.raise(in_thread("agent-2", by("agent-2"), draft));
        let (ended, _) = world.end(&alert, "op-1", &Actor::User, cleared()).unwrap();
        assert_eq!(ended.state, AlertState::Cleared);
        assert_eq!(world.told(AlertNoticeKind::Resolved), told);
    }
}

#[test]
fn only_the_raiser_withdraws_and_only_the_holder_or_the_user_resolves() {
    let world = pair(AttentionLevel::Muted);
    let alert = world.ask("agent-2");
    assert_eq!(alert.holder, agent_holder("agent-1"));
    for (who, ending) in [
        ("agent-1", withdrawn()),
        ("agent-2", cleared()),
        ("project-1", chosen(&["option-1"], None)),
    ] {
        assert!(
            world.end(&alert, "op-1", &by(who), ending).is_err(),
            "{who}"
        );
    }
    let (ended, _) = world
        .end(&alert, "op-2", &by("agent-2"), withdrawn())
        .unwrap();
    let resolution = ended.resolution.unwrap();
    assert_eq!(resolution.reason, Some(WithdrawReason::ByRaiser));
}

#[test]
fn the_holders_answer_goes_to_the_raiser_with_its_reason() {
    let world = pair(AttentionLevel::Muted);
    let alert = world.ask("agent-2");
    world.deliver();
    let ending = AlertEnding::Clear {
        reason: Some(" Already shipped. ".into()),
    };
    let (ended, _) = world.end(&alert, "op-1", &by("agent-1"), ending).unwrap();
    let said = ended.resolution.unwrap().text;
    assert_eq!(said.as_deref(), Some("Already shipped."));
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
    assert_eq!(world.told(AlertNoticeKind::Taken), [""; 0]);
}

#[test]
fn an_answer_goes_to_the_raisers_owner_once_the_raiser_is_gone() {
    let mut world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    world.remove("agent-2");
    let answer = chosen(&["option-1"], None);
    world.end(&alert, "op-1", &Actor::User, answer).unwrap();
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-1"]);
}

#[test]
fn an_answer_still_owed_when_its_agent_goes_moves_to_the_owner() {
    let mut world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let answer = chosen(&["option-1"], None);
    world.end(&alert, "op-1", &Actor::User, answer).unwrap();
    world.remove("agent-2");
    for notice in world.owed() {
        world.store.alert_notice_unread(notice.seq).unwrap();
    }
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-1"]);
}

/// The raiser works in a run of its own, under `agent-1`.
fn raiser_in_its_own_run() -> (World, PersistedRun, Alert) {
    let mut world = World::new();
    world.agent("agent-1", None, AttentionLevel::Messages);
    let mut run = world.elsewhere("agent-8");
    run.agents[0].created_by = Some("agent-1".into());
    world.store.save_run(&run).unwrap();
    let alert = world.ask("agent-8");
    (world, run, alert)
}

#[test]
fn an_answer_goes_to_the_raisers_owner_once_the_raisers_run_is_over() {
    for ending in [chosen(&["option-1"], None), cleared()] {
        let (world, run, alert) = raiser_in_its_own_run();
        world.retire(run);
        world.end(&alert, "op-1", &Actor::User, ending).unwrap();
        assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-1"]);
    }
}

#[test]
fn a_notice_an_agent_could_not_be_given_goes_on_to_each_owner_once() {
    let (world, _, alert) = raiser_in_its_own_run();
    let answer = chosen(&["option-1"], None);
    world.end(&alert, "op-1", &Actor::User, answer).unwrap();
    let mut offered = Vec::new();
    // Every row still says the agent is there; only the app knows better.
    while let Some(notice) = world.owed().pop() {
        world.store.alert_notice_unread(notice.seq).unwrap();
        offered.push(notice.agent_id);
    }
    assert_eq!(offered, ["agent-8", "agent-1", "project-1"]);
}

#[test]
fn an_alert_whose_thread_is_gone_carries_its_own_message() {
    let mut world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    assert_eq!(alert.detached, None);
    world.remove("agent-2");
    let alert = world.alert(&alert.id);
    let kept = alert.detached.unwrap().body;
    assert_eq!(kept.as_deref(), Some("The whole message."));
    assert_eq!(alert.place.agent_id, None);
}

#[test]
fn an_alert_moves_up_when_the_agent_holding_it_is_removed() {
    let mut world = pair(AttentionLevel::Muted);
    let alert = world.ask("agent-2");
    world.deliver();
    world.remove("agent-1");
    assert_eq!(world.alert(&alert.id).holder, agent_holder("project-1"));
    assert_eq!(world.told(AlertNoticeKind::Handed), ["project-1"]);
}

#[test]
fn unmuting_returns_an_alert_to_the_user_and_the_phone() {
    let mut world = pair(AttentionLevel::Muted);
    let alert = world.ask("agent-2");
    world.set_level("agent-2", AttentionLevel::Alerts);
    assert_eq!(world.alert(&alert.id).holder, AlertHolder::User);
    let push = world.store.alert_push(&alert.id).unwrap();
    assert_eq!(push, Some(AlertPush::Returned));
}

#[test]
fn muting_hands_an_open_alert_to_the_owner() {
    let mut world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    world.set_level("agent-2", AttentionLevel::Muted);
    assert_eq!(world.alert(&alert.id).holder, agent_holder("agent-1"));
    assert_eq!(world.store.alert_push(&alert.id).unwrap(), None);
    assert_eq!(world.told(AlertNoticeKind::Handed), ["agent-1"]);
}

#[test]
fn an_owner_that_never_heard_of_an_alert_is_not_told_it_went() {
    let mut world = pair(AttentionLevel::Muted);
    world.ask("agent-2");
    world.set_level("agent-2", AttentionLevel::Messages);
    assert_eq!(world.told(AlertNoticeKind::Handed), [""; 0]);
    assert_eq!(world.told(AlertNoticeKind::Taken), [""; 0]);
}

#[test]
fn raising_the_same_thing_twice_changes_nothing() {
    let world = pair(AttentionLevel::Messages);
    let first = world.ask("agent-2");
    assert_eq!(world.ask("agent-2"), first);
    world.end(&first, "op-1", &Actor::User, cleared()).unwrap();
    assert_eq!(world.ask("agent-2").state, AlertState::Cleared);
}

#[test]
fn finishing_a_task_leaves_an_agents_ask_open() {
    let world = pair(AttentionLevel::Messages);
    let mut task = world.task(Actor::User, AttentionLevel::Messages, LevelSetBy::User);
    let alert = world.raise(on_task(&task, by("agent-2"), ask()));
    task.status = "done".into();
    task.state = crate::tracker::TaskState::Closed;
    world
        .store
        .save_tracker_task_activity(&task, &[], &[])
        .unwrap();
    assert_eq!(world.alert(&alert.id).state, AlertState::Open);
}

/// What a client that knows only mentions sees on the comment.
fn asking_comment(task: &Task) -> TaskComment {
    TaskComment {
        review_notice: None,
        id: "tc-41".into(),
        task_id: task.id.clone(),
        author: by("agent-2"),
        body: "Which one?\nBoth work.".into(),
        anchor: None,
        reply_to: None,
        reply_quote: None,
        opinion: None,
        mentions_user: true,
        ask_pending: true,
        raises: None,
        refs: Vec::new(),
        attachments: Vec::new(),
        created_at: NOW.into(),
        author_context: None,
    }
}

#[test]
fn a_mention_raises_an_ask_that_dismissing_clears() {
    let world = pair(AttentionLevel::Messages);
    let task = world.task(Actor::User, AttentionLevel::Messages, LevelSetBy::User);
    let comment = asking_comment(&task);
    let saved = std::slice::from_ref(&comment);
    world
        .store
        .save_tracker_task_activity(&task, saved, &[])
        .unwrap();
    let alert = world.alert("al-tc-41");
    assert_eq!(
        (alert.kind, alert.text.as_str()),
        (AlertKind::Ask, "Which one?")
    );

    let dismiss = || {
        world
            .store
            .dismiss_task_ask(PROJECT, &task.id, "tc-41", NOW)
    };
    dismiss().unwrap();

    let stored = world.store.load_tracker_comment("tc-41").unwrap().unwrap();
    assert!(!stored.ask_pending);
    assert_eq!(world.alert("al-tc-41").state, AlertState::Cleared);
    assert_eq!(world.told(AlertNoticeKind::Resolved), ["agent-2"]);
}

#[test]
fn suggested_options_raise_an_ask_that_an_option_reply_answers() {
    let mut world = pair(AttentionLevel::Messages);
    let options = crate::thread::numbered_message_options(&ask().options).unwrap();
    let thread = &mut world.found("agent-2").thread;
    let offer = thread.post_agent_offering("Ship it?", options, NOW, false);
    world.save();
    let id = format!("al-agent-2-{offer}");
    assert_eq!(world.alert(&id).options.len(), 2);

    let choice = crate::thread::OptionChoice {
        message_id: offer,
        option_ids: vec!["option-2".into()],
    };
    let thread = &mut world.found("agent-2").thread;
    thread.post_option_reply(&choice, NOW).unwrap();
    world.save();

    let alert = world.alert(&id);
    assert_eq!(alert.state, AlertState::Answered);
    assert_eq!(alert.resolution.unwrap().option_ids, ["option-2"]);
    assert_eq!(world.told(AlertNoticeKind::Resolved), [""; 0]);
}

#[test]
fn a_reset_conversation_keeps_its_alert_and_numbers_the_next_one_apart() {
    let mut world = pair(AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    world.found("agent-2").thread.id = "thread:agent-2:second".into();
    world.save();
    let alert = world.alert(&alert.id);
    assert_eq!(alert.state, AlertState::Open);
    assert!(alert.detached.is_some());
    assert_eq!(alert.place.agent_id.as_deref(), Some("agent-2"));
}

#[test]
fn a_delete_that_failed_leaves_no_mark_of_who_wanted_it() {
    let world = World::new();
    let theirs = world.elsewhere("agent-8");
    let alert = world.raise(in_thread("agent-8", by("agent-8"), ask()));
    let delete = |by: &Actor| {
        let store = &world.store;
        store.delete_run_retaining_inbox_messages(&theirs.id, PROJECT, by)
    };
    // Fails at the delete's last step, after the mark has been written.
    let database = |sql: &str| world.store.connection().execute_batch(sql).unwrap();
    database(
        "CREATE TRIGGER refuse BEFORE DELETE ON implementations
         BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    assert!(delete(&Actor::User).is_err());
    database("DROP TRIGGER refuse");

    delete(&Actor::Build).unwrap();
    assert_eq!(world.alert(&alert.id).state, AlertState::Open);
}

#[test]
fn a_run_the_user_deletes_takes_its_alerts_along() {
    let world = World::new();
    let theirs = world.elsewhere("agent-8");
    let alert = world.raise(in_thread("agent-8", by("agent-8"), ask()));
    let store = &world.store;
    store
        .delete_run_retaining_inbox_messages(&theirs.id, PROJECT, &Actor::User)
        .unwrap();
    assert_ne!(world.alert(&alert.id).state, AlertState::Open);
}
