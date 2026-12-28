use std::fs;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

use crate::api::v1::voice_services::ServiceState;
use crate::voice::edgeinstant::tests::synthetic_provider_sequence_with;
use crate::voice::{ToolDefinitions, VoiceService};

use super::{VoiceDestination, VoiceRefusal, VoiceSelection};

fn root() -> TempDir {
    tempfile::tempdir().unwrap()
}

fn write(root: &Path, id: &str, body: Value) {
    use std::io::Write;
    let (dir, file) = if id == "legacy" {
        (root.to_owned(), "voice.json".to_owned())
    } else {
        let dir = root.join("voice.d");
        if !dir.exists() {
            fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        }
        (dir, format!("{id}.json"))
    };
    fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(dir.join(file))
        .unwrap()
        .write_all(body.to_string().as_bytes())
        .unwrap();
}

fn register(root: &Path, id: &str, label: &str, port: u16) {
    write(
        root,
        id,
        json!({"version":1,"name":label,"adapter":"edgeinstant","port":port}),
    );
}

fn destination(id: &str, binding: &str) -> VoiceDestination {
    VoiceDestination::parse(Some(&json!(id)), Some(&json!(binding)))
        .unwrap()
        .unwrap()
}

#[tokio::test]
async fn reloads_empty_and_partial_registries_and_pins_each_identity() {
    let root = root();
    let service = VoiceService::load(root.path());
    let empty = service.list("epoch", false).await;
    assert!(empty.services.is_empty());
    assert!(!empty.registration_error);
    assert_eq!(empty.bridge_epoch, "epoch");
    assert!(matches!(
        service.select(None, None),
        Err(VoiceRefusal::ServiceGone)
    ));

    register(root.path(), "zebra", "Same", 18371);
    register(root.path(), "alpha", "Same", 18372);
    write(
        root.path(),
        "bad",
        json!({"token":"marker-not-for-clients"}),
    );
    let found = service.list("epoch", false).await;
    assert!(found.registration_error);
    assert!(found.revision > empty.revision);
    assert_eq!(
        found
            .services
            .iter()
            .map(|item| item.id.as_str())
            .collect::<Vec<_>>(),
        ["alpha", "zebra"]
    );
    let alpha = destination("alpha", &found.services[0].binding);
    let selection = service.select(Some(&alpha), None).unwrap();
    let original = found.services[0].binding.clone();

    register(root.path(), "alpha", "Renamed", 18372);
    register(root.path(), "zebra", "Same", 18373);
    let renamed = service.list("epoch", false).await;
    assert!(renamed.revision > found.revision);
    assert_eq!(renamed.services[0].binding, original);
    assert_eq!(renamed.services[0].name, "Renamed");
    assert!(selection.ensure_current().is_ok());
    assert_eq!(service.list("epoch", false).await, renamed);

    let restarted = VoiceService::load(root.path());
    assert_eq!(
        restarted.list("new-epoch", false).await.services[0].binding,
        original
    );
    register(root.path(), "alpha", "Renamed", 18374);
    service.refresh().await;
    assert_eq!(
        selection.ensure_current(),
        Err(VoiceRefusal::DestinationChanged)
    );
    assert_eq!(
        selection.invalidated().await,
        VoiceRefusal::DestinationChanged
    );
    assert!(matches!(
        service.select(Some(&alpha), None),
        Err(VoiceRefusal::DestinationChanged)
    ));

    fs::remove_dir_all(root.path().join("voice.d")).unwrap();
    let removed = service.list("epoch", false).await;
    assert!(removed.revision > renamed.revision);
    assert!(removed.services.is_empty());
    assert!(!removed.registration_error);
    assert!(matches!(
        service.select(Some(&alpha), None),
        Err(VoiceRefusal::ServiceGone)
    ));

    register(root.path(), "alpha", "Renamed", 18372);
    let readded = service.list("epoch", false).await;
    assert_ne!(readded.services[0].binding, original);
}

#[tokio::test]
async fn legacy_omission_uses_only_its_original_offer() {
    let root = root();
    let service = VoiceService::load(root.path());
    let mut greeting = json!({"capabilities":[]});
    assert!(service.advertise(&mut greeting).is_none());
    assert!(greeting.get("voice").is_none());
    assert!(!greeting["capabilities"]
        .as_array()
        .unwrap()
        .contains(&json!("voice.duplex.v1")));
    for capability in ["voice.services.list", "voice.services.v1"] {
        assert!(greeting["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(capability)));
    }
    register(root.path(), "alpha", "Alpha", 18371);
    service.refresh().await;
    assert!(matches!(
        service.select(None, None),
        Err(VoiceRefusal::ServiceGone)
    ));

    let legacy = |model| json!({"enabled":true,"model":model,"adapter":"edgeinstant","port":18372});
    write(root.path(), "legacy", legacy("Original"));
    service.refresh().await;
    let mut greeting = json!({"capabilities":[]});
    let offer = service.advertise(&mut greeting).unwrap();
    assert_eq!(
        greeting["voice"],
        json!({"adapter":"edgeinstant","model":"Original","controls":2})
    );
    assert!(service.select(None, Some(&offer)).is_ok());
    write(root.path(), "legacy", legacy("Renamed"));
    service.refresh().await;
    assert!(matches!(
        service.select(None, Some(&offer)),
        Err(VoiceRefusal::DestinationChanged)
    ));
}

#[test]
fn bound_request_requires_two_non_null_canonical_fields() {
    assert!(VoiceDestination::parse(None, None).unwrap().is_none());
    let id = json!("alpha");
    let binding = json!("3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8");
    assert!(VoiceDestination::parse(Some(&id), Some(&binding)).is_ok());
    for (id, binding) in [
        (None, Some(&binding)),
        (Some(&id), None),
        (Some(&Value::Null), None),
        (None, Some(&Value::Null)),
        (Some(&id), Some(&Value::Null)),
        (Some(&json!("Alpha")), Some(&binding)),
        (
            Some(&id),
            Some(&json!("3C3C94B7-0169-4ADF-BF97-2BFB9E42B8F8")),
        ),
        (
            Some(&id),
            Some(&json!("00000000-0000-0000-0000-000000000000")),
        ),
    ] {
        assert!(VoiceDestination::parse(id, binding).is_err());
    }
}

#[tokio::test]
async fn list_without_check_does_not_dial_and_observations_advance_revision() {
    let root = root();
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    register(root.path(), "alpha", "Alpha", port);
    let service = VoiceService::load(root.path());
    let unchecked = service.list("epoch", false).await;
    assert_eq!(unchecked.services[0].state, ServiceState::Unchecked);
    assert!(unchecked.services[0].checked_at.is_none());
    assert!(timeout(Duration::from_millis(25), listener.accept())
        .await
        .is_err());

    let upstream = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        let size = stream.read(&mut request).await.unwrap();
        assert!(request[..size].starts_with(b"GET /readyz HTTP/1.1\r\n"));
        stream
            .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    });
    let checked = service.list("epoch", true).await;
    upstream.await.unwrap();
    assert_eq!(checked.services[0].state, ServiceState::Starting);
    assert!(checked.services[0]
        .checked_at
        .as_deref()
        .unwrap()
        .ends_with('Z'));
    assert!(checked.revision > unchecked.revision);
    let cached = service.list("epoch", true).await;
    assert_eq!(cached, checked);
}

async fn start_test_stream(service: &VoiceService, selection: VoiceSelection) {
    let (bridge_io, app_io) = tokio::io::duplex(4096);
    let client = tokio::spawn(async move {
        let mut socket = WebSocketStream::from_raw_socket(app_io, Role::Client, None).await;
        let frame = socket.next().await.unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&frame.into_data()).unwrap()["kind"],
            "session.created"
        );
        socket.send(Message::Close(None)).await.unwrap();
    });
    let mut socket = WebSocketStream::from_raw_socket(bridge_io, Role::Server, None).await;
    let permit = service.reserve().unwrap();
    assert!(service.reserve().is_none());
    service
        .run_selected(
            &mut socket,
            permit,
            ToolDefinitions::default(),
            selection,
            || true,
        )
        .await;
    client.await.unwrap();
    assert!(!service.is_busy());
}

#[tokio::test]
async fn choosing_a_b_a_uses_the_shared_slot_and_negotiates_flags_each_time() {
    let root = root();
    let offered = json!({"owns_calls":true,"input_gate":true});
    let (a, mut upstream_a) =
        synthetic_provider_sequence_with(ToolDefinitions::default(), offered).await;
    let (b, mut upstream_b) =
        synthetic_provider_sequence_with(ToolDefinitions::default(), Value::Null).await;
    register(root.path(), "a", "Same", a);
    register(root.path(), "b", "Same", b);
    let service = VoiceService::load(root.path());
    let rows = service.list("epoch", false).await.services;
    for index in [0, 1, 0] {
        let row = &rows[index];
        let requested = destination(&row.id, &row.binding);
        let selection = service.select(Some(&requested), None).unwrap();
        timeout(
            Duration::from_secs(5),
            start_test_stream(&service, selection),
        )
        .await
        .unwrap();
        let replies = if index == 0 {
            &mut upstream_a
        } else {
            &mut upstream_b
        };
        drop(replies.recv().await.unwrap());
    }
}
