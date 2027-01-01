use super::{catalog, startup_address, Error};
use crate::harness::dynamic_catalog::{Auth, Discovery, SelectionError};

#[test]
fn stable_version_gate_starts_at_the_verified_release() {
    for (version, supported) in [
        ("0.0.0-dev.1628", false),
        ("2.6.6", false),
        ("2.6.7", true),
        ("2.7.0-rc.1", false),
        ("2.7.0", true),
        ("3.0.0", false),
    ] {
        let version = semver::Version::parse(version).unwrap();
        assert_eq!(super::supports_version(&version), supported, "{version}");
    }
}
use serde_json::json;
use std::net::SocketAddrV4;

#[test]
fn startup_accepts_only_a_stdio_loopback_address() {
    let fixture = br#"{"url":"http://127.0.0.1:34567"}"#;
    assert_eq!(
        startup_address(fixture).unwrap(),
        "127.0.0.1:34567".parse::<SocketAddrV4>().unwrap()
    );

    for invalid in [
        r#"{"url":"http://localhost:34567"}"#,
        r#"{"url":"http://127.0.0.1:0"}"#,
        r#"{"url":"https://127.0.0.1:34567"}"#,
        r#"{"url":"http://127.0.0.1:34567/path"}"#,
        r#"{"url":"http://127.0.0.1:34567/?password=fixture"}"#,
        r#"{"url":"http://127.0.0.1:34567@127.0.0.1:2222/"}"#,
        r#"{"url":"http://127.0.0.1:34567","other":"fixture"}"#,
        "server password fixture",
    ] {
        assert_eq!(startup_address(invalid.as_bytes()), Err(Error::Startup));
    }
}

#[test]
fn catalog_admits_only_display_metadata_and_keeps_absent_models_unresolved() {
    let fixture_marker = "private-fixture-field";
    let catalog = catalog::observation(
        json!([{
            "id": "org/model:rev", "providerID": "fixture", "modelID": "upstream-rewrite",
            "name": "Test model", "limit": {"context": 4000},
            "variants": [{"id":"high","settings":{"apiKey":fixture_marker}}],
            "headers": {"authorization":fixture_marker}, "enabled":true
        }]),
        json!([{"id":"fixture","name":"Provider","integrationID":"login","settings":{"apiKey":fixture_marker}}]),
        json!([{"id":"login","name":"Account","methods":[{"type":"oauth"}],
            "connections":[{"type":"credential","id":fixture_marker}]}]),
    ).unwrap();

    let offer = catalog.initial_offer();
    assert_eq!(offer.discovery, Discovery::Ready);
    assert_eq!(offer.providers[0].auth, Auth::SignedIn);
    let model = &offer.providers[0].models[0];
    assert_eq!(model.id, "fixture/org/model:rev");
    assert_eq!(model.efforts, ["high"]);
    assert_eq!(offer.dropped_models, 0);
    assert_eq!(
        catalog.validate_selection("fixture/missing", None),
        Err(SelectionError::IncompleteCatalog)
    );
    let rendered = serde_json::to_string(&offer).unwrap();
    assert!(!rendered.contains(fixture_marker));
    assert!(!rendered.contains("upstream-rewrite"));
}

#[test]
fn reports_a_settled_empty_catalog_separately_from_invalid_metadata() {
    let empty = json!([]);
    let catalog = catalog::observation(empty.clone(), empty.clone(), empty.clone()).unwrap();
    let offer = catalog.initial_offer();
    assert_eq!(offer.discovery, Discovery::Ready);
    assert!(offer.providers.is_empty());
    assert!(catalog::observation(json!({}), empty.clone(), empty).is_err());
}

mod live;

#[tokio::test]
async fn discovery_distinguishes_settled_empty_failed_and_unsettled() {
    use std::net::SocketAddr;
    use std::time::Duration;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    let server = MockServer::start().await;
    let SocketAddr::V4(address) = *server.address() else {
        unreachable!()
    };
    let client = super::Client::new(address, "/temporary".into(), "synthetic-fixture").unwrap();
    Mock::given(method("GET"))
        .and(path("/api/plugin"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
        .mount(&server)
        .await;
    assert!(
        tokio::time::timeout(Duration::from_millis(230), client.discover())
            .await
            .is_err()
    );
    for request in server.received_requests().await.unwrap() {
        assert_eq!(request.url.path(), "/api/plugin");
    }

    server.reset().await;
    Mock::given(method("GET"))
        .and(path("/api/plugin"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "data":[{"id":"opencode.config.mcp","state":{"status":"active"}}]
        })))
        .mount(&server)
        .await;
    for endpoint in ["/api/model", "/api/provider", "/api/integration"] {
        Mock::given(method("GET"))
            .and(path(endpoint))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[]})))
            .mount(&server)
            .await;
    }
    let empty = client.discover().await.unwrap();
    assert!(empty.initial_offer().providers.is_empty());
    server.reset().await;
    Mock::given(method("GET"))
        .and(path("/api/plugin"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    assert!(matches!(client.discover().await, Err(Error::Request)));
}

#[test]
fn startup_rejects_a_fifo_without_waiting_for_a_writer() {
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Path;
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::Duration;

    let root = tempfile::tempdir().unwrap();
    let binary = root.path().join("executable-fifo");
    assert!(crate::core_dump::command("/usr/bin/mkfifo")
        .arg(&binary)
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success());

    let path = root.path().to_owned();
    let test_binary = binary.clone();
    let (report, result) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = runtime
            .block_on(super::OpenCode::start(
                &test_binary,
                &path,
                Path::new("/bin/false"),
            ))
            .err();
        let _ = report.send(error);
    });

    let result = result.recv_timeout(Duration::from_secs(2));
    if result.is_err() {
        // Release a regressed blocking open so the fixture can also exit.
        // No writer is present during the bounded validation.
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(binary);
    } else {
        worker.join().unwrap();
    }
    assert_eq!(result, Ok(Some(Error::Unavailable)));
}

#[test]
fn late_validation_cannot_spawn_a_supervisor() {
    use std::time::{Duration, Instant};

    let mut command = crate::core_dump::command("/usr/bin/true");
    let deadline = Instant::now() - Duration::from_millis(1);
    // Model filesystem validation returning once its caller has timed out.
    match super::spawn_supervisor(&mut command, deadline) {
        Err(error) => assert_eq!(error, Error::TimedOut),
        Ok(mut child) => {
            let _ = child.wait();
            panic!("the expired launch spawned a supervisor");
        }
    }
}
