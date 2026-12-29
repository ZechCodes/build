use std::{
    net::SocketAddr,
    process::Stdio,
    sync::{Arc, Mutex},
};

use serde_json::json;
use tokio::sync::broadcast;
use wiremock::{
    matchers::{method, path},
    Mock, MockServer, ResponseTemplate,
};

use super::*;
use crate::harness::opencode::{client::Client, supervisor::Lease};

const SESSION: &str = "ses_inbox_fixture";
const EVENTS: &str = "data: {\"type\":\"server.connected\",\"data\":{}}\n\n";

async fn history(http: &MockServer, input: &str, operation: &str) {
    Mock::given(method("GET"))
        .and(path(format!("/api/session/{SESSION}/message/{input}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":{
            "id":input,"type":"user","metadata":{"buildOperation":operation}
        }})))
        .with_priority(1)
        .mount(http)
        .await;
}

async fn pending_turn(worker: &mut Worker<'_>, operation: &str) -> String {
    worker
        .begin(
            Turn::new("identical reviewer text").with_operation_id(operation),
            0,
        )
        .await;
    worker.input.as_ref().unwrap().id.clone()
}

fn delivered(input: &str) -> Event {
    Event {
        kind: "session.inbox.delivered".into(),
        data: json!({"sessionID":SESSION,"inboxID":input}),
    }
}

async fn mock_inbox(http: &MockServer, id: &str) {
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/prompt")))
        .and(wiremock::matchers::body_partial_json(json!({"id":id})))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":{
            "id":id,"sessionID":SESSION
        }})))
        .expect(1)
        .mount(http)
        .await;
}

async fn fake_worker<'a>(http: &MockServer, shared: &'a Shared, use_events: bool) -> Worker<'a> {
    let SocketAddr::V4(address) = *http.address() else {
        panic!("IPv4 fixture")
    };
    let client = Arc::new(Client::new(address, "/fixture".into(), "synthetic-fixture").unwrap());
    let child = std::process::Command::new("/bin/cat")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let events = if use_events {
        Some(Events::subscribe(&client).await.unwrap())
    } else {
        None
    };
    let server = OpenCode {
        client,
        version: "2.6.7".into(),
        child: Lease::for_test(child),
        owned: Arc::default(),
        mcp: None,
        permissions: Default::default(),
    };
    server.owned.write().unwrap().insert(SESSION.into());
    Worker {
        server,
        id: SESSION.into(),
        shared,
        input: None,
        events,
        permissions: None,
        reconnects: 0,
        read_failures: 0,
        model_confirmed: true,
        children: ChildSessions::default(),
        child_read_error: None,
    }
}

fn fixture_model() -> Model {
    Model {
        provider: "fixture".into(),
        id: "model".into(),
        variant: None,
    }
}

#[tokio::test]
async fn inbox_receipt_survives_lost_events_and_identical_followups() {
    let http = MockServer::start().await;
    for suffix in ["permission", "form"] {
        Mock::given(method("GET"))
            .and(path(format!("/api/session/{SESSION}/{suffix}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
            .mount(&http)
            .await;
    }
    Mock::given(method("GET"))
        .and(path("/api/session/active"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":{}})))
        .mount(&http)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/session"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
        .mount(&http)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/event"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(EVENTS, "text/event-stream"))
        .expect(2)
        .mount(&http)
        .await;
    let rows = Arc::new(Mutex::new(Vec::new()));
    let reported_rows = Arc::clone(&rows);
    installed_history(&http, move || reported_rows.lock().unwrap().clone()).await;
    let queued = Arc::new(Mutex::new(Vec::<Value>::new()));
    let reported_queue = Arc::clone(&queued);
    Mock::given(method("GET"))
        .and(path(format!("/api/session/{SESSION}/inbox")))
        .respond_with(move |_: &wiremock::Request| {
            let entries = reported_queue.lock().unwrap();
            ResponseTemplate::new(200).set_body_json(json!({"data":&*entries}))
        })
        .mount(&http)
        .await;

    let shared = Shared::new(Some(fixture_model()), broadcast::channel(8).0);
    let mut worker = fake_worker(&http, &shared, true).await;

    let first = prompt_id(SESSION, "operation-first");
    mock_inbox(&http, &first).await;
    assert_eq!(pending_turn(&mut worker, "operation-first").await, first);
    worker.on_event(Ok(delivered(&first))).await.unwrap();
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());

    *queued.lock().unwrap() = vec![json!({"id":first,"sessionID":SESSION})];
    Mock::given(method("PATCH"))
        .respond_with(ResponseTemplate::new(204))
        .expect(0)
        .mount(&http)
        .await;
    assert!(worker
        .server
        .client
        .input_in_inbox(SESSION, &first)
        .await
        .unwrap());
    let disconnected = worker.events.as_mut().unwrap().next().await;
    assert!(disconnected.is_err());
    worker.on_event(disconnected).await.unwrap();
    worker.reconcile().await.unwrap();
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    // The durable history advances with no event to trigger the read.
    queued.lock().unwrap().clear();
    history(&http, &first, "operation-first").await;
    worker.reconcile().await.unwrap();
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        ["operation-first"]
    );
    worker.on_event(Ok(delivered(&first))).await.unwrap();
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        ["operation-first"]
    );

    *rows.lock().unwrap() = vec![idle_row(), user_row(&first, "operation-first")];
    worker.reconcile_input().await.unwrap();
    assert!(worker.input.is_none());
    let second = prompt_id(SESSION, "operation-second");
    mock_inbox(&http, &second).await;
    assert_ne!(first, second);
    assert_eq!(pending_turn(&mut worker, "operation-second").await, second);
    worker.on_event(Ok(delivered(&first))).await.unwrap();
    worker.reconcile().await.unwrap();
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        ["operation-first"]
    );

    history(&http, &second, "operation-second").await;
    worker.reconcile().await.unwrap();
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        ["operation-first", "operation-second"]
    );

    *rows.lock().unwrap() = vec![idle_row(), user_row(&second, "operation-second")];
    worker.reconcile_input().await.unwrap();
    assert!(worker.input.is_none());
    let third = prompt_id(SESSION, "operation-third");
    mock_inbox(&http, &third).await;
    assert_eq!(pending_turn(&mut worker, "operation-third").await, third);
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/interrupt")))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&http)
        .await;
    Mock::given(method("DELETE"))
        .and(path(format!("/api/session/{SESSION}/inbox/{third}")))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&http)
        .await;
    worker
        .stop_input(Some(Error::InputUnconfirmed))
        .await
        .unwrap();
    assert!(worker.input.is_none());
    assert_eq!(
        shared.receipts.borrow().uncertain_operation_ids,
        ["operation-third"]
    );
    worker.server.shutdown().await.unwrap();
    http.verify().await;
}

#[tokio::test]
async fn failed_current_compaction_preserves_context_despite_prior_success() {
    let http = MockServer::start().await;
    let (events, mut activity) = broadcast::channel(8);
    let shared = Shared::new(Some(fixture_model()), events);
    let context = crate::harness::TurnContext {
        context_tokens: 90_000,
        cache_read_tokens: 45_000,
    };
    crate::harness::publish_context(&shared.status, context);
    let mut worker = fake_worker(&http, &shared, false).await;
    let mut input = Input::new(
        SESSION,
        Turn::new("/compact").with_operation_id("op-current-compact"),
    );
    input.submitted = true;
    input.accepted = true;
    let current = json!({"id":input.id,"type":"compaction","status":"failed",
        "error":{"type":"APIError","status":503,"message":"private diagnostics"}});
    for (suffix, data) in [
        ("active".to_owned(), json!({})),
        (
            SESSION.to_owned(),
            json!({"id":SESSION,"location":{"directory":"/fixture"}}),
        ),
        (format!("{SESSION}/message/{}", input.id), current.clone()),
        (
            format!("{SESSION}/message"),
            json!([
                {"id":"msg_idle","type":"idle","outcome":"succeeded"},
                {"id":"msg_partial","type":"assistant","tokens":{"input":1}},
                current,
                {"id":"msg_old_idle","type":"idle","outcome":"succeeded"},
                {"id":"msg_old_compact","type":"compaction","status":"completed"}
            ]),
        ),
    ] {
        Mock::given(method("GET"))
            .and(path(format!("/api/session/{suffix}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":data})))
            .mount(&http)
            .await;
    }
    let input_id = input.id.clone();
    input.mark_seen(&shared);
    worker.input = Some(input);
    worker
        .on_event(Ok(Event {
            kind: "session.compaction.started".into(),
            data: json!({"sessionID":SESSION,"reason":"manual","inputID":input_id}),
        }))
        .await
        .unwrap();
    assert_eq!(
        activity.try_recv().unwrap().activity,
        AgentActivity::Compaction { completed: false }
    );
    worker
        .on_event(Ok(Event {
            kind: "session.compaction.ended".into(),
            data: json!({"sessionID":SESSION}),
        }))
        .await
        .unwrap();
    worker.reconcile_input().await.unwrap();
    let status = shared.status.borrow().clone();
    assert_eq!(status.context, Some(context));
    assert_eq!(status.context_reset_count, 0);
    assert_eq!(status.successful_turn_count, 0);
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    let failure = activity.try_recv().unwrap().activity;
    assert!(
        matches!(failure, AgentActivity::TurnFailed { ref summary, ref operation_id, .. }
        if summary.contains("compaction failed") && operation_id.as_deref() == Some("op-current-compact"))
    );
    assert!(activity.try_recv().is_err());
    worker.server.shutdown().await.unwrap();
}

#[tokio::test]
async fn default_readback_refuses_an_explicit_high_before_prompting() {
    use crate::models::{AgentProvider, ModelChoice};

    let http = MockServer::start().await;
    let (events, mut activity) = broadcast::channel(8);
    let shared = Shared::new(Some(fixture_model()), events);
    let mut worker = fake_worker(&http, &shared, false).await;
    for (route, data) in [
        ("/api/session/active".to_owned(), json!({})),
        (
            format!("/api/session/{SESSION}"),
            json!({
                "id":SESSION,"location":{"directory":"/fixture"},
                "model":{"providerID":"fixture","id":"model","variant":"default"}
            }),
        ),
        (
            "/api/plugin".into(),
            json!([{"id":"opencode.config.mcp","state":{"status":"active"}}]),
        ),
        (
            "/api/provider".into(),
            json!([{"id":"fixture","name":"Fixture"}]),
        ),
        ("/api/integration".into(), json!([])),
        (
            "/api/model".into(),
            json!([{
                "id":"model","name":"Fixture","providerID":"fixture",
                "enabled":true,"limit":{},"variants":[{"id":"high"}]
            }]),
        ),
    ] {
        Mock::given(method("GET"))
            .and(path(route))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":data})))
            .mount(&http)
            .await;
    }
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/model")))
        .and(wiremock::matchers::body_partial_json(
            json!({"model":{"variant":"high"}}),
        ))
        .respond_with(ResponseTemplate::new(204))
        .expect(1)
        .mount(&http)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/prompt")))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&http)
        .await;
    let choice = ModelChoice {
        provider: AgentProvider::OpenCode,
        model: Some("fixture/model".into()),
        effort: Some("high".into()),
    };
    worker
        .begin(
            Turn::with_choice("must not send", choice, 1).with_operation_id("op-high"),
            0,
        )
        .await;
    assert!(worker.input.is_none());
    assert!(!worker.model_confirmed);
    assert_eq!(*shared.model.lock().unwrap(), Some(fixture_model()));
    assert!(
        matches!(activity.try_recv().unwrap().activity, AgentActivity::TurnFailed { ref summary, .. }
        if summary.contains("could not confirm"))
    );
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    assert!(shared.receipts.borrow().uncertain_operation_ids.is_empty());
    worker.server.shutdown().await.unwrap();
    http.verify().await;
}

async fn installed_history(
    http: &MockServer,
    history: impl Fn() -> Vec<Value> + Send + Sync + 'static,
) {
    let route = format!("/api/session/{SESSION}/message");
    Mock::given(method("GET"))
        .and(path(route))
        .respond_with(move |_: &wiremock::Request| {
            ResponseTemplate::new(200).set_body_json(json!({"data":history()}))
        })
        .mount(http)
        .await;
    Mock::given(method("GET"))
        .and(path(format!("/api/session/{SESSION}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":{
            "id":SESSION,"location":{"directory":"/fixture"}
        }})))
        .mount(http)
        .await;
}

fn user_row(input: &str, operation: &str) -> Value {
    json!({"id":input,"type":"user","metadata":{"buildOperation":operation}})
}

fn idle_row() -> Value {
    json!({"id":"msg_idle","type":"idle","outcome":"succeeded"})
}

async fn mount_pending_endpoints(http: &MockServer) {
    for suffix in ["inbox", "permission", "form"] {
        Mock::given(method("GET"))
            .and(path(format!("/api/session/{SESSION}/{suffix}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
            .mount(http)
            .await;
    }
}

#[tokio::test]
async fn steering_delivers_only_the_replacement_queued_after_stop() {
    use crate::harness::{opencode::session::OpenCodeSession, AgentSession};
    use std::sync::atomic::{AtomicBool, Ordering};

    let http = MockServer::start().await;
    mount_pending_endpoints(&http).await;
    Mock::given(method("GET"))
        .and(path("/api/event"))
        .respond_with(ResponseTemplate::new(200).set_body_raw(EVENTS, "text/event-stream"))
        .mount(&http)
        .await;
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/interrupt")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"interrupted":true})))
        .expect(1)
        .mount(&http)
        .await;
    let read_started = Arc::new(tokio::sync::Notify::new());
    let first_read = AtomicBool::new(true);
    let signal = read_started.clone();
    Mock::given(method("GET"))
        .and(path("/api/session/active"))
        .respond_with(move |_: &wiremock::Request| {
            if first_read.swap(false, Ordering::SeqCst) {
                signal.notify_one();
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(120))
                    .set_body_json(json!({"data":{(SESSION): "busy"}}))
            } else {
                ResponseTemplate::new(200).set_body_json(json!({"data":{}}))
            }
        })
        .mount(&http)
        .await;

    let replacement = prompt_id(SESSION, "op-steering-replacement");
    let user = user_row(&replacement, "op-steering-replacement");
    let posted = Arc::new(AtomicBool::new(false));
    let provider = posted.clone();
    Mock::given(method("POST"))
        .and(path(format!("/api/session/{SESSION}/prompt")))
        .and(wiremock::matchers::body_partial_json(
            json!({"id":replacement}),
        ))
        .respond_with({
            let id = replacement.clone();
            move |_: &wiremock::Request| {
                provider.store(true, Ordering::SeqCst);
                ResponseTemplate::new(200)
                    .set_body_json(json!({"data":{"id":id,"sessionID":SESSION}}))
            }
        })
        .expect(1)
        .mount(&http)
        .await;
    Mock::given(method("GET"))
        .and(path(format!(
            "/api/session/{SESSION}/message/{replacement}"
        )))
        .respond_with({
            let row = user.clone();
            move |_: &wiremock::Request| {
                if posted.load(Ordering::SeqCst) {
                    ResponseTemplate::new(200).set_body_json(json!({"data":row}))
                } else {
                    ResponseTemplate::new(404)
                }
            }
        })
        .mount(&http)
        .await;
    installed_history(&http, move || vec![idle_row(), user.clone()]).await;

    let shared = Arc::new(Shared::new(Some(fixture_model()), broadcast::channel(8).0));
    let mut worker = fake_worker(&http, &shared, true).await;
    let mut active = Input::new(
        SESSION,
        Turn::new("old input").with_operation_id("op-active"),
    );
    active.mark_seen(&shared);
    worker.input = Some(active);
    let (session, mut inbox, mut stop, mut closing) =
        OpenCodeSession::fixture(SESSION.into(), Arc::clone(&shared));
    session
        .send_turn(&Turn::new("old queue").with_operation_id("op-stale-queue"))
        .unwrap();
    let control = async {
        let mut receipts = session.turn_receipts().unwrap();
        tokio::time::timeout(Duration::from_secs(5), read_started.notified())
            .await
            .unwrap();
        session.interrupt().unwrap();
        session
            .send_turn(&Turn::new("replacement").with_operation_id("op-steering-replacement"))
            .unwrap();
        let delivered = tokio::time::timeout(
            Duration::from_secs(5),
            receipts.wait_for(|snapshot| {
                snapshot
                    .seen_operation_ids
                    .iter()
                    .any(|id| id == "op-steering-replacement")
            }),
        )
        .await
        .is_ok();
        session.end();
        delivered
    };
    let (result, delivered) =
        tokio::join!(worker.drive(&mut inbox, &mut stop, &mut closing), control);
    worker.server.shutdown().await.unwrap();
    result.unwrap();
    assert!(
        delivered,
        "the replacement must survive the pending Stop and become seen"
    );
    assert_eq!(
        shared.receipts.borrow().uncertain_operation_ids,
        ["op-stale-queue"]
    );
    http.verify().await;
}

#[tokio::test]
async fn seen_input_gets_fresh_grace_after_execution_resumes() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let http = MockServer::start().await;
    mount_pending_endpoints(&http).await;
    let operation = "op-missing-idle";
    let first = prompt_id(SESSION, operation);
    let next = prompt_id(SESSION, "op-delayed-idle");
    let active = Arc::new(AtomicBool::new(false));
    let reported_active = Arc::clone(&active);
    Mock::given(method("GET"))
        .and(path("/api/session/active"))
        .respond_with(move |_: &wiremock::Request| {
            let data = if reported_active.load(Ordering::SeqCst) {
                json!({(SESSION):"busy"})
            } else {
                json!({})
            };
            ResponseTemplate::new(200).set_body_json(json!({"data":data}))
        })
        .mount(&http)
        .await;
    mock_inbox(&http, &first).await;
    mock_inbox(&http, &next).await;
    let delayed = Arc::new(AtomicBool::new(false));
    let history_mode = Arc::clone(&delayed);
    let second_posted = Arc::new(AtomicBool::new(false));
    let second_in_history = Arc::clone(&second_posted);
    let first_row = user_row(&first, operation);
    let next_row = user_row(&next, "op-delayed-idle");
    installed_history(&http, move || {
        if history_mode.load(Ordering::SeqCst) {
            vec![idle_row(), next_row.clone(), first_row.clone()]
        } else if second_in_history.load(Ordering::SeqCst) {
            vec![next_row.clone(), first_row.clone()]
        } else {
            vec![first_row.clone()]
        }
    })
    .await;
    let (events, mut activity) = broadcast::channel(8);
    let shared = Shared::new(Some(fixture_model()), events);
    let mut worker = fake_worker(&http, &shared, false).await;

    pending_turn(&mut worker, operation).await;
    history(&http, &first, operation).await;
    let start = Instant::now();
    worker.reconcile_input_at(|| start).await.unwrap();
    assert!(worker.input.is_some());
    active.store(true, Ordering::SeqCst);
    worker
        .reconcile_input_at(|| start + Duration::from_secs(100))
        .await
        .unwrap();
    assert!(
        worker.input.is_some(),
        "time spent executing cannot expire the idle grace"
    );
    active.store(false, Ordering::SeqCst);
    let again = start + Duration::from_secs(200);
    worker.reconcile_input_at(|| again).await.unwrap();
    worker
        .reconcile_input_at(|| again + Duration::from_secs(1))
        .await
        .unwrap();
    assert!(
        worker.input.is_some(),
        "inactivity starts a fresh grace period"
    );
    worker
        .reconcile_input_at(|| again + Duration::from_secs(60))
        .await
        .unwrap();
    assert!(
        worker.input.is_none(),
        "missing history must release the next prompt"
    );
    assert_eq!(shared.receipts.borrow().seen_operation_ids, [operation]);
    assert!(shared.receipts.borrow().uncertain_operation_ids.is_empty());
    assert!(activity
        .try_recv()
        .unwrap()
        .activity
        .summary()
        .contains("outcome"));

    pending_turn(&mut worker, "op-delayed-idle").await;
    history(&http, &next, "op-delayed-idle").await;
    second_posted.store(true, Ordering::SeqCst);
    let second = Instant::now();
    worker.reconcile_input_at(|| second).await.unwrap();
    assert!(
        worker.input.is_some(),
        "history has not written the idle marker yet"
    );
    delayed.store(true, Ordering::SeqCst);
    worker
        .reconcile_input_at(|| second + Duration::from_secs(1))
        .await
        .unwrap();
    assert!(
        worker.input.is_none(),
        "a late idle marker settles normally"
    );
    assert_eq!(
        shared.receipts.borrow().seen_operation_ids,
        [operation, "op-delayed-idle"]
    );
    assert_eq!(shared.status.borrow().successful_turn_count, 1);
    worker.server.shutdown().await.unwrap();
    http.verify().await;
}

#[tokio::test]
async fn restart_recovers_completed_compaction_once_without_replaying_tools() {
    let http = MockServer::start().await;
    let operation = "op-recovered-compact";
    let compact_id = prompt_id(SESSION, operation);
    let compact = json!({"id":compact_id,"type":"compaction","status":"completed"});
    for (suffix, data) in [
        ("active".to_owned(), json!({})),
        (format!("{SESSION}/message/{compact_id}"), compact.clone()),
    ] {
        Mock::given(method("GET"))
            .and(path(format!("/api/session/{suffix}")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":data})))
            .mount(&http)
            .await;
    }
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&http)
        .await;
    installed_history(&http, move || {
        vec![
            json!({"id":"msg_later_tool","type":"assistant","content":[{
                "type":"tool","id":"avoid-replay","name":"write","state":{"status":"completed"}
            }]}),
            compact.clone(),
        ]
    })
    .await;
    let (events, mut activity) = broadcast::channel(8);
    let shared = Shared::new(Some(fixture_model()), events);
    crate::harness::publish_context(
        &shared.status,
        crate::harness::TurnContext {
            context_tokens: 88_000,
            cache_read_tokens: 44_000,
        },
    );
    let mut worker = fake_worker(&http, &shared, false).await;
    let turn = Turn::new("/compact").with_operation_id(operation);
    for _ in 0..2 {
        worker.begin(turn.clone(), 0).await;
        worker.reconcile_input().await.unwrap();
    }
    assert!(worker.input.is_none());
    assert_eq!(shared.status.borrow().context, None);
    assert_eq!(shared.status.borrow().context_reset_count, 1);
    assert_eq!(shared.status.borrow().successful_turn_count, 1);
    assert_eq!(shared.status.borrow().ended_turn_count, 1);
    assert_eq!(shared.receipts.borrow().seen_operation_ids, [operation]);
    let reports: Vec<_> = std::iter::from_fn(|| activity.try_recv().ok())
        .map(|row| row.activity)
        .collect();
    assert_eq!(
        reports,
        [
            AgentActivity::Compaction { completed: false },
            AgentActivity::Compaction { completed: true }
        ]
    );
    worker.server.shutdown().await.unwrap();
    http.verify().await;
}
