//! Alerts through the app: the verbs a client calls, and what the alert
//! service then tells agents and phones.

use super::project_agent::added_project;
use super::project_coordinator::{a_repo, booted};
use super::protocol::status::insert_agent_tab;
use super::support::{DictatedSession, SessionLog};
use super::tracker::filed;
use super::web_push::{act, agent_on, agent_says, forget_debounce, listening, sent};
use super::*;
use crate::alert::{AlertDraft, AttentionLevel, LevelSetBy};
use crate::app::alerts::AlertSender;
use crate::app::AppMutex;
use crate::harness::AgentStatus;
use crate::mcp::BridgeAction;
use crate::thread::{MessageOption, MessageRole, SessionLoss, ThreadItem, ThreadMessage};
use crate::tracker::Actor;

#[path = "alerts/agent_tools.rs"]
mod agent_tools;
#[path = "alerts/answered.rs"]
mod answered;
#[path = "alerts/failing.rs"]
mod failing;
#[path = "alerts/interrupted.rs"]
mod interrupted;
#[path = "alerts/rerouting.rs"]
mod rerouting;
#[path = "alerts/restarted.rs"]
mod restarted;

/// A project whose store is on disk, with one agent the user follows.
struct Scene {
    root: tempfile::TempDir,
    _repo: tempfile::TempDir,
    state: Arc<AppMutex>,
    sender: AlertSender,
    project: String,
    who: (String, String),
    /// Every turn handed to the agent's idle session.
    log: SessionLog,
}

impl Scene {
    fn new() -> Self {
        Self::asked_by(|state, project| {
            let workspace = super::project_agent::workspace(state, project, "asking");
            let ensured = state.handle(req(
                "workspace.ensure_conversation",
                json!({ "workspace_id": workspace }),
            ));
            let owner = ensured["result"]["run_id"].as_str().unwrap().to_string();
            let agent = agent_on(state, &owner, true);
            (owner, agent)
        })
    }

    /// The project's own agent, so no workspace of its own holds the project open.
    fn with_the_project_agent() -> Self {
        Self::asked_by(super::project_agent::project_agent)
    }

    fn asked_by(pick: impl FnOnce(&mut AppState, &str) -> (String, String)) -> Self {
        let root = tempfile::tempdir().unwrap();
        let (repo, path) = a_repo();
        let mut state = listening(booted(&std::fs::canonicalize(root.path()).unwrap()));
        let project = added_project(&mut state, &path);
        let who = pick(&mut state, &project);
        sent(&mut state);
        let state = state.shared();
        let sender = AlertSender::new(&state).unwrap();
        let mut scene = Self {
            root,
            _repo: repo,
            state,
            sender,
            project,
            who,
            log: SessionLog::default(),
        };
        scene.log = scene.listens(&scene.who, AgentStatus::Waiting);
        scene
    }

    /// Give `who` a session that reports `status` and keeps what it is sent,
    /// so a turn that is due starts no harness.
    fn listens(&self, who: &(String, String), status: AgentStatus) -> SessionLog {
        let log = SessionLog::default();
        let session = DictatedSession::reporting(status).recording_into(&log);
        self.with(|app| {
            let root = app.entity_agent_root(&who.0).unwrap();
            insert_agent_tab(app, &root, &who.0, &who.1, session);
        });
        log
    }

    fn with<T>(&self, work: impl FnOnce(&mut AppState) -> T) -> T {
        work(&mut self.state.lock().unwrap())
    }

    fn call(&self, method: &str, params: Value) -> Value {
        let answered = self.with(|app| app.handle(req(method, params)));
        assert_eq!(answered["ok"], true, "{method}: {answered:?}");
        answered["result"].clone()
    }

    fn refused(&self, method: &str, params: Value) -> String {
        let answered = self.with(|app| app.handle(req(method, params)));
        assert_eq!(answered["ok"], false, "{method}: {answered:?}");
        answered["error_code"].as_str().unwrap().to_string()
    }

    fn step(&mut self) -> bool {
        self.sender.step(&self.state)
    }

    /// Forget everything the process held: only what is stored is left.
    fn restart_service(&mut self) {
        let store = crate::store::Store::new(self.root.path().join("store")).unwrap();
        self.with(|app| app.store = Some(store));
        self.sender = AlertSender::new(&self.state).unwrap();
    }

    /// The process is gone, writing nothing more, and a new one starts on what
    /// it stored.
    fn crash(&mut self) {
        self.boot_after(|_| {});
    }

    /// The process wrote who was up before it went.
    fn stop(&mut self) {
        let roster = self.with(|app| app.resume_roster("previous"));
        self.boot_after(|root| roster.save(root).unwrap());
    }

    fn boot_after(&mut self, leaves: impl FnOnce(&std::path::Path)) {
        let root = std::fs::canonicalize(self.root.path()).unwrap();
        self.state = listening(booted(&root)).shared();
        self.sender = AlertSender::new(&self.state).unwrap();
        self.log = self.listens(&self.who, AgentStatus::Waiting);
        leaves(&root);
        AppState::resume_after_restart(&self.state, &root, "current");
    }

    /// The adopted main checkout would hold the project open.
    fn drop_workspaces(&self) {
        self.with(|app| app.workspaces.forget_project(&self.project));
    }

    /// A session still up would hold it open too.
    fn close_session(&self) {
        self.with(|app| {
            let root = app.entity_agent_root(&self.who.0).unwrap();
            let key = TabKey::agent(&root, &self.who.1);
            app.session_registry.test_remove_tab(&key).unwrap();
        });
    }

    fn offer(&self, body: &str) {
        let options = ["Ship it", "Wait"]
            .iter()
            .enumerate()
            .map(|(at, label)| MessageOption {
                id: format!("option-{}", at + 1),
                label: (*label).into(),
                message: (at == 0).then(|| "Ship it to dev now.".into()),
            })
            .collect();
        self.with(|app| {
            app.edit_agent_conversation(&self.who.0, &self.who.1, |thread, _| {
                thread.post_agent_offering(body, options, now_rfc3339(), false);
                Ok(())
            })
            .unwrap();
        });
    }

    fn file(&self) -> String {
        self.with(|app| {
            let task = filed(app, &self.project, "Land the work");
            task["id"].as_str().unwrap().to_string()
        })
    }

    fn comment(&self, task_id: &str, body: &str, ask: bool) {
        let comment = BridgeAction::TrackerCommentTask {
            task_id: task_id.into(),
            body: body.into(),
            attachments: Vec::new(),
            refs: Vec::new(),
            track: Some(false),
            alert: Some(if ask {
                AlertDraft::ask()
            } else {
                AlertDraft::update()
            }),
        };
        self.with(|app| act(app, &self.who, comment));
    }

    fn open(&self) -> Vec<Value> {
        let listed = self.call("alerts.list", json!({ "project_id": self.project }));
        listed["alerts"].as_array().unwrap().clone()
    }

    /// The one open alert's id.
    fn only(&self) -> String {
        let open = self.open();
        assert_eq!(open.len(), 1, "{open:?}");
        open[0]["id"].as_str().unwrap().to_string()
    }

    fn answer(&self, alert: &str, text: &str, operation: &str) -> Value {
        self.call(
            "alerts.answer",
            json!({ "alert_id": alert, "text": text, "operation_id": operation }),
        )
    }

    fn clear(&self, alert: &str, operation: &str) -> Value {
        self.call(
            "alerts.clear",
            json!({ "alert_id": alert, "operation_id": operation }),
        )
    }

    /// What anyone but the agent itself has said to it.
    fn told(&self) -> Vec<ThreadMessage> {
        self.told_by(&self.who)
    }

    fn told_by(&self, who: &(String, String)) -> Vec<ThreadMessage> {
        self.with(|app| {
            let thread = app.agent_conversation(&who.0, Some(&who.1));
            let items = thread.unwrap().items.iter();
            items
                .filter_map(|item| match item {
                    ThreadItem::Message(message) if message.role == MessageRole::User => {
                        Some(message.clone())
                    }
                    _ => None,
                })
                .collect()
        })
    }

    fn sent_to_phone(&self) -> Vec<(String, Option<String>)> {
        self.with(|app| {
            let ids = std::mem::take(&mut app.sent_notifies);
            let contents = std::mem::take(&mut app.sent_push_contents);
            forget_debounce(app);
            ids.into_iter()
                .zip(contents)
                .map(|((id, _), content)| (id, content.map(|content| content.body)))
                .collect()
        })
    }

    fn agent_level(&self, level: &str) {
        self.call(
            "conversation.set_level",
            json!({ "entity_id": self.who.0, "agent_id": self.who.1, "level": level }),
        );
    }
}

#[test]
fn an_option_answers_a_threads_ask_as_a_reply_there() {
    let mut scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();

    let resolved = scene.call(
        "alerts.answer",
        json!({ "alert_id": alert, "option_ids": ["option-1"], "operation_id": "op-1" }),
    );
    assert_eq!(resolved["applied"], true);
    assert_eq!(resolved["alert"]["state"], "answered");
    scene.step();

    let told = scene.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0].body, "Ship it to dev now.");
    assert!(told[0].answers_options_of.is_some());
    assert!(!told[0].from_build);
    assert!(scene.open().is_empty());
}

#[test]
fn an_answer_is_delivered_once_across_a_restart_and_a_retry() {
    let mut scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    assert_eq!(scene.answer(&alert, "Tomorrow", "op-1")["applied"], true);

    scene.restart_service();
    scene.step();
    assert_eq!(scene.answer(&alert, "Tomorrow", "op-1")["applied"], true);
    let late = scene.answer(&alert, "Never", "op-2");
    assert_eq!(late["applied"], false);
    assert_eq!(late["alert"]["resolution"]["text"], "Tomorrow");
    assert_eq!(scene.clear(&alert, "op-3")["applied"], false);
    scene.restart_service();
    scene.step();

    let told = scene.told();
    let bodies: Vec<_> = told.iter().map(|message| message.body.as_str()).collect();
    assert_eq!(bodies, ["Tomorrow"]);
}

#[test]
fn an_ask_on_a_task_is_answered_with_one_notice_wearing_the_task() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    let alert = scene.only();
    scene.answer(&alert, "Europe", "op-1");
    scene.step();
    scene.step();

    let told = scene.told();
    assert_eq!(told.len(), 1, "{told:?}");
    let notice = &told[0];
    assert!(notice.from_build);
    assert_eq!(notice.from_task.as_ref().unwrap().task_id, task);
    let saved = serde_json::to_value(notice).unwrap();
    assert_eq!(saved["task_ask_answer"]["id"], alert);
    assert_eq!(saved["task_ask_answer"]["task_id"], task);
    assert_eq!(
        saved["task_ask_answer"]["comment_id"],
        notice.comment_sources[0].comment_id
    );
    let turns = scene.log.turns();
    assert_eq!(turns.len(), 1);
    assert!(turns[0].contains("Answer: Europe"));
    assert!(!turns[0].contains("task_ask_answer"));
    for text in ["Which region?", "Europe"] {
        assert!(notice.body.contains(text), "{}", notice.body);
    }
    assert!(
        !notice.body.contains("does not reopen it"),
        "{}",
        notice.body
    );
}

#[test]
fn an_answer_on_a_finished_task_says_it_stays_finished() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    let alert = scene.only();
    scene.call("tasks.update", json!({ "task_id": task, "status": "done" }));
    assert_eq!(scene.only(), alert, "finishing leaves the ask open");
    scene.answer(&alert, "Europe", "op-1");
    scene.step();

    let body = scene.told().last().unwrap().body.clone();
    assert!(body.contains("does not reopen it"), "{body}");
}

#[test]
fn a_dismissed_ask_tells_the_agent_and_a_cleared_update_does_not() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "The build is green", false);
    scene.clear(&scene.only(), "op-1");
    scene.step();
    assert!(scene.told().is_empty(), "{:?}", scene.told());

    scene.comment(&task, "Which region?", true);
    scene.clear(&scene.only(), "op-2");
    scene.step();
    let told = scene.told();
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(
        told[0].body.contains("without an answer: Which region?"),
        "{}",
        told[0].body
    );
}

#[test]
fn an_answer_that_does_not_fit_the_ask_is_refused_and_leaves_it_open() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let alert = scene.only();
    for (options, text) in [
        (json!(["option-9"]), None),
        (json!(["option-1", "option-2"]), None),
        (json!(["option-1"]), Some("and more")),
        (json!([]), None),
    ] {
        let code = scene.refused(
            "alerts.answer",
            json!({ "alert_id": alert, "option_ids": options, "text": text, "operation_id": "op" }),
        );
        assert_eq!(code, "invalid_params");
    }
    let unknown = json!({ "alert_id": "al-none", "operation_id": "op" });
    assert_eq!(scene.refused("alerts.clear", unknown), "not_found");
    assert_eq!(scene.only(), alert);
}

#[test]
fn the_list_filters_pages_and_refuses_a_cursor_it_never_gave() {
    let scene = Scene::new();
    let task = scene.file();
    for body in ["One", "Two", "Three"] {
        scene.comment(&task, body, true);
    }
    scene.offer("Shall I ship it?");
    let texts = |params: Value| -> (Vec<String>, Value) {
        let listed = scene.call("alerts.list", params);
        let alerts = listed["alerts"].as_array().unwrap().iter();
        let texts = alerts.map(|alert| alert["text"].as_str().unwrap().to_string());
        (texts.collect(), listed["next_cursor"].clone())
    };

    let (all, end) = texts(json!({}));
    assert_eq!(all, ["Shall I ship it?", "Three", "Two", "One"]);
    assert_eq!(end, Value::Null);
    let (first, cursor) = texts(json!({ "task_id": task, "limit": 2 }));
    assert_eq!(first, ["Three", "Two"]);
    let (rest, end) = texts(json!({ "task_id": task, "limit": 2, "cursor": cursor }));
    assert_eq!(rest, ["One"]);
    assert_eq!(end, Value::Null);
    let (threads, _) = texts(json!({ "agent_id": scene.who.1 }));
    assert_eq!(threads, ["Shall I ship it?"]);

    for params in [json!({ "cursor": "nonsense" }), json!({ "limit": 0 })] {
        assert_eq!(scene.refused("alerts.list", params), "invalid_params");
    }
}

#[test]
fn each_level_sends_the_phone_what_it_promises() {
    let mut scene = Scene::new();
    let owner = scene.who.0.clone();
    let says = |scene: &Scene| {
        scene.with(|app| agent_says(app, &scene.who.0, &scene.who.1, "Still going"));
    };

    says(&scene);
    assert_eq!(scene.sent_to_phone().len(), 1, "messages");
    scene.offer("Shall I ship it?");
    scene.step();
    let ask = [(owner.clone(), Some("Shall I ship it?".to_string()))];
    assert_eq!(scene.sent_to_phone(), ask, "an ask is one notification");

    scene.agent_level("alerts");
    says(&scene);
    assert_eq!(scene.sent_to_phone(), [], "alerts only");
    scene.offer("Shall I ship it?");
    scene.step();
    assert_eq!(scene.sent_to_phone(), ask, "alerts only");

    scene.agent_level("muted");
    says(&scene);
    scene.offer("Shall I ship it?");
    scene.step();
    assert_eq!(scene.sent_to_phone(), [], "muted");
}

#[test]
fn a_task_comment_that_asks_is_one_notification() {
    let mut scene = Scene::new();
    let task = scene.file();
    scene.comment(&task, "Which region?", true);
    scene.step();
    let asked = [(task.clone(), Some("Which region?".to_string()))];
    assert_eq!(scene.sent_to_phone(), asked);

    scene.comment(&task, "Never mind", true);
    let alert = scene.open()[0]["id"].as_str().unwrap().to_string();
    scene.clear(&alert, "op-1");
    scene.step();
    assert_eq!(scene.sent_to_phone(), [], "it ended before it was sent");
}

#[test]
fn work_given_to_the_user_reaches_them_unless_they_muted_it() {
    let mut scene = Scene::new();
    let assign = |scene: &Scene, task: &str| {
        let assign = BridgeAction::TrackerAssignTask {
            assignee: json!({ "kind": "user" }),
            task_id: task.into(),
            note: None,
            track: Some(false),
        };
        scene.with(|app| act(app, &scene.who, assign));
    };
    let task = scene.file();
    scene.sent_to_phone();
    assign(&scene, &task);
    scene.step();
    let given = scene.sent_to_phone();
    assert_eq!(given.len(), 1, "{given:?}");
    assert!(scene.open().is_empty(), "being given work asks nothing");

    let quiet = scene.file();
    scene.call(
        "tasks.set_level",
        json!({ "task_id": quiet, "level": "muted" }),
    );
    assign(&scene, &quiet);
    scene.step();
    assert_eq!(scene.sent_to_phone(), []);
    assert!(scene.open().is_empty());
}

/// What a client reads, and an agent's removal by whoever asked for it.
impl Scene {
    fn agent_unread(&self) -> Value {
        let roster = self.with(|app| agent_roster(app, json!({ "entity_id": self.who.0 })));
        let rows = roster["result"]["agents"].as_array().unwrap();
        let row = rows.iter().find(|row| row["id"] == json!(self.who.1));
        row.unwrap()["unread_count"].clone()
    }

    /// The thread as a client reads it, from the store.
    fn stored_page(&self) -> Value {
        let params = json!({ "entity_id": self.who.0, "agent_id": self.who.1 });
        let (store, context) =
            self.with(|app| (app.store.clone().unwrap(), app.thread_read_context()));
        let read = async {
            let mut reader = store.read_pool().acquire().await;
            reader
                .read(|tx| context.read(Some(tx), "thread.page", &params))
                .unwrap()
                .unwrap()
        };
        tokio::runtime::Runtime::new().unwrap().block_on(read)
    }

    /// Its session ends with a turn in flight.
    fn loses_its_session(&self, loss: SessionLoss) {
        let (owner, agent) = &self.who;
        self.with(|app| {
            app.record_agent_working_since(owner, agent, Some(now_rfc3339()));
            app.close_turn_of_dead_agent(owner, agent, loss);
        });
    }

    fn task(&self, task_id: &str) -> Value {
        self.call("tasks.get", json!({ "task_id": task_id }))
    }

    fn removes_the_agent(&self, by: &Actor) {
        let params = json!({ "entity_id": self.who.0, "agent_id": self.who.1 });
        self.with(|app| app.agent_remove(&params, by).unwrap());
    }
}

#[test]
fn an_agent_that_dies_mid_turn_is_one_alert_on_the_phone() {
    let mut scene = Scene::new();
    scene.loses_its_session(SessionLoss::Closed);
    scene.step();
    assert!(scene.open().is_empty(), "Build closed it");
    scene.sent_to_phone();

    scene.loses_its_session(SessionLoss::Died);
    scene.step();
    assert_eq!(scene.open()[0]["raised_by"]["kind"], "build");
    assert_eq!(scene.sent_to_phone().len(), 1);
}

#[test]
fn an_agents_number_follows_its_level() {
    let mut scene = Scene::new();
    scene.with(|app| agent_says(app, &scene.who.0, &scene.who.1, "Still going"));
    scene.offer("Shall I ship it?");
    scene.step();
    assert_eq!(scene.agent_unread(), 2, "every message");
    scene.agent_level("alerts");
    scene.step();
    assert_eq!(scene.agent_unread(), 1, "only the ask");
    scene.clear(&scene.only(), "op-1");
    scene.step();
    assert_eq!(scene.agent_unread(), 0, "the ask is gone");
    scene.offer("Shall I ship it?");
    scene.agent_level("muted");
    scene.step();
    assert_eq!(scene.agent_unread(), 0, "muted");
}

#[test]
fn a_tasks_row_and_its_comments_carry_the_ask_and_never_who_set_the_level() {
    let mut scene = Scene::new();
    let task = scene.file();
    for (level, unread) in [("alerts", json!(1)), ("muted", Value::Null)] {
        scene.call(
            "tasks.set_level",
            json!({ "task_id": task, "level": level }),
        );
        scene.comment(&task, "Which region?", true);
        scene.step();
        let read = scene.task(&task);
        assert_eq!(read["task"]["level"], level);
        assert_eq!(read["task"]["unread_count"], unread, "{level}");
        assert_eq!(read["task"]["has_pending_asks"], true, "{level}");
        assert!(read["task"].get("level_set_by").is_none());
        let asked = read["timeline"].as_array().unwrap().last().unwrap();
        assert_eq!(asked["alert"]["id"], scene.only(), "{level}");
        assert_eq!(asked["ask_pending"], true, "{level}");
        scene.clear(&scene.only(), level);
        let read = scene.task(&task);
        assert_eq!(read["task"]["has_pending_asks"], false, "{level}");
    }
}

#[test]
fn a_threads_page_carries_the_alert_its_message_raised() {
    let scene = Scene::new();
    scene.offer("Shall I ship it?");
    let page = scene.stored_page();
    let items = page["items"].as_array().unwrap();
    let carried: Vec<_> = items
        .iter()
        .filter_map(|item| item["data"]["alert"]["id"].as_str())
        .collect();
    assert_eq!(carried, [scene.only()]);
}

#[test]
fn an_agents_alerts_go_with_it_only_when_the_user_removes_it() {
    let other = Actor::Agent {
        agent_id: "agent-other".into(),
    };
    for (by, left) in [(Actor::User, 0), (other, 1), (Actor::Build, 1)] {
        let scene = Scene::new();
        scene.offer("Shall I ship it?");
        let alert = scene.only();
        scene.removes_the_agent(&by);
        let open = scene.open();
        assert_eq!(open.len(), left, "{by:?}");
        if let Some(kept) = open.first() {
            assert_eq!(kept["id"], alert);
            assert_eq!(kept["detached"]["body"], "Shall I ship it?");
        }
    }
}

#[test]
fn deleting_a_workspace_takes_its_agents_alerts_only_for_the_user() {
    for (by, left) in [(Actor::User, 0), (Actor::Build, 1)] {
        let scene = Scene::new();
        scene.offer("Shall I ship it?");
        let workspace = scene.open()[0]["place"]["workspace_id"].clone();
        let params = json!({ "workspace_id": workspace });
        scene.with(|app| {
            let reply = app.workspace_delete(&params, &by).unwrap();
            let Ok(DeferredWork::Git(git)) = reply.into_work() else {
                panic!("workspace deletion must prepare a filesystem job");
            };
            let removed = git.call.run(&git.params);
            app.apply_git(&git, removed)
                .unwrap()
                .expect_answered("workspace.delete");
        });
        assert_eq!(scene.open().len(), left, "{by:?}");
    }
}

#[tokio::test]
async fn each_change_is_pushed_once_with_the_alert_as_it_is_now() {
    let mut scene = Scene::new();
    let mut pushes = scene.with(|app| app.alert_feed.subscribe());
    scene.offer("Shall I ship it?");
    scene.step();
    scene.clear(&scene.only(), "op-1");
    scene.step();
    scene.step();

    let mut revisions = Vec::new();
    for state in ["open", "cleared"] {
        let push = pushes.next().await.unwrap();
        assert_eq!(push["type"], "alerts.changed");
        assert_eq!(push["project_id"], scene.project);
        assert_eq!(push["alerts"][0]["state"], state);
        revisions.push(push["revision"].as_u64().unwrap());
    }
    assert!(revisions[0] < revisions[1], "{revisions:?}");
}

/// A conversation the user opened at a level, before anybody is on it.
fn opened_at(scene: &Scene, name: &str, level: &str) -> String {
    let project = &scene.project;
    let workspace = scene.with(|app| super::project_agent::workspace(app, project, name));
    let opened = scene.call(
        "workspace.ensure_conversation",
        json!({ "workspace_id": workspace, "level": level }),
    );
    opened["entity_id"].as_str().unwrap().to_string()
}

#[test]
fn a_conversations_first_agent_starts_at_the_level_picked_for_it() {
    let scene = Scene::new();
    let spoken_to = opened_at(&scene, "spoken-to", "alerts");
    let added_to = opened_at(&scene, "added-to", "muted");
    let recorded = scene.with(|app| {
        let runs = app.tracker_store().unwrap().load_all_runs().unwrap();
        let run = runs.iter().find(|run| run.id == spoken_to).unwrap();
        run.roster().first_level()
    });
    assert_eq!(recorded, Some(AttentionLevel::Alerts), "a restart keeps it");

    let minted = scene.with(|app| app.ensure_primary_agent(&spoken_to).unwrap());
    let level_of = |owner: &str, agent: &str| {
        scene.with(|app| {
            let agent = app.runs[owner].agents.by_id(agent).unwrap();
            agent.level_and_chooser()
        })
    };
    let picked = (AttentionLevel::Alerts, LevelSetBy::User);
    assert_eq!(level_of(&spoken_to, &minted), picked);

    let add = |params: Value| {
        let added = scene.call("agent.add", params);
        added["agent"]["id"].as_str().unwrap().to_string()
    };
    let first = add(json!({ "entity_id": added_to }));
    let second = add(json!({ "entity_id": added_to }));
    assert_eq!(level_of(&added_to, &first).0, AttentionLevel::Muted);
    assert_eq!(level_of(&added_to, &second).0, AttentionLevel::Messages);
}

#[test]
fn spaces_alert_push_uses_the_asking_projects_assignment() {
    let mut scene = Scene::new();
    let private = uuid::Uuid::new_v4().to_string();
    scene.with(|app| app.test_space_owner("device", "owner"));
    scene.call(
        "project.set_space",
        json!({"project_id":scene.project,"space_id":private}),
    );
    scene.offer("Which region?");
    scene.step();
    scene.with(|app| {
        let push = app.sent_push_contents.last().unwrap().as_ref().unwrap();
        assert_eq!(push.space_id.as_deref(), Some(private.as_str()));
        assert_eq!(push.account_id.as_deref(), Some("owner"));
    });
}
