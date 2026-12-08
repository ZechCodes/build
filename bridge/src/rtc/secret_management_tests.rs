use super::*;
use crate::app::AppState;
use crate::carrier::testing::{client_request, session_init, within_patience, DEVICE_ID};
use crate::carrier::FrameHandler;
use crate::harness::HarnessContext;
use crate::relay::testing::RelayWire;
use crate::secrets::upload::{EditContext, MAX_EDIT_REQUEST_BYTES};
use crate::secrets::{
    EditAdmission, EditOpener, GrantScope, SecretContext, SecretService, SecretValue, StageContext,
};
use crate::store::Store;
use crate::timing::FrameClock;
use crate::transport::{self, Envelope};
use std::sync::atomic::AtomicUsize;

const SESSION: &str = "management-opening";
const PROJECT: &str = "web-rtc-fixture-project";
const SECRET: &str = "sec_12345678-1234-4234-8234-123456789012";
const OPERATION: &str = "33333333-3333-4333-8333-333333333333";

pub(crate) struct Channel {
    wire: RidingChannel,
    outbound: mpsc::UnboundedReceiver<OutboundEnvelope>,
    key: String,
}

impl Channel {
    pub(crate) async fn open(intake: Arc<FrameIntake>) -> Self {
        let (carrier, outbound) = CarrierHandle::open_channel();
        let mut channel = Self {
            wire: RidingChannel { intake, carrier },
            outbound,
            key: transport::generate_session_key(),
        };
        {
            let intake = channel.wire.intake.clone();
            let mut relay = RelayWire::new(&intake);
            relay.authenticate();
            assert!(relay.open(
                SESSION,
                &session_init(SESSION, intake.transport_public_key(), &channel.key)
            ));
            // Authenticate the DataChannel ride before releasing rendezvous.
            assert_eq!(channel.call("ping", json!({})).await.1["ok"], true);
        }
        channel
    }

    pub(crate) async fn call(&mut self, method: &str, params: Value) -> (bool, Value) {
        let envelope = client_request(
            &self.key,
            SESSION,
            "data",
            json!({"id":1,"method":method,"params":params}),
        );
        self.send(envelope).await
    }

    async fn send(&mut self, envelope: Envelope) -> (bool, Value) {
        let mut reassembler = chunk::Reassembler::default();
        for part in chunk::split(&serde_json::to_string(&envelope).unwrap()) {
            self.wire
                .accept(&mut reassembler, part.as_bytes())
                .await
                .unwrap();
        }
        let mut accepted = false;
        loop {
            let reply = SessionSender::decrypt_push(
                &self.key,
                &within_patience(self.outbound.recv()).await,
            );
            if reply["id"] != 1 {
                continue;
            }
            if reply["accepted"] == true {
                accepted = true;
            } else {
                return (accepted, reply);
            }
        }
    }

    async fn raw_call(&mut self, method: &str, params: &str) -> (bool, Value) {
        let frame = format!(
            r#"{{"session_id":"{SESSION}","message_id":"fixture","frame_type":"data","sender":"client","created_at":"fixture","payload":{{"id":1,"method":"{method}","params":{params}}}}}"#
        );
        let envelope = transport::encrypt_test_plaintext(&self.key, SESSION, &frame);
        self.send(envelope).await
    }
}

fn observing_intake() -> Arc<FrameIntake> {
    let handler = FrameHandler::new(
        FrameClock::new(),
        |sender, frame, _| json!({"id":frame.payload["id"],"ok":true,"verified":sender.is_verified_device(DEVICE_ID)}),
    );
    FrameIntake::new(handler, transport::generate_transport_keypair())
}

#[tokio::test]
async fn webrtc_owner_authorized_opening_binds_the_local_device() {
    let mut channel = Channel::open(observing_intake()).await;
    let (_, reply) = channel.call("fixture.observe", json!({})).await;
    assert_eq!(reply["verified"], true, "{reply}");
}

#[tokio::test]
async fn webrtc_relay_binds_forwarded_opening_to_exact_session_and_device() {
    let intake = observing_intake();
    let mut relay = RelayWire::new(&intake);
    let key = transport::generate_session_key();
    let mut init = session_init(SESSION, intake.transport_public_key(), &key);
    assert!(!relay.open("different-opening", &init));
    init.device_id = "other-device".into();
    assert!(!relay.open(SESSION, &init));
    // A legitimate forwarded opening can race the reachability notification.
    init.device_id = DEVICE_ID.into();
    assert!(relay.open(SESSION, &init));
}

#[tokio::test]
async fn webrtc_edit_raw_params_budget_precedes_the_admission_receipt() {
    let mut channel = Channel::open(observing_intake()).await;
    let padded = |bytes| {
        format!(
            r#"{{"mode":"edit_receipt"{}}}"#,
            " ".repeat(bytes - r#"{"mode":"edit_receipt"}"#.len())
        )
    };
    assert!(
        channel
            .raw_call("secrets.edit", &padded(MAX_EDIT_REQUEST_BYTES))
            .await
            .0
    );
    let (accepted, reply) = channel
        .raw_call("secrets.edit", &padded(MAX_EDIT_REQUEST_BYTES + 1))
        .await;
    assert!(!accepted, "an oversized request was admitted: {reply}");
    assert_eq!(reply["error_code"], "invalid_params", "{reply}");
}

#[tokio::test]
async fn webrtc_inventory_raw_params_budget_precedes_the_admission_receipt() {
    const INVENTORY_BUDGET: usize = 8_192;
    let params = format!(r#"{{"mode":"project","project_id":"{PROJECT}"}}"#);
    let (prefix, _) = params.split_at(params.len() - 1);
    let padded = |bytes| format!("{prefix}{}}}", " ".repeat(bytes - params.len()));

    let mut channel = Channel::open(observing_intake()).await;
    let (accepted, reply) = channel
        .raw_call("secrets.inventory", &padded(INVENTORY_BUDGET))
        .await;
    assert!(accepted, "the exact budget was refused: {reply}");

    let (accepted, reply) = channel
        .raw_call("secrets.inventory", &padded(INVENTORY_BUDGET + 1))
        .await;
    assert!(
        !accepted,
        "an oversized inventory request was admitted: {reply}"
    );
    assert_eq!(reply["error_code"], "invalid_params", "{reply}");
}

#[derive(Default)]
struct EditWitness(AtomicUsize);

impl EditOpener for EditWitness {
    fn open_edit(&self, _: &str, _: &EditContext) -> crate::secrets::Result<SecretValue> {
        self.0.fetch_add(1, Ordering::SeqCst);
        SecretValue::new(b"synthetic replacement".to_vec())
    }
}

struct ManagedChannel {
    channel: Channel,
    store: Store,
    revision: i64,
    edit_witness: Arc<EditWitness>,
    management_reads: Arc<AtomicUsize>,
    _root: tempfile::TempDir,
}

impl ManagedChannel {
    async fn new(enabled: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let base = root.path();
        let harness = HarnessContext::resolved(base.join("mcp.sock"), base.to_path_buf()).unwrap();
        let mut app =
            AppState::new_unrooted_configured(base.join("worktrees"), "main", true, harness)
                .with_task_store(base.join("store"))
                .unwrap()
                .with_secret_vault(base, DEVICE_ID)
                .unwrap();
        let store = app.attached_store_for_test().unwrap();
        let service = app.secret_service().unwrap();
        let edit_witness = Arc::new(EditWitness::default());
        app.register_test_secret_edit(EditAdmission {
            opener: edit_witness.clone(),
            writer: None,
        });
        app.set_secret_management_for_test(enabled);
        let management_reads = Arc::new(AtomicUsize::new(0));
        let observed = management_reads.clone();
        let handler = AppState::handler(app.shared()).observe_sql(move |frame, _, _| {
            if matches!(
                frame.payload["method"].as_str(),
                Some("secrets.inventory" | "secrets.audit")
            ) {
                observed.fetch_add(1, Ordering::SeqCst);
            }
        });
        handler.start_read_workers().unwrap();
        let revision = seed_grant(&store, &service);
        let channel = Channel::open(FrameIntake::new(
            handler,
            transport::generate_transport_keypair(),
        ))
        .await;
        Self {
            channel,
            store,
            revision,
            edit_witness,
            management_reads,
            _root: root,
        }
    }

    async fn greet(&mut self) {
        let (_, reply) = self.channel.call("session.hello", json!({})).await;
        assert_eq!(reply["ok"], true);
    }

    fn edit_receipt(&self) -> Value {
        json!({"mode":"edit_receipt","source":{"scope":"project","project_id":PROJECT},"secret_id":SECRET,"operation_id":OPERATION,"expected_revision":self.revision})
    }

    fn apply(&self) -> Value {
        let mut params = self.edit_receipt();
        params["mode"] = json!("apply");
        params["device_id"] = json!(DEVICE_ID);
        params["actor"] = json!("device_user");
        params["value_mode"] = json!("replace");
        params["sealed_payload"] = json!("synthetic-seal");
        params["destination"] = json!({"mode":"keep"});
        params["expiry"] = json!({"mode":"keep"});
        params
    }

    fn persisted_edit_count(&self) -> i64 {
        self.store
            .writer_for_test()
            .query_row("SELECT count(*) FROM secret_edit_receipts", [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    fn persisted_revision(&self) -> i64 {
        self.store
            .writer_for_test()
            .query_row(
                "SELECT revision FROM secret_records WHERE id=?1",
                [SECRET],
                |row| row.get(0),
            )
            .unwrap()
    }
}

fn seed_grant(store: &Store, service: &SecretService) -> i64 {
    store
        .writer_for_test()
        .execute(
            "INSERT INTO device_project_ids(path,project_id) VALUES('/web-rtc-fixture',?1)",
            [PROJECT],
        )
        .unwrap();
    crate::store::secrets::seed_current_project_for_test(store, PROJECT);
    service
        .stage(
            SecretContext {
                id: SECRET.into(),
                device_id: DEVICE_ID.into(),
                creator: "device_user".into(),
                name: "SYNTHETIC_EDIT".into(),
                ttl_seconds: None,
                grant: GrantScope::Project {
                    project_id: PROJECT.into(),
                },
                stage: StageContext {
                    owner_id: PROJECT.into(),
                    conversation_id: "fixture-agent".into(),
                    generation: "fixture-generation".into(),
                    draft_id: None,
                },
            },
            SecretValue::new(b"synthetic original".to_vec()).unwrap(),
            uuid::Uuid::new_v4().to_string(),
            "0a".repeat(32),
        )
        .unwrap();
    service
        .attach(&[SECRET.into()], &uuid::Uuid::new_v4().to_string())
        .unwrap()[0]
        .revision
}

#[tokio::test]
async fn webrtc_registered_management_is_closed_before_sql_or_edit_work() {
    let mut f = ManagedChannel::new(false).await;
    f.greet().await;
    for (method, params) in [
        (
            "secrets.inventory",
            json!({"mode":"project","project_id":PROJECT}),
        ),
        ("secrets.edit", f.apply()),
        ("secrets.edit", f.edit_receipt()),
    ] {
        assert_rollout_closed(&mut f.channel, method, params).await;
    }
    assert_eq!(f.management_reads.load(Ordering::SeqCst), 0);
    assert_eq!(f.edit_witness.0.load(Ordering::SeqCst), 0);
    assert_eq!(f.persisted_edit_count(), 0);
    assert_eq!(f.persisted_revision(), f.revision);
}

#[tokio::test]
async fn webrtc_historical_selectors_are_closed_before_sql_or_revoke_work() {
    let mut f = ManagedChannel::new(false).await;
    f.greet().await;
    for scope in [
        json!({"kind":"agent","project_id":PROJECT}),
        json!({"kind":"environment","environment_id":"fixture-environment"}),
        json!({"kind":"project","project_id":PROJECT}),
    ] {
        let audit = json!({"scope":scope,"secret_id":SECRET});
        let revoke = json!({"scope":scope,"secret_id":SECRET,"operation_id":OPERATION});
        assert_rollout_closed(&mut f.channel, "secrets.audit", audit).await;
        assert_rollout_closed(&mut f.channel, "secrets.revoke", revoke).await;
    }
    assert_eq!(f.management_reads.load(Ordering::SeqCst), 0);
    assert_eq!(f.persisted_revision(), f.revision);
}

async fn assert_rollout_closed(channel: &mut Channel, method: &str, params: Value) {
    let (_, reply) = channel.call(method, params).await;
    assert_eq!(
        reply["error_code"], "unsupported_feature",
        "{method}: {reply}"
    );
}

#[tokio::test]
async fn webrtc_enabled_inventory_and_both_edit_modes_use_the_verified_opening() {
    let mut f = ManagedChannel::new(true).await;
    f.greet().await;
    let (_, page) = f
        .channel
        .call(
            "secrets.inventory",
            json!({"mode":"project","project_id":PROJECT}),
        )
        .await;
    assert_eq!(page["result"]["secrets"][0]["secret_id"], SECRET, "{page}");
    assert_eq!(f.management_reads.load(Ordering::SeqCst), 1);
    assert_eq!(f.persisted_edit_count(), 0);

    let apply = f.apply();
    let (_, applied) = f.channel.call("secrets.edit", apply).await;
    assert_eq!(applied["result"]["status"], "accepted", "{applied}");
    assert_eq!(applied["result"]["revision"], f.revision + 1);
    let receipt = f.edit_receipt();
    let (_, recovered) = f.channel.call("secrets.edit", receipt).await;
    assert_eq!(recovered["result"], applied["result"], "{recovered}");
    assert_eq!(f.edit_witness.0.load(Ordering::SeqCst), 1);
    assert_eq!(f.persisted_edit_count(), 1);
}

#[tokio::test]
async fn webrtc_receipt_rejects_replacement_fields_and_can_abandon_on_the_writer() {
    let mut f = ManagedChannel::new(true).await;
    f.greet().await;
    let receipt = f.edit_receipt();
    let mut mixed = receipt.clone();
    mixed["sealed_payload"] = json!("synthetic unexpected field");
    let (_, refused) = f.channel.call("secrets.edit", mixed).await;
    assert_eq!(refused["error_code"], "invalid_params", "{refused}");
    assert_eq!(f.persisted_edit_count(), 0);

    let (_, abandoned) = f.channel.call("secrets.edit", receipt).await;
    assert_eq!(abandoned["result"]["status"], "abandoned", "{abandoned}");
    assert_eq!(f.persisted_edit_count(), 1);
    assert_eq!(f.edit_witness.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn webrtc_older_opening_keeps_baseline_calls_with_management_feature_withheld() {
    let mut f = ManagedChannel::new(false).await;
    let (_, greeting) = f
        .channel
        .call(
            "session.hello",
            json!({"client":{"name":"spa","version":"3.47.0","api_range":">=3.0.0 <4.0.0"}}),
        )
        .await;
    let caps = greeting["result"]["capabilities"]
        .as_array()
        .expect("the opening is greeted");
    assert!(caps.contains(&json!("secrets.inventory")));
    assert!(caps.contains(&json!("secrets.edit")));
    assert!(!caps.contains(&json!("secrets.management")));
    let (_, list) = f
        .channel
        .call("secrets.list", json!({"scope":{"project_id":PROJECT}}))
        .await;
    assert_eq!(list["result"]["secrets"][0]["secret_id"], SECRET, "{list}");
    let receipt = f.edit_receipt();
    let (_, edit) = f.channel.call("secrets.edit", receipt).await;
    assert_eq!(edit["error_code"], "unsupported_feature", "{edit}");
}

#[tokio::test]
async fn webrtc_enabled_management_refuses_pre_greeting_apply() {
    let mut f = ManagedChannel::new(true).await;
    let apply = f.apply();
    let (accepted, reply) = f.channel.call("secrets.edit", apply).await;
    assert!(!accepted, "the opening had no management greeting");
    assert_eq!(reply["error_code"], "unsupported_feature");
    assert_eq!(f.edit_witness.0.load(Ordering::SeqCst), 0);
    assert_eq!(f.persisted_revision(), f.revision);
}

#[tokio::test]
async fn webrtc_enabled_management_refuses_pre_greeting_receipt_recovery() {
    let mut f = ManagedChannel::new(true).await;
    let receipt = f.edit_receipt();
    let (accepted, reply) = f.channel.call("secrets.edit", receipt.clone()).await;
    assert!(!accepted, "receipt recovery was admitted before greeting");
    assert_eq!(reply["error_code"], "unsupported_feature");
    assert_eq!(f.persisted_edit_count(), 0);
    assert_eq!(f.persisted_revision(), f.revision);

    f.greet().await;
    let (accepted, reply) = f.channel.call("secrets.edit", receipt).await;
    assert!(accepted, "receipt recovery was refused after greeting");
    assert_eq!(reply["result"]["status"], "abandoned");
    assert_eq!(f.persisted_edit_count(), 1);
}

#[tokio::test]
async fn webrtc_enabled_management_refuses_pre_greeting_tagged_revoke() {
    let mut f = ManagedChannel::new(true).await;
    let revoke = json!({
        "scope":{"kind":"project","project_id":PROJECT},
        "secret_id":SECRET,"operation_id":OPERATION
    });
    let (accepted, reply) = f.channel.call("secrets.revoke", revoke.clone()).await;
    assert!(!accepted, "tagged revoke was admitted before greeting");
    assert_eq!(reply["error_code"], "unsupported_feature");
    assert_eq!(f.persisted_revision(), f.revision);

    f.greet().await;
    let (accepted, reply) = f.channel.call("secrets.revoke", revoke).await;
    assert!(accepted, "tagged revoke was refused after greeting");
    assert_eq!(reply["result"]["secret"]["status"], "revoked");
    assert!(f.persisted_revision() > f.revision);
}
