use std::fs;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{
    tungstenite::{protocol::Role, Message},
    WebSocketStream,
};

use crate::api::v1::voice_services::ServiceState;
use crate::test_support::private_tempdir;
use crate::voice::edgeinstant::tests::{
    synthetic_provider_sequence_with, synthetic_provider_with_ready_delay,
};
use crate::voice::{ToolDefinitions, VoiceService};

use super::{VoiceDestination, VoiceRefusal, VoiceSelection};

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

fn register_build(root: &Path, id: &str, port: u16) {
    write(
        root,
        id,
        json!({"version":1,"name":"Synthetic voice","adapter":"build","port":port}),
    );
}

fn destination(id: &str, binding: &str) -> VoiceDestination {
    VoiceDestination::parse(Some(&json!(id)), Some(&json!(binding)))
        .unwrap()
        .unwrap()
}

fn legacy(root: &Path, port: u16) {
    write(
        root,
        "legacy",
        json!({"enabled":true,"model":"Legacy","adapter":"edgeinstant","port":port}),
    );
}

fn bindings(result: &crate::api::v1::voice_services::ListResult) -> Vec<(&str, &str)> {
    result
        .services
        .iter()
        .map(|row| (row.id.as_str(), row.binding.as_str()))
        .collect()
}

#[tokio::test]
async fn mixed_registry_preserves_the_deployed_store_and_bindings_across_restart() {
    use std::io::Write;

    let root = private_tempdir();
    legacy(root.path(), 18741);
    register(root.path(), "desk", "Desk", 18742);
    let legacy_store = root.path().join("voice-bindings.json");
    let deployed_document = concat!(
        r#"{"version":1,"entries":{"desk":{"identity":{"edgeinstant_port":18742},"binding":"#,
        r#""3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8"},"legacy":{"identity":{"edgeinstant_port":18741},"binding":"#,
        r#""1f62edab-01f4-4a22-abad-4f243f83c3ed"}}}"#,
    );
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&legacy_store)
        .unwrap()
        .write_all(deployed_document.as_bytes())
        .unwrap();

    register_build(root.path(), "sample", 18742);
    let expected = VoiceService::load(root.path())
        .list("upgraded", false)
        .await;
    assert_eq!(
        bindings(&expected)[..2],
        [
            ("desk", "3c3c94b7-0169-4adf-bf97-2bfb9e42b8f8"),
            ("legacy", "1f62edab-01f4-4a22-abad-4f243f83c3ed"),
        ],
    );
    assert_eq!(expected.services[2].adapter, "build");
    assert_ne!(expected.services[2].binding, expected.services[0].binding);
    assert!(!expected.registration_error);
    let marked = fs::read(&legacy_store).unwrap();
    assert!(marked.starts_with(deployed_document.as_bytes()));
    assert!(marked[deployed_document.len()..]
        .iter()
        .all(u8::is_ascii_whitespace));
    assert_eq!(
        fs::metadata(root.path().join("voice-bindings-v1.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o7777,
        0o600,
    );
    assert_eq!(
        bindings(
            &VoiceService::load(root.path())
                .list("restarted", false)
                .await
        ),
        bindings(&expected),
    );
    assert_eq!(fs::read(&legacy_store).unwrap(), marked);
}

#[tokio::test]
async fn each_observed_adapter_switch_retires_the_previous_binding_at_the_same_address() {
    let root = private_tempdir();
    register(root.path(), "desk", "Desk", 18742);
    register(root.path(), "lab", "Lab", 18743);
    let service = VoiceService::load(root.path());
    let original = service.list("old", false).await;
    let old = &original.services[0].binding;
    let original_request = destination("desk", old);
    let active = service.select(Some(&original_request), None).unwrap();
    let legacy_store = root.path().join("voice-bindings.json");

    register_build(root.path(), "desk", 18742);
    let changed = service.list("old", false).await;
    let build = &changed.services[0].binding;
    assert_eq!(changed.services[0].adapter, "build");
    assert_ne!(build, old);
    assert_eq!(changed.services[1], original.services[1]);
    assert_eq!(
        active.ensure_current(),
        Err(VoiceRefusal::DestinationChanged)
    );
    assert!(matches!(
        service.select(Some(&original_request), None),
        Err(VoiceRefusal::DestinationChanged)
    ));
    // The deployed reader still recognizes every entry in its original store.
    let disk: Value = serde_json::from_slice(&fs::read(legacy_store).unwrap()).unwrap();
    assert_eq!(disk["entries"].as_object().unwrap().len(), 1);
    assert_eq!(
        disk["entries"]["lab"]["identity"],
        json!({"edgeinstant_port":18743})
    );
    assert_eq!(
        disk["entries"]["lab"]["binding"],
        original.services[1].binding
    );
    drop(service);

    let service = VoiceService::load(root.path());
    let build_request = destination("desk", build);
    let active_build = service.select(Some(&build_request), None).unwrap();
    register(root.path(), "desk", "Desk", 18742);
    let returned = service.list("new", false).await;
    assert_eq!(returned.services[0].adapter, "edgeinstant");
    assert_ne!(&returned.services[0].binding, old);
    assert_ne!(&returned.services[0].binding, build);
    assert_eq!(
        active_build.ensure_current(),
        Err(VoiceRefusal::DestinationChanged)
    );
    drop(service);

    register_build(root.path(), "desk", 18742);
    let final_list = VoiceService::load(root.path()).list("newer", false).await;
    assert_eq!(final_list.services[0].adapter, "build");
    assert_ne!(&final_list.services[0].binding, build);
    assert_eq!(final_list.services[1], original.services[1]);
}

#[tokio::test]
async fn a_fault_retiring_the_old_binding_defers_only_the_affected_adapter_switch() {
    let root = private_tempdir();
    register(root.path(), "desk", "Desk", 18742);
    register(root.path(), "lab", "Lab", 18743);
    register_build(root.path(), "sample", 18744);
    let service = VoiceService::load(root.path());
    let original = service.list("epoch", false).await;
    let store = root.path().join("voice-bindings.json");
    fs::set_permissions(&store, fs::Permissions::from_mode(0o640)).unwrap();

    register_build(root.path(), "desk", 18742);
    let fault = service.list("epoch", false).await;
    assert!(fault.registration_error);
    assert_eq!(fault.services, &original.services[1..]);
    let build_store: Value =
        serde_json::from_slice(&fs::read(root.path().join("voice-bindings-v1.json")).unwrap())
            .unwrap();
    assert!(build_store["entries"].get("desk").is_none());

    register(root.path(), "desk", "Desk", 18742);
    assert_eq!(service.list("epoch", false).await.services, fault.services);
    fs::set_permissions(&store, fs::Permissions::from_mode(0o600)).unwrap();
    let recovered = service.list("epoch", false).await;
    assert!(!recovered.registration_error);
    assert_ne!(recovered.services[0].binding, original.services[0].binding);
    assert_eq!(recovered.services[1..], original.services[1..]);
}

#[tokio::test]
async fn brief_registration_faults_preserve_each_binding_but_invalidate_active_selections() {
    for (fault, expected_ids) in [
        ("control", &["alpha", "beta"][..]),
        ("half written", &["beta"][..]),
        ("public file", &["beta"][..]),
        ("public directory", &[][..]),
        ("unreadable directory", &[][..]),
        ("too many registrations", &[][..]),
    ] {
        let root = private_tempdir();
        register(root.path(), "alpha", "Alpha", 18371);
        register(root.path(), "beta", "Beta", 18372);
        if fault == "too many registrations" {
            for index in 0..30 {
                register(root.path(), &format!("extra-{index}"), "Extra", 18373);
            }
        }
        let service = VoiceService::load(root.path());
        let original = service.list("epoch", false).await;
        let alpha = destination("alpha", &original.services[0].binding);
        let beta = destination("beta", &original.services[1].binding);
        let active_alpha = service.select(Some(&alpha), None).unwrap();
        let active_beta = service.select(Some(&beta), None).unwrap();
        let directory = root.path().join("voice.d");
        let file = directory.join("alpha.json");
        match fault {
            "control" => {}
            "half written" => fs::write(&file, br#"{"version":"#).unwrap(),
            "public file" => fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap(),
            "public directory" => {
                fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap()
            }
            "unreadable directory" => {
                fs::set_permissions(&directory, fs::Permissions::from_mode(0o000)).unwrap()
            }
            "too many registrations" => register(root.path(), "overflow", "Extra", 18373),
            _ => unreachable!(),
        }
        let during = service.list("epoch", false).await;
        assert_eq!(during.registration_error, fault != "control", "{fault}");
        assert_eq!(
            during
                .services
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            expected_ids,
            "{fault}"
        );
        for (id, request, active) in [
            ("alpha", &alpha, &active_alpha),
            ("beta", &beta, &active_beta),
        ] {
            let visible = expected_ids.contains(&id);
            assert_eq!(active.ensure_current().is_ok(), visible, "{fault}: {id}");
            assert_eq!(
                service.select(Some(request), None).is_ok(),
                visible,
                "{fault}: {id}"
            );
        }

        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        register(root.path(), "alpha", "Alpha", 18371);
        if fault == "too many registrations" {
            fs::remove_file(directory.join("overflow.json")).unwrap();
        }
        let restored = service.list("epoch", false).await;
        assert!(!restored.registration_error, "{fault}");
        assert_eq!(bindings(&restored), bindings(&original), "{fault}");
        assert!(service.select(Some(&alpha), None).is_ok(), "{fault}");
        assert_eq!(
            active_alpha.ensure_current().is_ok(),
            fault == "control",
            "{fault}"
        );
    }
}

#[tokio::test]
async fn a_refused_registration_rotates_after_endpoint_change_or_observed_removal() {
    for removed in [false, true] {
        let root = private_tempdir();
        register(root.path(), "alpha", "Alpha", 18371);
        let service = VoiceService::load(root.path());
        let original = service.list("epoch", false).await;
        let selected = destination("alpha", &original.services[0].binding);
        let file = root.path().join("voice.d/alpha.json");
        fs::write(&file, "").unwrap();
        let refused = service.list("epoch", false).await;
        assert!(refused.registration_error);
        assert!(refused.services.is_empty());
        if removed {
            fs::remove_file(file).unwrap();
            let absent = service.list("epoch", false).await;
            assert!(!absent.registration_error);
            assert!(absent.services.is_empty());
        }
        register(
            root.path(),
            "alpha",
            "Alpha",
            if removed { 18371 } else { 18372 },
        );
        let restored = service.list("epoch", false).await;
        assert_ne!(bindings(&restored), bindings(&original));
        assert!(matches!(
            service.select(Some(&selected), None),
            Err(VoiceRefusal::DestinationChanged)
        ));
    }
}

#[tokio::test]
async fn restarting_during_a_file_or_directory_refusal_keeps_saved_choices() {
    for refuse_directory in [false, true] {
        let root = private_tempdir();
        register(root.path(), "alpha", "Alpha", 18371);
        legacy(root.path(), 18372);
        let service = VoiceService::load(root.path());
        let original = service.list("epoch", false).await;
        let directory = root.path().join("voice.d");
        if refuse_directory {
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
        } else {
            fs::write(directory.join("alpha.json"), "").unwrap();
            fs::write(root.path().join("voice.json"), "").unwrap();
        }
        let during = service.list("epoch", false).await;
        assert!(during.registration_error);
        drop(service);
        let restarted = VoiceService::load(root.path());
        assert_eq!(
            bindings(&restarted.list("new-epoch", false).await),
            bindings(&during)
        );
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
        register(root.path(), "alpha", "Alpha", 18371);
        legacy(root.path(), 18372);
        let restored = restarted.list("new-epoch", false).await;
        assert_eq!(bindings(&restored), bindings(&original));
    }
}

#[tokio::test]
async fn disabling_legacy_keeps_its_binding_but_requires_a_fresh_legacy_offer() {
    let root = private_tempdir();
    legacy(root.path(), 18372);
    let service = VoiceService::load(root.path());
    let before = service.list("epoch", false).await;
    let offer = service.advertise(&mut json!({"capabilities":[]})).unwrap();
    write(root.path(), "legacy", json!({"enabled":false}));
    let disabled = service.list("epoch", false).await;
    assert!(disabled.services.is_empty());
    assert!(!disabled.registration_error);
    assert!(offer.ensure_current().is_err());

    legacy(root.path(), 18372);
    let after = service.list("epoch", false).await;
    assert_eq!(bindings(&after), bindings(&before));
    assert!(service.select(None, Some(&offer)).is_err());
}

#[tokio::test]
async fn legacy_and_selected_services_get_the_full_start_readiness_budget() {
    for is_legacy in [true, false] {
        let root = private_tempdir();
        let (port, provider) = synthetic_provider_with_ready_delay(Duration::from_secs(2)).await;
        if is_legacy {
            legacy(root.path(), port);
        } else {
            register(root.path(), "alpha", "Alpha", port);
        }
        let service = VoiceService::load(root.path());
        let selection = if is_legacy {
            let offer = service.advertise(&mut json!({"capabilities":[]})).unwrap();
            service.select(None, Some(&offer)).unwrap()
        } else {
            let result = service.list("epoch", false).await;
            let row = &result.services[0];
            service
                .select(Some(&destination(&row.id, &row.binding)), None)
                .unwrap()
        };
        timeout(
            Duration::from_secs(6),
            start_test_stream(&service, selection),
        )
        .await
        .unwrap();
        drop(provider.await.unwrap());
    }
}

#[tokio::test]
async fn discovery_keeps_its_short_readiness_deadline() {
    let root = private_tempdir();
    let (port, provider) = synthetic_provider_with_ready_delay(Duration::from_secs(2)).await;
    register(root.path(), "alpha", "Alpha", port);
    let result = VoiceService::load(root.path()).list("epoch", true).await;
    assert_eq!(result.services[0].state, ServiceState::NotRunning);
    provider.abort();
    assert!(matches!(provider.await, Err(error) if error.is_cancelled()));
}

#[tokio::test]
async fn checked_list_finishes_with_partial_observations_when_31_services_are_silent() {
    let root = private_tempdir();
    let (fast, provider) = synthetic_provider_with_ready_delay(Duration::ZERO).await;
    let silent = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let silent_port = silent.local_addr().unwrap().port();
    register(root.path(), "alpha", "Fast", fast);
    for index in 0..31 {
        register(
            root.path(),
            &format!("silent-{index:02}"),
            "Silent",
            silent_port,
        );
    }

    let service = VoiceService::load(root.path());
    let before = service.list("epoch", false).await;
    let checked = timeout(Duration::from_secs(4), service.list("epoch", true))
        .await
        .expect("a checked list must finish within the client's four-second budget");
    assert_eq!(bindings(&checked), bindings(&before));
    assert!(checked.revision > before.revision);
    assert_eq!(checked.services[0].state, ServiceState::Ready);
    let silent_rows = &checked.services[1..];
    assert!(silent_rows
        .iter()
        .any(|row| row.state == ServiceState::NotRunning));
    assert_eq!(silent_rows.last().unwrap().state, ServiceState::Unchecked);
    assert!(silent_rows.last().unwrap().checked_at.is_none());
    provider.abort();
    assert!(matches!(provider.await, Err(error) if error.is_cancelled()));
}

#[tokio::test]
async fn a_binding_store_fault_keeps_unchanged_sessions_but_refuses_new_identities() {
    for unsafe_mode in [false, true] {
        let root = private_tempdir();
        register(root.path(), "alpha", "Alpha", 18371);
        register(root.path(), "beta", "Beta", 18372);
        legacy(root.path(), 18373);
        let service = VoiceService::load(root.path());
        let original = service.list("epoch", false).await;
        let requests = original
            .services
            .iter()
            .map(|row| destination(&row.id, &row.binding))
            .collect::<Vec<_>>();
        let active = requests
            .iter()
            .map(|request| service.select(Some(request), None).unwrap())
            .collect::<Vec<_>>();
        let store = root.path().join("voice-bindings.json");
        let original_bytes = fs::read(&store).unwrap();
        let (broken_bytes, broken_mode) = if unsafe_mode {
            (original_bytes.as_slice(), 0o644)
        } else {
            (b"private-broken-store-marker".as_slice(), 0o600)
        };
        fs::write(&store, broken_bytes).unwrap();
        fs::set_permissions(&store, fs::Permissions::from_mode(broken_mode)).unwrap();

        let during = service.list("epoch", false).await;
        assert!(during.registration_error);
        assert_eq!(bindings(&during), bindings(&original));
        for (request, selection) in requests.iter().zip(&active) {
            assert!(selection.ensure_current().is_ok());
            assert!(service.select(Some(request), None).is_ok());
        }

        register(root.path(), "alpha", "Moved", 18374);
        fs::remove_file(root.path().join("voice.d/beta.json")).unwrap();
        let changed = service.list("epoch", false).await;
        assert_eq!(bindings(&changed).as_slice(), &bindings(&original)[2..]);
        for (request, selection) in requests[..2].iter().zip(&active[..2]) {
            assert!(selection.ensure_current().is_err());
            assert!(service.select(Some(request), None).is_err());
        }
        assert!(active[2].ensure_current().is_ok());
        register(root.path(), "beta", "Beta", 18372);
        register(root.path(), "gamma", "New", 18375);
        assert_eq!(service.list("epoch", false).await, changed);
        assert_eq!(fs::read(&store).unwrap(), broken_bytes);
        assert_eq!(
            fs::metadata(&store).unwrap().permissions().mode() & 0o777,
            broken_mode
        );

        let cold = VoiceService::load(root.path())
            .list("new-epoch", false)
            .await;
        assert!(cold.registration_error);
        assert!(cold.services.is_empty());
        assert_eq!(fs::read(&store).unwrap(), broken_bytes);

        fs::set_permissions(&store, fs::Permissions::from_mode(0o600)).unwrap();
        fs::write(&store, &original_bytes).unwrap();
        let recovered = service.list("epoch", false).await;
        assert!(!recovered.registration_error);
        assert_eq!(recovered.services.len(), 4);
        assert_eq!(recovered.services[3].binding, original.services[2].binding);
        for request in &requests[..2] {
            assert!(matches!(
                service.select(Some(request), None),
                Err(VoiceRefusal::DestinationChanged)
            ));
        }
    }
}

#[tokio::test]
async fn reloads_empty_and_partial_registries_and_pins_each_identity() {
    let root = private_tempdir();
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
    let root = private_tempdir();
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
    let root = private_tempdir();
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

#[test]
fn compatible_v1_readiness_recovers_a_previously_incompatible_row() {
    use super::{Adapter, Endpoint, Entry, Observation, VoiceConfig};
    use std::time::Instant;
    use uuid::Uuid;

    for (adapter, expected) in [
        (Adapter::Build, ServiceState::Ready),
        (Adapter::Edgeinstant, ServiceState::Incompatible),
    ] {
        let config = VoiceConfig {
            model: "Desk".into(),
            adapter,
            endpoint: Endpoint::Port(18742),
        };
        let mut entry = Entry::replace("desk", None, config, Some(Uuid::new_v4()));
        entry.observe(
            Observation::new(ServiceState::Incompatible, Instant::now()),
            false,
        );
        entry.observe(Observation::new(ServiceState::Ready, Instant::now()), true);
        assert_eq!(entry.row("desk").unwrap().state, expected);
    }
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
    let root = private_tempdir();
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
