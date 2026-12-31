//! Integration tests for the pairing HTTP client against a mock api (wiremock).

use std::fs;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::time::Duration;

use build_bridge::identity;
use build_bridge::pairing::{
    self, build_register_request, fetch_status, poll_until_approved, register, RetireWhen,
};
use wiremock::matchers::{method, path, path_regex};
use wiremock::{Mock, MockServer, ResponseTemplate};

fn refused_connection_endpoint() -> (socket2::Socket, String) {
    // Binding without listening refuses connections while reserving the port.
    let socket = socket2::Socket::new(
        socket2::Domain::IPV4,
        socket2::Type::STREAM,
        Some(socket2::Protocol::TCP),
    )
    .unwrap();
    let address: std::net::SocketAddr = "127.0.0.1:0".parse().unwrap();
    socket.bind(&address.into()).unwrap();
    let address = socket.local_addr().unwrap().as_socket().unwrap();
    (socket, format!("http://{address}"))
}

#[tokio::test]
async fn register_posts_signed_payload_and_succeeds() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/devices/register"))
        .respond_with(ResponseTemplate::new(201))
        .expect(1)
        .mount(&server)
        .await;

    let id = identity::generate("my-box");
    let req = build_register_request(&id, "WXYZ-4F2K").unwrap();
    let client = reqwest::Client::new();
    register(&client, &server.uri(), &req)
        .await
        .expect("registration succeeds on 2xx");

    // The mock's .expect(1) is verified on drop — confirms exactly one POST landed.
}

#[tokio::test]
async fn register_conflict_is_rejected() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/devices/register"))
        .respond_with(ResponseTemplate::new(409).set_body_string("device_id exists"))
        .mount(&server)
        .await;

    let id = identity::generate("my-box");
    let req = build_register_request(&id, "WXYZ-4F2K").unwrap();
    let client = reqwest::Client::new();
    let err = register(&client, &server.uri(), &req)
        .await
        .expect_err("409 is an error");
    assert!(matches!(err, pairing::PairingError::Rejected(_)));
}

#[tokio::test]
async fn fetch_status_parses_response() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "u1"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let status = fetch_status(&client, &server.uri(), "dev-1").await.unwrap();
    assert!(status.approved);
    assert_eq!(status.owner_user_id.as_deref(), Some("u1"));
}

#[cfg(target_os = "linux")]
async fn run_install_with_status_responses(
    responses: Vec<ResponseTemplate>,
) -> (bool, String, usize) {
    let home = tempfile::tempdir().unwrap();
    let id = identity::generate("installer-fixture");
    identity::save(
        &home.path().join(".local/state/build-dev/identity.json"),
        &id,
    )
    .unwrap();
    for (command, script) in [
        ("id", "printf '1000\\n'"),
        (
            "systemctl",
            "printf '%s\\n' \"$*\" >> \"$HOME/systemctl-calls\"",
        ),
    ] {
        let path = home.path().join(command);
        std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let server = MockServer::start().await;
    let endpoint = format!("/api/devices/{}/status", id.device_id);
    for response in responses {
        Mock::given(method("GET"))
            .and(path(endpoint.as_str()))
            .respond_with(response)
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
    }
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_build-bridge"))
        .env_clear()
        .env("HOME", home.path())
        .env("PATH", home.path())
        .env("BRIDGE_CHANNEL", "dev")
        .env("BRIDGE_API_URL", server.uri())
        .arg("install-service")
        .output()
        .await
        .unwrap();
    let calls = std::fs::read_to_string(home.path().join("systemctl-calls")).unwrap_or_default();
    let enables = calls
        .lines()
        .filter(|line| *line == "--user enable --now build-bridge-dev.service")
        .count();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        home.path()
            .join(".config/systemd/user/build-bridge-dev.service")
            .exists(),
        output.status.success(),
        "{stderr}",
    );
    if !output.status.success() {
        assert!(calls.is_empty(), "{calls}");
    }
    server.verify().await;
    (output.status.success(), stderr, enables)
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn installer_retries_unavailable_status_before_activating_once() {
    let (success, stderr, enables) = run_install_with_status_responses(vec![
        ResponseTemplate::new(503),
        ResponseTemplate::new(200)
            .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
    ])
    .await;
    assert!(success, "{stderr}");
    assert_eq!(enables, 1);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn installer_reports_last_status_after_one_retry() {
    let (success, stderr, _) = run_install_with_status_responses(vec![
        ResponseTemplate::new(503),
        ResponseTemplate::new(502),
    ])
    .await;
    assert!(!success);
    assert!(stderr.contains("502 Bad Gateway"), "{stderr}");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn installer_does_not_retry_a_definitive_status_or_long_rate_limit() {
    for (response, reason) in [
        (
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": false, "state": "unknown"})),
            "waiting for approval",
        ),
        (ResponseTemplate::new(403), "403 Forbidden"),
        (
            ResponseTemplate::new(429).insert_header("Retry-After", "60"),
            "429 Too Many Requests",
        ),
    ] {
        let (success, stderr, _) = run_install_with_status_responses(vec![response]).await;
        assert!(!success);
        assert!(stderr.contains(reason), "{stderr}");
    }
}

#[tokio::test]
async fn poll_until_approved_waits_then_returns_owner() {
    let server = MockServer::start().await;
    // First two polls: pending. Third: approved. wiremock serves mounts in order
    // using `up_to_n_times` + scoped ordering.
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(serde_json::json!({"approved": false})),
        )
        .up_to_n_times(2)
        .expect(2)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let owner = poll_until_approved(&client, &server.uri(), "dev-1", Duration::from_millis(10))
        .await
        .unwrap();
    assert_eq!(owner, "owner-9");
}

/// A busy or failing api is asked again rather than ending the pairing: the
/// human may be approving the code right now (#321).
#[tokio::test]
async fn poll_until_approved_rides_out_a_busy_api() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(429))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(503))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let owner = poll_until_approved(&client, &server.uri(), "dev-1", Duration::from_millis(10))
        .await
        .unwrap();
    assert_eq!(owner, "owner-9");
}

/// A refusal that names its `Retry-After` is not asked again before it
/// (#321 review).
#[tokio::test]
async fn poll_until_approved_waits_out_a_retry_after() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(429).insert_header("Retry-After", "1"))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let started = std::time::Instant::now();
    let owner = poll_until_approved(&client, &server.uri(), "dev-1", Duration::from_millis(10))
        .await
        .unwrap();
    assert_eq!(owner, "owner-9");
    assert!(
        started.elapsed() >= Duration::from_secs(1),
        "{:?}",
        started.elapsed()
    );
}

fn riding_out(ride_out: Duration) -> pairing::ApprovalPolls {
    pairing::ApprovalPolls::every(Duration::from_millis(10)).riding_out(ride_out)
}

/// The ingress answers 404 while the api's one pod is replaced: the pairing
/// waits for the api to come back rather than ending (#321 review).
#[tokio::test]
async fn poll_until_approved_rides_out_an_api_pod_roll() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(404))
        .up_to_n_times(3)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let owner = poll_until_approved(
        &client,
        &server.uri(),
        "dev-1",
        riding_out(Duration::from_secs(5)),
    )
    .await
    .unwrap();
    assert_eq!(owner, "owner-9");
}

/// A 404 that goes on past the ride-out is a device the api does not know.
#[tokio::test]
async fn poll_until_approved_ends_on_an_unknown_device() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(404))
        .expect(2..)
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let refused = poll_until_approved(
        &client,
        &server.uri(),
        "dev-1",
        riding_out(Duration::from_millis(200)),
    )
    .await;
    assert!(
        matches!(refused, Err(pairing::PairingError::Rejected(_))),
        "{refused:?}"
    );
}

/// No api at all — a transport error — is ridden out the same way, and ends
/// the pairing with that error once the ride-out is spent.
#[tokio::test]
async fn poll_until_approved_ends_on_an_api_gone_for_good() {
    let (_socket, gone) = refused_connection_endpoint();

    let client = reqwest::Client::new();
    let started = std::time::Instant::now();
    let refused = poll_until_approved(
        &client,
        &gone,
        "dev-1",
        riding_out(Duration::from_millis(200)),
    )
    .await;
    assert!(
        matches!(refused, Err(pairing::PairingError::Http(_))),
        "{refused:?}"
    );
    assert!(
        started.elapsed() >= Duration::from_millis(200),
        "{:?}",
        started.elapsed()
    );
}

fn not_approved(state: &str) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(serde_json::json!({"approved": false, "state": state}))
}

/// A registration the api says is gone — no such device, or revoked — is not
/// waited on for ever: a few such answers in a row end the pairing with what
/// to do (#321 review).
#[tokio::test]
async fn poll_until_approved_ends_on_a_registration_the_api_calls_gone() {
    for state in ["unknown", "revoked"] {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(not_approved(state))
            .expect(pairing::GONE_ANSWERS_BEFORE_ENDING as u64)
            .mount(&server)
            .await;

        let client = reqwest::Client::new();
        // Bounded, so a poll that never ends fails here rather than hanging.
        let ended = tokio::time::timeout(
            Duration::from_secs(10),
            poll_until_approved(&client, &server.uri(), "dev-1", Duration::from_millis(10)),
        )
        .await
        .expect("the pairing ends");
        let Err(error @ pairing::PairingError::PairingEnded(_)) = ended else {
            panic!("{state}: {ended:?}");
        };
        let message = error.to_string();
        assert!(!message.contains('\n'), "{message}");
        assert!(message.contains("build-bridge pair"), "{message}");
    }
}

/// The answers have to come in a row: a pending one between them starts the
/// count over, so a registration the api is still writing is not given up on.
#[tokio::test]
async fn poll_until_approved_gives_a_registration_a_grace() {
    let server = MockServer::start().await;
    let gone_then = |times| {
        Mock::given(method("GET"))
            .and(path_regex(r"^/api/devices/.+/status$"))
            .respond_with(not_approved("unknown"))
            .up_to_n_times(times)
    };
    gone_then(pairing::GONE_ANSWERS_BEFORE_ENDING as u64 - 1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(not_approved("pending"))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    gone_then(pairing::GONE_ANSWERS_BEFORE_ENDING as u64 - 1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "owner-9"})),
        )
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let owner = poll_until_approved(&client, &server.uri(), "dev-1", Duration::from_millis(10))
        .await
        .unwrap();
    assert_eq!(owner, "owner-9");
}

/// Anything else the api refuses is about this device, and ends the pairing.
#[tokio::test]
async fn poll_until_approved_ends_on_a_forbidden_device() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(403))
        .expect(1)
        .mount(&server)
        .await;

    let client = reqwest::Client::new();
    let refused = poll_until_approved(
        &client,
        &server.uri(),
        "dev-1",
        riding_out(Duration::from_secs(5)),
    )
    .await;
    assert!(
        matches!(refused, Err(pairing::PairingError::Rejected(_))),
        "{refused:?}"
    );
}

#[tokio::test]
async fn standalone_pair_repairs_the_default_channel_root() {
    pair_with_old_channel_permissions(PairingState::Managed).await;
}

#[tokio::test]
async fn standalone_pair_warns_and_preserves_a_custom_identity_parent() {
    pair_with_old_channel_permissions(PairingState::CustomIdentity).await;
}

#[tokio::test]
async fn standalone_pair_reports_a_symlinked_state_root_once_and_preserves_its_mode() {
    pair_with_old_channel_permissions(PairingState::Symlink).await;
}

#[derive(PartialEq, Eq)]
enum PairingState {
    Managed,
    CustomIdentity,
    Symlink,
}

async fn pair_with_old_channel_permissions(state: PairingState) {
    let home = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let channel_root = home.path().join(".local/state/build-dev");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&channel_root)
        .unwrap();
    let root = if state == PairingState::Symlink {
        let supplied = home.path().join("linked-state");
        fs::rename(&channel_root, &supplied).unwrap();
        std::os::unix::fs::symlink(&supplied, &channel_root).unwrap();
        supplied
    } else {
        channel_root.clone()
    };
    fs::set_permissions(&root, fs::Permissions::from_mode(0o775)).unwrap();
    let custom = home.path().join("supplied");
    let identity_path = if state == PairingState::CustomIdentity {
        fs::create_dir(&custom).unwrap();
        fs::set_permissions(&custom, fs::Permissions::from_mode(0o775)).unwrap();
        custom.join("identity.json")
    } else {
        root.join("identity.json")
    };

    let server = approval_with_old_permissions_restored(root.clone()).await;
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_build-bridge"));
    command
        .env_clear()
        .env("HOME", home.path())
        .env("BRIDGE_CHANNEL", "dev")
        .env("BRIDGE_API_URL", server.uri())
        .env("BRIDGE_DEVICE_NAME", "pairing-fixture")
        .arg("pair")
        .kill_on_drop(true);
    if state == PairingState::CustomIdentity {
        command.env("BRIDGE_IDENTITY_FILE", &identity_path);
    }
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .expect("pairing must finish after mock approval")
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr),
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("paired to account fixture-owner"));

    let saved = identity::load(&identity_path)
        .unwrap()
        .expect("identity is persisted");
    assert!(saved.approved);
    assert_eq!(saved.approved_by.as_deref(), Some(server.uri().as_str()));
    assert_eq!(
        fs::metadata(identity_path).unwrap().permissions().mode() & 0o7777,
        0o600
    );
    assert_paired_state_mode(state, &channel_root, &custom, &output.stderr);
    server.verify().await;
}

fn assert_paired_state_mode(
    state: PairingState,
    root: &std::path::Path,
    custom: &std::path::Path,
    stderr: &[u8],
) {
    let mode = fs::metadata(root).unwrap().permissions().mode() & 0o7777;
    if state == PairingState::Symlink {
        assert!(root.is_symlink());
        assert_eq!(mode, 0o775);
        let stderr = String::from_utf8_lossy(stderr);
        assert!(stderr.contains(&*root.to_string_lossy()), "{stderr}");
        assert_eq!(
            stderr
                .matches("permissions were left as-is because it is a symlink")
                .count(),
            1,
            "{stderr}"
        );
    } else {
        assert_eq!(mode, 0o700);
    }
    if state == PairingState::CustomIdentity {
        assert_custom_identity_warning(custom, stderr);
    }
}

async fn approval_with_old_permissions_restored(root: std::path::PathBuf) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/devices/register"))
        .respond_with(ResponseTemplate::new(201))
        .expect(1)
        .mount(&server)
        .await;
    let approved = || {
        ResponseTemplate::new(200)
            .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "fixture-owner"}))
    };
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(move |_: &wiremock::Request| {
            // Permissions can change while pairing is waiting for approval.
            fs::set_permissions(&root, fs::Permissions::from_mode(0o775)).unwrap();
            approved()
        })
        .up_to_n_times(1)
        .with_priority(1)
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(approved())
        .with_priority(2)
        .expect(1)
        .mount(&server)
        .await;
    server
}

fn assert_custom_identity_warning(custom: &std::path::Path, stderr: &[u8]) {
    assert_eq!(
        fs::metadata(custom).unwrap().permissions().mode() & 0o7777,
        0o775
    );
    let stderr = String::from_utf8_lossy(stderr);
    assert!(stderr.contains(&*custom.to_string_lossy()), "{stderr}");
    assert!(
        stderr.contains("Remove group and other write permissions"),
        "{stderr}"
    );
}

#[tokio::test]
async fn ensure_paired_uses_the_injected_pairing_code() {
    // Compose/dev automation injects a known code (BRIDGE_PAIRING_CODE) so a
    // scripted approver can complete the real pairing flow. The register payload
    // must carry the hash of exactly that code.
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/devices/register"))
        .respond_with(ResponseTemplate::new(201))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "u1"})),
        )
        .mount(&server)
        .await;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("identity.json");
    let id = identity::generate("my-box");

    let client = reqwest::Client::new();
    let out = pairing::ensure_paired(
        &client,
        &server.uri(),
        &server.uri(),
        identity::IdentityFile::at(&path),
        id,
        Duration::from_millis(10),
        Some("FIXED-CODE"),
    )
    .await
    .expect("pairing with an injected code succeeds");
    assert!(out.approved);

    let requests = server.received_requests().await.unwrap();
    let register = requests
        .iter()
        .find(|r| r.url.path() == "/api/devices/register")
        .expect("a register call landed");
    let body: serde_json::Value = serde_json::from_slice(&register.body).unwrap();
    assert_eq!(
        body["pairing_code_hash"],
        serde_json::json!(pairing::hash_pairing_code("FIXED-CODE")),
        "register must carry the injected code's hash"
    );
}

#[tokio::test]
async fn ensure_paired_short_circuits_when_already_approved() {
    // A pre-approved identity must do zero network calls. Point at a server with no
    // mounts so any request would 404 → error; success proves nothing was sent.
    let server = MockServer::start().await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("identity.json");

    let mut id = identity::generate("my-box");
    id.approved = true;

    let client = reqwest::Client::new();
    let out = pairing::ensure_paired(
        &client,
        &server.uri(),
        &server.uri(),
        identity::IdentityFile::at(&path),
        id.clone(),
        Duration::from_millis(10),
        None,
    )
    .await
    .expect("already-approved short-circuits");
    assert_eq!(out, id);
    assert_eq!(server.received_requests().await.unwrap().len(), 0);
}

// --- a stored approval the api no longer honours (#317) -------------------------

async fn api_answering_status(body: serde_json::Value) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;
    server
}

/// An identity saved in `dir`: approved by `approved_by` when there is one,
/// else still pending.
fn stored(
    dir: &tempfile::TempDir,
    approved_by: Option<&str>,
) -> (std::path::PathBuf, identity::StoredIdentity) {
    let path = dir.path().join("identity.json");
    let mut id = identity::generate("my-box");
    id.approved = approved_by.is_some();
    id.approved_by = approved_by.map(str::to_string);
    identity::save(&path, &id).unwrap();
    (path, id)
}

#[tokio::test]
async fn fetch_status_reads_the_state_and_tolerates_an_api_without_one() {
    let with_state = api_answering_status(serde_json::json!({
        "approved": false, "owner_user_id": null, "state": "revoked"
    }))
    .await;
    let without = api_answering_status(serde_json::json!({"approved": false})).await;
    let client = reqwest::Client::new();
    let revoked = fetch_status(&client, &with_state.uri(), "dev-1")
        .await
        .unwrap();
    let old_api = fetch_status(&client, &without.uri(), "dev-1")
        .await
        .unwrap();
    assert_eq!(revoked.lapse(), Some(pairing::Lapse::Revoked));
    assert_eq!(old_api.lapse(), Some(pairing::Lapse::NotApproved));
}

#[tokio::test]
async fn a_revoked_approval_is_retired_so_the_next_pairing_mints_a_new_identity() {
    let server = api_answering_status(serde_json::json!({
        "approved": false, "owner_user_id": null, "state": "revoked"
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some(&server.uri()));

    let retired = pairing::retire_lapsed_approval(
        &reqwest::Client::new(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap()
    .expect("a revoked approval is retired");

    assert_eq!(retired.lapse, pairing::Lapse::Revoked);
    assert!(
        identity::load(&path).unwrap().is_none(),
        "nothing left to load"
    );
    assert_eq!(identity::load(&retired.kept_at).unwrap(), Some(id));
    let said = words(&retired.notice(dir.path()));
    assert!(said.contains("no longer valid"), "{said}");
    assert!(said.contains("kept in ~."), "{said}");
    assert!(!said.contains("already paired"), "{said}");
}

#[tokio::test]
async fn an_approval_the_api_never_heard_of_is_retired_too() {
    let server = api_answering_status(serde_json::json!({
        "approved": false, "owner_user_id": null, "state": "unknown"
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, _) = stored(&dir, Some(&server.uri()));
    let retired = pairing::retire_lapsed_approval(
        &reqwest::Client::new(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap()
    .expect("an unknown device is retired");
    assert_eq!(retired.lapse, pairing::Lapse::Unknown);
}

#[tokio::test]
async fn an_approval_the_api_still_honours_is_left_alone() {
    let server = api_answering_status(serde_json::json!({
        "approved": true, "owner_user_id": "u1", "state": "approved"
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some(&server.uri()));
    let retired = pairing::retire_lapsed_approval(
        &reqwest::Client::new(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap();
    assert!(retired.is_none());
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// A pending identity re-registers with a fresh code on its own, and no
/// identity has nothing to retire: neither asks the api anything.
#[tokio::test]
async fn only_a_stored_approval_is_checked() {
    let server = MockServer::start().await;
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("none.json");
    let client = reqwest::Client::new();
    assert!(pairing::retire_lapsed_approval(
        &client,
        &server.uri(),
        &missing,
        RetireWhen::ApproverSays
    )
    .await
    .unwrap()
    .is_none());
    let (pending, id) = stored(&dir, None);
    assert!(pairing::retire_lapsed_approval(
        &client,
        &server.uri(),
        &pending,
        RetireWhen::ApproverSays
    )
    .await
    .unwrap()
    .is_none());
    assert_eq!(identity::load(&pending).unwrap(), Some(id));
    assert_eq!(server.received_requests().await.unwrap().len(), 0);
}

/// An api that cannot answer is not an api that said no: the identity stays.
#[tokio::test]
async fn an_unreachable_api_retires_nothing() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(503))
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some(&server.uri()));
    assert!(pairing::retire_lapsed_approval(
        &reqwest::Client::new(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays
    )
    .await
    .is_err());
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// A hung api ends in an error inside the status client's bound, never a hang,
/// and a stored approval it could not confirm stays where it is.
#[tokio::test]
async fn a_hung_api_times_out_and_retires_nothing() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": false, "state": "revoked"}))
                .set_delay(Duration::from_secs(30)),
        )
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some(&server.uri()));
    let client =
        pairing::status_client_with(Duration::from_millis(200), Duration::from_millis(300));

    let started = std::time::Instant::now();
    let outcome =
        pairing::retire_lapsed_approval(&client, &server.uri(), &path, RetireWhen::ApproverSays)
            .await;

    assert!(outcome.is_err(), "a timeout is not an answer");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// The installer's status client is bounded on both connect and the whole call.
#[test]
fn the_status_client_bounds_are_bounded() {
    assert!(pairing::STATUS_CONNECT_TIMEOUT <= Duration::from_secs(15));
    assert!(pairing::STATUS_TIMEOUT <= Duration::from_secs(60));
    assert!(pairing::STATUS_CONNECT_TIMEOUT <= pairing::STATUS_TIMEOUT);
    let _client = pairing::status_client();
}

/// Every way the api can fail to say "not approved" leaves the identity alone.
async fn assert_retires_nothing(api_url: &str) {
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some(api_url));
    let outcome = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        api_url,
        &path,
        RetireWhen::ApproverSays,
    )
    .await;
    assert!(outcome.is_err(), "{api_url}: {outcome:?}");
    assert_eq!(identity::load(&path).unwrap(), Some(id), "{api_url}");
}

#[tokio::test]
async fn a_refused_connection_retires_nothing() {
    let (_socket, gone) = refused_connection_endpoint();
    assert_retires_nothing(&gone).await;
}

#[tokio::test]
async fn a_body_that_is_not_json_retires_nothing() {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(200).set_body_string("<html>not approved</html>"))
        .mount(&server)
        .await;
    assert_retires_nothing(&server.uri()).await;
}

/// `approved` is required: if it ever gained a serde default, a body without
/// it would read as "not approved" and retire a good identity.
#[tokio::test]
async fn a_body_without_approved_retires_nothing() {
    let server =
        api_answering_status(serde_json::json!({"owner_user_id": null, "state": "revoked"})).await;
    assert_retires_nothing(&server.uri()).await;
}

/// Pairing against the wrong `BRIDGE_API_URL` retires a good identity, so the
/// message names an api that is not the default and where the old identity is
/// kept; putting it back is the README's to say (#319).
#[tokio::test]
async fn the_retire_message_names_the_api_and_where_the_old_identity_is() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "unknown"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, _) = stored(&dir, Some(&server.uri()));
    let retired = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap()
    .unwrap();
    let said = words(&retired.notice(std::path::Path::new("/nowhere")));
    assert!(said.contains(&server.uri()), "{said}");
    assert!(
        said.contains(&format!("kept in {}.", dir.path().display())),
        "{said}"
    );
    assert!(!said.contains("mv "), "{said}");
}

/// What `pair` pairs after a retire is a new device: new id, new keys.
#[tokio::test]
async fn the_identity_minted_after_a_retire_is_a_new_device() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "revoked"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, old) = stored(&dir, Some(&server.uri()));
    pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap()
    .unwrap();
    let new = identity::load_or_generate(&path, "my-box").unwrap();
    assert_ne!(new.device_id, old.device_id);
    assert_ne!(new.identity_public_key_b64, old.identity_public_key_b64);
    assert_ne!(new.transport.public_key_b64, old.transport.public_key_b64);
    assert!(!new.approved);
    assert_eq!(
        identity::load(&path).unwrap(),
        Some(new),
        "the new identity is saved"
    );
}

// --- only the api that approved an identity retires it (#320) ------------------

/// An api pointed at by a stray `BRIDGE_API_URL` — a local mock, say — is not
/// the api that approved this machine, and its "not approved" retires nothing.
#[tokio::test]
async fn another_apis_answer_retires_nothing() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "unknown"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some("https://getbuild.ing"));

    let outcome = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await;

    match outcome {
        Err(pairing::PairingError::ApprovedElsewhere { asked, approver }) => {
            assert_eq!(asked, server.uri());
            assert_eq!(approver.as_deref(), Some("https://getbuild.ing"));
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(identity::load(&path).unwrap(), Some(id));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// An identity approved before the approver was recorded was approved by the
/// default api, the only one the installer pairs with: any other api's
/// answer leaves it alone.
#[tokio::test]
async fn an_approval_from_before_the_approver_was_recorded_belongs_to_the_default_api() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "revoked"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, mut id) = stored(&dir, Some("unused"));
    id.approved_by = None;
    identity::save(&path, &id).unwrap();

    let outcome = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await;

    assert!(
        matches!(
            outcome,
            Err(pairing::PairingError::ApprovedElsewhere { approver: None, .. })
        ),
        "{outcome:?}"
    );
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// The approver is the same api with or without a trailing slash.
#[tokio::test]
async fn the_approver_is_matched_without_its_trailing_slash() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "revoked"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, _) = stored(&dir, Some(&format!("{}/", server.uri())));
    let retired = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap();
    assert!(retired.is_some());
}

/// `pair --retire` takes any api's word for it.
#[tokio::test]
async fn retire_takes_any_apis_answer() {
    let server =
        api_answering_status(serde_json::json!({"approved": false, "state": "unknown"})).await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some("https://getbuild.ing"));

    let retired = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::AnyApiSays,
    )
    .await
    .unwrap()
    .expect("retired on the operator's say-so");

    assert_eq!(identity::load(&retired.kept_at).unwrap(), Some(id));
}

/// An api that still approves the identity is no reason to refuse, whoever
/// approved it.
#[tokio::test]
async fn another_api_that_still_approves_is_no_refusal() {
    let server = api_answering_status(serde_json::json!({
        "approved": true, "owner_user_id": "u1", "state": "approved"
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some("https://getbuild.ing"));
    let retired = pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap();
    assert!(retired.is_none());
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// The approval `ensure_paired` saves names the api that gave it.
#[tokio::test]
async fn a_new_approval_records_the_api_that_gave_it() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/devices/register"))
        .respond_with(ResponseTemplate::new(201))
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": true, "owner_user_id": "u1"})),
        )
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("identity.json");

    let api = format!("{}/", server.uri());
    let out = pairing::ensure_paired(
        &reqwest::Client::new(),
        &api,
        &server.uri(),
        identity::IdentityFile::at(&path),
        identity::generate("my-box"),
        Duration::from_millis(10),
        None,
    )
    .await
    .unwrap();

    assert_eq!(out.approved_by.as_deref(), Some(server.uri().as_str()));
    assert_eq!(identity::load(&path).unwrap(), Some(out));
}

/// An identity approved before the approver was recorded stays the default
/// api's whatever another api says: that api's "approved" does not make it
/// the approver, so its next "not approved" retires nothing. Two answers
/// from a mock must not do what one could not (#320).
#[tokio::test]
async fn another_apis_approved_then_revoked_retires_nothing() {
    let server = MockServer::start().await;
    let dir = tempfile::tempdir().unwrap();
    let (path, mut id) = stored(&dir, Some("unused"));
    id.approved_by = None;
    identity::save(&path, &id).unwrap();
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "approved": true, "owner_user_id": "u1", "state": "approved"
        })))
        .up_to_n_times(1)
        .with_priority(1)
        .mount(&server)
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"^/api/devices/.+/status$"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({"approved": false, "state": "revoked"})),
        )
        .with_priority(2)
        .mount(&server)
        .await;
    let client = pairing::status_client();
    let api = server.uri();
    let ask = || pairing::retire_lapsed_approval(&client, &api, &path, RetireWhen::ApproverSays);

    assert!(ask().await.unwrap().is_none());
    assert_eq!(identity::load(&path).unwrap().as_ref(), Some(&id));

    let outcome = ask().await;
    assert!(
        matches!(
            outcome,
            Err(pairing::PairingError::ApprovedElsewhere { approver: None, .. })
        ),
        "{outcome:?}"
    );
    assert_eq!(identity::load(&path).unwrap(), Some(id));
    let files = std::fs::read_dir(dir.path()).unwrap().count();
    assert_eq!(files, 1, "nothing set aside beside identity.json");
}

/// A recorded approver is never replaced by another api that also says
/// approved.
#[tokio::test]
async fn a_recorded_approver_stays_whoever_else_approves() {
    let server = api_answering_status(serde_json::json!({
        "approved": true, "owner_user_id": "u1", "state": "approved"
    }))
    .await;
    let dir = tempfile::tempdir().unwrap();
    let (path, id) = stored(&dir, Some("https://getbuild.ing"));
    pairing::retire_lapsed_approval(
        &pairing::status_client(),
        &server.uri(),
        &path,
        RetireWhen::ApproverSays,
    )
    .await
    .unwrap();
    assert_eq!(identity::load(&path).unwrap(), Some(id));
}

/// `text` with its line breaks and indents read as single spaces, so an
/// assertion holds however the notice wraps.
fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
