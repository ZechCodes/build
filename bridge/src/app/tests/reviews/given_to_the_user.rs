//! A review opened for the user is work given to them (#533): followed,
//! unread and pushed once, unless they picked its level.

use super::super::web_push::{forget_debounce, listening, sent};
use super::opening::{open_direct, params};
use super::*;
use crate::alert::{AttentionLevel, LevelSetBy, RecordedLevel};
use crate::api::v1::reviews::{ReviewOpenParams, ReviewReviewer};
use crate::tracker::Actor;

struct Fixture {
    _home: tempfile::TempDir,
    _repository: tempfile::TempDir,
    state: AppState,
    asked: ReviewOpenParams,
    agent: Actor,
}

fn fixture(reviewer: Option<ReviewReviewer>) -> Fixture {
    let home = tempfile::tempdir().unwrap();
    let (repository, state, project) = tracked(home.path());
    let mut state = listening(state);
    let workspace_id = workspace(&mut state, &project, "for the user");
    let (_, agent_id) = project_agent(&mut state, &project);
    let mut asked = params(&workspace_id);
    asked.reviewer = reviewer;
    sent(&mut state);
    Fixture {
        _home: home,
        _repository: repository,
        state,
        asked,
        agent: Actor::Agent { agent_id },
    }
}

fn pushes(state: &mut AppState, id: &str) -> usize {
    let all = sent(state);
    all.iter().filter(|(sent_id, _)| sent_id == id).count()
}

fn events(state: &AppState, id: &str) -> Vec<(String, String)> {
    let store = state.tracker_store().unwrap();
    let timeline = store.load_tracker_timeline(id).unwrap();
    let events = timeline.iter().filter_map(|entry| match entry {
        crate::tracker::TimelineEntry::Event(event) => Some(event),
        crate::tracker::TimelineEntry::Comment(_) => None,
    });
    events
        .map(|event| {
            let actor = serde_json::to_value(&event.actor).unwrap();
            let actor = actor["kind"].as_str().unwrap().to_string();
            (event.kind.as_str().to_string(), actor)
        })
        .collect()
}

#[test]
fn a_review_an_agent_opens_for_the_user_is_followed_unread_and_pushed_once() {
    for watches_agent_filings in [false, true] {
        let mut f = fixture(Some(ReviewReviewer::User));
        f.state.watch_agent_filed_tasks = watches_agent_filings;
        let opened = open_direct(&mut f.state, f.asked.clone(), f.agent.clone());
        let id = opened["task"]["id"].as_str().unwrap().to_string();

        assert_eq!(opened["task"]["level"], "messages", "{opened}");
        let read = review_call(&mut f.state, "tasks.get", json!({ "task_id": id }));
        assert_eq!(read["task"]["unread_count"], 1, "{read}");
        assert_eq!(pushes(&mut f.state, &id), 1);
        let follower = if watches_agent_filings {
            "agent"
        } else {
            "build"
        };
        let watched = ("watched".to_string(), follower.to_string());
        let assigned = ("assigned".to_string(), "agent".to_string());
        assert!(events(&f.state, &id).ends_with(&[watched, assigned]));

        // A lost answer retried reads the same review back.
        forget_debounce(&mut f.state);
        let again = open_direct(&mut f.state, f.asked.clone(), f.agent.clone());
        assert_eq!(again["task"]["id"], opened["task"]["id"]);
        assert_eq!(pushes(&mut f.state, &id), 0, "a retry");
    }
}

#[test]
fn a_review_for_somebody_else_stays_muted() {
    for reviewer in [None, Some(ReviewReviewer::ProjectAgent)] {
        let mut f = fixture(reviewer);
        f.state.watch_agent_filed_tasks = false;
        let opened = open_direct(&mut f.state, f.asked.clone(), f.agent.clone());
        let id = opened["task"]["id"].as_str().unwrap().to_string();
        let read = review_call(&mut f.state, "tasks.get", json!({ "task_id": id }));
        assert_eq!(read["task"]["level"], "muted", "{read}");
        let kinds: Vec<_> = events(&f.state, &id);
        assert!(
            !kinds.iter().any(|(kind, _)| kind == "watched"),
            "{kinds:?}"
        );
        assert_eq!(pushes(&mut f.state, &id), 0);
    }
}

/// The user opening a review for themselves hears nothing about their own act.
#[test]
fn a_review_the_user_opens_for_themselves_is_not_news() {
    let mut f = fixture(Some(ReviewReviewer::User));
    let opened = open_direct(&mut f.state, f.asked.clone(), Actor::User);
    let id = opened["task"]["id"].as_str().unwrap().to_string();
    assert_eq!(opened["task"]["level"], "messages");
    assert_eq!(pushes(&mut f.state, &id), 0);
    let read = review_call(&mut f.state, "tasks.get", json!({ "task_id": id }));
    assert_eq!(read["task"]["unread_count"], 0, "{read}");
}

/// Handing an open review to the user later follows the same rule.
#[test]
fn a_review_reassigned_to_the_user_is_followed_unless_they_picked_its_level() {
    for picked in [false, true] {
        let mut f = fixture(None);
        f.state.watch_agent_filed_tasks = false;
        let opened = open_direct(&mut f.state, f.asked.clone(), f.agent.clone());
        let id = opened["task"]["id"].clone();
        if picked {
            review_call(
                &mut f.state,
                "tasks.set_level",
                json!({ "task_id": id, "level": "muted" }),
            );
        }
        let assigned = review_call(
            &mut f.state,
            "tasks.assign",
            json!({ "task_id": id, "assignee": { "kind": "user" } }),
        );
        let expected = if picked { "muted" } else { "messages" };
        assert_eq!(assigned["task"]["level"], expected, "{assigned}");
    }
}

/// The one-time move on upgrade keeps a review the user unwatched on a bridge
/// from before levels as they left it (#559), and follows the others.
#[test]
fn the_upgrade_leaves_a_review_the_user_unwatched_alone() {
    for unwatched in [false, true] {
        let mut f = fixture(Some(ReviewReviewer::User));
        let opened = open_direct(&mut f.state, f.asked.clone(), f.agent.clone());
        let id = opened["task"]["id"].as_str().unwrap().to_string();
        if unwatched {
            review_call(&mut f.state, "tasks.unwatch", json!({ "task_id": id }));
        }
        let store = f.state.tracker_store().unwrap();
        let mut task = store.load_tracker_task(&id).unwrap().unwrap();
        task.watched = false;
        task.recorded_level = RecordedLevel::default();
        store.save_tracker_task_activity(&task, &[], &[]).unwrap();

        store.forget_followed_user_work();
        let followed = store.follow_work_for_the_user().unwrap();

        let task = store.load_tracker_task(&id).unwrap().unwrap();
        let expected = if unwatched {
            (0, (AttentionLevel::Muted, LevelSetBy::User))
        } else {
            (1, (AttentionLevel::Messages, LevelSetBy::Build))
        };
        assert_eq!((followed, task.level_and_chooser()), expected);
    }
}
