//! The alert tools an agent calls, on what it raised and what it holds.

use super::*;

impl Scene {
    pub(super) fn asks(&self, action: BridgeAction) -> Result<Value, String> {
        self.asks_as(&self.who, action)
    }

    pub(super) fn asks_as(
        &self,
        who: &(String, String),
        action: BridgeAction,
    ) -> Result<Value, String> {
        self.with(|app| app.on_agent_mcp_action(&who.0, &who.1, action))
    }

    pub(super) fn another_agent(&self) -> (String, String) {
        let who = self.with(|app| super::super::project_agent::project_agent(app, &self.project));
        self.listens(&who, AgentStatus::Waiting);
        who
    }
}

fn list() -> BridgeAction {
    named(None, None)
}

fn named(agent_id: Option<&str>, task_id: Option<&str>) -> BridgeAction {
    BridgeAction::ListAlerts {
        held: false,
        agent_id: agent_id.map(str::to_owned),
        task_id: task_id.map(str::to_owned),
        all: false,
        cursor: None,
    }
}

fn clear(alert_id: &str, reason: Option<&str>) -> BridgeAction {
    BridgeAction::ClearAlert {
        alert_id: alert_id.into(),
        reason: reason.map(str::to_owned),
    }
}

fn texts(listed: &Value) -> Vec<&str> {
    let alerts = listed["alerts"].as_array().unwrap().iter();
    alerts
        .map(|alert| alert["text"].as_str().unwrap())
        .collect()
}

#[test]
fn an_agent_lists_what_it_raised_and_takes_it_back() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.offer("Shall I ship it?");
    scene.comment(&task, "Which region?", true);
    let listed = scene.asks(list()).unwrap();
    assert_eq!(texts(&listed), ["Which region?", "Shall I ship it?"]);
    assert_eq!(listed["next_cursor"], Value::Null);

    let ask = listed["alerts"][0]["id"].as_str().unwrap();
    let cleared = scene.asks(clear(ask, Some("Found it."))).unwrap();
    assert_eq!(cleared["applied"], true);
    assert_eq!(cleared["alert"]["state"], "withdrawn");
    assert_eq!(cleared["alert"]["resolution"]["reason"], "by_raiser");
    assert_eq!(cleared["alert"]["resolution"]["text"], "Found it.");
    scene.step();
    assert!(scene.told().is_empty(), "its own withdrawal is no news");

    assert_eq!(texts(&scene.asks(list()).unwrap()), ["Shall I ship it?"]);
    let all = BridgeAction::ListAlerts {
        held: false,
        agent_id: None,
        task_id: Some(task),
        all: true,
        cursor: None,
    };
    assert_eq!(texts(&scene.asks(all).unwrap()), ["Which region?"]);
}

#[test]
fn taking_back_an_answered_ask_returns_the_answer_that_stands() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    scene.answer(&alert, "Tomorrow", "op-1");
    let late = scene.asks(clear(&alert, None)).unwrap();
    assert_eq!(late["applied"], false);
    assert_eq!(late["alert"]["resolution"]["text"], "Tomorrow");
}

#[test]
fn an_agent_reads_and_ends_only_the_alerts_it_has_to_do_with() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    let owner = scene.another_agent();
    assert_eq!(texts(&scene.asks_as(&owner, list()).unwrap()), [""; 0]);
    let refusal = scene.asks_as(&owner, clear(&alert, None)).unwrap_err();
    assert!(refusal.contains("The user has this alert"), "{refusal}");
    let answer = BridgeAction::AnswerAlert {
        alert_id: alert.clone(),
        answer: crate::alert::AlertAnswer {
            option_ids: Vec::new(),
            text: Some("Yes".into()),
        },
    };
    assert!(scene.asks(answer.clone()).is_err(), "not its own either");
    assert!(scene.asks_as(&owner, answer).is_err());
    assert!(scene.asks(clear("al-none", None)).is_err());
    assert_eq!(scene.only(), alert, "still open");
}

#[test]
fn an_ended_alert_reads_as_unknown_to_an_agent_it_never_concerned() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    scene.answer(&alert, "Tomorrow", "op-1");
    let other = scene.another_agent();
    let tried = |alert_id: &str| {
        let answer = crate::alert::AlertAnswer {
            option_ids: Vec::new(),
            text: Some("Yes".into()),
        };
        let calls = [
            BridgeAction::AnswerAlert {
                alert_id: alert_id.into(),
                answer,
            },
            clear(alert_id, None),
            BridgeAction::SurfaceAlert {
                alert_id: alert_id.into(),
                note: None,
            },
        ];
        calls.map(|call| scene.asks_as(&other, call).unwrap_err())
    };
    assert_eq!(tried(&alert), tried("al-none"));
}

#[test]
fn naming_an_agent_shows_what_was_raised_there_only_to_its_owner() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let project_agent = scene.another_agent();
    let there = named(Some(&scene.who.1), None);
    let listed = scene.asks_as(&project_agent, there).unwrap();
    assert_eq!(texts(&listed), ["Shall I ship it?"]);

    let mut above = named(Some(&project_agent.1), None);
    assert_eq!(texts(&scene.asks(above.clone()).unwrap()), [""; 0]);
    if let BridgeAction::ListAlerts { held, .. } = &mut above {
        *held = true;
    }
    assert_eq!(texts(&scene.asks(above).unwrap()), [""; 0]);
}

fn post(body: &str, waiting: bool, alert: Option<AlertDraft>) -> BridgeAction {
    BridgeAction::PostThreadMessage {
        still_working: false,
        waiting,
        blocked: false,
        body: body.into(),
        alert,
        attachments: Vec::new(),
    }
}

#[test]
fn waiting_takes_an_ask_attached_or_still_open() {
    let scene = Scene::new();
    let waiting = |alert| scene.asks(post("Stopping here.", true, alert));
    let refusal = crate::alert::words::WAITING_WITHOUT_ASK;
    assert_eq!(waiting(None).unwrap_err(), refusal);
    assert_eq!(waiting(Some(AlertDraft::update())).unwrap_err(), refusal);
    scene
        .asks(post("Done for now.", false, None))
        .expect("Complete needs no ask");

    waiting(Some(AlertDraft::ask())).expect("the ask it carries");
    waiting(None).expect("the ask still open in its thread");
    scene.answer(&scene.only(), "Go on.", "op-1");
    let refused = waiting(None).unwrap_err();
    assert_eq!(refused, refusal, "an answered ask waits for nobody");

    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    waiting(None).expect("an ask open on a task");
}
