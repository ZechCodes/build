use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::app::tests::session_control::{HttpClient, PROMPT};
use crate::http::hosted::webhook_device::{OneTimeSecret, RotationMode};
use crate::store::webhook_hooks::WebhookCredentialMeta;
use crate::store::webhook_inbox::WebhookTarget;
use crate::webhook_controls::{
    CallList, CreatedHook, HookDeletion, HookList, HookRequest, WebhookChange, WebhookChangeFeed,
    WebhookChanges,
};

/// The device the HTTPS client of the other app tests is verified for.
const DEVICE: &str = "device";

#[derive(Default)]
struct FakeSettings {
    feed: WebhookChangeFeed,
    asked: Mutex<Vec<Value>>,
    refuse: Option<ControlError>,
    replayed: bool,
    superseded: bool,
}

impl FakeSettings {
    fn refusing(error: ControlError) -> Self {
        Self {
            refuse: Some(error),
            ..Self::default()
        }
    }

    fn note(&self, asked: Value) -> Result<(), ControlError> {
        self.asked.lock().unwrap().push(asked);
        self.refuse.map_or(Ok(()), Err)
    }
}

impl WebhookSettings for FakeSettings {
    fn device_id(&self) -> &str {
        DEVICE
    }

    fn changes(&self) -> WebhookChanges {
        self.feed.subscribe()
    }

    fn list(
        &self,
        project_id: Option<&str>,
        cursor: Option<&str>,
        limit: u32,
        _agent_names: &HashMap<String, String>,
    ) -> Result<HookList, ControlError> {
        self.note(json!({"list": [project_id, cursor, limit]}))?;
        Ok(HookList {
            hooks: Vec::new(),
            next_cursor: Some("next-hooks".into()),
        })
    }

    fn calls(
        &self,
        hook_id: &str,
        cursor: Option<&str>,
        limit: u32,
    ) -> Result<CallList, ControlError> {
        self.note(json!({"calls": [hook_id, cursor, limit]}))?;
        Ok(CallList {
            calls: Vec::new(),
            next_cursor: None,
        })
    }

    fn delete(
        &self,
        hook_id: &str,
        expected_pending: u64,
        operation_id: &str,
    ) -> Result<HookDeletion, ControlError> {
        self.note(json!({"delete": [hook_id, expected_pending, operation_id]}))?;
        Ok(HookDeletion {
            hook_id: hook_id.into(),
            cancelled_pending: expected_pending,
            revoked_at_ms: 1_800_000_610_000,
            revision: 8,
        })
    }

    fn rotate(
        &self,
        hook_id: &str,
        _mode: RotationMode,
        operation_id: &str,
    ) -> Result<IssuedCredential, ControlError> {
        self.note(json!({"rotate": [hook_id, operation_id]}))?;
        Ok(IssuedCredential {
            hook_id: hook_id.into(),
            credential: WebhookCredentialMeta {
                key_version: 3,
                rotated_at_ms: 1_800_000_620_000,
                previous_valid_until_ms: Some(1_800_001_520_000),
            },
            secret: Some(
                serde_json::from_value::<OneTimeSecret>(json!("synthetic-one-time")).unwrap(),
            ),
            replayed: self.replayed,
            superseded: self.superseded,
            revision: 9,
        })
    }

    fn register(&self, _: HookRequest, _: u64) -> Result<CreatedHook, ControlError> {
        unreachable!("settings never registers a hook")
    }

    fn delete_own(
        &self,
        _: &WebhookTarget,
        _: &str,
        _: &str,
    ) -> Result<HookDeletion, ControlError> {
        unreachable!("settings deletes through delete")
    }

    fn target_removed(&self, _: &WebhookTarget) -> Result<Vec<String>, ControlError> {
        unreachable!("settings never removes a target")
    }

    fn entity_removed(&self, _: &str) -> Result<Vec<String>, ControlError> {
        unreachable!("settings never removes a target")
    }

    fn reconcile(&self, _: &std::collections::HashSet<WebhookTarget>) {}
}

fn app(settings: Arc<FakeSettings>) -> (tempfile::TempDir, AppState) {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(dir.path().join("wt"), "main", false, "/tmp/wh.sock")
        .with_webhook_settings(settings);
    app.set_webhooks_for_test(true);
    (dir, app)
}

fn paired() -> CallContext {
    CallContext::detached("s").with_verified_relay_device(Some(Arc::from(DEVICE)))
}

fn drain(answer: impl crate::api::v1::V1Reply) -> Result<Value, ApiError> {
    match answer.into_reply().map(VerbReply::into_work) {
        Ok(Ok(DeferredWork::External(work))) => work().map_err(ApiError::classify),
        _ => panic!("the verb returned no hosted work"),
    }
}

fn rotate_params() -> RotateParams {
    serde_json::from_value(json!({
        "hook_id": "hook-1", "mode": "overlap", "operation_id": "op-1"
    }))
    .unwrap()
}

#[test]
fn a_list_echoes_its_scope_and_pages_fifty_by_default() {
    let settings = Arc::new(FakeSettings::default());
    let (_dir, mut app) = app(settings.clone());
    let params = serde_json::from_value(json!({"project_id": "project-1"})).unwrap();
    let page = drain(app.webhooks_list(&paired(), params).unwrap()).unwrap();
    assert_eq!(page["scope"], json!({"project_id": "project-1"}));
    assert_eq!(page["next_cursor"], "next-hooks");
    assert!(page["server_now_ms"].as_u64().unwrap() > 1_700_000_000_000);
    assert_eq!(
        *settings.asked.lock().unwrap(),
        [json!({"list": ["project-1", null, 50]})]
    );
}

/// Sent as a client sends them: the ordinary route knows the caller.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_reads_reach_their_settings_from_a_client() {
    let settings = Arc::new(FakeSettings::default());
    let (_dir, app) = app(settings.clone());
    let handler = AppState::handler(app.shared());
    let service = crate::execution::ExecutionService::with_capacity(handler, 1, 1);
    let client = HttpClient::open(&service);
    let params = json!({"project_id": "project-1"});
    let listed = client.answer("webhooks.list", params, PROMPT).await;
    assert_eq!(listed["result"]["next_cursor"], "next-hooks", "{listed}");
    let params = json!({"hook_id": "hook-1"});
    let calls = client.answer("webhooks.calls", params, PROMPT).await;
    assert_eq!(calls["result"]["hook_id"], "hook-1", "{calls}");
    assert_eq!(
        *settings.asked.lock().unwrap(),
        [
            json!({"list": ["project-1", null, 50]}),
            json!({"calls": ["hook-1", null, 50]}),
        ]
    );
}

#[test]
fn a_page_limit_outside_one_to_a_hundred_is_refused_before_any_work() {
    let (_dir, mut app) = app(Arc::new(FakeSettings::default()));
    let params = serde_json::from_value(json!({"hook_id": "hook-1", "limit": 0})).unwrap();
    let refused = app
        .webhooks_calls(&paired(), params)
        .err()
        .expect("refused");
    assert_eq!(refused.code(), "invalid_params");
}

#[test]
fn only_the_paired_device_user_may_manage_hooks() {
    let settings = Arc::new(FakeSettings::default());
    let (_dir, mut app) = app(settings.clone());
    let strangers = [
        CallContext::detached("s"),
        CallContext::detached("s").with_verified_relay_device(Some(Arc::from("dev-2"))),
    ];
    for stranger in strangers {
        let refused = app
            .webhooks_rotate(&stranger, rotate_params())
            .err()
            .expect("refused");
        assert_eq!(refused.code(), "unavailable");
    }
    assert!(settings.asked.lock().unwrap().is_empty());
}

#[test]
fn the_verbs_refuse_as_unsupported_while_webhooks_are_off() {
    let (_dir, mut app) = app(Arc::new(FakeSettings::default()));
    app.set_webhooks_for_test(false);
    let refused = app
        .webhooks_rotate(&paired(), rotate_params())
        .err()
        .expect("refused");
    assert_eq!(refused.code(), "unsupported_feature");
}

#[test]
fn a_bridge_without_webhook_settings_is_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(dir.path().join("wt"), "main", false, "/tmp/wh.sock");
    app.set_webhooks_for_test(true);
    let refused = app
        .webhooks_rotate(&paired(), rotate_params())
        .err()
        .expect("refused");
    assert_eq!(refused.code(), "unavailable");
}

#[test]
fn a_first_rotation_shows_the_credential_once() {
    let (_dir, mut app) = app(Arc::new(FakeSettings::default()));
    let shown = drain(app.webhooks_rotate(&paired(), rotate_params()).unwrap()).unwrap();
    assert_eq!(shown["credential_state"], "shown");
    assert_eq!(shown["credential"], "synthetic-one-time");
    assert_eq!(shown["header_name"], "X-Build-Webhook-Token");
    assert_eq!(shown["key_version"], 3);
    assert_eq!(shown["revision"], 9);
}

#[test]
fn a_retried_or_superseded_rotation_never_carries_the_credential() {
    let cases = [
        (true, false, "already_shown"),
        (false, true, "superseded"),
        (true, true, "superseded"),
    ];
    for (replayed, superseded, state) in cases {
        let settings = FakeSettings {
            replayed,
            superseded,
            ..FakeSettings::default()
        };
        let (_dir, mut app) = app(Arc::new(settings));
        let reply = drain(app.webhooks_rotate(&paired(), rotate_params()).unwrap()).unwrap();
        assert_eq!(reply["credential_state"], state);
        assert_eq!(reply["credential"], Value::Null, "{state}");
    }
}

#[test]
fn a_deletion_reports_the_revocation() {
    let (_dir, mut app) = app(Arc::new(FakeSettings::default()));
    let params = serde_json::from_value(json!({
        "hook_id": "hook-1", "expected_pending": 2, "operation_id": "op-1"
    }))
    .unwrap();
    assert_eq!(
        drain(app.webhooks_delete(&paired(), params).unwrap()).unwrap(),
        json!({
            "hook_id": "hook-1", "state": "revoked", "cancelled_pending": 2,
            "revoked_at_ms": 1_800_000_610_000u64, "revision": 8
        })
    );
}

#[test]
fn a_hosted_refusal_reaches_the_client_as_its_code() {
    let cases = [
        (ControlError::PendingChanged(3), "conflict"),
        (ControlError::NotFound, "not_found"),
        (ControlError::Unavailable, "unavailable"),
    ];
    for (error, code) in cases {
        let (_dir, mut app) = app(Arc::new(FakeSettings::refusing(error)));
        let params = serde_json::from_value(json!({
            "hook_id": "hook-1", "expected_pending": 2, "operation_id": "op-1"
        }))
        .unwrap();
        let refused = drain(app.webhooks_delete(&paired(), params).unwrap()).unwrap_err();
        assert_eq!(refused.code(), code, "{error:?}");
    }
}

fn events_sender() -> (CallContext, tokio::sync::mpsc::UnboundedReceiver<Value>) {
    let (heard, events) = tokio::sync::mpsc::unbounded_channel();
    let sender = CallContext::legacy(
        "events-client",
        crate::execution::session::Opening::new(),
        Arc::new(move |event| heard.send(event).is_ok()),
    );
    (sender, events)
}

#[tokio::test]
async fn a_greeted_session_hears_each_change_with_its_bridge_epoch() {
    let settings = Arc::new(FakeSettings::default());
    let (_dir, app) = app(settings.clone());
    let (sender, mut events) = events_sender();
    app.subscribe_session_pushes(&sender);

    settings.feed.publish("proj-1", vec!["hk_1".into()], 8);
    let heard = tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
        .await
        .expect("the change must be pushed")
        .unwrap();
    let change = WebhookChange {
        project_id: Some("proj-1".into()),
        hook_ids: vec!["hk_1".into()],
        revision: 8,
        truncated: false,
    };
    assert_eq!(heard, change.payload(sender.bridge_epoch()));
    app.session_pushes.unsubscribe(sender.session_id());
    assert!(app.session_pushes.webhooks.lock().unwrap().is_empty());
}

#[tokio::test]
async fn no_session_subscribes_while_webhooks_are_withheld() {
    let (_dir, mut app) = app(Arc::new(FakeSettings::default()));
    app.set_webhooks_for_test(false);
    let (sender, _events) = events_sender();
    assert!(app.push_sources().webhooks.is_none());
    app.subscribe_session_pushes(&sender);
    assert!(app.session_pushes.webhooks.lock().unwrap().is_empty());

    let dir = tempfile::tempdir().unwrap();
    let mut unconfigured =
        AppState::new_unrooted(dir.path().join("wt"), "main", false, "/tmp/wh.sock");
    unconfigured.set_webhooks_for_test(true);
    assert!(unconfigured.push_sources().webhooks.is_none());
    unconfigured.subscribe_session_pushes(&sender);
    assert!(unconfigured
        .session_pushes
        .webhooks
        .lock()
        .unwrap()
        .is_empty());
}

#[test]
fn webhooks_changed_is_announced_only_beside_webhooks_v1() {
    use crate::changes::{event_is_advertised, ANNOUNCED_EVENTS, WEBHOOKS_CHANGED_EVENT};
    assert!(ANNOUNCED_EVENTS.contains(&WEBHOOKS_CHANGED_EVENT));
    assert!(!event_is_advertised(WEBHOOKS_CHANGED_EVENT, &[]));
    assert!(event_is_advertised(
        WEBHOOKS_CHANGED_EVENT,
        &[crate::api::v1::webhooks::WEBHOOKS_CAPABILITY]
    ));
}
