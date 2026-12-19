use super::tracker::{filed, tracked};
use super::tracker_tools::{call, coding_agent};
use super::{req, AppState};
use crate::mcp::{BridgeAction, DoneServer};
use serde_json::{json, Value};

fn tool(name: &str, arguments: Value) -> BridgeAction {
    let server = DoneServer::new("test");
    let handled = server.handle_message(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":name,"arguments":arguments}}).to_string());
    handled
        .action
        .unwrap_or_else(|| panic!("{name} refused: {:?}", handled.reply))
}
fn rpc(app: &mut AppState, name: &str, params: Value) -> Value {
    let result = app.handle(req(name, params));
    assert_eq!(result["ok"], true, "{result}");
    result["result"].clone()
}

#[test]
fn waiting_on_rpc_mcp_contract_unknown_params_use_canonical_refusals() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let task = filed(&mut app, &project, "canonical refusal");
    for method in [
        "tasks.waiting_on.add",
        "tasks.waiting_on.remove",
        "tasks.waiting_on.blocks",
    ] {
        let mut params = json!({"task_id":task["id"], "zeta":true, "alpha":null});
        if method != "tasks.waiting_on.blocks" {
            params["waiting_on"] = json!([]);
        }
        let refused = app.handle(req(method, params));
        assert_eq!(refused["error_code"], "invalid_params", "{method}");
        assert_eq!(refused["error"], "unknown params: alpha, zeta", "{method}");
        assert_eq!(
            refused["details"],
            json!({"params":["alpha", "zeta"]}),
            "{method}"
        );
    }
}

#[test]
fn waiting_on_rpc_mcp_contract_round_trips_and_keeps_tasks_link_retired() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "prerequisite");
    let before_runs = app.runs.len();
    let before_workspaces = app.workspaces.list(Some(&project)).len();
    let task = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"waiting","waiting_on":[blocker["id"]],"assignee":{"kind":"new_project_agent","agent_name":"Held worker"}}),
    );
    assert_eq!(task["task"]["dependencies"]["blocked"], true);
    assert_eq!(
        task["task"]["dependencies"]["waiting_on"][0]["task_id"],
        blocker["id"]
    );
    assert_eq!(task["task"]["deferred_assignment"]["state"], "waiting");
    assert_eq!(task["dispatch"], Value::Null);
    assert_eq!(app.runs.len(), before_runs);
    assert_eq!(app.workspaces.list(Some(&project)).len(), before_workspaces);
    let reverse = rpc(
        &mut app,
        "tasks.waiting_on.blocks",
        json!({"task_id":blocker["id"],"limit":1}),
    );
    assert_eq!(reverse["blocks"][0]["task_id"], task["task"]["id"]);
    let who = coding_agent(&mut app, &project, "reader");
    let reverse = call(
        &mut app,
        &who,
        tool(
            "list_task_dependents",
            json!({"task_id":blocker["id"],"limit":1}),
        ),
    )
    .unwrap();
    assert_eq!(reverse["blocks"][0]["task_id"], task["task"]["id"]);
    let other = filed(&mut app, &project, "other prerequisite");
    call(
        &mut app,
        &who,
        tool(
            "link_task",
            json!({"task_id":task["task"]["id"],"waiting_on":[other["id"]]}),
        ),
    )
    .unwrap();
    let removed = call(
        &mut app,
        &who,
        tool(
            "unlink_task",
            json!({"task_id":task["task"]["id"],"waiting_on":[other["id"]]}),
        ),
    )
    .unwrap();
    assert_eq!(
        removed["task"]["dependencies"]["waiting_on"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let retired = app.handle(req(
        "tasks.link",
        json!({"task_id":task["task"]["id"],"branch":"test"}),
    ));
    assert_eq!(retired["error_code"], "unknown_method");
}

#[test]
fn waiting_on_rpc_mcp_contract_refusals_are_atomic_and_scoped() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let task = filed(&mut app, &project, "dependent");
    let blocker = filed(&mut app, &project, "blocker");
    let who = coding_agent(&mut app, &project, "writer");
    let cycle = call(
        &mut app,
        &who,
        tool(
            "link_task",
            json!({"task_id":task["id"],"branch":"partial","waiting_on":[blocker["id"],task["id"]]}),
        ),
    );
    assert!(cycle.is_err(), "{cycle:?}");
    let reread = rpc(&mut app, "tasks.get", json!({"task_id":task["id"]}));
    assert_eq!(reread["task"]["links"]["branches"], json!([]));
    assert_eq!(reread["task"]["dependencies"]["waiting_on"], json!([]));
    let refused = app.handle(req("tasks.create", json!({"project_id":project,"title":"must not exist","waiting_on":[blocker["id"],"task-missing"],"assignee":{"kind":"new_project_agent","agent_name":"must not start"}})));
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(
        rpc(&mut app, "tasks.list", json!({"project_id":project}))["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    for forged in ["actor", "blocked", "generation", "unblock", "operation"] {
        let mut params = json!({"task_id":task["id"],"waiting_on":[blocker["id"]]});
        params[forged] = json!(true);
        assert_eq!(
            app.handle(req("tasks.waiting_on.add", params))["error_code"],
            "invalid_params"
        );
    }
    let removed = rpc(
        &mut app,
        "tasks.waiting_on.remove",
        json!({"task_id":task["id"],"waiting_on":[blocker["id"]]}),
    );
    assert_eq!(removed["task"]["dependencies"]["waiting_on"], json!([]));
}

#[test]
fn waiting_on_rpc_mcp_contract_foreign_endpoints_and_cursors_are_fenced() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let (_foreign_home, foreign_repo) = super::init_repo();
    let foreign_project = super::project_agent::added_project(&mut app, &foreign_repo);
    let foreign = filed(&mut app, &foreign_project, "secret foreign title");
    let a = filed(&mut app, &project, "first");
    let b = filed(&mut app, &project, "second");
    let blocker = filed(&mut app, &project, "blocker");
    let who = coding_agent(&mut app, &project, "scoped writer");
    for name in ["tasks.waiting_on.add", "tasks.waiting_on.remove"] {
        let response = app.handle(req(
            name,
            json!({"task_id":a["id"],"waiting_on":[blocker["id"],foreign["id"]]}),
        ));
        assert_eq!(response["ok"], false, "{response}");
        assert!(!response.to_string().contains("secret foreign title"));
    }
    for (name, args) in [
        (
            "link_task",
            json!({"task_id":a["id"],"branch":"must not persist","waiting_on":[foreign["id"]]}),
        ),
        (
            "unlink_task",
            json!({"task_id":a["id"],"waiting_on":[foreign["id"]]}),
        ),
        ("list_task_dependents", json!({"task_id":foreign["id"]})),
        (
            "create_task",
            json!({"title":"must not exist","waiting_on":[foreign["id"]]}),
        ),
    ] {
        let error = call(&mut app, &who, tool(name, args)).unwrap_err();
        assert!(error.contains("unknown task_id"), "{error}");
        assert!(!error.contains("secret foreign title"));
    }
    for task in [&a, &b] {
        rpc(
            &mut app,
            "tasks.waiting_on.add",
            json!({"task_id":task["id"],"waiting_on":[blocker["id"],blocker["id"]]}),
        );
    }
    let first = rpc(
        &mut app,
        "tasks.waiting_on.blocks",
        json!({"task_id":blocker["id"],"limit":1}),
    );
    assert_eq!(first["blocks"].as_array().unwrap().len(), 1);
    let cursor = first["next_cursor"].as_str().unwrap();
    let second = rpc(
        &mut app,
        "tasks.waiting_on.blocks",
        json!({"task_id":blocker["id"],"limit":1,"cursor":cursor}),
    );
    assert_eq!(second["blocks"].as_array().unwrap().len(), 1);
    assert_ne!(
        first["blocks"][0]["task_id"],
        second["blocks"][0]["task_id"]
    );
    assert_eq!(
        app.handle(req(
            "tasks.waiting_on.blocks",
            json!({"task_id":foreign["id"],"cursor":cursor})
        ))["ok"],
        false
    );
    assert_waiting_bounds_refused(&mut app, &a["id"], &blocker["id"]);
    assert_eq!(
        rpc(&mut app, "tasks.get", json!({"task_id":a["id"]}))["task"]["dependencies"]
            ["waiting_on"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

fn assert_waiting_bounds_refused(app: &mut AppState, task: &Value, blocker: &Value) {
    for limit in [0, 101] {
        assert_eq!(
            app.handle(req(
                "tasks.waiting_on.blocks",
                json!({"task_id":blocker,"limit":limit})
            ))["error_code"],
            "invalid_params"
        );
    }
    let too_many = (0..21).map(|n| format!("task-{n}")).collect::<Vec<_>>();
    assert_eq!(
        app.handle(req(
            "tasks.waiting_on.add",
            json!({"task_id":task,"waiting_on":too_many})
        ))["error_code"],
        "invalid_params"
    );
}

#[test]
fn waiting_on_rpc_mcp_contract_retry_preserves_saved_intent_and_refuses_replacement() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "blocker");
    let created = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"dependent","waiting_on":[blocker["id"]],"assignee":{"kind":"new_project_agent","agent_name":"Saved target"},"note":"saved note"}),
    );
    let id = created["task"]["id"].as_str().unwrap();
    let intent_id = created["task"]["deferred_assignment"]["id"]
        .as_str()
        .unwrap();
    let saved = app
        .tracker_store()
        .unwrap()
        .load_delivery_intent(intent_id)
        .unwrap()
        .unwrap();
    rpc(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker["id"],"status":"done"}),
    );
    let store = app.tracker_store().unwrap().clone();
    while store.reconcile_waiting_on(100).unwrap().pending {}
    assert!(store
        .fail_delivery_intent(intent_id, saved.generation, "injected failure")
        .unwrap());
    rpc(
        &mut app,
        "tasks.update",
        json!({"task_id":blocker["id"],"status":"backlog"}),
    );
    assert_eq!(
        rpc(&mut app, "tasks.get", json!({"task_id":id}))["task"]["dependencies"]["blocked"],
        true
    );
    assert_retry_rejects_replacement_fields(&mut app, id, intent_id);
    let retried = rpc(
        &mut app,
        "tasks.assign",
        json!({"task_id":id,"retry_deferred_id":intent_id}),
    );
    assert_eq!(retried["task"]["deferred_assignment"]["id"], intent_id);
    assert_eq!(retried["task"]["deferred_assignment"]["state"], "waiting");
    let after = app
        .tracker_store()
        .unwrap()
        .load_delivery_intent(intent_id)
        .unwrap()
        .unwrap();
    assert_eq!(after.target, saved.target);
    assert_eq!(after.note, saved.note);
    assert_eq!(after.actor, saved.actor);
    assert_eq!(after.sender, saved.sender);
    assert_eq!(after.generation, saved.generation);
    assert_eq!(after.operation_id, saved.operation_id);
    assert_eq!(
        app.handle(req(
            "tasks.assign",
            json!({"task_id":id,"retry_deferred_id":intent_id})
        ))["ok"],
        false
    );
    rpc(
        &mut app,
        "tasks.assign",
        json!({"task_id":id,"assignee":null}),
    );
    assert_eq!(
        app.handle(req(
            "tasks.assign",
            json!({"task_id":id,"retry_deferred_id":intent_id})
        ))["ok"],
        false
    );
}

fn assert_retry_rejects_replacement_fields(app: &mut AppState, task_id: &str, intent_id: &str) {
    for extra in [
        json!({"assignee":null}),
        json!({"note":"forged"}),
        json!({"note":null}),
        json!({"operation_id":null}),
        json!({"operation_id":"replacement"}),
    ] {
        let mut args = json!({"task_id":task_id,"retry_deferred_id":intent_id});
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        assert_eq!(
            app.handle(req("tasks.assign", args.clone()))["error_code"],
            "invalid_params"
        );
        let handled = DoneServer::new("test").handle_message(
            &json!({"id":1,"method":"tools/call","params":{"name":"assign_task","arguments":args}})
                .to_string(),
        );
        assert!(handled.action.is_none());
    }
}

#[test]
fn waiting_on_rpc_mcp_contract_refusals_name_scoped_blockers_and_stale_retry_conflicts() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "blocker");
    let task = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"held","waiting_on":[blocker["id"]],"assignee":{"kind":"new_project_agent","agent_name":"held worker"}}),
    );
    let id = &task["task"]["id"];
    let blocked = app.handle(req(
        "tasks.update",
        json!({"task_id":id,"status":"in_progress"}),
    ));
    assert_eq!(blocked["error_code"], "conflict", "{blocked}");
    assert_eq!(blocked["details"]["task_id"], *id, "{blocked}");
    assert_eq!(
        blocked["details"]["waiting_on"][0]["task_id"], blocker["id"],
        "{blocked}"
    );
    let cycle = app.handle(req(
        "tasks.waiting_on.add",
        json!({"task_id":blocker["id"],"waiting_on":[id]}),
    ));
    assert_eq!(cycle["error_code"], "invalid_params", "{cycle}");
    assert_eq!(cycle["details"]["task_id"], blocker["id"], "{cycle}");
    assert_eq!(cycle["details"]["waiting_on"], json!([id]), "{cycle}");
    let stale = app.handle(req(
        "tasks.assign",
        json!({"task_id":id,"retry_deferred_id":task["task"]["deferred_assignment"]["id"]}),
    ));
    assert_eq!(stale["error_code"], "conflict", "{stale}");
}

#[test]
fn waiting_on_rpc_mcp_contract_rejected_new_edges_name_proposed_scoped_blockers() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "proposed blocker");
    for status in ["in_progress", "in_review", "done"] {
        let task = rpc(
            &mut app,
            "tasks.create",
            json!({"project_id":project,"title":status,"status":status}),
        );
        let refused = app.handle(req(
            "tasks.waiting_on.add",
            json!({"task_id":task["task"]["id"],"waiting_on":[blocker["id"]]}),
        ));
        assert_eq!(refused["error_code"], "conflict", "{refused}");
        assert_eq!(
            refused["details"]["waiting_on"][0]["task_id"], blocker["id"],
            "{refused}"
        );
        let reread = rpc(&mut app, "tasks.get", json!({"task_id":task["task"]["id"]}));
        assert_eq!(reread["task"]["dependencies"]["waiting_on"], json!([]));
        assert_eq!(reread["task"]["status"], status);
    }
}

#[test]
fn waiting_on_rpc_mcp_contract_every_raw_waiting_refusal_is_a_conflict() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "unfinished blocker");
    for finished in ["closed", "done"] {
        let created = rpc(
            &mut app,
            "tasks.create",
            json!({"project_id":project,"title":finished,"waiting_on":[blocker["id"]]}),
        );
        let id = &created["task"]["id"];
        if finished == "closed" {
            rpc(&mut app, "tasks.close", json!({"task_id":id}));
        } else {
            rpc(
                &mut app,
                "tasks.update",
                json!({"task_id":id,"status":"done"}),
            );
        }
        let assigned = app.handle(req(
            "tasks.assign",
            json!({"task_id":id,"assignee":{"kind":"user"}}),
        ));
        assert_eq!(assigned["error_code"], "conflict", "{assigned}");
        assert_eq!(
            assigned["details"]["waiting_on"][0]["task_id"], blocker["id"],
            "{assigned}"
        );
    }
    let before = rpc(&mut app, "tasks.list", json!({"project_id":project}))["tasks"]
        .as_array()
        .unwrap()
        .len();
    for status in ["in_progress", "in_review", "done"] {
        let created = app.handle(req("tasks.create",json!({"project_id":project,"title":"must not persist","status":status,"waiting_on":[blocker["id"]]})));
        assert_eq!(created["error_code"], "conflict", "{created}");
    }
    assert_eq!(
        rpc(&mut app, "tasks.list", json!({"project_id":project}))["tasks"]
            .as_array()
            .unwrap()
            .len(),
        before
    );
}

#[test]
fn waiting_on_rpc_mcp_contract_create_refusals_name_proposed_blockers() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let blocker = filed(&mut app, &project, "prerequisite");
    for status in ["in_progress", "in_review", "done"] {
        let refusal = app.handle(req("tasks.create",json!({"project_id":project,"title":"must not persist","status":status,"waiting_on":[blocker["id"]]})));
        assert_eq!(refusal["error_code"], "conflict", "{refusal}");
        assert_eq!(
            refusal["details"]["waiting_on"][0]["task_id"], blocker["id"],
            "{refusal}"
        );
    }
}

#[test]
fn waiting_on_rpc_mcp_contract_malformed_mcp_cursor_is_refused() {
    for cursor in [json!(42), json!(true), Value::Null, json!("")] {
        let parsed = DoneServer::new("test").handle_message(&json!({"id":1,"method":"tools/call","params":{"name":"list_task_dependents","arguments":{"task_id":"task-test","cursor":cursor}}}).to_string());
        assert!(
            parsed.action.is_none(),
            "malformed cursor was forwarded: {:?}",
            parsed.action
        );
    }
}

#[test]
fn waiting_on_rpc_mcp_contract_accepts_approval_edges_and_preserves_done_default() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let work = filed(&mut app, &project, "work awaiting a deciding review");
    let gate = filed(&mut app, &project, "integration gate");
    let created = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"synthetic downstream work","waiting_on":[
            {"task_id":work["id"],"condition":"review_approved"}, gate["id"]
        ]}),
    );
    let edges = &created["task"]["dependencies"]["waiting_on"];
    assert_eq!(edges[0]["condition"], "review_approved");
    assert_eq!(edges[0]["approval_state"], "no_review");
    assert_eq!(edges[1]["condition"], "done");
    assert_eq!(created["task"]["dependencies"]["blocked"], true);
}

#[test]
fn waiting_on_rpc_mcp_contract_reads_deciding_reviewer_then_workspace_merge_owner() {
    use crate::tracker::TaskComment;

    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let assigner = coding_agent(&mut app, &project, "Workspace lead");
    let author = coding_agent(&mut app, &project, "Work author");
    let reviewer = coding_agent(&mut app, &project, "Deciding reviewer");
    let review =
        file_linked_review_custody(&mut app, &project, &assigner.1, &author.1, &reviewer.1);
    let review_id = &review.id;
    let store = app.store.as_ref().unwrap().clone();

    let dependent = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"Wait for integration","waiting_on":[review_id]}),
    );
    let dependent_id = dependent["task"]["id"].as_str().unwrap();
    let details = rpc(
        &mut app,
        "tasks.get",
        json!({"task_id":dependent_id,"timeline_paged":true}),
    );
    let pending = &details["task"]["dependencies"]["waiting_on"][0];
    assert_eq!(pending["status"], "in_review");
    assert_eq!(pending["condition"], "done");
    assert_eq!(pending["approval_state"], "pending");
    assert_eq!(
        pending["responsible_actor"],
        json!({"kind":"agent","agent_id":reviewer.1})
    );
    assert_eq!(
        details["task"]["identities"][&reviewer.1]["agent_id"],
        reviewer.1
    );
    assert_pending_review_reassignment(&mut app, &store, review_id, dependent_id, &author.1);

    let review = store.load_tracker_task(review_id).unwrap().unwrap();
    let comment: TaskComment = serde_json::from_value(json!({
        "id":"comment-current-approval","task_id":review_id,"author":{"kind":"agent","agent_id":reviewer.1},
        "body":"Approved", "created_at":review.updated_at, "opinion":{"snapshot_id":"revision-1","verdict":"approve"}
    })).unwrap();
    store
        .save_tracker_task_activity(&review, &[comment], &[])
        .unwrap();
    assert!(reconcile_custody_changes(&store)
        .iter()
        .any(|(_, id)| id == dependent_id));
    let details = call(
        &mut app,
        &reviewer,
        tool("get_task", json!({"task_id":dependent_id})),
    )
    .unwrap();
    assert_eq!(details["task"]["dependencies"]["blocked"], true);
    let approved = &details["task"]["dependencies"]["waiting_on"][0];
    assert_eq!(approved["approval_state"], "approved");
    assert_eq!(
        approved["responsible_actor"],
        json!({"kind":"agent","agent_id":assigner.1})
    );
    assert_eq!(
        details["task"]["identities"][&assigner.1]["agent_id"],
        assigner.1
    );
}

fn assert_pending_review_reassignment(
    app: &mut AppState,
    store: &crate::store::Store,
    review_id: &str,
    dependent_id: &str,
    author: &str,
) {
    use crate::tracker::Assignee;

    reconcile_custody_changes(store);

    let mut reassigned = store.load_tracker_task(review_id).unwrap().unwrap();
    let original_assignee = reassigned.assignee.clone();
    reassigned.assignee = Some(Assignee::Agent {
        agent_id: author.to_owned(),
    });
    store
        .save_tracker_task_activity(&reassigned, &[], &[])
        .unwrap();
    assert!(reconcile_custody_changes(store)
        .iter()
        .any(|(_, id)| id == dependent_id));
    let details = rpc(app, "tasks.get", json!({"task_id":dependent_id}));
    assert_eq!(details["task"]["dependencies"]["blocked"], true);
    let pending = &details["task"]["dependencies"]["waiting_on"][0];
    assert_eq!(pending["approval_state"], "pending");
    assert_eq!(
        pending["responsible_actor"],
        json!({"kind":"agent","agent_id":author})
    );
    let mut restored = store.load_tracker_task(review_id).unwrap().unwrap();
    restored.assignee = original_assignee;
    store
        .save_tracker_task_activity(&restored, &[], &[])
        .unwrap();
    reconcile_custody_changes(store);
}

fn file_linked_review_custody(
    app: &mut AppState,
    project: &str,
    assigner: &str,
    author: &str,
    reviewer: &str,
) -> crate::tracker::Task {
    use crate::store::DeliveryIntent;
    use crate::tracker::{Actor, Assignee};

    let work_id = filed(app, project, "Underlying work")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let review_id = filed(app, project, "Exact review")["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let store = app.store.as_ref().unwrap().clone();
    let mut work = store.load_tracker_task(&work_id).unwrap().unwrap();
    work.assignee = Some(Assignee::Agent {
        agent_id: author.to_owned(),
    });
    store
        .accept_delivery_intent(
            &work,
            &[],
            DeliveryIntent {
                id: String::new(),
                task_id: work_id.clone(),
                project_path: work.project_path.clone(),
                generation: 0,
                target: json!(work.assignee),
                actor: Actor::Agent {
                    agent_id: assigner.to_owned(),
                },
                sender: None,
                note: None,
                operation_id: String::new(),
                state: String::new(),
                reservation: Value::Null,
                admitted: None,
                error: None,
            },
        )
        .unwrap();

    let mut review = store.load_tracker_task(&review_id).unwrap().unwrap();
    review.links.parent_task_id = Some(work_id.clone());
    review.status = "in_review".into();
    review.assignee = Some(Assignee::Agent {
        agent_id: reviewer.to_owned(),
    });
    store.save_tracker_task_activity(&review, &[], &[]).unwrap();
    store
        .save_review_snapshot(
            &review_id,
            "test-review-workspace",
            0,
            crate::reviews::model::ReviewSnapshot {
                publication: None,
                id: "revision-1".into(),
                number: 0,
                created_at: review.updated_at.clone(),
                author: Actor::Agent {
                    agent_id: author.to_owned(),
                },
                directories: Vec::new(),
            },
        )
        .unwrap();
    review
}

fn reconcile_custody_changes(store: &crate::store::Store) -> Vec<(String, String)> {
    while store.reconcile_waiting_on(100).unwrap().pending {}
    store.take_waiting_on_changes(100).unwrap()
}

#[test]
fn waiting_on_rpc_mcp_contract_conflict_details_keep_conditions_and_skip_approved_proposals() {
    use crate::tracker::{Actor, TaskComment};

    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let approved = filed(&mut app, &project, "Approved prerequisite");
    let pending = filed(&mut app, &project, "Pending prerequisite");
    let running = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"Already running","status":"in_progress"}),
    );
    let store = app.tracker_store().unwrap().clone();
    let task = store
        .load_tracker_task(approved["id"].as_str().unwrap())
        .unwrap()
        .unwrap();
    store
        .save_review_snapshot(
            &task.id,
            "review-workspace",
            0,
            crate::reviews::model::ReviewSnapshot {
                publication: None,
                id: "approved-revision".into(),
                number: 0,
                created_at: task.updated_at.clone(),
                author: Actor::User,
                directories: Vec::new(),
            },
        )
        .unwrap();
    let opinion: TaskComment = serde_json::from_value(json!({
        "id":"comment-approve","task_id":task.id,"author":{"kind":"user"},
        "body":"Approved","created_at":task.updated_at,"opinion":{"snapshot_id":"approved-revision","verdict":"approve"}
    })).unwrap();
    store
        .save_tracker_task_activity(&task, &[opinion], &[])
        .unwrap();
    let edges = json!([
        {"task_id":approved["id"],"condition":"review_approved"},
        {"task_id":pending["id"],"condition":"review_approved"}
    ]);
    for (method, params) in [
        (
            "tasks.waiting_on.add",
            json!({"task_id":running["task"]["id"],"waiting_on":edges}),
        ),
        (
            "tasks.create",
            json!({"project_id":project,"title":"Refused","status":"in_progress","waiting_on":edges}),
        ),
    ] {
        let refused = app.handle(req(method, params));
        assert_eq!(refused["error_code"], "conflict", "{refused}");
        let blockers = refused["details"]["waiting_on"].as_array().unwrap();
        assert_eq!(blockers.len(), 1, "{refused}");
        assert_eq!(blockers[0]["task_id"], pending["id"]);
        assert_eq!(blockers[0]["condition"], "review_approved");
    }
}

/// #1571: an agent that hits a blocker records it as a prerequisite. Its own
/// task is still In progress, where a new wait is refused, so the refusal
/// says how to proceed instead of leaving the agent to stop.
#[test]
fn waiting_on_rpc_mcp_contract_active_task_refusal_names_the_move_to_ready() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let who = coding_agent(&mut app, &project, "blocked-builder");
    let blocker = filed(&mut app, &project, "missing piece");
    let task = rpc(
        &mut app,
        "tasks.create",
        json!({"project_id":project,"title":"blocked work","status":"in_progress"}),
    );
    let id = task["task"]["id"].as_str().unwrap();
    let error = call(
        &mut app,
        &who,
        tool(
            "link_task",
            json!({"task_id":id,"waiting_on":[blocker["id"]]}),
        ),
    )
    .unwrap_err();
    for words in [
        "conflict: unresolved waiting-on dependencies",
        "move_task",
        "\"ready\"",
        "then call link_task again",
    ] {
        assert!(error.contains(words), "{words}: {error}");
    }

    call(
        &mut app,
        &who,
        tool("move_task", json!({"task_id":id,"status":"ready"})),
    )
    .unwrap();
    call(
        &mut app,
        &who,
        tool(
            "link_task",
            json!({"task_id":id,"waiting_on":[blocker["id"]]}),
        ),
    )
    .unwrap();
    let reread = rpc(&mut app, "tasks.get", json!({"task_id":id}));
    assert_eq!(
        reread["task"]["dependencies"]["waiting_on"][0]["task_id"],
        blocker["id"]
    );
}

#[test]
fn waiting_on_rpc_mcp_contract_active_creation_refusal_names_creation_as_ready() {
    let tmp = tempfile::tempdir().unwrap();
    let (_home, mut app, project) = tracked(tmp.path());
    let who = coding_agent(&mut app, &project, "creating-builder");
    let blocker = filed(&mut app, &project, "missing piece");
    let error = call(
        &mut app,
        &who,
        tool(
            "create_task",
            json!({"title":"blocked work","status":"in_progress",
                   "waiting_on":[blocker["id"]]}),
        ),
    )
    .unwrap_err();
    for words in [
        "conflict: unresolved waiting-on dependencies",
        "create_task",
        "\"ready\"",
    ] {
        assert!(error.contains(words), "{words}: {error}");
    }
    assert!(!error.contains("link_task"), "{error}");
    let refused = app.handle(req(
        "tasks.create",
        json!({"project_id":project,"title":"blocked work","status":"in_review",
               "waiting_on":[blocker["id"]]}),
    ));
    assert_eq!(refused["ok"], false, "{refused}");
    assert!(
        refused["error"]
            .as_str()
            .unwrap()
            .starts_with("conflict: unresolved waiting-on dependencies"),
        "{refused}"
    );
}
