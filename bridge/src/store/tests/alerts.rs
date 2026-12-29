//! Alerts as the store keeps them: raised once, routed at commit, and ended by
//! whoever gets there first.

use super::support::{run_record, NOW};
use super::*;
use crate::alert::{
    Alert, AlertAnswer, AlertDraft, AlertHolder, AlertKind, AlertSource, AlertState,
    AttentionLevel, LevelSetBy, WithdrawReason,
};
use crate::store::{AlertEnding, AlertNotice, AlertNoticeKind, AlertPush, NewAlert, RunNotice};
use crate::thread::MessageOptionDraft;
use crate::tracker::{Actor, Task, TaskComment};

#[path = "alerts/conditions.rs"]
mod conditions;
#[path = "alerts/endings.rs"]
mod endings;
#[path = "alerts/listing.rs"]
mod listing;
#[path = "alerts/migrate.rs"]
mod migrate;
#[path = "alerts/notice_wakes.rs"]
mod notice_wakes;
#[path = "alerts/outgoing.rs"]
mod outgoing;
#[path = "alerts/posts.rs"]
mod posts;
#[path = "alerts/refreshing.rs"]
mod refreshing;
#[path = "alerts/rules.rs"]
mod rules;
#[path = "alerts/surfacing.rs"]
mod surfacing;

const PROJECT: &str = "/repo";
const RUN: &str = "run-7";

fn by(agent_id: &str) -> Actor {
    Actor::Agent {
        agent_id: agent_id.into(),
    }
}

/// One project whose agents all share a workspace.
struct World {
    dir: tempfile::TempDir,
    store: Store,
    run: PersistedRun,
}

impl World {
    /// `project-1` is the project agent; the rest are added by each test.
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let mut run = run_record(RUN, None, NOW);
        run.agents.clear();
        run.pinned_agent_id = Some("project-1".into());
        let mut world = Self { dir, store, run };
        world.agent("project-1", None, AttentionLevel::Messages);
        world
    }

    fn reopened(self) -> Self {
        let Self { dir, store, run } = self;
        drop(store);
        let store = Store::new(dir.path()).unwrap();
        Self { dir, store, run }
    }

    fn save(&self) {
        self.store.save_run(&self.run).unwrap();
    }

    /// Add the agent, or change the one there is.
    fn agent(&mut self, id: &str, created_by: Option<&str>, level: AttentionLevel) {
        if self.run.agents.iter().all(|agent| agent.id != id) {
            let ordinal = self.run.agents.len() as u32 + 1;
            let agent = Agent::new(id, RUN, ModelChoice::default(), ordinal, NOW);
            self.run.agents.push(agent);
        }
        let agent = self.found(id);
        agent.created_by = created_by.map(Into::into);
        agent.set_level(level, LevelSetBy::Build, 0);
        self.save();
    }

    fn found(&mut self, id: &str) -> &mut Agent {
        let mut agents = self.run.agents.iter_mut();
        agents.find(|agent| agent.id == id).unwrap()
    }

    fn set_level(&mut self, id: &str, level: AttentionLevel) {
        self.found(id).set_level(level, LevelSetBy::User, 0);
        self.save();
    }

    fn remove(&mut self, id: &str) {
        self.save_without(id, None);
    }

    fn user_removes(&mut self, id: &str) {
        self.save_without(id, Some(RunNotice::UserRemoved(id)));
    }

    fn save_without(&mut self, id: &str, notice: Option<RunNotice<'_>>) {
        self.run.agents.retain(|agent| agent.id != id);
        self.store
            .save_run_with_roster(&self.run, &self.run.agents, notice)
            .unwrap();
    }

    /// An agent in another workspace's run, without a pin.
    fn elsewhere(&self, id: &str) -> PersistedRun {
        let mut run = run_record("run-8", None, NOW);
        run.pinned_agent_id = None;
        run.agents = vec![Agent::new(id, "run-8", ModelChoice::default(), 1, NOW)];
        self.store.save_run(&run).unwrap();
        run
    }

    /// The run is over. Its agents keep their rows and can be told nothing.
    fn retire(&self, mut run: PersistedRun) {
        run.state = RunState::Merged;
        self.store.save_run(&run).unwrap();
    }

    fn task(&self, filed_by: Actor, level: AttentionLevel, set_by: LevelSetBy) -> Task {
        let mut task = Task::drafted(PROJECT, "Cut the release", filed_by, NOW);
        task.set_level(level, set_by);
        self.store.create_tracker_task(task, &[]).unwrap()
    }

    fn raise(&self, new: NewAlert) -> Alert {
        let id = new.id.clone();
        self.store.raise_alert(new).unwrap();
        self.alert(&id)
    }

    /// `raised_by` asks something in its own thread.
    fn ask(&self, raised_by: &str) -> Alert {
        self.raise(in_thread(raised_by, by(raised_by), ask()))
    }

    fn alert(&self, id: &str) -> Alert {
        self.store.load_alert(id).unwrap().unwrap()
    }

    fn end(&self, alert: &Alert, operation: &str, by: &Actor, ending: AlertEnding) -> Ended {
        let ended = self
            .store
            .end_alert(&alert.id, operation, by, &ending, NOW)?;
        Ok((ended.alert, ended.applied))
    }

    fn surface(&self, alert: &Alert, agent_id: &str) -> Ended {
        let passed = self.store.surface_alert(&alert.id, agent_id, None, NOW)?;
        Ok((passed.alert, passed.applied))
    }

    fn told(&self, kind: AlertNoticeKind) -> Vec<String> {
        let notices = self.store.alert_notices(kind, 0).unwrap();
        notices.into_iter().map(|notice| notice.agent_id).collect()
    }

    fn owed(&self) -> Vec<AlertNotice> {
        let owed = self.store.alert_notices(AlertNoticeKind::Resolved, 0);
        owed.unwrap()
    }

    /// Everything owed so far has reached its agent.
    fn deliver(&self) {
        for kind in [
            AlertNoticeKind::Resolved,
            AlertNoticeKind::Handed,
            AlertNoticeKind::Taken,
        ] {
            for notice in self.store.alert_notices(kind, 0).unwrap() {
                self.store.alert_notice_settled(notice.seq).unwrap();
            }
        }
    }
}

type Ended = Result<(Alert, bool), StoreError>;

fn agent_holder(id: &str) -> AlertHolder {
    AlertHolder::Agent {
        agent_id: id.into(),
    }
}

fn draft(kind: AlertKind, labels: &[&str], multi_select: Option<bool>) -> AlertDraft {
    AlertDraft {
        kind,
        text: Some("Ship it?".into()),
        options: labels
            .iter()
            .map(|label| MessageOptionDraft {
                label: (*label).into(),
                message: None,
            })
            .collect(),
        multi_select,
    }
}

fn ask() -> AlertDraft {
    draft(AlertKind::Ask, &["Yes", "No"], None)
}

fn update() -> AlertDraft {
    draft(AlertKind::Update, &[], None)
}

fn in_thread(agent_id: &str, raised_by: Actor, draft: AlertDraft) -> NewAlert {
    new_alert(
        AlertSource::Agent {
            entity_id: RUN.into(),
            agent_id: agent_id.into(),
            message_id: Some("message-39".into()),
        },
        Some(format!("thread:{agent_id}")),
        raised_by,
        draft,
    )
}

fn on_task(task: &Task, raised_by: Actor, draft: AlertDraft) -> NewAlert {
    new_alert(
        AlertSource::Task {
            task_id: task.id.clone(),
            number: task.number,
            comment_id: Some("tc-41".into()),
        },
        None,
        raised_by,
        draft,
    )
}

fn new_alert(
    source: AlertSource,
    thread_id: Option<String>,
    raised_by: Actor,
    draft: AlertDraft,
) -> NewAlert {
    NewAlert {
        id: "al-1".into(),
        source,
        project_path: PROJECT.into(),
        thread_id,
        raised_by,
        draft: draft.checked("The whole message.").unwrap(),
        body: Some("The whole message.".into()),
        created_at: NOW.into(),
    }
}

fn chosen(option_ids: &[&str], text: Option<&str>) -> AlertEnding {
    AlertEnding::Answer(AlertAnswer {
        option_ids: option_ids.iter().map(|id| (*id).into()).collect(),
        text: text.map(Into::into),
    })
}

fn cleared() -> AlertEnding {
    AlertEnding::Clear { reason: None }
}

fn withdrawn() -> AlertEnding {
    AlertEnding::Withdraw { reason: None }
}

fn admission_key(store: &Store, id: &str) -> Option<String> {
    let before = store.alert_row_queries();
    let key = store.alert_project_key(id).unwrap();
    assert_eq!(
        store.alert_row_queries(),
        before,
        "admission read an alert row"
    );
    key
}

#[test]
fn alert_admission_tracks_commits_rollbacks_and_reopened_resolutions() {
    let mut world = World::new();
    world.agent("agent-2", None, AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let store = world.store.clone();
    assert_eq!(admission_key(&store, &alert.id).as_deref(), Some(PROJECT));
    let failed: Result<(), StoreError> = store.in_transaction(|tx| {
        tx.execute("DELETE FROM alerts WHERE id=?1", [&alert.id])?;
        Err(StoreError::Io(std::io::Error::other(
            "rollback alert removal",
        )))
    });
    assert!(failed.is_err());
    assert_eq!(admission_key(&store, &alert.id).as_deref(), Some(PROJECT));
    world
        .end(&alert, "op-1", &Actor::User, chosen(&["option-1"], None))
        .unwrap();
    assert_eq!(admission_key(&store, &alert.id).as_deref(), Some(PROJECT));
    drop(store);
    let world = world.reopened();
    assert_eq!(
        admission_key(&world.store, &alert.id).as_deref(),
        Some(PROJECT)
    );
    assert_eq!(admission_key(&world.store, "unknown"), None);
}

#[test]
fn alert_admission_forgets_a_deleted_tasks_alert() {
    let world = World::new();
    let task = world.task(Actor::User, AttentionLevel::Messages, LevelSetBy::User);
    let alert = world.raise(on_task(&task, Actor::Build, ask()));
    assert_eq!(
        admission_key(&world.store, &alert.id).as_deref(),
        Some(PROJECT)
    );
    world
        .store
        .delete_tracker_tasks_of_project(PROJECT, |_| Ok(()))
        .unwrap();
    assert!(world.store.load_alert(&alert.id).unwrap().is_none());
    assert_eq!(admission_key(&world.store, &alert.id), None);
}

#[test]
fn alert_admission_refuses_unreadable_ownership_without_falling_back_to_sql() {
    let mut world = World::new();
    world.agent("agent-2", None, AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    world
        .end(&alert, "op-1", &Actor::User, chosen(&["option-1"], None))
        .unwrap();
    world
        .store
        .in_transaction(|tx| {
            tx.execute("UPDATE alerts SET context='{}' WHERE id=?1", [&alert.id])?;
            Ok(())
        })
        .unwrap();
    {
        let store = &world.store;
        let before = store.alert_row_queries();
        assert!(store.alert_project_key(&alert.id).is_err());
        assert_eq!(store.alert_row_queries(), before);
    }
    let world = world.reopened();
    assert!(world.store.alert_project_key(&alert.id).is_err());
}

#[test]
fn alert_admission_reads_the_last_commit_while_the_writer_is_held() {
    let mut world = World::new();
    world.agent("agent-2", None, AttentionLevel::Messages);
    let alert = world.ask("agent-2");
    let reader = world.store.clone();
    let (send, receive) = std::sync::mpsc::channel();
    let id = alert.id.clone();
    world
        .store
        .in_transaction(|tx| {
            tx.execute(
                "UPDATE alerts SET context=json_set(context,'$.project_path',?1) WHERE id=?2",
                ("other", &alert.id),
            )?;
            std::thread::spawn(move || {
                let _ = send.send(reader.alert_project_key(&id));
            });
            let current = receive
                .recv_timeout(std::time::Duration::from_secs(2))
                .expect("alert admission waited on the writer")?;
            assert_eq!(current.as_deref(), Some(PROJECT));
            Ok(())
        })
        .unwrap();
    assert_eq!(
        admission_key(&world.store, &alert.id).as_deref(),
        Some("other")
    );
}
