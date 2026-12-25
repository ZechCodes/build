//! Work given to the user is followed (#533): an assignment moves the task to
//! Messages unless the user picked its level themselves, and is itself the
//! first thing on it they have not read.

use super::project_agent::project_agent;
use super::tracker::{filed, tracked};
use super::web_push::{act, listening, sent};
use super::*;
use crate::alert::{AttentionLevel, LevelSetBy, RecordedLevel};
use crate::mcp::BridgeAction;
use crate::tracker::{Actor, Assignee, Task, TaskEvent, TaskEventKind};

struct Fixture {
    _tmp: tempfile::TempDir,
    _home: tempfile::TempDir,
    state: AppState,
    project: String,
    who: (String, String),
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (home, state, project) = tracked(&root);
    let mut state = listening(state);
    let who = project_agent(&mut state, &project);
    Fixture {
        _tmp: tmp,
        _home: home,
        state,
        project,
        who,
    }
}

impl Fixture {
    /// A task as an agent files it, at the level it asked for if any.
    fn agent_files(&mut self, level: Option<AttentionLevel>) -> String {
        let filed = act(
            &mut self.state,
            &self.who,
            BridgeAction::TrackerCreateTask {
                title: "Pick a name".into(),
                body: None,
                status: None,
                labels: Vec::new(),
                priority: None,
                track: None,
                attachments: Vec::new(),
                level,
                placement: Default::default(),
            },
        );
        sent(&mut self.state);
        filed["task"]["id"].as_str().unwrap().to_string()
    }

    fn agent_assigns(&mut self, id: &str, assignee: Value) {
        act(
            &mut self.state,
            &self.who,
            BridgeAction::TrackerAssignTask {
                assignee,
                task_id: id.into(),
                note: None,
                track: Some(false),
            },
        );
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let answer = self.state.handle(req(method, params));
        assert_eq!(answer["ok"], true, "{method}: {answer:?}");
        answer["result"].clone()
    }

    fn stored(&self, id: &str) -> Task {
        let store = self.state.tracker_store().unwrap();
        store.load_tracker_task(id).unwrap().unwrap()
    }

    fn unread(&mut self, id: &str) -> Value {
        self.call("tasks.get", json!({ "task_id": id }))["task"]["unread_count"].clone()
    }

    /// Whether the Inbox has a row for the task, and what it counts.
    fn inbox_unread(&mut self, id: &str) -> Option<Value> {
        let board = self.call("board.list", json!({}));
        let rows = board["items"].as_array().unwrap();
        let row = rows.iter().find(|row| row["task_id"] == id)?;
        Some(row["unread"].clone())
    }

    fn kinds(&self, id: &str) -> Vec<String> {
        let store = self.state.tracker_store().unwrap();
        let timeline = store.load_tracker_timeline(id).unwrap();
        let events = timeline.iter().filter_map(|entry| match entry {
            crate::tracker::TimelineEntry::Event(event) => Some(event.kind.as_str().to_string()),
            crate::tracker::TimelineEntry::Comment(_) => None,
        });
        events.collect()
    }
}

fn user() -> Value {
    json!({ "kind": "user" })
}

/// Muted by default and muted or set to Alerts by the agent that filed it are
/// the same here: nobody but the user picks what reaches the user.
#[test]
fn a_task_an_agent_gives_the_user_is_followed_and_unread() {
    for level in [
        None,
        Some(AttentionLevel::Muted),
        Some(AttentionLevel::Alerts),
    ] {
        let mut f = fixture();
        let id = f.agent_files(level);
        assert_eq!(f.inbox_unread(&id), None, "{level:?}");

        f.agent_assigns(&id, user());

        let task = f.stored(&id);
        assert_eq!(
            task.level_and_chooser(),
            (AttentionLevel::Messages, LevelSetBy::Build),
            "{level:?}"
        );
        assert_eq!(f.unread(&id), 1, "the assignment, {level:?}");
        assert_eq!(f.inbox_unread(&id), Some(json!(1)), "{level:?}");
        assert!(
            f.kinds(&id)
                .ends_with(&["watched".into(), "assigned".into()]),
            "{:?}",
            f.kinds(&id)
        );
    }
}

/// What the user picked stands, whichever level it is.
#[test]
fn a_level_the_user_picked_survives_being_given_the_task() {
    for level in ["muted", "alerts", "messages"] {
        let mut f = fixture();
        let id = f.agent_files(None);
        f.call("tasks.set_level", json!({ "task_id": id, "level": level }));
        let before = f.stored(&id).level_and_chooser();

        f.agent_assigns(&id, user());

        assert_eq!(f.stored(&id).level_and_chooser(), before, "{level}");
        assert_eq!(before.1, LevelSetBy::User);
    }
}

/// Handing the work on is not a reason to stop hearing about it.
#[test]
fn the_level_stays_when_the_task_is_handed_on() {
    let mut f = fixture();
    let id = f.agent_files(None);
    f.agent_assigns(&id, user());
    let given = f.stored(&id).level_and_chooser();

    f.call("tasks.assign", json!({ "task_id": id, "assignee": null }));
    assert_eq!(f.stored(&id).level_and_chooser(), given, "given back");

    f.agent_assigns(&id, json!({ "kind": "project_agent" }));
    assert_eq!(f.stored(&id).level_and_chooser(), given, "handed on");
}

/// Shape a stored task as an older bridge left it: `assigned` to the user on
/// a level nobody but Build or an agent chose.
fn older(f: &mut Fixture, shape: impl FnOnce(&mut Task)) -> String {
    let id = filed(&mut f.state, &f.project.clone(), "left by an older bridge")["id"]
        .as_str()
        .unwrap()
        .to_string();
    let mut task = f.stored(&id);
    task.set_level(AttentionLevel::Muted, LevelSetBy::Build);
    task.assignee = Some(Assignee::User);
    shape(&mut task);
    let assigned = TaskEvent::new(
        &id,
        Actor::Agent {
            agent_id: f.who.1.clone(),
        },
        TaskEventKind::Assigned,
        json!({ "assignee": user() }),
        &task.updated_at,
    );
    let store = f.state.tracker_store().unwrap();
    // The record on its own first: with events, a status only moves on `moved`.
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    store
        .save_tracker_task_activity(&f.stored(&id), &[], &[assigned])
        .unwrap();
    id
}

fn follow(f: &Fixture) -> usize {
    let store = f.state.tracker_store().unwrap();
    assert_eq!(
        store.follow_work_for_the_user().unwrap(),
        0,
        "the boot that opened this store already ran it"
    );
    store.forget_followed_user_work();
    store.follow_work_for_the_user().unwrap()
}

/// The one-time move on upgrade takes what an assignment would have moved,
/// and the assignment nobody read comes up unread.
#[test]
fn the_upgrade_follows_unfinished_work_the_user_already_has() {
    let mut f = fixture();
    let muted = older(&mut f, |_| {});
    let by_agent = older(&mut f, |task| {
        task.set_level(AttentionLevel::Alerts, LevelSetBy::Agent);
    });
    let picked = older(&mut f, |task| {
        task.set_level(AttentionLevel::Muted, LevelSetBy::User);
    });
    let done = older(&mut f, |task| {
        task.status = crate::tracker::DONE_STATUS.into();
        task.done_at = Some(task.updated_at.clone());
    });
    let closed = older(&mut f, |task| {
        task.state = crate::tracker::TaskState::Closed;
        task.closed_at = Some(task.updated_at.clone());
    });
    let not_theirs = older(&mut f, |task| task.assignee = None);
    assert!([&done, &closed].iter().all(|id| f.stored(id).is_finished()));
    let untouched = [&picked, &done, &closed, &not_theirs].map(|id| (id.clone(), f.stored(id)));
    let updated_at = f.stored(&muted).updated_at;

    assert_eq!(follow(&f), 2);

    for id in [&muted, &by_agent] {
        let level = f.stored(id).level_and_chooser();
        assert_eq!(level, (AttentionLevel::Messages, LevelSetBy::Build));
        assert_eq!(f.unread(id), 1, "the assignment");
        assert_eq!(f.inbox_unread(id), Some(json!(1)));
    }
    assert_eq!(f.stored(&muted).updated_at, updated_at, "not reordered");
    for (id, before) in untouched {
        assert_eq!(f.stored(&id), before);
    }
}

/// An assignment the user has read stays read.
#[test]
fn the_upgrade_does_not_bring_back_what_the_user_read() {
    let mut f = fixture();
    let id = older(&mut f, |_| {});
    let newest = f
        .state
        .tracker_store()
        .unwrap()
        .load_tracker_timeline(&id)
        .unwrap()
        .last()
        .map(|entry| crate::tracker::summary::entry_id(entry).to_string());
    let mut task = f.stored(&id);
    task.read_through = newest;
    let store = f.state.tracker_store().unwrap();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();

    assert_eq!(follow(&f), 1);
    assert_eq!(f.unread(&id), 0);
}

/// A review opened for the user by an older bridge has no `assigned` entry,
/// so the move writes one: with Build's ask gone it is what shows the review
/// is waiting.
#[test]
fn the_upgrade_shows_work_whose_assignment_was_never_written_down() {
    let mut f = fixture();
    let id = f.agent_files(None);
    let mut task = f.stored(&id);
    task.assignee = Some(Assignee::User);
    let store = f.state.tracker_store().unwrap();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();

    assert_eq!(follow(&f), 1);
    assert_eq!(f.unread(&id), 1);
    assert_eq!(f.kinds(&id), ["created", "tracked", "watched", "assigned"]);
}

/// Take away what only a bridge with levels writes: before them an unwatch
/// was a flag on the task and an entry on its timeline.
fn forget_level(f: &Fixture, id: &str) {
    let mut task = f.stored(id);
    task.recorded_level = RecordedLevel::default();
    let store = f.state.tracker_store().unwrap();
    store.save_tracker_task_activity(&task, &[], &[]).unwrap();
    assert_eq!(f.stored(id).level_and_chooser().1, LevelSetBy::Build);
}

/// An unwatch is the user picking the level (#559), and their latest word on
/// it is the one that stands.
#[test]
fn the_upgrade_leaves_a_task_the_user_unwatched_alone() {
    for watched_again in [false, true] {
        let mut f = fixture();
        let id = f.agent_files(None);
        f.agent_assigns(&id, user());
        f.call("tasks.unwatch", json!({ "task_id": id }));
        if watched_again {
            f.call("tasks.watch", json!({ "task_id": id }));
        }
        forget_level(&f, &id);
        let kinds = f.kinds(&id);

        assert_eq!(follow(&f), 0);

        let level = f.stored(&id).level();
        if watched_again {
            assert_eq!(level, AttentionLevel::Messages);
        } else {
            assert_eq!(level, AttentionLevel::Muted);
            assert_eq!(f.inbox_unread(&id), None);
        }
        assert_eq!(f.kinds(&id), kinds, "nothing is written about it");
    }
}

/// Only the user's own unwatch is their choice, and only while it is the
/// latest thing said about watching.
#[test]
fn the_upgrade_follows_work_somebody_else_unwatched() {
    let mut f = fixture();
    let agent = Actor::Agent {
        agent_id: f.who.1.clone(),
    };
    for unwatched_by in [agent, Actor::Build] {
        let id = older(&mut f, |_| {});
        let events = [
            (Actor::User, TaskEventKind::Unwatched),
            (Actor::User, TaskEventKind::Watched),
            (unwatched_by.clone(), TaskEventKind::Unwatched),
        ]
        .map(|(actor, kind)| TaskEvent::new(&id, actor, kind, json!({}), "2026-12-24T00:00:00Z"));
        let store = f.state.tracker_store().unwrap();
        store
            .save_tracker_task_activity(&f.stored(&id), &[], &events)
            .unwrap();

        assert_eq!(follow(&f), 1, "{unwatched_by:?}");
        assert_eq!(f.stored(&id).level(), AttentionLevel::Messages);
    }
}

/// The unwatch still counts when the task is given to the user after the
/// upgrade, whether or not it was theirs, or unfinished, when it ran.
#[test]
fn work_unwatched_before_the_upgrade_stays_muted_when_assigned_after_it() {
    for (theirs, finished) in [(true, false), (false, false), (false, true)] {
        let mut f = fixture();
        let id = f.agent_files(None);
        f.call("tasks.watch", json!({ "task_id": id }));
        f.call("tasks.unwatch", json!({ "task_id": id }));
        if theirs {
            f.agent_assigns(&id, user());
        }
        if finished {
            f.call("tasks.update", json!({ "task_id": id, "status": "done" }));
        }
        forget_level(&f, &id);

        assert_eq!(follow(&f), 0);
        if finished {
            f.call("tasks.update", json!({ "task_id": id, "status": "ready" }));
        }
        f.agent_assigns(&id, user());

        assert_eq!(
            f.stored(&id).level_and_chooser(),
            (AttentionLevel::Muted, LevelSetBy::User),
            "theirs: {theirs}, finished: {finished}"
        );
        assert_eq!(f.inbox_unread(&id), None);
    }
}
