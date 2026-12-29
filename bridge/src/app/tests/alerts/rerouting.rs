//! What a level keeps from the user, on its way to the agent's owner: told
//! once, by Build, and never handed on again.

use super::*;
use crate::alert::AlertAnswer;

/// A scene whose agent was created by nobody, so the project agent owns it.
struct Owned {
    scene: Scene,
    owner: (String, String),
}

impl Owned {
    fn at(level: &str) -> Self {
        let scene = Scene::new();
        let owner = scene.another_agent();
        let mut owned = Self { scene, owner };
        owned.scene.agent_level(level);
        owned.scene.step();
        owned.scene.sent_to_phone();
        owned
    }

    fn restart(&mut self) {
        self.scene.restart_service();
    }

    fn posts(&self, body: &str, blocked: bool, alert: Option<AlertDraft>) {
        self.scene
            .asks(BridgeAction::PostThreadMessage {
                still_working: false,
                waiting: false,
                blocked,
                body: body.into(),
                alert,
                attachments: Vec::new(),
            })
            .unwrap();
    }

    fn comments(&self, task: &str, body: &str) {
        let comment = BridgeAction::TrackerCommentTask {
            task_id: task.into(),
            body: body.into(),
            attachments: Vec::new(),
            refs: Vec::new(),
            track: Some(false),
            alert: None,
        };
        self.scene.with(|app| act(app, &self.scene.who, comment));
    }

    fn muted_task(&self) -> String {
        let task = self.scene.file();
        let muted = json!({ "task_id": task, "level": "muted" });
        self.scene.call("tasks.set_level", muted);
        task
    }

    /// The owner's messages that mention `text`, after everything due went out.
    fn owner_hears(&mut self, text: &str) -> Vec<ThreadMessage> {
        self.scene.step();
        self.scene.step();
        let told = self.scene.told_by(&self.owner).into_iter();
        told.filter(|message| message.body.contains(text)).collect()
    }

    fn owner_answers(&self, alert: &str, text: &str) -> Value {
        let answer = BridgeAction::AnswerAlert {
            alert_id: alert.into(),
            answer: AlertAnswer {
                option_ids: Vec::new(),
                text: Some(text.into()),
            },
        };
        self.scene.asks_as(&self.owner, answer).unwrap()
    }
}

#[test]
fn a_plain_message_goes_to_the_owner_only_when_the_user_turned_messages_off() {
    for (level, times) in [("messages", 0), ("alerts", 1), ("muted", 1)] {
        let mut owned = Owned::at(level);
        owned.posts("Tests pass on the branch.", false, None);
        let heard = owned.owner_hears("Tests pass on the branch.");
        assert_eq!(heard.len(), times, "{level}: {heard:?}");
        assert!(heard.iter().all(|notice| notice.from_build), "{level}");
        assert!(owned.scene.told().is_empty(), "{level}: nothing comes back");
        assert!(owned.scene.open().is_empty(), "{level}");
    }
}

#[test]
fn a_message_is_handed_over_once_across_a_restart() {
    let mut owned = Owned::at("muted");
    owned.posts("Tests pass on the branch.", false, None);
    owned.restart();
    assert_eq!(owned.owner_hears("Tests pass").len(), 1);
    owned.restart();
    assert_eq!(owned.owner_hears("Tests pass").len(), 1);
}

#[test]
fn messages_sent_before_a_change_of_level_stay_where_they_were() {
    let mut owned = Owned::at("messages");
    owned.posts("Tests pass on the branch.", false, None);
    owned.scene.agent_level("muted");
    assert!(owned.owner_hears("Tests pass").is_empty());
}

#[test]
fn a_blocked_agent_reaches_its_owner_at_every_level() {
    for level in ["messages", "alerts", "muted"] {
        let mut owned = Owned::at(level);
        owned.posts("The disk is full.", true, None);
        let heard = owned.owner_hears("The disk is full.");
        assert_eq!(heard.len(), 1, "{level}: {heard:?}");
        assert!(heard[0].body.contains("is blocked"), "{}", heard[0].body);
        assert!(owned.scene.open().is_empty(), "{level}: its owner has it");
    }
}

#[test]
fn a_blocked_message_with_its_own_ask_is_one_notice_when_the_owner_has_the_ask() {
    let mut owned = Owned::at("muted");
    let ask = AlertDraft::ask();
    owned.posts("May I delete the old builds?", true, Some(ask));
    let heard = owned.owner_hears("May I delete the old builds?");
    assert_eq!(heard.len(), 1, "{heard:?}");
    assert!(heard[0].body.contains(&owned.scene.only()));
}

#[test]
fn a_blocked_message_with_an_update_reaches_the_user_and_the_owner() {
    let mut owned = Owned::at("messages");
    owned.posts("The disk is full.", true, Some(AlertDraft::update()));
    assert_eq!(owned.owner_hears("The disk is full.").len(), 1);
    let open = owned.scene.open();
    assert_eq!(open.len(), 1, "{open:?}");
    assert_eq!(open[0]["kind"], "update");
    assert_eq!(open[0]["holder"]["kind"], "user");
}

#[test]
fn a_blocked_agent_with_no_owner_asks_the_user() {
    for alert in [None, Some(AlertDraft::update())] {
        let scene = Scene::with_the_project_agent();
        let owned = Owned {
            owner: scene.who.clone(),
            scene,
        };
        owned.posts("The disk is full.", true, alert);
        let open = owned.scene.open();
        assert_eq!(open.len(), 1, "{open:?}");
        assert_eq!(open[0]["kind"], "ask");
        assert_eq!(open[0]["holder"]["kind"], "user");
    }
}

#[test]
fn the_owner_answers_a_muted_ask_and_its_answer_stands() {
    let mut owned = Owned::at("muted");
    owned.scene.offer("Shall I ship it?");
    let alert = owned.scene.only();
    assert_eq!(owned.owner_hears("Shall I ship it?").len(), 1);
    assert_eq!(owned.scene.sent_to_phone(), []);

    let answered = owned.owner_answers(&alert, "Yes, as agreed.");
    assert_eq!(answered["applied"], true);
    assert_eq!(answered["alert"]["resolution"]["by"]["kind"], "agent");
    assert_eq!(
        answered["alert"]["resolution"]["by"]["agent_id"],
        owned.owner.1
    );
    let late = owned.scene.answer(&alert, "No.", "op-1");
    assert_eq!(late["applied"], false);
    assert_eq!(late["alert"]["resolution"]["text"], "Yes, as agreed.");

    owned.scene.step();
    let told = owned.scene.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].body.contains("Yes, as agreed."), "{}", told[0].body);
}

#[test]
fn an_owner_the_user_beats_to_the_answer_is_told_and_changes_nothing() {
    let mut owned = Owned::at("muted");
    owned.scene.offer("Shall I ship it?");
    let alert = owned.scene.only();
    owned.owner_hears("Shall I ship it?");
    assert_eq!(owned.scene.answer(&alert, "No.", "op-1")["applied"], true);
    let late = owned.owner_answers(&alert, "Yes, as agreed.");
    assert_eq!(late["applied"], false);
    assert_eq!(late["alert"]["resolution"]["text"], "No.");
    assert_eq!(owned.owner_hears("the user answered: No.").len(), 1);
    assert_eq!(owned.scene.told().len(), 1);
}

#[test]
fn an_answer_that_beats_the_hand_over_leaves_the_owner_out_of_it() {
    let mut owned = Owned::at("muted");
    owned.scene.offer("Shall I ship it?");
    let alert = owned.scene.only();
    owned.scene.answer(&alert, "No.", "op-1");
    assert!(owned.owner_hears(&alert).is_empty());
    assert_eq!(owned.scene.told().len(), 1);
}

#[test]
fn muting_hands_every_open_alert_over_in_one_notice_and_unmuting_takes_them_back() {
    let mut owned = Owned::at("messages");
    let first = "Shall I ship it?";
    owned.scene.offer(first);
    owned.scene.offer("And the docs?");
    assert!(owned.owner_hears(first).is_empty());
    owned.scene.sent_to_phone();

    owned.scene.agent_level("muted");
    let heard = owned.owner_hears(first);
    assert_eq!(heard.len(), 1);
    assert!(heard[0].body.contains("And the docs?"), "{}", heard[0].body);

    owned.scene.agent_level("messages");
    let returned = owned.owner_hears("directly and has it");
    assert_eq!(returned.len(), 1, "{returned:?}");
    assert_eq!(owned.scene.sent_to_phone().len(), 1, "one push for both");
    let open = owned.scene.open();
    assert!(open.iter().all(|alert| alert["holder"]["kind"] == "user"));
}

#[test]
fn a_muted_tasks_comment_goes_to_its_owner_once() {
    let mut owned = Owned::at("messages");
    let task = owned.muted_task();
    owned.comments(&task, "The migration is written.");
    let about = |owned: &mut Owned| {
        let told = owned.owner_hears("").into_iter();
        told.filter(|notice| {
            let on = notice.from_task.as_ref();
            on.is_some_and(|on| on.task_id == task)
        })
        .count()
    };
    assert_eq!(about(&mut owned), 1);
    owned.restart();
    assert_eq!(about(&mut owned), 1);

    owned.scene.comment(&task, "Which region?", true);
    assert_eq!(owned.owner_hears("Which region?").len(), 1);
    assert_eq!(about(&mut owned), 2, "the ask, and no second notice");
}

#[test]
fn a_muted_owner_is_told_and_nothing_travels_further() {
    let mut owned = Owned::at("muted");
    let (entity, agent) = owned.owner.clone();
    owned.scene.call(
        "conversation.set_level",
        json!({ "entity_id": entity, "agent_id": agent, "level": "muted" }),
    );
    owned.posts("Tests pass on the branch.", false, None);
    owned.scene.offer("Shall I ship it?");
    for _ in 0..4 {
        assert_eq!(owned.owner_hears("Tests pass").len(), 1);
        assert_eq!(owned.owner_hears("Shall I ship it?").len(), 1);
    }
    assert!(owned.scene.told().is_empty());
    assert_eq!(owned.scene.open().len(), 1);
}

#[test]
fn nothing_is_handed_over_while_rerouting_is_off() {
    let mut scene = Scene::new();
    let owner = scene.another_agent();
    scene.with(|app| app.store.as_ref().unwrap().stop_rerouting_alerts());
    scene.agent_level("muted");
    scene.step();
    let mut owned = Owned { scene, owner };
    owned.posts("Tests pass on the branch.", false, None);
    owned.posts("The disk is full.", true, None);
    assert!(owned.owner_hears("Tests pass").is_empty());
    assert!(owned.owner_hears("The disk is full.").is_empty());
}

impl Owned {
    fn owner_surfaces(&self, alert: &str, note: Option<&str>) -> Value {
        let surface = surface(alert, note);
        self.scene.asks_as(&self.owner, surface).unwrap()
    }
}

fn surface(alert: &str, note: Option<&str>) -> BridgeAction {
    BridgeAction::SurfaceAlert {
        alert_id: alert.into(),
        note: note.map(str::to_owned),
    }
}

/// A muted agent's ask, handed to its owner: the world, the alert and what the
/// owner was told.
fn ask_with_its_owner() -> (Owned, String, Vec<ThreadMessage>) {
    let mut owned = Owned::at("muted");
    owned.scene.offer("Shall I ship it?");
    let alert = owned.scene.only();
    let handed = owned.owner_hears("Shall I ship it?");
    (owned, alert, handed)
}

#[test]
fn an_ask_passed_up_reaches_the_user_once() {
    let (mut owned, alert, handed) = ask_with_its_owner();
    assert!(handed[0].body.contains("surface_alert"), "{handed:?}");
    assert_eq!(owned.scene.sent_to_phone(), []);

    let passed = owned.owner_surfaces(&alert, Some("The release waits for this."));
    assert_eq!(passed["applied"], true);
    assert_eq!(passed["alert"]["id"], alert);
    assert_eq!(passed["alert"]["holder"]["kind"], "user");
    let by = &passed["alert"]["surfaced"][0];
    assert_eq!(by["agent_id"], owned.owner.1);
    assert_eq!(by["note"], "The release waits for this.");
    assert_eq!(owned.owner_surfaces(&alert, None)["applied"], false);
    owned.scene.step();
    assert_eq!(owned.scene.sent_to_phone().len(), 1, "one push");
    let open = owned.scene.open();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0]["surfaced"], passed["alert"]["surfaced"]);
    assert_eq!(open[0]["place"]["agent_id"], owned.scene.who.1);
}

#[test]
fn the_answer_to_an_ask_passed_up_goes_straight_back() {
    let (mut owned, alert, _) = ask_with_its_owner();
    owned.owner_surfaces(&alert, None);
    owned.scene.step();
    owned.scene.answer(&alert, "Yes, today.", "op-1");
    let over = owned.owner_hears("the user answered: Yes, today.");
    assert_eq!(over.len(), 1);
    assert!(over[0].body.contains("nothing to relay"), "{over:?}");
    let told = owned.scene.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].body.contains("Yes, today."), "{told:?}");
}

#[test]
fn an_agent_cannot_pass_up_what_it_does_not_hold() {
    let (owned, alert, _) = ask_with_its_owner();
    let refused = owned.scene.asks(surface(&alert, None)).unwrap_err();
    assert!(refused.contains("do not hold"), "{refused}");
    let unknown = owned.scene.asks_as(&owned.owner, surface("al-none", None));
    assert!(unknown.is_err());
    assert_eq!(owned.scene.open()[0]["holder"]["kind"], "agent");
}

#[test]
fn the_user_snooze_stays_private_when_an_alert_moves_to_its_owner() {
    let owned = Owned::at("messages");
    owned.posts("Preview ready.", false, Some(AlertDraft::update()));
    let alert = owned.scene.only();
    owned
        .scene
        .call("alerts.snooze", json!({"alert_id": alert, "until": null}));
    owned.scene.agent_level("muted");

    let listed = owned
        .scene
        .asks_as(
            &owned.owner,
            BridgeAction::ListAlerts {
                held: true,
                agent_id: None,
                task_id: None,
                all: false,
                cursor: None,
            },
        )
        .unwrap();
    assert_eq!(listed["alerts"][0]["id"], alert);
    assert!(listed["alerts"][0].get("snooze").is_none());
    assert_eq!(
        owned
            .scene
            .refused("alerts.unsnooze", json!({"alert_id": alert})),
        "invalid_params"
    );
    assert_eq!(
        owned
            .scene
            .refused("alerts.snooze", json!({"alert_id": alert, "until": null})),
        "invalid_params"
    );

    owned.scene.agent_level("messages");
    assert_eq!(owned.scene.open()[0]["snooze"], json!({"until": null}));
}
