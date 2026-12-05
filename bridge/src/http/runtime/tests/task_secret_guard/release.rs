use super::*;
use crate::secrets::upload::{SealedUploadOpener, PADDED_BYTES};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use dryoc::classic::{crypto_box::crypto_box_seal, crypto_core::crypto_scalarmult_base};
use zeroize::Zeroizing;

const TEST_KEY: [u8; 32] = [17; 32];
const MARKER: &[u8] = b"synthetic task carrier plaintext marker";

pub(super) fn opener() -> Arc<SealedUploadOpener> {
    Arc::new(SealedUploadOpener::new(&STANDARD_NO_PAD.encode(TEST_KEY)).unwrap())
}

fn seal(params: &Value) -> String {
    let body = Zeroizing::new(serde_json::to_vec(&json!({
        "domain":"build.secrets.upload", "version":1,
        "context":{
            "device_id":params["device_id"], "creator":params["creator"],
            "request_id":params["request_id"], "name":params["name"],
            "ttl_seconds":params["ttl_seconds"], "grant":params["grant"], "stage":params["scope"],
        },
        "value_b64":STANDARD_NO_PAD.encode(MARKER),
    })).unwrap());
    let mut padded = Zeroizing::new(vec![0; PADDED_BYTES]);
    padded[..4].copy_from_slice(&(body.len() as u32).to_be_bytes());
    padded[4..4 + body.len()].copy_from_slice(&body);
    let mut public = [0; 32];
    crypto_scalarmult_base(&mut public, &TEST_KEY);
    let mut ciphertext = vec![0; PADDED_BYTES + 48];
    crypto_box_seal(&mut ciphertext, &padded, &public).unwrap();
    STANDARD_NO_PAD.encode(ciphertext)
}
use sha2::{Digest, Sha256};

#[tokio::test]
async fn task_secret_release_accepts_authenticated_http_stage_and_create() {
    let f = Fixture::new();
    let runtime = runtime_with(
        f.intake.execution(),
        Arc::new(WitnessVerifier {
            calls: Arc::new(AtomicUsize::new(0)),
            authority: Some(authority()),
        }),
    );
    let router = runtime.router();
    let opened = router
        .clone()
        .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
        .await
        .unwrap();
    let session = detail::assert_opening(opened).await;
    qualify(&f, async |call, id, params| {
        http(&router, &session, call, id, params).await
    })
    .await;
    runtime.shutdown();
}

#[tokio::test]
async fn task_secret_release_accepts_task_writes_on_encrypted_web_rtc() {
    let f = Fixture::new();
    let mut wire = testing::ChannelWire::open();
    let key = transport::generate_session_key();
    let opening = "task-secret-gate-rtc";
    wire.open_session(
        &f.intake,
        opening,
        &testing::session_init(opening, f.intake.transport_public_key(), &key),
    )
    .unwrap();
    qualify(&f, async |call, id, params| {
        web_rtc(&f.intake, &mut wire, &key, call, id, params).await
    })
    .await;
    wire.close(&f.intake);
}

fn accepted(reply: Value, id: &str) -> Value {
    // Keep both markers out of acceptance envelopes before using them in diagnostics.
    let wire = reply.to_string();
    assert!(!wire.contains("synthetic-envelope"));
    assert!(!wire
        .as_bytes()
        .windows(MARKER.len())
        .any(|bytes| bytes == MARKER));
    assert_eq!(reply["id"], id);
    assert_eq!(reply["ok"], true, "{reply}");
    reply["result"].clone()
}

async fn qualify(f: &Fixture, mut send: impl AsyncFnMut(&WireCall, &str, Value) -> Value) {
    let [stage, create, edit, comment] = f.writes();
    let staged = upload(
        f,
        &stage,
        "stage-create",
        stage.protected.clone(),
        &mut send,
    )
    .await;
    let mut params = create.protected.clone();
    params.as_object_mut().unwrap().remove("assignee");
    params["secret_ids"] = json!([staged["secret_id"]]);
    let result = accepted(send(&create, "create", params.clone()).await, "create");
    assert_eq!(
        result["task"]["secrets"][0]["secret_id"],
        staged["secret_id"]
    );
    let replay = accepted(send(&create, "file-replay", params).await, "file-replay");
    assert_eq!(replay["task"]["id"], result["task"]["id"]);
    assert_eq!(replay["task"]["secrets"], result["task"]["secrets"]);

    let added = upload_existing(f, "body", &stage, &mut send).await;
    let params = json!({"task_id":f.task, "body":"Edited with a secret",
        "expected_body_hash": format!("{:x}", Sha256::digest(b"")),
        "expected_secret_ids": [], "secret_ids":[added["secret_id"]],
        "draft_id":added["scope"]["draft_id"], "operation_id": uuid::Uuid::new_v4().to_string()});
    let result = accepted(send(&edit, "body-edit", params).await, "body-edit");
    assert_eq!(
        result["task"]["secrets"][0]["secret_id"],
        added["secret_id"]
    );

    let posted = upload_existing(f, "comment", &stage, &mut send).await;
    let params = json!({"task_id":f.task, "body":"", "secret_ids":[posted["secret_id"]],
        "draft_id":posted["scope"]["draft_id"], "operation_id": uuid::Uuid::new_v4().to_string()});
    let result = accepted(send(&comment, "comment", params).await, "comment");
    assert_eq!(
        result["comment"]["secrets"][0]["secret_id"],
        posted["secret_id"]
    );
    assert_eq!(result["comment"]["body"], "");
    metadata(f, staged["secret_id"].as_str().unwrap(), send).await;
}

async fn upload_existing(
    f: &Fixture,
    target: &str,
    stage: &WireCall,
    send: &mut impl AsyncFnMut(&WireCall, &str, Value) -> Value,
) -> Value {
    let mut params = stage.protected.clone();
    params["scope"] = json!({"kind":"task", "target":target, "project_id":f.project,
        "draft_id":uuid::Uuid::new_v4().to_string(), "task_id":f.task});
    params["request_id"] = json!(uuid::Uuid::new_v4().to_string());
    let id = format!("stage-{target}");
    upload(f, stage, &id, params, send).await
}

async fn upload(
    f: &Fixture,
    stage: &WireCall,
    id: &str,
    mut params: Value,
    send: &mut impl AsyncFnMut(&WireCall, &str, Value) -> Value,
) -> Value {
    let sealed = seal(&params);
    params["sealed_payload"] = json!(sealed);
    let reply = send(stage, id, params).await;
    let wire = reply.to_string();
    assert!(!wire.contains(&sealed));
    for file in ["build.db", "build.db-wal"] {
        let bytes = std::fs::read(f.root.path().join("store").join(file)).unwrap();
        for marker in [MARKER, sealed.as_bytes()] {
            assert!(!bytes.windows(marker.len()).any(|chunk| chunk == marker));
        }
    }
    accepted(reply, id)
}

async fn metadata(
    f: &Fixture,
    secret: &str,
    mut send: impl AsyncFnMut(&WireCall, &str, Value) -> Value,
) {
    let [list, mut audit, mut revoke] = f.metadata_calls();
    let scope = json!({"project_id":f.project,"task_attachments":true});
    let listed = accepted(
        send(&list, "list", json!({"scope":scope, "secret_ids":[secret]})).await,
        "list",
    );
    assert_eq!(listed["secrets"][0]["status"], "available");
    audit.path = audit.path.replace(REFERENCE, secret);
    revoke.path = revoke.path.replace(REFERENCE, secret);
    let audited = accepted(
        send(&audit, "audit", json!({"scope":scope, "secret_id":secret})).await,
        "audit",
    );
    assert!(audited["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["outcome"] == "attached"));
    let revoked = accepted(
        send(
            &revoke,
            "revoke",
            json!({
                "scope":scope, "secret_id":secret, "operation_id":uuid::Uuid::new_v4().to_string(),
            }),
        )
        .await,
        "revoke",
    );
    assert_eq!(revoked["status"], "revoked");
}
