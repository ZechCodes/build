use super::*;
use serde_json::Value;
use std::{io::Write, os::unix::fs::DirBuilderExt, path::Path};

const LIST_PATH: &str = "/v1/voice-service-queries";

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[tokio::test]
async fn debug_location_and_ticket_require_interactive_authority_and_explicit_consent() {
    let root = tempfile::tempdir().unwrap();
    set_legacy(root.path(), 1024);
    let bridge = MountedTls::start_with(VoiceService::load(root.path())).await;
    let opening = bridge.open("write").await;
    let read_opening = bridge.open("read").await;
    let offers_debug = |opening: &Value| {
        opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("voice.debug.v1"))
    };
    let inventory = list(&bridge, &opening).await;
    assert_eq!(
        inventory["debug_log_path"],
        json!(root.path().join("voice-logs"))
    );
    assert!(offers_debug(&opening));
    assert!(!offers_debug(&read_opening));
    assert!(!root.path().join("voice-logs").exists());

    let legacy = &inventory["services"][0];
    let bound = |consent| json!({"service_id": "legacy", "binding": legacy["binding"], "local_debug": consent});
    let issue = |bearer, mut fields: Value| {
        fields["opening_generation"] = opening["opening_generation"].clone();
        bridge.send_ticket(&opening, bearer, APP, fields)
    };
    for malformed in [
        json!({"local_debug": true}),
        bound(json!(false)),
        bound(json!(null)),
        bound(json!("true")),
    ] {
        assert_eq!(
            issue("write", malformed).await.status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        issue("read", bound(json!(true))).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        issue("unrelated", bound(json!(true))).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        issue("write", bound(json!(true))).await.status(),
        StatusCode::CREATED
    );
    assert_eq!(
        issue("write", json!({})).await.status(),
        StatusCode::CREATED
    );
    assert!(!root.path().join("voice-logs").exists());
    bridge.join().await;
}

#[tokio::test]
async fn discovery_and_explicit_voice_ticket_selection_use_the_exact_opening() {
    let bridge = MountedTls::start(1024).await;
    let opening = bridge.open("write").await;
    let read_opening = bridge.open("read").await;

    for capability in ["voice.services.list", "voice.services.v1"] {
        assert!(opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(capability)));
        assert!(!read_opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(capability)));
    }
    assert!(opening["transport"]["operation_ids"]
        .as_array()
        .unwrap()
        .contains(&json!("voice_services_list")));
    assert!(!read_opening["transport"]["operation_ids"]
        .as_array()
        .unwrap()
        .contains(&json!("voice_services_list")));

    let query = |opening: &serde_json::Value, bearer: &str, body| {
        bridge
            .request(reqwest::Method::POST, LIST_PATH, bearer)
            .header("X-Build-Session", opening["session_id"].as_str().unwrap())
            .header("X-Build-Request-Id", "voice-list")
            .json(&body)
            .send()
    };
    let read_reply = query(&read_opening, "read", json!({})).await.unwrap();
    assert_eq!(read_reply.status(), StatusCode::FORBIDDEN);
    let write_at_read_opening = query(&read_opening, "write", json!({})).await.unwrap();
    assert_eq!(write_at_read_opening.status(), StatusCode::FORBIDDEN);
    let unrelated = query(&opening, "unrelated", json!({})).await.unwrap();
    assert_eq!(unrelated.status(), StatusCode::UNAUTHORIZED);
    for invalid in [
        json!({"check": null}),
        json!({"check": 1}),
        json!({"extra": false}),
    ] {
        assert_eq!(
            query(&opening, "write", invalid).await.unwrap().status(),
            StatusCode::BAD_REQUEST
        );
    }

    let list = query(&opening, "write", json!({})).await.unwrap();
    assert_eq!(list.status(), StatusCode::OK);
    let list: serde_json::Value = list.json().await.unwrap();
    assert_eq!(list["ok"], true);
    assert_eq!(list["id"], "voice-list");
    assert_eq!(
        list["result"]["bridge_epoch"],
        opening["greeting"]["bridge_epoch"]
    );
    let services = list["result"]["services"].as_array().unwrap();
    assert_eq!(services.len(), 1);
    let legacy = &services[0];
    assert_eq!(legacy["id"], "legacy");
    assert_eq!(legacy["state"], "unchecked");

    let ticket = |pair: serde_json::Value| {
        let mut body = json!({"opening_generation": opening["opening_generation"]});
        body.as_object_mut()
            .unwrap()
            .extend(pair.as_object().unwrap().clone());
        bridge.send_ticket(&opening, "write", APP, body)
    };
    for invalid in [
        json!({"service_id": "legacy"}),
        json!({"binding": legacy["binding"]}),
        json!({"service_id": null, "binding": null}),
        json!({"service_id": "legacy", "binding": null}),
        json!({"service_id": null, "binding": legacy["binding"]}),
    ] {
        assert_eq!(ticket(invalid).await.status(), StatusCode::BAD_REQUEST);
    }
    for (pair, code) in [
        (
            json!({"service_id": "missing", "binding": legacy["binding"]}),
            "service_gone",
        ),
        (
            json!({"service_id": "legacy", "binding": "3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8"}),
            "destination_changed",
        ),
    ] {
        let reply = ticket(pair).await;
        assert_eq!(reply.status(), StatusCode::CONFLICT);
        assert_eq!(
            reply.json::<serde_json::Value>().await.unwrap(),
            json!({"error": code, "error_code": code, "retryable": false})
        );
    }
    assert_eq!(
        ticket(json!({"service_id": "legacy", "binding": legacy["binding"]}))
            .await
            .status(),
        StatusCode::CREATED
    );
    assert_eq!(ticket(json!({})).await.status(), StatusCode::CREATED);
    bridge.join().await;
}

fn set_registration(root: &Path, id: &str, port: u16) {
    let path = root.join("voice.d").join(format!("{id}.json"));
    private_json(
        &path,
        json!({
            "version": 1, "name": "Same display name", "adapter": "edgeinstant", "port": port,
        }),
    );
}

pub(super) fn set_legacy(root: &Path, port: u16) {
    private_json(
        &root.join("voice.json"),
        json!({
            "enabled": true, "model": "Synthetic EdgeIn", "adapter": "edgeinstant", "port": port,
        }),
    );
}

fn private_json(path: &Path, content: Value) {
    use std::os::unix::fs::OpenOptionsExt;

    let temporary = path.with_extension("tmp");
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)
        .unwrap();
    file.write_all(content.to_string().as_bytes()).unwrap();
    drop(file);
    std::fs::rename(temporary, path).unwrap();
}

async fn list(bridge: &MountedTls, opening: &Value) -> Value {
    let reply = bridge
        .request(reqwest::Method::POST, LIST_PATH, "write")
        .header("X-Build-Session", opening["session_id"].as_str().unwrap())
        .json(&json!({"check": false}))
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), StatusCode::OK);
    let reply: Value = reply.json().await.unwrap();
    assert_eq!(reply["ok"], true);
    reply["result"].clone()
}

async fn selected_ticket(
    bridge: &MountedTls,
    opening: &Value,
    service: &Value,
    takeover: Option<&Value>,
) -> reqwest::Response {
    let mut body = json!({
        "opening_generation": opening["opening_generation"],
        "service_id": service["id"],
        "binding": service["binding"],
    });
    if let Some(takeover) = takeover {
        body["takeover"] = takeover.clone();
    }
    bridge.send_ticket(opening, "write", APP, body).await
}

async fn open_voice(bridge: &MountedTls, response: reqwest::Response) -> ClientSocket {
    assert_eq!(response.status(), StatusCode::CREATED);
    let response: Value = response.json().await.unwrap();
    let (status, socket) = bridge
        .upgrade(response["ticket"].as_str().unwrap(), APP)
        .await;
    assert_eq!(status, 101);
    socket.unwrap()
}

async fn stop(bridge: &MountedTls, mut socket: ClientSocket) {
    socket.close(None).await.unwrap();
    drop(socket);
    tokio::time::timeout(Duration::from_secs(2), bridge.voice.when_idle())
        .await
        .unwrap();
}

async fn assert_conflict(response: reqwest::Response, code: &str) {
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response: Value = response.json().await.unwrap();
    assert_eq!(response["error_code"], code);
}

#[tokio::test]
async fn registry_switches_edgeinstant_services_over_wss_and_fences_takeover() {
    let (a_port, mut a_providers) = crate::voice::synthetic_provider_sequence_with(
        ToolDefinitions::default(),
        json!({"owns_calls": true, "input_gate": true}),
    )
    .await;
    let (b_port, mut b_providers) =
        crate::voice::synthetic_provider_sequence(ToolDefinitions::default()).await;

    let root = tempfile::tempdir().unwrap();
    let bridge = MountedTls::start_with(VoiceService::load(root.path())).await;
    let opening = bridge.open("write").await;
    assert!(opening["greeting"].get("voice").is_none());
    assert_eq!(
        opening["transport"]["voice_websocket"]["protocol"],
        "build.voice.v1"
    );
    let empty = list(&bridge, &opening).await;
    assert_eq!(empty["services"], json!([]));
    assert_eq!(empty["registration_error"], false);
    assert_conflict(bridge.ticket(&opening).await, "service_gone").await;

    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(root.path().join("voice.d"))
        .unwrap();
    set_registration(root.path(), "a", a_port);
    set_registration(root.path(), "b", b_port);
    private_json(
        &root.path().join("voice.d/broken.json"),
        json!({"private": "redact this"}),
    );
    let listed = list(&bridge, &opening).await;
    assert!(listed["revision"].as_u64().unwrap() > empty["revision"].as_u64().unwrap());
    assert_eq!(listed["registration_error"], true);
    assert_eq!(listed["services"].as_array().unwrap().len(), 2);
    assert!(!listed.to_string().contains("redact this"));
    let a = &listed["services"][0];
    let b = &listed["services"][1];
    assert_eq!(
        (a["id"].as_str().unwrap(), b["id"].as_str().unwrap()),
        ("a", "b")
    );
    assert_eq!(a["name"], b["name"]);

    let mut socket = open_voice(&bridge, selected_ticket(&bridge, &opening, a, None).await).await;
    let first = voice_packet(&mut socket).await;
    assert_eq!(first["kind"], "session.created");
    let a_first = a_providers.recv().await.unwrap();
    assert!(b_providers.try_recv().is_err());
    assert_conflict(selected_ticket(&bridge, &opening, b, None).await, "busy").await;
    stop(&bridge, socket).await;
    drop(a_first);

    let mut socket = open_voice(&bridge, selected_ticket(&bridge, &opening, b, None).await).await;
    let middle = voice_packet(&mut socket).await;
    assert_eq!(middle["kind"], "session.created");
    let b_socket = b_providers.recv().await.unwrap();
    assert!(a_providers.try_recv().is_err());
    stop(&bridge, socket).await;
    drop(b_socket);

    let mut socket = open_voice(&bridge, selected_ticket(&bridge, &opening, a, None).await).await;
    let last = voice_packet(&mut socket).await;
    assert_eq!(last["kind"], "session.created");
    assert_ne!(last["stream"], first["stream"]);
    assert_ne!(last["stream"], middle["stream"]);
    let mut a_last = a_providers.recv().await.unwrap();
    assert!(b_providers.try_recv().is_err());

    let challenger = bridge.open("write").await;
    let offer = selected_ticket(&bridge, &challenger, b, None).await;
    assert_eq!(offer.status(), StatusCode::CONFLICT);
    let offer: Value = offer.json().await.unwrap();
    assert_eq!(offer["error_code"], "takeover_available");
    assert_conflict(
        selected_ticket(&bridge, &challenger, a, Some(&offer["takeover"])).await,
        "takeover_stale",
    )
    .await;
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    assert_conflict(
        bridge
            .send_ticket(
                &challenger,
                "write",
                APP,
                json!({
                    "opening_generation": challenger["opening_generation"],
                    "service_id": b["id"],
                    "binding": b["binding"],
                    "takeover": offer["takeover"],
                    "local_debug": true,
                }),
            )
            .await,
        "takeover_stale",
    )
    .await;
    std::fs::remove_file(root.path().join("voice.d/b.json")).unwrap();
    let removed = list(&bridge, &opening).await;
    assert_eq!(removed["services"].as_array().unwrap().len(), 1);
    set_registration(root.path(), "b", b_port);
    assert_conflict(
        selected_ticket(&bridge, &challenger, b, Some(&offer["takeover"])).await,
        "destination_changed",
    )
    .await;
    // A stale confirmation has no authority to retire A or dial B.
    crate::voice::send_synthetic_response(&mut a_last, 1).await;
    assert_eq!(
        voice_packet(&mut socket).await["kind"],
        "response.output_audio.delta"
    );
    assert!(b_providers.try_recv().is_err());

    std::fs::remove_dir_all(root.path().join("voice.d")).unwrap();
    let emptied = list(&bridge, &opening).await;
    assert_eq!(emptied["services"], json!([]));
    tokio::time::timeout(Duration::from_secs(2), bridge.voice.when_idle())
        .await
        .unwrap();
    assert_conflict(
        selected_ticket(&bridge, &opening, a, None).await,
        "service_gone",
    )
    .await;
    bridge.join().await;
}

#[tokio::test]
async fn a_ticket_cannot_follow_an_adapter_swap_at_the_same_endpoint() {
    let (port, mut providers) =
        crate::voice::synthetic_provider_sequence(ToolDefinitions::default()).await;
    let root = tempfile::tempdir().unwrap();
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(root.path().join("voice.d"))
        .unwrap();
    set_registration(root.path(), "desk", port);
    let bridge = MountedTls::start_with(VoiceService::load(root.path())).await;
    let opening = bridge.open("write").await;
    let inventory = list(&bridge, &opening).await;
    let former = &inventory["services"][0];
    let reply = selected_ticket(&bridge, &opening, former, None).await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    let ticket: Value = reply.json().await.unwrap();

    private_json(
        &root.path().join("voice.d/desk.json"),
        json!({"version":1,"name":"Same display name","adapter":"build","port":port}),
    );
    let inventory = list(&bridge, &opening).await;
    let replacement = &inventory["services"][0];
    assert_eq!(replacement["adapter"], "build");
    assert_ne!(former["binding"], replacement["binding"]);
    let (status, socket) = bridge
        .upgrade(ticket["ticket"].as_str().unwrap(), APP)
        .await;
    assert_eq!(status, 409);
    assert!(socket.is_none());
    assert_conflict(
        selected_ticket(&bridge, &opening, former, None).await,
        "destination_changed",
    )
    .await;
    assert_conflict(bridge.ticket(&opening).await, "service_gone").await;
    assert!(providers.try_recv().is_err());
    bridge.join().await;
}

#[tokio::test]
async fn an_old_desktop_opening_and_ticket_cannot_follow_a_replaced_legacy_offer() {
    let (a_port, mut a_providers) =
        crate::voice::synthetic_provider_sequence(ToolDefinitions::default()).await;
    let (b_port, mut b_providers) =
        crate::voice::synthetic_provider_sequence(ToolDefinitions::default()).await;
    let root = tempfile::tempdir().unwrap();
    set_legacy(root.path(), a_port);
    let bridge = MountedTls::start_with(VoiceService::load(root.path())).await;
    let old = bridge.open("write").await;
    assert_eq!(old["greeting"]["voice"]["model"], "Synthetic EdgeIn");

    let reply = bridge.ticket(&old).await;
    assert_eq!(reply.status(), StatusCode::CREATED);
    let ticket: Value = reply.json().await.unwrap();
    set_legacy(root.path(), b_port);
    let (status, socket) = bridge
        .upgrade(ticket["ticket"].as_str().unwrap(), APP)
        .await;
    assert_eq!(status, 409);
    assert!(socket.is_none());
    assert!(a_providers.try_recv().is_err());
    assert!(b_providers.try_recv().is_err());

    assert_conflict(bridge.ticket(&old).await, "destination_changed").await;
    let renewal = bridge.patch(&old, "write").await;
    assert_eq!(renewal.status(), StatusCode::OK);
    let renewal: Value = renewal.json().await.unwrap();
    assert!(renewal["greeting"].get("voice").is_none());
    assert_eq!(renewal["opening_generation"], old["opening_generation"]);

    let fresh = bridge.open("write").await;
    assert_eq!(fresh["greeting"]["voice"]["model"], "Synthetic EdgeIn");
    let mut socket = open_voice(&bridge, bridge.ticket(&fresh).await).await;
    assert_eq!(voice_packet(&mut socket).await["kind"], "session.created");
    let _connection = b_providers.recv().await.unwrap();
    assert!(a_providers.try_recv().is_err());
    stop(&bridge, socket).await;
    bridge.join().await;
}
