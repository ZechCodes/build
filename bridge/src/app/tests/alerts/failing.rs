//! What counts as an agent failing, and what the user hears of it.

use super::super::runtime::frame_locks::{gated_tab, GatedHarness};
use super::*;
use crate::app::runtime::pumps::end_of_session;
use crate::harness::{ActivityReport, AgentActivity};

/// An agent's session, registered as a running one with a turn in flight.
struct MidTurn {
    key: TabKey,
    session: Arc<dyn crate::harness::AgentSession>,
    instance: crate::thread::SessionInstance,
    screen: ScreenHandle,
}

impl Scene {
    fn root_of_agent(&self) -> std::path::PathBuf {
        self.with(|app| app.runs[&self.who.0].worktree.path.clone().into())
    }

    fn mid_turn(&self) -> MidTurn {
        let root = self.root_of_agent();
        let (owner, agent) = &self.who;
        self.with(|app| {
            let choice = ModelChoice::default();
            let role = TabRole::Agent {
                owner: owner.clone(),
                agent_id: agent.clone(),
                provider: choice.provider,
            };
            let mut tab = gated_tab(&root, role, GatedHarness::new());
            let instance = app
                .record_agent_session_start(owner, agent, &root, &choice, "test")
                .unwrap();
            tab.session_instance = Some(instance.clone());
            let running = MidTurn {
                key: TabKey::agent(&root, agent),
                session: tab.session.clone(),
                instance,
                screen: tab.screen.clone().unwrap(),
            };
            app.session_registry
                .test_insert_tab(running.key.clone(), tab);
            app.record_agent_working_since(owner, agent, Some(now_rfc3339()));
            running
        })
    }

    fn output_ends(&self, running: &MidTurn) {
        let MidTurn {
            key,
            session,
            instance,
            screen,
        } = running;
        end_of_session(&self.state, key, session, Some(instance), screen);
    }

    fn turn_fails(&self, summary: &str) {
        let (owner, agent) = &self.who;
        let key = TabKey::agent(&self.root_of_agent(), agent);
        let failed = ActivityReport::own_work(AgentActivity::TurnFailed {
            summary: summary.into(),
            operation_id: None,
            episode_id: None,
        });
        self.with(|app| record_activity(app, &key, owner, agent, &failed));
    }
}

#[test]
fn a_session_that_ends_while_build_stops_did_not_crash() {
    let scene = Scene::new();
    let running = scene.mid_turn();
    scene.state.begin_shutdown();
    scene.output_ends(&running);
    assert_eq!(scene.open(), Vec::<Value>::new());
}

#[test]
fn a_session_that_ends_mid_turn_on_its_own_crashed() {
    let scene = Scene::new();
    let running = scene.mid_turn();
    scene.output_ends(&running);
    assert_eq!(scene.open()[0]["raised_by"]["kind"], "build");
}

#[test]
fn a_terminal_closed_because_its_checkout_is_gone_did_not_crash() {
    let scene = Scene::new();
    let running = scene.mid_turn();
    scene.with(|app| {
        let found = app.session_registry.terminal_cleanup_candidates();
        let theirs = found.iter().find(|it| *it.key() == running.key);
        assert!(app.reap_terminal_candidate(theirs.unwrap()).is_some());
    });
    assert_eq!(scene.open(), Vec::<Value>::new());
}

#[test]
fn a_turn_that_fails_reaches_the_phone_once_at_every_level_that_hears_alerts() {
    for (level, pushes) in [("alerts", 1), ("messages", 1), ("muted", 0)] {
        let mut scene = Scene::new();
        scene.agent_level(level);
        scene.turn_fails("Not signed in.");
        scene.step();
        let open = scene.open();
        assert_eq!(open.len(), 1, "{level}: {open:?}");
        assert_eq!(open[0]["raised_by"]["kind"], "build");
        assert_eq!(open[0]["text"], "Not signed in.");
        let sent = scene.sent_to_phone();
        assert_eq!(sent.len(), pushes, "{level}: {sent:?}");
    }
}

#[test]
fn a_failed_turn_is_over_once_the_agent_works_again() {
    let scene = Scene::new();
    scene.turn_fails("Not signed in.");
    assert_eq!(scene.open().len(), 1);
    let (owner, agent) = &scene.who;
    scene.with(|app| app.record_agent_working_since(owner, agent, Some(now_rfc3339())));
    assert_eq!(scene.open(), Vec::<Value>::new());
}

#[test]
fn muting_an_agent_before_the_alert_is_sent_cancels_the_push() {
    let mut scene = Scene::new();
    scene.offer("Shall I ship it?");
    scene.agent_level("muted");
    scene.step();
    assert_eq!(scene.sent_to_phone(), []);
    assert_eq!(scene.open()[0]["holder"]["kind"], "user");
}

#[test]
fn dismissing_an_ask_the_user_commented_after_points_to_the_comment() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    let alert = scene.only();
    scene.call(
        "tasks.comment",
        json!({ "task_id": task, "body": "Europe." }),
    );
    scene.clear(&alert, "op-1");
    scene.step();
    let body = scene.told().last().unwrap().body.clone();
    assert!(!body.contains("without an answer"), "{body}");
    assert!(body.contains("Read the later comments"), "{body}");
}
