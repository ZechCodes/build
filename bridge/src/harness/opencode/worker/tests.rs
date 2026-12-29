use std::{net::SocketAddr, process::Stdio, sync::Arc};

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
        .begin(Turn::new("identical reviewer text").with_operation_id(operation))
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
    for suffix in ["inbox", "permission", "form", "message"] {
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

    let shared = Shared::new(fixture_model(), broadcast::channel(8).0);
    let mut worker = fake_worker(&http, &shared, true).await;

    let first = prompt_id(SESSION, "operation-first");
    mock_inbox(&http, &first).await;
    assert_eq!(pending_turn(&mut worker, "operation-first").await, first);
    worker.on_event(Ok(delivered(&first))).await.unwrap();
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());

    let held_inbox = Mock::given(method("GET"))
        .and(path(format!("/api/session/{SESSION}/inbox")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[{
            "id":first,"sessionID":SESSION
        }]})))
        .with_priority(1)
        .mount_as_scoped(&http)
        .await;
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
    drop(held_inbox);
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

    worker.input.take();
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

    worker.input.take();
    let third = prompt_id(SESSION, "operation-third");
    mock_inbox(&http, &third).await;
    assert_eq!(pending_turn(&mut worker, "operation-third").await, third);
    let unresolved = worker.input.take().unwrap();
    unresolved.fail(&shared, "fixture shutdown before consumption");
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
    let shared = Shared::new(fixture_model(), events);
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
    let shared = Shared::new(fixture_model(), events);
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
        .begin(Turn::with_choice("must not send", choice, 1).with_operation_id("op-high"))
        .await;
    assert!(worker.input.is_none());
    assert!(!worker.model_confirmed);
    assert_eq!(*shared.model.lock().unwrap(), fixture_model());
    assert!(
        matches!(activity.try_recv().unwrap().activity, AgentActivity::TurnFailed { ref summary, .. }
        if summary.contains("could not confirm"))
    );
    assert!(shared.receipts.borrow().seen_operation_ids.is_empty());
    assert!(shared.receipts.borrow().uncertain_operation_ids.is_empty());
    worker.server.shutdown().await.unwrap();
    http.verify().await;
}
