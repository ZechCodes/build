use super::*;
use crate::harness::AgentStatus;
use serde_json::json;

#[test]
fn an_admission_ack_does_not_report_consumption() {
    let mut input = Input::new(Turn::new("hello").with_operation_id("operation"), None);
    assert!(!input.saw_user_message(&json!({
        "type": "message_start",
        "message": {"role": "user", "content": "hello"}
    })));
    assert!(!input.saw_user_message(&json!({
        "type": "message_end",
        "message": {"role": "user", "content": "unrelated"}
    })));
    assert!(input.saw_user_message(&json!({
        "type": "message_end",
        "message": {"role": "user", "content": [{"type": "text", "text": "hello"}]}
    })));
    assert!(!input.seen);
    input.seen = true;
    assert!(!input.saw_user_message(&json!({
        "type": "message_end",
        "message": {"role": "user", "content": "hello"}
    })));
}

#[test]
fn retry_and_low_level_run_end_do_not_settle_a_turn() {
    let mut input = Input::new(Turn::new("hello"), None);
    for event in [
        json!({"type": "agent_settled", "aborted": true}),
        json!({"type": "agent_start"}),
        json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "errorMessage": "529 overloaded"}}),
        json!({"type": "agent_end", "willRetry": true}),
        json!({"type": "auto_retry_start"}),
        json!({"type": "message_end", "message": {"role": "assistant", "stopReason": "stop"}}),
        json!({"type": "auto_retry_end", "success": true}),
        json!({"type": "agent_end", "willRetry": false}),
    ] {
        input.observe_outcome(&event);
        assert!(input.settled.is_none());
    }
    input.observe_outcome(&json!({"type": "agent_settled", "aborted": false}));
    assert_eq!(input.settled, Some(false));
    assert!(matches!(input.outcome, Some(AssistantOutcome::Success)));
}

#[test]
fn durable_reservation_prevents_replaying_ambiguous_and_seen_work() {
    let dir = tempfile::tempdir().unwrap();
    let operation = Operation::for_session(dir.path(), "../../arbitrary operation");
    assert_eq!(operation.read().unwrap(), None);
    operation.reserve().unwrap();
    let restarted = Operation::for_session(dir.path(), "../../arbitrary operation");
    assert_eq!(restarted.read().unwrap(), Some(Receipt::Dispatched));
    assert!(restarted.reserve().is_err());
    operation.mark_seen().unwrap();
    assert_eq!(restarted.read().unwrap(), Some(Receipt::Seen));
    assert!(restarted.reserve().is_err());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn accepted_without_consumption_records_uncertainty_and_closes_the_turn() {
    let (activity, mut reports) = tokio::sync::broadcast::channel(16);
    let shared = Shared::new(activity);
    let mut input = Input::new(Turn::new("hello").with_operation_id("operation"), None);
    input.dispatched = true;
    shared.active(true);
    finish(&shared, input, End::Unconfirmed);
    assert_eq!(
        shared.receipts.borrow().uncertain_operation_ids,
        ["operation"]
    );
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    assert_eq!(shared.status.borrow().status, AgentStatus::Waiting);
    assert_eq!(shared.status.borrow().successful_turn_count, 0);
    assert!(matches!(
        reports.try_recv().unwrap().activity,
        AgentActivity::TaskUpdate { .. }
    ));
}

#[tokio::test]
async fn stop_clears_pi_queue_before_aborting_with_a_prompt_reply_outstanding() {
    let directory = tempfile::tempdir().unwrap();
    let (activity, _) = tokio::sync::broadcast::channel(16);
    let shared = Shared::new(activity);
    let mut worker = fake_worker(
        &shared,
        directory.path(),
        r#"
prompt = None
idle_reads = 0
for line in sys.stdin:
    request = json.loads(line)
    command = request["type"]
    with open("commands", "a") as sink:
        print(command, file=sink)
    if command == "prompt":
        prompt = request
        pathlib.Path("waiting").touch()
        continue
    if command == "clear_queue":
        reply(request, {"steering": [], "followUp": []})
    elif command == "abort":
        print(json.dumps({"type": "agent_settled", "aborted": True}))
        reply(request, {})
        reply(prompt, {"disposition": "queued"})
    elif command == "get_state":
        idle_reads += 1
        reply(request, state(isStreaming=idle_reads == 2))
"#,
    );
    let (stop, stop_rx) = watch::channel(0);
    let (_close, closing) = watch::channel(false);
    let mut controls = Controls {
        stop: stop_rx,
        closing,
    };
    let stop_on_pending_reply = async {
        wait_for_marker(&directory.path().join("waiting")).await;
        stop.send_replace(1);
    };
    let input = Turn::new("follow up").with_operation_id("fixture-input");
    let (run_result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(
            worker.run_input(input, &mut controls),
            stop_on_pending_reply
        )
    })
    .await
    .expect("Stop was blocked by the outstanding prompt reply");
    assert_eq!(run_result, Ok(false));
    assert_eq!(
        std::fs::read_to_string(directory.path().join("commands")).unwrap(),
        "get_state\nprompt\nclear_queue\nabort\nget_state\nget_state\n"
    );
    assert_eq!(
        shared.receipts.borrow().uncertain_operation_ids,
        ["fixture-input"]
    );
    assert_eq!(shared.status.borrow().status, AgentStatus::Waiting);
    worker.rpc.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_handled_input_is_seen_while_an_accepted_queue_still_awaits_consumption() {
    let directory = tempfile::tempdir().unwrap();
    let (activity, _) = tokio::sync::broadcast::channel(16);
    let shared = Shared::new(activity);
    let mut worker = fake_worker(
        &shared,
        directory.path(),
        r#"
queued = False
for line in sys.stdin:
    request = json.loads(line)
    if request["type"] == "get_state":
        reply(request, state(isStreaming=queued, pendingMessageCount=int(queued)))
        if not queued:
            continue
        pathlib.Path("queued").touch()
        while not pathlib.Path("released").exists():
            time.sleep(0.005)
        emit("agent_start")
        emit("message_end", message={"role": "user", "content": "follow up"})
        emit("message_end", message={"role": "assistant", "stopReason": "stop"})
        emit("agent_settled", aborted=False)
        continue
    handled = request["message"] == "extension input"
    if not handled:
        queued = True
        emit("agent_settled", aborted=True)
    reply(request, {"disposition": "handled" if handled else "queued"})
"#,
    );
    let (_stop, stop) = watch::channel(0);
    let (_close, closing) = watch::channel(false);
    let mut controls = Controls { stop, closing };
    let send = async {
        let extension = Turn::new("extension input").with_operation_id("handled");
        assert_eq!(worker.run_input(extension, &mut controls).await, Ok(false));
        assert_eq!(shared.receipts.borrow().seen_operation_ids, ["handled"]);
        assert_eq!(shared.status.borrow().successful_turn_count, 0);
        let followup = Turn::new("follow up").with_operation_id("queued");
        assert_eq!(worker.run_input(followup, &mut controls).await, Ok(false));
    };
    let release = async {
        wait_for_marker(&directory.path().join("queued")).await;
        assert_eq!(shared.receipts.borrow().seen_operation_ids, ["handled"]);
        assert_eq!(shared.status.borrow().turn_open, Some(true));
        std::fs::write(directory.path().join("released"), b"").unwrap();
    };
    tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(send, release)
    })
    .await
    .expect("Pi follow-up did not settle");
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        ["handled", "queued"]
    );
    assert_eq!(shared.status.borrow().successful_turn_count, 1);
    worker.rpc.shutdown().await.unwrap();
}

#[tokio::test]
async fn changed_native_session_prevents_dispatch_without_a_requested_model() {
    let directory = tempfile::tempdir().unwrap();
    let (activity, mut reports) = tokio::sync::broadcast::channel(16);
    let shared = Shared::new(activity);
    let mut worker = fake_worker(
        &shared,
        directory.path(),
        r#"
for line in sys.stdin:
    request = json.loads(line)
    assert request["type"] == "get_state"
    reply(request, state(sessionFile=str(pathlib.Path.cwd() / "other.jsonl")))
"#,
    );
    let (_stop, stop) = watch::channel(0);
    let (_close, closing) = watch::channel(false);
    let mut controls = Controls { stop, closing };
    let turn = Turn::new("hello").with_operation_id("unsubmitted");
    assert_eq!(
        worker.run_input(turn, &mut controls).await,
        Err(Error::SessionIdentity)
    );
    assert!(reports
        .try_recv()
        .unwrap()
        .activity
        .summary()
        .contains("session"));
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 0);
    worker.rpc.shutdown().await.unwrap();
}

#[tokio::test]
async fn stop_waits_for_an_issued_model_setter_and_fences_prompt_dispatch() {
    let directory = tempfile::tempdir().unwrap();
    let (activity, _) = tokio::sync::broadcast::channel(16);
    let shared = Shared::new(activity);
    let mut worker = fake_worker(
        &shared,
        directory.path(),
        r#"
selected = "first"
for line in sys.stdin:
    request = json.loads(line)
    if request["type"] == "get_state":
        reply(request, state(model={"provider": "fixture", "id": selected, "reasoning": False}))
    else:
        assert request["type"] == "set_model"
        pathlib.Path("setting").touch()
        while not pathlib.Path("released").exists():
            time.sleep(0.005)
        selected = request["modelId"]
        reply(request, {"provider": "fixture", "id": selected})
"#,
    );
    let (stop, stop_rx) = watch::channel(0);
    let (_close, closing) = watch::channel(false);
    let mut controls = Controls {
        stop: stop_rx,
        closing,
    };
    let input = Turn::with_choice(
        "must not be dispatched",
        ModelChoice {
            provider: AgentProvider::PiRpc,
            model: Some("fixture/second".into()),
            effort: None,
        },
        1,
    )
    .with_operation_id("interrupted-choice");
    let stop_on_pending_setter = async {
        wait_for_marker(&directory.path().join("setting")).await;
        stop.send_replace(1);
        std::fs::write(directory.path().join("released"), b"").unwrap();
    };
    let (run_result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(
            worker.run_input(input, &mut controls),
            stop_on_pending_setter
        )
    })
    .await
    .expect("Pi did not finish the already issued model setter");
    assert_eq!(run_result, Ok(false));
    assert_eq!(
        shared
            .model
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .model
            .as_deref(),
        Some("fixture/second")
    );
    assert_eq!(
        shared.receipts.borrow().uncertain_operation_ids,
        ["interrupted-choice"]
    );
    assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 2);
    worker.rpc.shutdown().await.unwrap();
}

fn fake_worker<'a>(shared: &'a Shared, directory: &std::path::Path, script: &str) -> Worker<'a> {
    let prelude = r#"
import json
import pathlib
import sys
import time

def state(**overrides):
    state = {"sessionId": "fixture-session",
             "sessionFile": str(pathlib.Path.cwd() / "session.jsonl"),
             "model": {"provider": "fixture", "id": "default", "reasoning": False},
             "isStreaming": False, "isCompacting": False, "pendingMessageCount": 0}
    state.update(overrides)
    return state

def emit(record_type, **fields):
    print(json.dumps(dict(type=record_type, **fields)))

def reply(request, data):
    emit("response", id=request["id"], command=request["type"], success=True, data=data)
"#;
    let mut command = tokio::process::Command::new("/usr/bin/python3");
    command
        .env_clear()
        .current_dir(directory)
        .kill_on_drop(true)
        .args(["-u", "-c", &format!("{prelude}{script}")]);
    let rpc = PiRpc::spawn(command, None).unwrap();
    Worker {
        requests: rpc.requests(),
        rpc,
        shared,
        observations: Observations::default(),
        identity: SessionIdentity {
            id: "fixture-session".into(),
            file: directory.join("session.jsonl"),
        },
    }
}

async fn wait_for_marker(path: &std::path::Path) {
    while !path.is_file() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
