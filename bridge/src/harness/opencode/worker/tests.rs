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

#[tokio::test]
async fn inbox_receipt_survives_lost_events_and_identical_followups() {
    let http = MockServer::start().await;
    let SocketAddr::V4(address) = *http.address() else {
        panic!("IPv4 fixture")
    };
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

    let client = Arc::new(Client::new(address, "/fixture".into(), "synthetic-fixture").unwrap());
    let child = std::process::Command::new("/bin/cat")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let lease = Lease::for_test(child);
    let model = Model {
        provider: "fixture".into(),
        id: "model".into(),
        variant: None,
    };
    let events = Events::subscribe(&client).await.unwrap();
    let shared = Shared::new(model, broadcast::channel(8).0);
    let server = OpenCode {
        client,
        version: "2.6.7".into(),
        child: lease,
        owned: Arc::default(),
        mcp: None,
        permissions: Default::default(),
    };
    server.owned.write().unwrap().insert(SESSION.into());
    let mut worker = Worker {
        server,
        id: SESSION.into(),
        shared: &shared,
        input: None,
        events: Some(events),
        permissions: None,
        reconnects: 0,
        read_failures: 0,
    };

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
