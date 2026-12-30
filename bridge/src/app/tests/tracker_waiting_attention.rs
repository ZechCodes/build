//! Quiet waiting assignments, completion and durable user attention.
use super::project_agent::project_agent;
use super::tracker::{filed, seed_waiting_tasks, tracked};
use super::*;
use crate::app::AppMutex;
use crate::mcp::{BridgeAction, DoneReport, DoneStatus};
use crate::tracker::Actor;

fn id(task: &Value) -> String {
    task["id"].as_str().unwrap().to_string()
}
fn call(app: &mut AppState, method: &str, params: Value) -> Value {
    let answer = app.handle(req(method, params));
    assert_eq!(answer["ok"], true, "{answer}");
    answer["result"].clone()
}
fn edges(app: &AppState, project: &str, dependent: &str, blockers: &[String]) {
    app.tracker_store()
        .unwrap()
        .edit_waiting_on(
            &app.tracker_project_path(project).unwrap(),
            dependent,
            blockers,
            &[],
            &Actor::User,
            &crate::store::now_rfc3339(),
        )
        .unwrap();
}
fn pump(app: &mut AppState) {
    for _ in 0..1000 {
        if !app.pump_task_deliveries_for_test().unwrap() {
            return;
        }
    }
    panic!("delivery did not settle");
}
fn row(app: &mut AppState, task: &str) -> Value {
    call(app, "board.list", json!({}))["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["task_id"] == task)
        .unwrap()
        .clone()
}
fn task_messages(app: &mut AppState, owner: &str, agent: &str, task: &str) -> Vec<Value> {
    call(
        app,
        "thread.page",
        json!({"entity_id":owner,"agent_id":agent,"limit":100}),
    )["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|item| item["type"] == "message")
        .map(|item| item["data"].clone())
        .filter(|message| message["from_task"]["task_id"] == task)
        .collect()
}
fn question(app: &mut AppState, owner: &str, agent: &str, task: &str) {
    app.on_agent_mcp_action(
        owner,
        agent,
        BridgeAction::TrackerCommentTask {
            task_id: task.into(),
            body: "Which route should I use?".into(),
            refs: Vec::new(),
            track: None,
            attachments: Vec::new(),
            alert: Some(crate::alert::AlertDraft::ask()),
        },
    )
    .unwrap();
}

#[test]
fn unblock_preserves_user_attention() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "user held"));
    let blocker = id(&filed(&mut app, &project, "prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"user"}}),
    );
    let before = row(&mut app, &dependent);
    let mut saved = app
        .tracker_store()
        .unwrap()
        .load_tracker_task(&dependent)
        .unwrap()
        .unwrap();
    let timeline = app
        .tracker_store()
        .unwrap()
        .load_tracker_timeline(&dependent)
        .unwrap();
    let last = match timeline.last().unwrap() {
        crate::tracker::TimelineEntry::Comment(c) => c.id.clone(),
        crate::tracker::TimelineEntry::Event(e) => e.id.clone(),
    };
    saved.read_through = Some(last.clone());
    saved.dismissed_through = Some(last.clone());
    app.tracker_store()
        .unwrap()
        .save_tracker_task_activity(&saved, &[], &[])
        .unwrap();
    edges(&app, &project, &dependent, std::slice::from_ref(&blocker));
    pump(&mut app);
    let blocked = row(&mut app, &dependent);
    assert_eq!(blocked["dependencies"]["blocked"], true);
    assert_eq!(
        blocked["assigned_to_user"], false,
        "waiting work cannot be acted on"
    );
    assert_eq!(blocked["anchor"], before["anchor"]);
    assert_eq!(blocked["done_until_next"], true);
    assert_eq!(blocked["unread"], 0);
    question(&mut app, &owner, &agent, &dependent);
    let asked = row(&mut app, &dependent);
    assert_eq!(
        asked["unread"], 1,
        "explicit questions remain unread while blocked"
    );
    assert_eq!(asked["done_until_next"], false);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker,"status":"done"}),
    );
    pump(&mut app);
    let unblocked = row(&mut app, &dependent);
    assert_eq!(unblocked["assigned_to_user"], true);
    assert_eq!(unblocked["dependencies"]["blocked"], false);
    assert_eq!(unblocked["unread"], asked["unread"]);
    assert_eq!(unblocked["anchor"], asked["anchor"]);
    let read = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_unblocked_attention(&read, &last);
}

fn assert_unblocked_attention(read: &Value, last: &str) {
    assert_eq!(read["task"]["read_through"], last);
    assert_eq!(read["task"]["dismissed_through"], last);
    assert_eq!(read["task"]["watched"], true);
    assert_eq!(
        read["task"]["dependencies"]["waiting_on"][0]["resolved_by"],
        "done"
    );
    assert!(read["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "unblocked")
        .all(|e| e["mentions_user"] != true));
}

#[test]
fn waiting_notices_and_reminders() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let reviewer = app.agent_add(&json!({"entity_id":owner})).unwrap()["agent"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let dependent = id(&filed(&mut app, &project, "held until ready"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let last = id(&filed(&mut app, &project, "last prerequisite"));
    edges(&app, &project, &dependent, &[first.clone(), last.clone()]);
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":agent}}),
    );
    app.remind_of_open_tasks(&owner, &agent);
    assert!(
        call(
            &mut app,
            "thread.page",
            json!({"entity_id":owner,"agent_id":agent,"limit":100})
        )["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| !m["data"]["body"]
                .as_str()
                .unwrap_or("")
                .contains("reported Complete")),
        "undelivered task cannot cause a reminder"
    );
    assert!(task_messages(&mut app, &owner, &agent, &dependent).is_empty());
    // Explicit tracking does not turn waiting assignment bookkeeping into work.
    app.on_agent_mcp_action(
        &owner,
        &agent,
        BridgeAction::TrackerTrackTask {
            task_id: dependent.clone(),
        },
    )
    .unwrap();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"title":"current work title"}),
    );
    assert!(
        task_messages(&mut app, &owner, &agent, &dependent).is_empty(),
        "holder must not be nagged while waiting"
    );
    question(&mut app, &owner, &reviewer, &dependent);
    assert_eq!(
        task_messages(&mut app, &owner, &agent, &dependent).len(),
        1,
        "comments still arrive"
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    pump(&mut app);
    assert_eq!(
        task_messages(&mut app, &owner, &agent, &dependent).len(),
        1,
        "partial release is quiet"
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":last,"status":"done"}),
    );
    pump(&mut app);
    assert_eq!(
        task_messages(&mut app, &owner, &agent, &dependent).len(),
        2,
        "one assignment brief"
    );
    super::tracker_activity::consume_assignment_turns(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );
    pump(&mut app);
    let messages = task_messages(&mut app, &owner, &agent, &dependent);
    assert_eq!(messages.len(), 3);
    assert!(messages[2]["body"]
        .as_str()
        .unwrap()
        .contains("informational"));
    app.done_for_agent(
        &owner,
        &agent,
        DoneReport {
            status: DoneStatus::Completed,
            summary: "unrelated turn complete".into(),
            message_id: None,
            failure_kind: None,
        },
    );
    assert_eq!(
        call(&mut app, "tasks.get", json!({"task_id":dependent}))["task"]["status"],
        "in_progress",
        "reblocked task cannot auto move on Complete"
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    pump(&mut app);
    assert_eq!(
        task_messages(&mut app, &owner, &agent, &dependent).len(),
        3,
        "unblock never redispatches consumed assignment"
    );
}

#[test]
fn closed_blocker_notice_contract() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "coordinator assessment"));
    let closed = id(&filed(&mut app, &project, "earlier abandoned prerequisite"));
    let last = id(&filed(&mut app, &project, "last prerequisite"));
    call(&mut app, "tasks.close", json!({"task_id":closed}));
    edges(&app, &project, &dependent, &[closed.clone(), last.clone()]);
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":last,"status":"done"}),
    );
    pump(&mut app);
    let messages = task_messages(&mut app, &owner, &agent, &dependent);
    assert_eq!(messages.len(), 1);
    let body = messages[0]["body"].as_str().unwrap();
    for text in [
        "closed without Done",
        "earlier abandoned prerequisite",
        "assess",
        "comment_task",
        "ask alert",
    ] {
        assert!(body.contains(text), "{body}");
    }
    assert!(
        !body.contains(&last),
        "Done is distinct from closure: {body}"
    );
    assert!(messages[0]["mentions_user"] != true);
    let read = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(
        read["task"]["dependencies"]["waiting_on"][0]["resolved_by"],
        "close"
    );
    assert_eq!(
        read["task"]["dependencies"]["waiting_on"][1]["resolved_by"],
        "done"
    );
    pump(&mut app);
    assert_eq!(
        task_messages(&mut app, &owner, &agent, &dependent).len(),
        1,
        "one durable coordinator notice"
    );
}

#[test]
fn waiting_notices_and_reminders_undelivered_states() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "queued task"));
    let blocker = id(&filed(&mut app, &project, "last blocker"));
    edges(&app, &project, &dependent, std::slice::from_ref(&blocker));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":agent}}),
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker,"status":"done"}),
    );
    while app
        .tracker_store()
        .unwrap()
        .reconcile_waiting_on(100)
        .unwrap()
        .pending
    {}
    let intent = app
        .tracker_store()
        .unwrap()
        .current_delivery_intent(&dependent)
        .unwrap()
        .unwrap();
    assert_eq!(intent.state, "queued");
    assert_eq!(
        call(&mut app, "tasks.get", json!({"task_id":dependent}))["task"]["deferred_assignment"]
            ["state"],
        "queued"
    );
    app.remind_of_open_tasks(&owner, &agent);
    assert!(
        !has_reminder(&mut app, &owner, &agent),
        "queued assignment is still undelivered"
    );
    app.tracker_store()
        .unwrap()
        .fail_delivery_intent(&intent.id, intent.generation, "temporary fixture failure")
        .unwrap();
    assert_eq!(
        call(&mut app, "tasks.get", json!({"task_id":dependent}))["task"]["deferred_assignment"]
            ["state"],
        "failed"
    );
    app.remind_of_open_tasks(&owner, &agent);
    assert!(
        !has_reminder(&mut app, &owner, &agent),
        "failed assignment is still undelivered"
    );
    app.retry_task_delivery(&intent.id).unwrap();
    pump(&mut app);
    assert!(
        call(&mut app, "tasks.get", json!({"task_id":dependent}))["task"]
            .get("deferred_assignment")
            .is_none(),
        "successful delivery removes the public pending assignment"
    );
    app.remind_of_open_tasks(&owner, &agent);
    assert!(
        has_reminder(&mut app, &owner, &agent),
        "delivered actionable task still produces reminder"
    );
}
fn has_reminder(app: &mut AppState, owner: &str, agent: &str) -> bool {
    call(
        app,
        "thread.page",
        json!({"entity_id":owner,"agent_id":agent,"limit":100}),
    )["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|m| {
            m["data"]["body"]
                .as_str()
                .unwrap_or("")
                .contains("reported Complete")
        })
}

#[test]
fn waiting_reads_bound_reverse_preview_and_share_summaries() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let blocker = id(&filed(&mut app, &project, "one shared blocker"));
    for number in 0..21 {
        let dependent = id(&filed(&mut app, &project, &format!("dependent {number}")));
        edges(&app, &project, &dependent, std::slice::from_ref(&blocker));
    }
    let read = call(&mut app, "tasks.get", json!({"task_id":blocker}));
    let dependencies = &read["task"]["dependencies"];
    assert_eq!(dependencies["blocks_count"], 21);
    assert_eq!(dependencies["blocks"].as_array().unwrap().len(), 20);
    assert!(dependencies["blocks_next_cursor"].is_string());
    let list = call(&mut app, "tasks.list", json!({"project_id":project}));
    let task = list["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == blocker)
        .unwrap();
    assert_eq!(&task["dependencies"], dependencies);
    let watched = row(&mut app, &blocker);
    assert_eq!(&watched["dependencies"], dependencies);
}

#[test]
fn waiting_on_reconciliation_keeps_both_sql_batches_outside_the_app_hold() {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    use std::cell::RefCell;

    thread_local! {
        static WRITER_SQL: RefCell<Vec<(String, bool)>> = const { RefCell::new(Vec::new()) };
    }
    fn trace(event: TraceEvent<'_>) {
        if let TraceEvent::Stmt(_, sql) = event {
            let held = crate::app::scopes::state_guard_held();
            WRITER_SQL.with_borrow_mut(|statements| statements.push((sql.to_owned(), held)));
        }
    }

    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let dependent = id(&filed(&mut app, &project, "dependent"));
    let blocker = id(&filed(&mut app, &project, "prerequisite"));
    edges(&app, &project, &dependent, &[blocker]);
    let store = app.tracker_store().unwrap().clone();
    let queued_work = || {
        store
            .read_task_projection(|read| read.waiting_on_work().map_err(|err| err.to_string()))
            .unwrap()
    };
    assert_eq!(queued_work(), (true, true));
    let state = app.shared();
    let holds = state.capture_app_holds("tasks.waiting_on.capture");
    // Trace actual writer statements. The reconciliation transaction starts
    // before the raw app guard is acquired, so an entry sample alone misses
    // SQL later in that transaction.
    store
        .writer_for_test()
        .trace_v2(TraceEventCodes::SQLITE_TRACE_STMT, Some(trace));
    let pumped = AppState::pump_waiting_on_changes_for_test(&state);
    store
        .writer_for_test()
        .trace_v2(TraceEventCodes::empty(), None);
    let statements = WRITER_SQL.take();
    pumped.unwrap();

    assert_eq!(holds.selected.summary().0, 1);
    let under_app_lock: Vec<_> = statements.iter().filter(|(_, held)| *held).collect();
    assert!(
        under_app_lock.is_empty(),
        "SQL held the app lock: {under_app_lock:?}"
    );
    assert_eq!(
        statements.iter().filter(|(sql, _)| sql == "COMMIT").count(),
        2,
        "expected a commit for reconciliation and for consuming publication work"
    );
    assert_eq!(queued_work(), (false, false));
}

#[test]
fn waiting_on_invalidation_fanout_contract() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let blocker = id(&filed(&mut app, &project, "fanout blocker"));
    let path = app.tracker_project_path(&project).unwrap();
    let dependents = seed_waiting_tasks(
        &app,
        &path,
        (0..=crate::changes::TASKS_PER_FLUSH)
            .map(|number| (format!("fanout {number}"), vec![blocker.clone()])),
    );
    let state = app.shared();
    while AppState::pump_waiting_on_changes_for_test(&state).unwrap() {}
    let handler = AppState::handler(Arc::clone(&state));
    let changes = state.lock().unwrap().changes();
    let (session, mut rx, key) = SessionSender::observable("waiting-fanout");
    assert_eq!(
        handler.call(
            session.clone(),
            req("session.hello", json!({"changes":"subscriptions"}))
        )["ok"],
        true
    );
    assert_eq!(handler.call(session.clone(),req("changes.subscribe",json!({
        "subscription_id":"waiting-tasks","scope":{"kind":"entity","id":project},"kinds":["tasks"]
    })))["ok"],true);
    changes.flush();
    while rx.try_recv().is_ok() {}
    assert_eq!(
        handler.call(
            session,
            req("tasks.update", json!({"task_id":blocker,"status":"done"}))
        )["ok"],
        true
    );
    while AppState::pump_waiting_on_changes_for_test(&state).unwrap() {}
    changes.flush();
    let mut task_pushes = Vec::new();
    while let Ok(envelope) = rx.try_recv() {
        let push = SessionSender::decrypt_push(&key, &envelope);
        if push["type"] == "changes" {
            task_pushes.extend(
                push["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|item| item.get("tasks").is_some())
                    .cloned(),
            );
        }
    }
    assert_eq!(task_pushes.len(), 1, "{task_pushes:?}");
    assert_eq!(task_pushes[0]["entity_id"], project);
    assert_eq!(task_pushes[0]["tasks"]["truncated"], true);
    assert!(
        task_pushes[0]["tasks"]["task_ids"]
            .as_array()
            .unwrap()
            .len()
            <= crate::changes::TASKS_PER_FLUSH
    );
    let store = state.lock().unwrap().tracker_store().unwrap().clone();
    let summaries = store.waiting_on_summaries(&path, &dependents).unwrap();
    assert_eq!(summaries.len(), dependents.len());
    assert!(summaries.values().all(|summary| !summary.blocked));
}

fn waiting_tool(name: &str, arguments: Value) -> BridgeAction {
    crate::mcp::DoneServer::new("test").handle_message(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}}).to_string()).action.expect("valid waiting tool")
}
fn check_waiting_answer(answer: &Value, blocker: &str, intent: &Value) {
    assert_eq!(answer["task"]["dependencies"]["blocked"], true, "{answer}");
    assert!(answer["task"]["dependencies"]["waiting_on"]
        .as_array()
        .unwrap()
        .iter()
        .any(|edge| edge["task_id"] == blocker));
    assert_eq!(answer["task"]["deferred_assignment"], *intent);
}
#[test]
fn waiting_review_noop_answers_keep_waiting_contract() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "no-op summaries"));
    let blocker = id(&filed(&mut app, &project, "retained blocker"));
    let other = id(&filed(&mut app, &project, "editable blocker"));
    edges(&app, &project, &dependent, std::slice::from_ref(&blocker));
    let assigned = call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":agent}}),
    );
    let intent = assigned["task"]["deferred_assignment"].clone();
    app.on_agent_mcp_action(
        &owner,
        &agent,
        BridgeAction::TrackerTrackTask {
            task_id: dependent.clone(),
        },
    )
    .unwrap();
    let tracked = app
        .on_agent_mcp_action(
            &owner,
            &agent,
            BridgeAction::TrackerTrackTask {
                task_id: dependent.clone(),
            },
        )
        .unwrap();
    check_waiting_answer(&tracked, &blocker, &intent);
    let labelled = app
        .on_agent_mcp_action(
            &owner,
            &agent,
            waiting_tool(
                "label_task",
                json!({"task_id": dependent, "add": [], "remove": []}),
            ),
        )
        .unwrap();
    check_waiting_answer(&labelled, &blocker, &intent);
    for name in ["link_task", "unlink_task"] {
        let answered = app
            .on_agent_mcp_action(
                &owner,
                &agent,
                waiting_tool(
                    name,
                    json!({"task_id":dependent,"waiting_on":[other],"track":true}),
                ),
            )
            .unwrap();
        check_waiting_answer(&answered, &blocker, &intent);
    }
    let watched = call(&mut app, "tasks.watch", json!({"task_id":dependent}));
    check_waiting_answer(&watched, &blocker, &intent);
    let read = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    let last = read["timeline"].as_array().unwrap().last().unwrap()["id"].clone();
    call(
        &mut app,
        "tasks.read_through",
        json!({"task_id":dependent,"event_id":last}),
    );
    let reread = call(
        &mut app,
        "tasks.read_through",
        json!({"task_id":dependent,"event_id":last}),
    );
    check_waiting_answer(&reread, &blocker, &intent);
}
#[test]
fn waiting_review_pending_creating_targets_are_assigned_before_pagination() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (_, agent) = project_agent(&mut app, &project);
    let workspace = super::project_agent::workspace(&mut app, &project, "future worker");
    let blocker = id(&filed(&mut app, &project, "filter blocker"));
    let mut held = Vec::new();
    for target in [
        json!({"kind":"new_workspace","name":"future workspace"}),
        json!({"kind":"new_agent","workspace_id":workspace}),
        json!({"kind":"new_project_agent"}),
    ] {
        let created = call(
            &mut app,
            "tasks.create",
            json!({"project_id":project,"title":"future assignment","waiting_on":[blocker],"assignee":target}),
        );
        assert_eq!(created["task"]["assignee"], Value::Null);
        held.push(created["task"]["id"].clone());
    }
    let unassigned = id(&filed(&mut app, &project, "newest unassigned task"));
    let mut cursor = Value::Null;
    let mut found = Vec::new();
    loop {
        let mut params = json!({"project_id":project,"assignee":"any","limit":1});
        if !cursor.is_null() {
            params["cursor"] = cursor;
        }
        let page = call(&mut app, "tasks.list", params);
        found.extend(
            page["tasks"]
                .as_array()
                .unwrap()
                .iter()
                .map(|task| task["id"].clone()),
        );
        cursor = page["next_cursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(found, held.iter().rev().cloned().collect::<Vec<_>>());
    let none = call(
        &mut app,
        "tasks.list",
        json!({"project_id":project,"assignee":"none"}),
    );
    let ids = none["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|task| task["id"].clone())
        .collect::<Vec<_>>();
    assert!(ids.contains(&json!(unassigned)));
    assert!(held.iter().all(|id| !ids.contains(id)));
    let named = call(
        &mut app,
        "tasks.list",
        json!({"project_id":project,"assignee":{"kind":"agent","agent_id":agent}}),
    );
    assert!(named["tasks"].as_array().unwrap().is_empty());
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":held[0],"assignee":null}),
    );
    let any = call(
        &mut app,
        "tasks.list",
        json!({"project_id":project,"assignee":"any"}),
    );
    assert_eq!(
        any["tasks"].as_array().unwrap().len(),
        2,
        "cancellation clears held target"
    );
}
#[test]
fn waiting_review_unblocked_notifies_other_trackers() {
    for assigned in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (owner, holder) = project_agent(&mut app, &project);
        let watcher = app.agent_add(&json!({"entity_id":owner})).unwrap()["agent"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let dependent = id(&filed(&mut app, &project, "watched release"));
        let first = id(&filed(&mut app, &project, "first release prerequisite"));
        let last = id(&filed(&mut app, &project, "final release prerequisite"));
        edges(&app, &project, &dependent, &[first.clone(), last.clone()]);
        app.on_agent_mcp_action(
            &owner,
            &watcher,
            BridgeAction::TrackerTrackTask {
                task_id: dependent.clone(),
            },
        )
        .unwrap();
        if assigned {
            app.on_agent_mcp_action(
                &owner,
                &holder,
                BridgeAction::TrackerTrackTask {
                    task_id: dependent.clone(),
                },
            )
            .unwrap();
            call(
                &mut app,
                "tasks.assign",
                json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
            );
        }
        pump(&mut app);
        call(
            &mut app,
            "tasks.update",
            json!({"task_id":first,"status":"done"}),
        );
        pump(&mut app);
        let before = task_messages(&mut app, &owner, &watcher, &dependent).len();
        call(
            &mut app,
            "tasks.update",
            json!({"task_id":last,"status":"done"}),
        );
        pump(&mut app);
        let messages = task_messages(&mut app, &owner, &watcher, &dependent);
        let released = messages[before..]
            .iter()
            .filter(|message| message["body"].as_str().unwrap().contains("unblocked"))
            .collect::<Vec<_>>();
        assert_eq!(
            released.len(),
            1,
            "ordinary tracker receives one informational final-release notice: {messages:?}"
        );
        let body = released[0]["body"].as_str().unwrap();
        assert!(body.contains("informational"));
        assert!(!body.contains("Decide who should take it"));
        let held = task_messages(&mut app, &owner, &holder, &dependent);
        assert_eq!(
            held.len(),
            1,
            "holder receives only the assignment brief or unassigned coordinator notice"
        );
        pump(&mut app);
        assert_eq!(
            task_messages(&mut app, &owner, &watcher, &dependent).len(),
            messages.len()
        );
    }
}
#[test]
fn waiting_review_finished_unresolved_task_refuses_user_assignment() {
    for finished in ["closed", "done"] {
        let root = tempfile::tempdir().unwrap();
        let (_repo, mut app, project) = tracked(root.path());
        let (owner, agent) = project_agent(&mut app, &project);
        let dependent = id(&filed(&mut app, &project, "finished waiting task"));
        let blocker = id(&filed(&mut app, &project, "unfinished prerequisite"));
        edges(&app, &project, &dependent, std::slice::from_ref(&blocker));
        call(&mut app, "tasks.unwatch", json!({"task_id":dependent}));
        let update = if finished == "closed" {
            json!({"task_id":dependent,"state":"closed"})
        } else {
            json!({"task_id":dependent,"status":"done"})
        };
        call(&mut app, "tasks.update", update);
        let before = call(&mut app, "tasks.get", json!({"task_id":dependent}));
        let refused = app.handle(req(
            "tasks.assign",
            json!({"task_id":dependent,"assignee":{"kind":"user"}}),
        ));
        assert_eq!(
            refused["ok"], false,
            "finished unresolved task cannot be assigned: {refused}"
        );
        let tool = app.on_agent_mcp_action(
            &owner,
            &agent,
            BridgeAction::TrackerAssignTask {
                task_id: dependent.clone(),
                assignee: json!({"kind":"user"}),
                note: None,
                track: Some(true),
            },
        );
        assert!(tool.is_err());
        let after = call(&mut app, "tasks.get", json!({"task_id":dependent}));
        assert_eq!(
            after, before,
            "refusal leaves watch, tracker, assignee and timeline untouched"
        );
    }
}

#[test]
fn review1573_already_dispatched_holder_wakes() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "already dispatched"));
    let blocker = id(&filed(&mut app, &project, "existing prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    let started = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(started["task"]["status"], "in_progress", "{started:?}");
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[blocker]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker,"status":"done"}),
    );
    pump(&mut app);
    let released = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(
        released["task"]["dependencies"]["blocked"], false,
        "{released:?}"
    );
    let messages = task_messages(&mut app, &owner, &holder, &dependent);
    assert!(
        messages.len() > before,
        "before={before} after={} {released:?}",
        messages.len()
    );
}

/// A holder that recorded a blocker and stopped is woken once, on the last of
/// its prerequisites, and a prerequisite closed without Done is named.
#[test]
fn stopped_holder_is_woken_once_when_its_last_wait_clears() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));
    let third = id(&filed(&mut app, &project, "abandoned prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first, second, third]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .collect::<Vec<_>>()
    };

    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    pump(&mut app);
    assert!(wakes(&mut app).is_empty(), "{:?}", wakes(&mut app));

    call(&mut app, "tasks.close", json!({"task_id":third}));
    pump(&mut app);
    pump(&mut app);
    let woken = wakes(&mut app);
    assert_eq!(woken.len(), 1, "{woken:?}");
    for text in [
        "which you hold",
        "move_task",
        "closed without Done",
        "abandoned prerequisite",
    ] {
        assert!(woken[0].contains(text), "{text}: {woken:?}");
    }
    let read = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(
        read["task"]["status"], "ready",
        "the wake-up assigns nothing"
    );
}

#[test]
fn review1573_reblocked_before_notice() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));

    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();

    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let released = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(released["task"]["dependencies"]["blocked"], false);
    assert!(wakes(&mut app).is_empty());
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[second]}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let blocked = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(blocked["task"]["dependencies"]["blocked"], true);
    pump(&mut app);
    let stale = wakes(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    pump(&mut app);
    pump(&mut app);
    let all = wakes(&mut app);
    assert!(
        stale.is_empty() && all.len() == 1,
        "stale={stale:?} all={all:?}"
    );
}

/// #1571: a holder release saved before a new wait overtook it is checked
/// again when the saved message is delivered, and dropped; the later
/// release wakes the holder once.
#[test]
fn saved_holder_release_overtaken_by_a_new_wait_is_dropped() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[second]}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    pump(&mut app);
    let stale = wakes(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    pump(&mut app);
    pump(&mut app);
    let all = wakes(&mut app);
    assert!(
        stale.is_empty() && all.len() == 1,
        "stale={stale:?} all={all:?}"
    );
}

#[test]
fn round3_role_reblocked() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));

    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"project_agent"}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();

    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| {
                m.contains("is unblocked")
                    || m.contains("which you hold")
                    || m.contains("Pick it up")
            })
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let released = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(released["task"]["dependencies"]["blocked"], false);
    assert!(wakes(&mut app).is_empty());
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[second]}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let blocked = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(blocked["task"]["dependencies"]["blocked"], true);
    pump(&mut app);
    let stale = wakes(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    pump(&mut app);
    pump(&mut app);
    let all = wakes(&mut app);
    assert!(
        stale.is_empty() && all.len() == 1,
        "stale={stale:?} all={all:?}"
    );
}

#[test]
fn round3_release_before_second_reconcile() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[second]}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}

    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    // The delivery service can run before the separate reconciliation worker.
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], false);
    app.round3_pump_one_notice().unwrap();
    let stale = wakes(&mut app);
    pump(&mut app);
    pump(&mut app);
    let all = wakes(&mut app);
    assert!(
        stale.is_empty() && all.len() == 1,
        "stale={stale:?} all={all:?}"
    );
}

#[test]
fn round3_two_releases_before_delivery() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    let second = id(&filed(&mut app, &project, "second prerequisite"));

    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();

    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    let released = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(released["task"]["dependencies"]["blocked"], false);
    assert!(wakes(&mut app).is_empty());
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[second]}),
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":second,"status":"done"}),
    );
    // A is still queued. B is already Done, with its fanout pending.
    pump(&mut app);
    pump(&mut app);
    let all = wakes(&mut app);
    assert!(all.len() == 1, "all={all:?}");
}

#[test]
fn review4_rapid_reopen() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], true);
    // Let delivery observe the reopened prerequisite before reconciliation.
    assert!(app.round3_pump_one_notice().unwrap());
    assert!(wakes(&mut app).is_empty());
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    pump(&mut app);
    pump(&mut app);
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], false);
    assert_eq!(current["task"]["status"], "ready");
    let all = wakes(&mut app);
    assert_eq!(all.len(), 1, "{all:?}");
}

#[test]
fn review5_saved_release_names_final_closure() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], true);
    // Let delivery observe the reopened prerequisite before reconciliation.
    assert!(app.round3_pump_one_notice().unwrap());
    assert!(wakes(&mut app).is_empty());

    call(&mut app, "tasks.close", json!({"task_id":first}));
    pump(&mut app);
    pump(&mut app);
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(
        current["task"]["dependencies"]["waiting_on"][0]["resolved_by"],
        "close"
    );
    let all = wakes(&mut app);
    assert_eq!(all.len(), 1, "{all:?}");
    assert!(
        all[0].contains("closed without Done") && all[0].contains("first prerequisite"),
        "{all:?}"
    );
}

#[test]
fn review5_unsaved_release_names_final_closure() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, holder) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "stopped work"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    call(
        &mut app,
        "tasks.assign",
        json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":holder}}),
    );
    pump(&mut app);
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"ready"}),
    );
    call(
        &mut app,
        "tasks.waiting_on.add",
        json!({"task_id":dependent,"waiting_on":[first]}),
    );
    pump(&mut app);
    let before = task_messages(&mut app, &owner, &holder, &dependent).len();
    let wakes = |app: &mut AppState| {
        task_messages(app, &owner, &holder, &dependent)[before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap_or_default().to_string())
            .filter(|m| m.contains("which you hold") || m.contains("Pick it up"))
            .collect::<Vec<_>>()
    };
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], true);
    // Let delivery observe the reopened prerequisite before reconciliation.
    assert!(app.round3_pump_one_notice().unwrap());
    assert!(wakes(&mut app).is_empty());

    call(&mut app, "tasks.close", json!({"task_id":first}));
    pump(&mut app);
    pump(&mut app);
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(
        current["task"]["dependencies"]["waiting_on"][0]["resolved_by"],
        "close"
    );
    let all = wakes(&mut app);
    assert_eq!(all.len(), 1, "{all:?}");
    assert!(
        all[0].contains("closed without Done") && all[0].contains("first prerequisite"),
        "{all:?}"
    );
}

#[test]
fn review5_superseded_coordinator_release_is_quiet() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "coordinator assessment"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    edges(&app, &project, &dependent, std::slice::from_ref(&first));
    pump(&mut app);
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );

    assert!(app.round3_pump_one_notice().unwrap());
    assert!(task_messages(&mut app, &owner, &agent, &dependent).is_empty());
    pump(&mut app);
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["dependencies"]["blocked"], true);
    let messages = task_messages(&mut app, &owner, &agent, &dependent);
    assert!(
        !messages.iter().any(|m| m["body"]
            .as_str()
            .unwrap()
            .contains("has no unresolved prerequisites")),
        "{messages:?}"
    );
}

#[test]
fn review5_finished_task_does_not_strand_notice() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "coordinator assessment"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    edges(&app, &project, &dependent, std::slice::from_ref(&first));
    pump(&mut app);
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();

    call(
        &mut app,
        "tasks.update",
        json!({"task_id":dependent,"status":"done"}),
    );
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );

    pump(&mut app);
    let current = call(&mut app, "tasks.get", json!({"task_id":dependent}));
    assert_eq!(current["task"]["status"], "done");
    let messages = task_messages(&mut app, &owner, &agent, &dependent);
    let conn = store.writer_for_test();
    let state:(i64,i64)=conn.query_row("SELECT (SELECT count(*) FROM tracker_dependency_reconcile), (SELECT count(*) FROM tracker_delivery_notices WHERE state='waiting' AND task_id=?1)",[&dependent],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    assert_eq!(
        state,
        (0, 0),
        "remaining markers and held notices, messages={messages:?}"
    );
}

#[test]
fn review5_retirement_cancels_held_notice() {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "coordinator assessment"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    edges(&app, &project, &dependent, std::slice::from_ref(&first));
    pump(&mut app);
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    app.checkpoint_delivery_notices_for_test();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );

    assert!(app.round3_pump_one_notice().unwrap());
    let key = app.tracker_project_path(&project).unwrap();
    let state = || {
        store.writer_for_test().query_row("SELECT state,json_extract(record,'$.state') FROM tracker_delivery_notices WHERE task_id=?1 ORDER BY rowid DESC LIMIT 1",[&dependent],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).unwrap()
    };
    assert_eq!(state(), ("waiting".into(), "waiting".into()));
    let blockers = store.project_archive_task_blockers(&key).unwrap();
    assert!(!blockers.iter().any(|b| b.contains("pending task notice")));
    assert!(blockers
        .iter()
        .any(|b| b.contains("dependency reconciliation")));
    store.retire_task_deliveries_of_project(&key).unwrap();
    assert_eq!(state(), ("cancelled".into(), "cancelled".into()));
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    pump(&mut app);
    assert_eq!(state(), ("cancelled".into(), "cancelled".into()));
    assert!(task_messages(&mut app, &owner, &agent, &dependent).is_empty());
}

fn held_release_retires_when(finish: Value) {
    let root = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(root.path());
    let (owner, agent) = project_agent(&mut app, &project);
    let dependent = id(&filed(&mut app, &project, "coordinator assessment"));
    let first = id(&filed(&mut app, &project, "first prerequisite"));
    edges(&app, &project, &dependent, std::slice::from_ref(&first));
    pump(&mut app);
    let store = app.tracker_store().unwrap().clone();
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"done"}),
    );
    while store.reconcile_waiting_on(100).unwrap().pending {}
    call(
        &mut app,
        "tasks.update",
        json!({"task_id":first,"status":"ready"}),
    );
    assert!(app.round3_pump_one_notice().unwrap());
    let held = || {
        store
            .writer_for_test()
            .query_row(
                "SELECT count(*) FROM tracker_delivery_notices WHERE state='waiting' AND task_id=?1",
                [&dependent],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
    };
    assert_eq!(held(), 1);

    let mut finish = finish;
    finish["task_id"] = json!(dependent);
    let verb = finish.as_object_mut().unwrap().remove("verb").unwrap();
    call(&mut app, verb.as_str().unwrap(), finish);
    pump(&mut app);
    assert_eq!(held(), 0);
    let messages = task_messages(&mut app, &owner, &agent, &dependent);
    assert!(
        !messages.iter().any(|m| m["body"]
            .as_str()
            .unwrap()
            .contains("has no unresolved prerequisites")),
        "{messages:?}"
    );
}

#[test]
fn held_release_retires_when_its_task_closes() {
    held_release_retires_when(json!({"verb":"tasks.close"}));
}

#[test]
fn held_release_retires_when_its_task_is_done() {
    held_release_retires_when(json!({"verb":"tasks.update","status":"done"}));
}

struct Review6 {
    _root: tempfile::TempDir,
    _repo: tempfile::TempDir,
    app: AppState,
    owner: String,
    agent: String,
    dependent: String,
    first: String,
    before: usize,
    store: crate::store::Store,
}

impl Review6 {
    fn saved(holder: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let (repo, mut app, project) = tracked(root.path());
        let (owner, agent) = project_agent(&mut app, &project);
        let dependent = id(&filed(&mut app, &project, "stopped work"));
        let first = id(&filed(&mut app, &project, "first prerequisite"));
        if holder {
            call(
                &mut app,
                "tasks.assign",
                json!({"task_id":dependent,"assignee":{"kind":"agent","agent_id":agent}}),
            );
            pump(&mut app);
            call(
                &mut app,
                "tasks.update",
                json!({"task_id":dependent,"status":"ready"}),
            );
        }
        edges(&app, &project, &dependent, std::slice::from_ref(&first));
        pump(&mut app);
        let before = task_messages(&mut app, &owner, &agent, &dependent).len();
        let store = app.tracker_store().unwrap().clone();
        call(
            &mut app,
            "tasks.update",
            json!({"task_id":first,"status":"done"}),
        );
        while store.reconcile_waiting_on(100).unwrap().pending {}
        app.checkpoint_delivery_notices_for_test();
        let notice = store.delivery_notices_ready(1).unwrap().pop().unwrap();
        assert_eq!(notice.payload["kind"], "unblocked");
        assert_eq!(
            notice.admitted.as_ref().unwrap()[0]["audience"],
            if holder { "holder" } else { "coordinator" }
        );
        Self {
            _root: root,
            _repo: repo,
            app,
            owner,
            agent,
            dependent,
            first,
            before,
            store,
        }
    }
    fn reopen(&mut self) {
        call(
            &mut self.app,
            "tasks.update",
            json!({"task_id":self.first,"status":"ready"}),
        );
        let task = call(
            &mut self.app,
            "tasks.get",
            json!({"task_id":self.dependent}),
        );
        assert_eq!(task["task"]["dependencies"]["blocked"], true);
    }
    fn bodies(&mut self) -> Vec<String> {
        task_messages(&mut self.app, &self.owner, &self.agent, &self.dependent)[self.before..]
            .iter()
            .map(|m| m["body"].as_str().unwrap().to_string())
            .collect()
    }
    fn close_before_reconcile(&mut self) {
        assert!(self.app.round3_pump_one_notice().unwrap());
        assert!(self.bodies().is_empty());
        call(&mut self.app, "tasks.close", json!({"task_id":self.first}));
        pump(&mut self.app);
        let task = call(
            &mut self.app,
            "tasks.get",
            json!({"task_id":self.dependent}),
        );
        assert_eq!(
            task["task"]["dependencies"]["waiting_on"][0]["resolved_by"],
            "close"
        );
    }
}

#[test]
fn current_holder_release_commits_while_an_independent_task_is_reserved() {
    use super::protocol::status::insert_agent_tab;
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use crate::harness::AgentStatus;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let mut fixture = Review6::saved(true);
    let notice = fixture
        .store
        .delivery_notices_ready(1)
        .unwrap()
        .pop()
        .unwrap();
    let operation_id = notice.admitted.as_ref().unwrap()[0]["params"]["operation_id"]
        .as_str()
        .unwrap();
    let project = fixture
        .app
        .project_by_key(&notice.project_path)
        .unwrap()
        .id
        .clone();
    let unrelated = id(&filed(&mut fixture.app, &project, "Reserved sibling"));
    fixture.app.delivery_queue.clear_queued();
    let root = AppState::canonical_root(&fixture.app.runs[&fixture.owner].worktree.path);
    insert_agent_tab(
        &mut fixture.app,
        &root,
        &fixture.owner,
        &fixture.agent,
        DictatedSession::reporting(AgentStatus::Waiting),
    );
    let state = fixture.app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let set = ScopeSet::builder()
        .exclusive(
            &OwnerChain {
                task: Some(unrelated),
                ..OwnerChain::project(project)
            },
            ScopeLevel::Task,
        )
        .build();
    let held = state.scopes().try_reserve("independent task", set).unwrap();
    let weak = Arc::downgrade(&state);
    let (send, result) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        send.send(crate::app::tracker::delivery_step(&weak, 1))
            .unwrap();
    });
    // The outbox worker can finish its durable post before the delivery
    // runner takes ownership of the provider handoff.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut progress = None;
    let (accepted, pending) = loop {
        let accepted = fixture.store.operation(operation_id).unwrap();
        let pending = fixture.store.delivery_notices_ready(1).unwrap();
        if (accepted.is_some() && pending.is_empty())
            || progress.is_some()
            || Instant::now() >= deadline
        {
            break (accepted, pending);
        }
        progress = result.recv_timeout(Duration::from_millis(20)).ok();
    };
    drop(held);
    worker.join().unwrap();

    assert!(
        accepted.is_some(),
        "the holder's release waited for the independent task"
    );
    assert!(pending.is_empty(), "the release outbox did not settle");
    assert!(progress
        .unwrap_or_else(|| result.recv().unwrap())
        .unwrap()
        .unwrap());
}

#[test]
fn review6_holder_reblocked_after_current_screen() {
    let mut f = Review6::saved(true);
    let screened = f.store.screen_next_release(&[]).unwrap();
    assert_eq!(
        screened.as_ref().unwrap().standing,
        crate::store::ReleaseStanding::Current
    );
    f.reopen();
    f.app.review6_pump_screened(screened);
    let premature = f.bodies();
    pump(&mut f.app);
    call(
        &mut f.app,
        "tasks.update",
        json!({"task_id":f.first,"status":"done"}),
    );
    pump(&mut f.app);
    let all = f.bodies();
    let wakes = all.iter().filter(|m| m.contains("Pick it up")).count();
    assert!(
        premature.is_empty() && wakes == 1,
        "early={premature:?}, total wakes={wakes}"
    );
}

#[test]
fn review6_coordinator_superseded_after_current_screen() {
    let mut f = Review6::saved(false);
    let screened = f.store.screen_next_release(&[]).unwrap();
    assert_eq!(
        screened.as_ref().unwrap().standing,
        crate::store::ReleaseStanding::Current
    );
    f.reopen();
    while f.store.reconcile_waiting_on(100).unwrap().pending {}
    assert_eq!(
        f.store.screen_next_release(&[]).unwrap().unwrap().standing,
        crate::store::ReleaseStanding::Superseded
    );
    f.app.review6_pump_screened(screened);
    let bodies = f.bodies();
    assert!(
        !bodies
            .iter()
            .any(|m| m.contains("has no unresolved prerequisites")),
        "{bodies:?}"
    );
}

#[test]
fn review6_hold_rechecks_after_reconcile_wins() {
    let mut f = Review6::saved(true);
    f.reopen();
    let store = f.store.clone();
    let screened = store.review6_screen_then(|| {
        call(
            &mut f.app,
            "tasks.update",
            json!({"task_id":f.first,"status":"done"}),
        );
        while store.reconcile_waiting_on(100).unwrap().pending {}
    });
    let id = &screened.as_ref().unwrap().id;
    assert_eq!(&store.delivery_notices_ready(1).unwrap()[0].id, id);
    f.app.review6_pump_screened(screened);
    assert!(f.bodies().is_empty());
    pump(&mut f.app);
    assert_eq!(
        f.bodies()
            .iter()
            .filter(|s| s.contains("Pick it up"))
            .count(),
        1
    );
}

#[test]
fn review6_pool_busy_preserves_then_retries() {
    let mut f = Review6::saved(true);
    let notice = f.store.delivery_notices_ready(1).unwrap().pop().unwrap();
    let pool = f.store.read_pool();
    let mut guards = vec![];
    while let Some(conn) = pool.try_acquire() {
        guards.push(conn);
    }
    assert!(matches!(
        f.store.screen_next_release(&[]),
        Err(crate::store::StoreError::TaskStallReadBusy)
    ));
    assert!(f.app.round3_pump_one_notice().is_err());
    drop(guards);
    assert_eq!(f.store.delivery_notices_ready(1).unwrap()[0].id, notice.id);
    pump(&mut f.app);
    pump(&mut f.app);
    assert_eq!(
        f.bodies()
            .iter()
            .filter(|s| s.contains("Pick it up"))
            .count(),
        1
    );
}

/// A coordinator message saved by a bridge on dev (no `audience`, no
/// `holder_release`) and still queued at upgrade reaches its original
/// addressee once, with the body it was saved with.
#[test]
fn review6_dev_coordinator_message_delivered_once() {
    let mut f = Review6::saved(false);
    let sql = "UPDATE tracker_delivery_notices SET record=json_remove(record,'$.admitted[0].audience','$.admitted[0].holder_release') WHERE task_id=?1 AND state='queued'";
    assert_eq!(
        f.store
            .writer_for_test()
            .execute(sql, [&f.dependent])
            .unwrap(),
        1
    );
    let saved = f.store.delivery_notices_ready(1).unwrap().pop().unwrap();
    let saved = saved.admitted.unwrap()[0]["params"]["body"]
        .as_str()
        .unwrap()
        .to_string();
    f.reopen();
    f.close_before_reconcile();
    assert_eq!(f.bodies(), vec![saved]);
}

#[test]
fn review6_refresh_uses_no_writer_sql_under_lock() {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    use std::sync::atomic::{AtomicUsize, Ordering};
    static READS: AtomicUsize = AtomicUsize::new(0);
    fn count(event: TraceEvent<'_>) {
        if let TraceEvent::Profile(stmt, _) = event {
            READS.fetch_add(1, Ordering::Relaxed);
            println!(
                "refresh SQL {}",
                stmt.sql().chars().take(85).collect::<String>()
            );
        }
    }
    let f = Review6::saved(true);
    let task = f.store.load_tracker_task(&f.dependent).unwrap().unwrap();
    let notice = f.store.delivery_notices_ready(1).unwrap().pop().unwrap();
    let facts = f.store.release_facts_for_test(&notice);
    let state = AppMutex::new(f.app);
    f.store
        .writer_for_test()
        .trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(count));
    state
        .lock()
        .unwrap()
        .review6_refresh(&task, &notice, &facts);
    f.store
        .writer_for_test()
        .trace_v2(TraceEventCodes::empty(), None);
    assert_eq!(READS.load(Ordering::Relaxed), 0);
}

fn queued_dependency_notice(app: &AppState, task: &str) -> String {
    let store = app.tracker_store().unwrap();
    let row = store.load_tracker_task(task).unwrap().unwrap();
    let event = crate::tracker::TaskEvent::new(
        task,
        Actor::User,
        crate::tracker::TaskEventKind::Blocked,
        json!({}),
        &crate::store::now_rfc3339(),
    );
    store
        .enqueue_delivery_notice_for_test(&row.project_path, &event)
        .unwrap();
    event.id
}

fn notice_queue_tick(state: &Arc<AppMutex>) -> bool {
    crate::app::tracker::delivery_step(&Arc::downgrade(state), 1)
        .unwrap()
        .unwrap()
}

fn independent_notice_task(app: &mut AppState, root: &std::path::Path) -> String {
    let repo = crate::git_fixture::init_repo_named(root, "notice-other");
    let project = super::project_agent::added_project(app, &repo);
    id(&filed(app, &project, "Independent notice"))
}

fn notice_queue_with_task_held(same_task_successor: bool) {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    let mut f = Review6::saved(false);
    let a1 = f.store.delivery_notices_ready(1).unwrap().remove(0);
    let a2 = same_task_successor.then(|| queued_dependency_notice(&f.app, &f.dependent));
    let independent = independent_notice_task(&mut f.app, f._root.path());
    let b1 = queued_dependency_notice(&f.app, &independent);
    let project = f.app.project_by_key(&a1.project_path).unwrap().id.clone();
    let state = f.app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    let grant = state
        .scopes()
        .try_reserve(
            "held notice task",
            ScopeSet::builder()
                .exclusive(
                    &OwnerChain {
                        task: Some(f.dependent.clone()),
                        ..OwnerChain::project(&project)
                    },
                    ScopeLevel::Task,
                )
                .build(),
        )
        .unwrap();
    let progressed = notice_queue_tick(&state);
    let states = f.store.delivery_notice_states_for_test([&a1.id, &b1]);
    if let Some(a2) = &a2 {
        assert_eq!(f.store.delivery_notice_states_for_test([a2]), ["queued"]);
    }
    drop(grant);
    assert_eq!(states, ["queued", "delivered"]);
    assert!(progressed);
    assert!(notice_queue_tick(&state));
    if let Some(a2) = &a2 {
        assert_eq!(
            f.store.delivery_notice_states_for_test([&a1.id, a2]),
            ["delivered", "queued"]
        );
        assert!(notice_queue_tick(&state));
        assert_eq!(f.store.delivery_notice_states_for_test([a2]), ["delivered"]);
    } else {
        assert_eq!(
            f.store.delivery_notice_states_for_test([&a1.id]),
            ["delivered"]
        );
    }
}

#[test]
fn notice_queue_skips_held_oldest_task_with_page_size_one() {
    notice_queue_with_task_held(false);
}

#[test]
fn notice_queue_preserves_fifo_while_task_is_held() {
    notice_queue_with_task_held(true);
}

#[test]
fn notice_queue_preserves_fifo_while_release_awaits_reconciliation() {
    let mut f = Review6::saved(false);
    let first = f.store.delivery_notices_ready(1).unwrap().remove(0);
    let a1 = first.id;
    f.reopen();
    let independent = independent_notice_task(&mut f.app, f._root.path());
    let state = f.app.shared();
    let _handler = super::tracker_scoped::scoped_tracker_handler(&state);
    assert!(notice_queue_tick(&state));
    assert_eq!(f.store.delivery_notice_states_for_test([&a1]), ["waiting"]);
    let app = state.lock().unwrap();
    let a2 = queued_dependency_notice(&app, &f.dependent);
    let b1 = queued_dependency_notice(&app, &independent);
    drop(app);

    assert!(notice_queue_tick(&state));
    assert_eq!(
        f.store.delivery_notice_states_for_test([&a1, &a2, &b1]),
        ["waiting", "queued", "delivered"]
    );

    // Reconciliation makes the first release superseded. Its durable
    // settlement still precedes the younger notice.
    while f.store.reconcile_waiting_on(100).unwrap().pending {}
    assert_eq!(
        f.store.delivery_notice_states_for_test([&a1, &a2]),
        ["queued", "queued"]
    );
    assert!(
        f.store
            .waiting_on_summary(&first.project_path, &f.dependent)
            .unwrap()
            .blocked
    );
    assert!(notice_queue_tick(&state));
    assert_eq!(
        f.store.delivery_notice_states_for_test([&a1, &a2]),
        ["delivered", "queued"]
    );
    assert!(notice_queue_tick(&state));
    assert_eq!(
        f.store.delivery_notice_states_for_test([&a2]),
        ["delivered"]
    );
}
