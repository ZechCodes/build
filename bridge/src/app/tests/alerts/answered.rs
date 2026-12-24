//! How fast the agent that asked hears the answer, and that it hears it once
//! whatever the bridge does in between.

use super::*;
use crate::alert::AlertAnswer;
use crate::app::DeliveryRunner;
use crate::timing::FrameClock;

const ASK: &str = "Shall I ship it?";

impl Scene {
    fn asks_and_is_answered(&self, question: &str, answer: &str) {
        let before: Vec<_> = self
            .open()
            .iter()
            .map(|alert| alert["id"].clone())
            .collect();
        self.offer(question);
        let open = self.open().into_iter();
        let mut new = open.filter(|alert| !before.contains(&alert["id"]));
        let alert = new.next().unwrap()["id"].as_str().unwrap().to_string();
        self.answer(&alert, answer, answer);
    }

    /// Let every settle window end and send whatever is then due.
    fn windows_end(&self) {
        self.with(|app| app.delivery_queue.lapse_settle_windows());
        DeliveryRunner::drain(&self.state, &FrameClock::new().frame("agent.deliver"));
    }

    fn task_moves(&self, line: &str) {
        self.with(|app| {
            app.post_from_build_and_wake(&self.who.0, &self.who.1, "task_notice", |thread, now| {
                thread.post_user_from_build(line, now);
            })
            .unwrap();
        });
    }

    /// Run `meanwhile` while another turn is on its way to the agent, which
    /// holds back any that comes due.
    fn while_sending<T>(&mut self, meanwhile: impl FnOnce(&mut Self) -> T) -> T {
        self.task_moves("Task #1 moved.");
        let (_, mark) = self.with(|app| {
            app.delivery_queue.lapse_settle_windows();
            app.take_pending_turns().next_turn().unwrap()
        });
        self.with(|app| {
            app.edit_agent_conversation(&self.who.0, &self.who.1, |thread, _| {
                thread.read_unread(&now_rfc3339());
                Ok(())
            })
            .unwrap();
        });
        let state = Arc::clone(&self.state);
        let done = meanwhile(self);
        mark.settle(&mut state.lock().unwrap());
        done
    }
}

/// How many of the turns handed over carry `text`.
fn heard(log: &SessionLog, text: &str) -> usize {
    log.turns()
        .iter()
        .filter(|turn| turn.contains(text))
        .count()
}

#[test]
fn an_answer_reaches_an_idle_agent_at_once_and_only_once() {
    let mut scene = Scene::new();
    scene.asks_and_is_answered(ASK, "Tomorrow");
    scene.step();
    assert_eq!(heard(&scene.log, "Tomorrow"), 1, "{:?}", scene.log.turns());

    scene.windows_end();
    scene.step();
    assert_eq!(scene.log.turns().len(), 1, "{:?}", scene.log.turns());
}

#[test]
fn a_dismissal_reaches_an_idle_agent_at_once() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    scene.clear(&scene.only(), "op-1");
    scene.step();
    assert_eq!(heard(&scene.log, "without an answer"), 1);
    scene.windows_end();
    assert_eq!(scene.log.turns().len(), 1);
}

#[test]
fn an_owning_agents_answer_reaches_the_asker_at_once() {
    let mut scene = Scene::new();
    let owner = scene.another_agent();
    scene.agent_level("muted");
    scene.step();
    scene.offer(ASK);
    scene.step();
    let answer = BridgeAction::AnswerAlert {
        alert_id: scene.only(),
        answer: AlertAnswer {
            option_ids: Vec::new(),
            text: Some("Tomorrow".into()),
        },
    };
    scene.asks_as(&owner, answer).unwrap();
    scene.step();
    assert_eq!(heard(&scene.log, "Tomorrow"), 1);
}

#[test]
fn answers_given_together_each_arrive_once() {
    let mut scene = Scene::new();
    for (question, answer) in [(ASK, "Tomorrow"), ("Which region?", "Europe")] {
        scene.asks_and_is_answered(question, answer);
    }
    scene.step();
    scene.windows_end();
    for answer in ["Tomorrow", "Europe"] {
        assert_eq!(heard(&scene.log, answer), 1, "{:?}", scene.log.turns());
    }
}

#[test]
fn an_answer_takes_the_waiting_notices_with_it() {
    let mut scene = Scene::new();
    scene.task_moves("Task #1 moved.");
    scene.step();
    assert_eq!(scene.log.turns().len(), 0, "a notice still waits");
    scene.asks_and_is_answered(ASK, "Tomorrow");
    scene.step();
    scene.windows_end();
    let turns = scene.log.turns();
    assert_eq!(turns.len(), 1, "{turns:?}");
    assert!(turns[0].contains("Task #1 moved."), "{turns:?}");
    assert!(turns[0].contains("Tomorrow"), "{turns:?}");
}

#[test]
fn an_ask_handed_to_its_owner_still_waits_out_the_window() {
    let mut scene = Scene::new();
    let owner = scene.another_agent();
    let owners = scene.listens(&owner, AgentStatus::Waiting);
    scene.agent_level("muted");
    scene.step();
    scene.offer(ASK);
    scene.step();
    assert_eq!(heard(&owners, ASK), 0);
    scene.windows_end();
    assert_eq!(heard(&owners, ASK), 1);
}

#[test]
fn a_working_agent_hears_an_answer_once_after_what_came_before_it() {
    let mut scene = Scene::new();
    let log = scene.listens(&scene.who, AgentStatus::Working);
    let (entity, agent) = &scene.who;
    scene.call(
        "thread.post",
        json!({ "entity_id": entity, "agent_id": agent, "body": "How is it going?" }),
    );
    scene.asks_and_is_answered(ASK, "Tomorrow");
    scene.step();
    scene.windows_end();
    for text in ["How is it going?", "Tomorrow"] {
        assert_eq!(heard(&log, text), 1, "{:?}", log.turns());
    }
    let said = log.turns().join("\n");
    assert!(said.find("How is it going?") < said.find("Tomorrow"));
}

#[test]
fn an_answer_waits_for_the_turn_already_on_its_way() {
    let mut scene = Scene::new();
    scene.while_sending(|scene| {
        scene.asks_and_is_answered(ASK, "Tomorrow");
        scene.step();
        assert_eq!(scene.log.turns().len(), 0);
    });
    scene.step();
    scene.windows_end();
    assert_eq!(heard(&scene.log, "Tomorrow"), 1);
    assert_eq!(scene.log.turns().len(), 1);
}

#[test]
fn a_restart_before_the_answer_is_delivered_still_wakes_the_asker_once() {
    for restart in [Scene::crash, Scene::stop] {
        let mut scene = Scene::new();
        scene.while_sending(|scene| {
            scene.asks_and_is_answered(ASK, "Tomorrow");
            scene.step();
            assert_eq!(scene.log.turns().len(), 0, "not told yet");
            restart(scene);
        });
        let turns = scene.log.turns();
        assert_eq!(turns.len(), 1, "without the wait: {turns:?}");
        assert!(turns[0].contains("Tomorrow"), "{turns:?}");
        scene.windows_end();
        assert_eq!(scene.log.turns().len(), 1);

        scene.crash();
        scene.windows_end();
        assert_eq!(scene.log.turns().len(), 0, "a second restart is silent");
    }
}

#[test]
fn an_answer_stored_just_before_a_restart_is_told_right_after_it() {
    for restart in [Scene::crash, Scene::stop] {
        let mut scene = Scene::new();
        scene.asks_and_is_answered(ASK, "Tomorrow");
        restart(&mut scene);
        scene.step();
        assert_eq!(heard(&scene.log, "Tomorrow"), 1);
    }
}
