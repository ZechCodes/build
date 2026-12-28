//! What stands between an alert and whoever it is for: a snooze, an archived
//! project, a deletion. Then the usage alert, which Build raises from what a
//! session reports.

use super::*;
use crate::harness::usage_limit::UsageLimited;
use crate::harness::{AgentStatus, SessionStatusSnapshot};

#[test]
fn a_snoozed_agents_alert_stays_open_and_is_not_sent() {
    let mut scene = Scene::new();
    let agent = json!({ "entity_id": scene.who.0, "agent_id": scene.who.1 });
    let mut until_cleared = agent.clone();
    until_cleared["until"] = Value::Null;
    scene.call("conversation.snooze", until_cleared);
    scene.offer("Shall I ship it?");
    scene.step();
    assert_eq!(scene.sent_to_phone(), []);
    assert_eq!(scene.open()[0]["holder"]["kind"], "user");

    scene.call("conversation.unsnooze", agent);
    scene.step();
    assert_eq!(scene.sent_to_phone(), [], "what it held back stays unsent");
    scene.offer("And now?");
    scene.step();
    assert_eq!(scene.sent_to_phone().len(), 1);
}

#[test]
fn a_snoozed_tasks_alert_stays_open_and_is_not_sent() {
    let mut scene = Scene::new();
    let task = scene.file();
    let until_cleared = json!({ "task_id": task, "until": null });
    scene.call("tasks.snooze", until_cleared);
    scene.comment(&task, "Which region?", true);
    scene.step();
    assert_eq!(scene.sent_to_phone(), []);
    assert_eq!(scene.open().len(), 1);
}

#[test]
fn an_answer_waits_for_an_archived_project_to_come_back() {
    let mut scene = Scene::with_the_project_agent();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    let project = json!({ "project_id": scene.project });
    let before = scene.told().len();
    scene.answer(&alert, "Ship it.", "op-1");
    scene.drop_workspaces();
    scene.close_session();
    scene.call("project.archive", project.clone());
    scene.step();
    assert_eq!(scene.told().len(), before, "nothing reaches it there");

    scene.call("project.restore", project);
    scene.log = scene.listens(&scene.who, AgentStatus::Waiting);
    scene.step();
    scene.step();
    assert_eq!(scene.told().len(), before + 1);
}

#[test]
fn deleting_a_project_leaves_none_of_its_alerts_open() {
    let scene = Scene::with_the_project_agent();
    scene.offer("Shall I ship it?");
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    assert_eq!(scene.open().len(), 2);
    let delete = json!({ "project_id": scene.project, "confirm": true, "tasks": "delete" });
    scene.drop_workspaces();
    scene.call("project.delete", delete);
    let left = scene.call("alerts.list", json!({}));
    assert_eq!(left["alerts"], json!([]));
}

#[test]
fn a_usage_limit_is_one_update_until_a_turn_succeeds() {
    let scene = Scene::new();
    let mut seen = Default::default();
    let mut report = |snapshot: &SessionStatusSnapshot| {
        scene.with(|app| app.record_usage_limit(&scene.who.0, &scene.who.1, snapshot, &mut seen));
    };
    let limited = SessionStatusSnapshot::new(AgentStatus::Waiting).limited(UsageLimited {
        said: "You've hit your session limit".into(),
        resets_at: None,
    });
    report(&limited);
    report(&limited);
    let open = scene.open();
    assert_eq!(open.len(), 1, "{open:?}");
    assert_eq!(open[0]["kind"], "update");
    assert_eq!(open[0]["raised_by"]["kind"], "build");
    assert_eq!(open[0]["source"]["agent_id"], scene.who.1);

    report(&SessionStatusSnapshot::new(AgentStatus::Waiting).successful_response());
    assert_eq!(scene.open(), Vec::<Value>::new());
}

#[test]
fn snoozing_one_alert_persists_without_ending_it_or_quieting_neighbors() {
    let mut scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    let before = scene.told().len();
    let changed = scene.call("alerts.snooze", json!({ "alert_id": alert, "until": null }));
    assert_eq!(changed["alert"]["snooze"], json!({"until": null}));
    assert_eq!(changed["alert"]["state"], "open");
    scene.restart_service();
    assert_eq!(scene.open()[0]["snooze"], json!({"until": null}));
    scene.offer("And now?");
    scene.step();
    assert_eq!(scene.sent_to_phone().len(), 1);
    assert_eq!(scene.told().len(), before);

    let unchanged = scene.call("alerts.unsnooze", json!({ "alert_id": alert }));
    assert!(unchanged["alert"].get("snooze").is_none());
    scene.step();
    assert_eq!(scene.sent_to_phone().len(), 1, "no phone replay");
}

#[test]
fn a_snoozed_task_update_is_private_and_dismissal_ends_its_snooze() {
    let scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Preview ready.", false);
    let alert = scene.only();
    scene.call("alerts.snooze", json!({ "alert_id": alert, "until": null }));

    let get_alert = |detail: &Value| {
        detail["timeline"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["alert"]["id"] == alert)
            .unwrap()["alert"]
            .clone()
    };
    let detail = scene.call("tasks.get", json!({ "task_id": task }));
    assert_eq!(get_alert(&detail)["snooze"], json!({"until": null}));
    let detail = scene
        .asks(BridgeAction::TrackerGetTask { task_id: task })
        .unwrap();
    assert!(get_alert(&detail).get("snooze").is_none());

    let cleared = scene.clear(&alert, "clear-1");
    assert_eq!(cleared["alert"]["state"], "cleared");
    assert!(cleared["alert"].get("snooze").is_none());
    assert_eq!(
        scene.refused("alerts.snooze", json!({ "alert_id": alert, "until": null })),
        "invalid_params"
    );
}
