use super::*;
use crate::execution::FrameHandler;
use crate::http::connections::Direct;
use crate::http::discovery::unix_now;
use crate::http::test_time::with_manual_time;
use crate::timing::FrameClock;
use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use rcgen::{BasicConstraints, Certificate, CertificateParams, IsCa, KeyPair, KeyUsagePurpose};
use serde_json::{json, Value};
use std::io::Write;
use std::net::SocketAddr;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

const ISSUER: &str = "https://issuer.example";
const DEADLINE: Duration = Duration::from_secs(12);

#[tokio::test]
async fn name_only_edit_verifies_the_new_name_on_the_live_listener() {
    use crate::http::connections::{cli, owner, probe, Connections};
    let directory = crate::test_support::private_tempdir();
    let root = directory.path();
    let ca = TestCa::new(root.join("ca.pem"));
    let mut issuer = Issuer::start().await;
    let mut live = Listener::start(
        &directory,
        &ca,
        &issuer,
        "home.example.test",
        "127.0.0.1",
        false,
    );
    let epoch = issuer.next(&live, true).await.acknowledge();
    live.wait_ready(true).await;

    let bind = live.address.to_string();
    let args = [
        "profile",
        "add",
        "--label",
        "Home",
        "--bind",
        &bind,
        "--cert",
        live.cert_path.to_str().unwrap(),
        "--key",
        live.key_path.to_str().unwrap(),
        "--ca",
        ca.path.to_str().unwrap(),
    ]
    .map(str::to_owned);
    cli::run(root, &args).unwrap();
    let mut saved = Connections::load(root).unwrap();
    saved.direct.push(live.route.clone());
    saved.commit(root).unwrap();
    let list = owner::apply(root, json!({"action": "list"})).unwrap();
    let request = json!({
        "action": "test", "id": live.route.id, "revision": list["revision"],
        "profile_id": list["profiles"][0]["id"],
        "origin": format!("https://localhost:{}", live.address.port()),
    });
    let (draft, target) = owner::stage(root, request.clone()).unwrap();
    assert_eq!(target, probe::Listener::Running);
    assert_eq!(
        probe::check(draft.clone(), target).await,
        json!({"ok":true})
    );
    let check = probe::diagnose(
        draft,
        target,
        crate::execution::session::Opening::testing(),
        ISSUER,
    )
    .await;
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve("localhost", live.address)
        .resolve("home.example.test", live.address)
        .timeout(DEADLINE)
        .tls_certs_only([reqwest::Certificate::from_der(ca.cert.der()).unwrap()])
        .build()
        .unwrap();
    let path = format!(
        "/.well-known/build-bridge/check/{}",
        check["probe"].as_str().unwrap()
    );
    // The new authority is valid only on the single-use image route.
    let wrong = client
        .get(format!("{}{path}", live.origin))
        .header("Origin", ISSUER)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 404);
    let answer = client
        .get(format!("{}{path}", request["origin"].as_str().unwrap()))
        .header("Origin", ISSUER)
        .send()
        .await
        .unwrap();
    assert_eq!(answer.status(), 200);
    let mut invalid = request.clone();
    invalid["origin"] = json!(format!(
        "https://wrong.example.test:{}",
        live.address.port()
    ));
    assert!(owner::stage(root, invalid).is_err());
    assert_eq!(
        Connections::load(root).unwrap().direct[0].settings.origin,
        live.origin
    );
    live.assert_serves(&ca, &live.leaf, &epoch).await;
    let mut edit = request;
    edit["action"] = json!("edit");
    edit["accept_direct"] = json!(true);
    let saved = owner::apply(root, edit.clone()).unwrap();
    assert_eq!(saved["addresses"][0]["origin"], edit["origin"]);
    assert_eq!(saved["addresses"][0]["id"], live.route.id);
    // Committing settings must not stop the original listener inline.
    // Reconciliation owns the subsequent epoch change and replacement.
    live.assert_serves(&ca, &live.leaf, &epoch).await;
    live.stop(&mut issuer).await;
}

#[tokio::test]
async fn live_leaf_rotation_registers_before_serving_and_leaves_sibling_ready() {
    let directory = tempfile::tempdir().unwrap();
    let ca = TestCa::new(directory.path().join("ca.pem"));
    let mut issuer = Issuer::start().await;
    let mut primary = Listener::start(&directory, &ca, &issuer, "localhost", "127.0.0.1", false);
    let initial = issuer.next(&primary, true).await;
    primary.assert_reserved().await;
    let original_epoch = initial.acknowledge();
    primary.wait_ready(true).await;
    assert!(crate::http::connections::probe::reached(primary.route.clone(), true).await);
    primary
        .assert_serves(&ca, &primary.leaf, &original_epoch)
        .await;

    let mut sibling = Listener::start_with_identity(
        &directory,
        &ca,
        &issuer,
        "[::1]",
        "::1",
        false,
        primary.identity.clone(),
    );
    let sibling_epoch = issuer.next(&sibling, true).await.acknowledge();
    sibling.wait_ready(true).await;

    let renewed = ca.leaf("localhost");
    replace(&primary.cert_path, renewed.cert.pem().as_bytes());
    assert!(
        tokio::time::timeout(Duration::from_millis(1250), issuer.requests.recv())
            .await
            .is_err(),
        "a partial certificate replacement must never register"
    );
    assert!(*primary.ready.borrow());
    primary
        .assert_serves(&ca, &primary.leaf, &original_epoch)
        .await;

    replace(
        &primary.key_path,
        renewed.key_pair.serialize_pem().as_bytes(),
    );
    let renewal = issuer.next(&primary, true).await;
    assert_ne!(renewal.epoch(), original_epoch);
    assert!(renewal.claims["previous_endpoint_epochs"]
        .as_array()
        .unwrap()
        .contains(&json!(original_epoch)));
    primary.wait_ready(false).await;
    primary.assert_reserved().await;
    assert!(*sibling.ready.borrow());
    sibling
        .assert_serves(&ca, &sibling.leaf, &sibling_epoch)
        .await;

    let renewed_epoch = renewal.acknowledge();
    primary.wait_ready(true).await;
    primary.assert_serves(&ca, &renewed, &renewed_epoch).await;
    sibling
        .assert_serves(&ca, &sibling.leaf, &sibling_epoch)
        .await;

    primary.stop(&mut issuer).await;
    sibling.stop(&mut issuer).await;
}

#[tokio::test(start_paused = true)]
async fn shutdown_timeout_preserves_the_pending_withdrawal_for_reconciliation() {
    with_manual_time(async {
        let directory = tempfile::tempdir().unwrap();
        let ca = TestCa::new(directory.path().join("ca.pem"));
        let mut issuer = Issuer::start().await;
        let mut listener =
            Listener::start(&directory, &ca, &issuer, "localhost", "127.0.0.1", false);
        let epoch = issuer.next(&listener, true).await.acknowledge();
        listener.wait_ready(true).await;

        // Withhold the answer until the bounded shutdown has finished.
        listener.shutdown.send_replace(true);
        let pending = issuer.next(&listener, false).await;
        tokio::time::advance(Duration::from_secs(6)).await;
        (&mut listener.task).await.unwrap().unwrap();
        listener.assert_not_listening().await;
        let saved = EndpointRecord::current(&listener.state_path)
            .unwrap()
            .unwrap();
        assert!(!saved.enabled);
        assert_eq!(saved.registered_epoch.as_deref(), Some(epoch.as_str()));
        assert_eq!(saved.endpoint_epoch, pending.epoch());
        drop(pending);

        // The next reconciliation must submit the same disabled generation.
        let base = issuer.base.clone();
        let reconcile = deactivate(&listener.identity, &listener.state_path, |signer| {
            Ok(EndpointRegistrar::with_test_endpoint(signer, base))
        });
        let (result, acknowledged) = tokio::join!(reconcile, async {
            issuer.next(&listener, false).await.acknowledge()
        });
        result.unwrap();
        assert_eq!(acknowledged, saved.endpoint_epoch);
    })
    .await;
}

#[tokio::test]
async fn offline_expiry_fences_serving_and_reconciles_a_lost_withdrawal() {
    expiry_and_renewal(false).await;
}

#[tokio::test]
async fn imported_private_ca_serves_renews_and_stops_at_expiry() {
    expiry_and_renewal(true).await;
}

async fn expiry_and_renewal(imported: bool) {
    let directory = tempfile::tempdir().unwrap();
    let ca = TestCa::new(directory.path().join("ca.pem"));
    let mut issuer = Issuer::start().await;
    let mut listener =
        Listener::start(&directory, &ca, &issuer, "127.0.0.1", "127.0.0.1", imported);
    let epoch = issuer.next(&listener, true).await.acknowledge();
    listener.wait_ready(true).await;
    listener.assert_serves(&ca, &listener.leaf, &epoch).await;

    let near_expiry = time::OffsetDateTime::now_utc() + time::Duration::seconds(6);
    let expiring = ca.issue("127.0.0.1", Some(near_expiry));
    listener.install(&expiring);
    let short_epoch = issuer.next(&listener, true).await.acknowledge();
    listener.wait_ready(true).await;
    listener.assert_serves(&ca, &expiring, &short_epoch).await;
    // Neither a wrong SAN nor an incomplete pair can extend the serving lifetime.
    if imported {
        listener.install(&ca.leaf("wrong.example"));
    } else {
        std::fs::remove_file(&listener.key_path).unwrap();
    }
    check_expiry_and_recovery(listener, issuer, &ca, near_expiry).await;
}

async fn check_expiry_and_recovery(
    mut listener: Listener,
    mut issuer: Issuer,
    ca: &TestCa,
    near_expiry: time::OffsetDateTime,
) {
    let pending = issuer.next(&listener, false).await;
    assert!(time::OffsetDateTime::now_utc() >= near_expiry.replace_nanosecond(0).unwrap());
    listener.wait_ready(false).await;
    listener.assert_not_listening().await;
    let uncertain = pending.epoch().to_owned();
    drop(pending);
    let retry = issuer.next(&listener, false).await;
    assert_eq!(retry.epoch(), uncertain);
    listener.assert_not_listening().await;

    let recovered = ca.leaf("127.0.0.1");
    listener.install(&recovered);
    let registration = issuer.next(&listener, true).await;
    assert!(registration.claims["previous_endpoint_epochs"]
        .as_array()
        .unwrap()
        .contains(&json!(uncertain)));
    listener.assert_reserved().await;
    let epoch = registration.acknowledge();
    listener.wait_ready(true).await;
    listener.assert_serves(ca, &recovered, &epoch).await;
    listener.stop(&mut issuer).await;
}

struct TestCa {
    cert: Certificate,
    key: KeyPair,
    path: PathBuf,
}

impl TestCa {
    fn new(path: PathBuf) -> Self {
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        let key = KeyPair::generate().unwrap();
        let cert = params.self_signed(&key).unwrap();
        replace(&path, cert.pem().as_bytes());
        Self { cert, key, path }
    }

    fn leaf(&self, host: &str) -> rcgen::CertifiedKey {
        self.issue(host, None)
    }

    fn issue(&self, host: &str, expires: Option<time::OffsetDateTime>) -> rcgen::CertifiedKey {
        let host = host.trim_start_matches('[').trim_end_matches(']');
        let mut names = vec![host.to_owned()];
        if host == "home.example.test" {
            names.push("localhost".to_owned());
        }
        let mut params = CertificateParams::new(names).unwrap();
        if let Some(expiry) = expires {
            params.not_after = expiry;
        }
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
        let key_pair = KeyPair::generate().unwrap();
        let cert = params.signed_by(&key_pair, &self.cert, &self.key).unwrap();
        rcgen::CertifiedKey { cert, key_pair }
    }
}

struct Listener {
    route: Direct,
    option_id: Option<String>,
    identity: StoredIdentity,
    address: SocketAddr,
    origin: String,
    state_path: PathBuf,
    cert_path: PathBuf,
    key_path: PathBuf,
    leaf: rcgen::CertifiedKey,
    shutdown: watch::Sender<bool>,
    ready: watch::Receiver<bool>,
    task: JoinHandle<Result<(), String>>,
}

impl Listener {
    fn start(
        directory: &tempfile::TempDir,
        ca: &TestCa,
        issuer: &Issuer,
        host: &str,
        bind: &str,
        imported: bool,
    ) -> Self {
        let mut identity = crate::identity::generate("live renewal test");
        identity.approved = true;
        identity.approved_by = Some(ISSUER.into());
        Self::start_with_identity(directory, ca, issuer, host, bind, imported, identity)
    }

    fn start_with_identity(
        directory: &tempfile::TempDir,
        ca: &TestCa,
        issuer: &Issuer,
        host: &str,
        bind: &str,
        imported: bool,
        identity: StoredIdentity,
    ) -> Self {
        let id = uuid::Uuid::new_v4().to_string();
        let device_dir = directory.path().join(&id);
        std::fs::create_dir(&device_dir).unwrap();
        let cert_path = device_dir.join("cert.pem");
        let key_path = device_dir.join("key.pem");
        let state_path = device_dir.join("endpoint.json");
        let leaf = ca.leaf(host);
        replace(&cert_path, leaf.cert.pem().as_bytes());
        replace(&key_path, leaf.key_pair.serialize_pem().as_bytes());

        let address = std::net::TcpListener::bind((bind, 0))
            .unwrap()
            .local_addr()
            .unwrap();
        let origin = format!("https://{host}:{}", address.port());
        let direct = Direct {
            named: !imported,
            direct_termination: !imported,
            id: id.clone(),
            enabled: true,
            settings: HttpSettings {
                bind: address,
                origin: origin.clone(),
                tls_cert: cert_path.clone(),
                tls_key: key_path.clone(),
                allowed_origins: None,
            },
            ca: (!imported).then(|| ca.path.clone()),
            imported,
        };
        let endpoint = super::renewal::Endpoint {
            identity: identity.clone(),
            issuer: ISSUER.into(),
            web_origin: ISSUER.into(),
            state_path: state_path.clone(),
            execution: ExecutionService::new(FrameHandler::new(FrameClock::new(), |_, _, _| {
                Value::Null
            })),
            state_root: device_dir,
            test_issuer: Some(issuer.base.clone()),
        };
        let (shutdown, stopped) = watch::channel(false);
        let (ready_signal, ready) = watch::channel(false);
        let signals = HttpSignals {
            shutdown: stopped,
            ready: Some(ready_signal),
            voice: None,
        };
        let route = direct.clone();
        let task = tokio::spawn(async move { endpoint.run(direct, signals).await });
        Self {
            route,
            option_id: (!imported).then_some(id),
            identity,
            address,
            origin,
            state_path,
            cert_path,
            key_path,
            leaf,
            shutdown,
            ready,
            task,
        }
    }

    fn install(&self, next: &rcgen::CertifiedKey) {
        replace(&self.cert_path, next.cert.pem().as_bytes());
        replace(&self.key_path, next.key_pair.serialize_pem().as_bytes());
    }

    async fn wait_ready(&mut self, expected: bool) {
        tokio::time::timeout(DEADLINE, self.ready.wait_for(|ready| *ready == expected))
            .await
            .expect("readiness should follow the registration fence")
            .unwrap();
    }

    async fn assert_reserved(&self) {
        assert!(!*self.ready.borrow());
        #[cfg(not(target_os = "macos"))]
        self.assert_not_listening().await;
        #[cfg(target_os = "macos")]
        {
            // macOS can time out a connect to a bound socket before listen().
            // Compare against a real bound-only socket on the same interface,
            // without using up the pending registration's response budget.
            tokio::time::pause();
            with_manual_time(async {
                let control = tokio::net::TcpSocket::new_v4().unwrap();
                control.bind(SocketAddr::new(self.address.ip(), 0)).unwrap();
                let (reference, actual) = tokio::join!(
                    TcpStream::connect(control.local_addr().unwrap()),
                    TcpStream::connect(self.address),
                );
                let expected = reference.unwrap_err().kind();
                assert!(matches!(
                    expected,
                    std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::TimedOut
                ));
                assert_eq!(
                    actual.expect_err("listening before acknowledgment").kind(),
                    expected
                );
            })
            .await;
            tokio::time::resume();
        }
    }

    async fn assert_not_listening(&self) {
        let error = tokio::time::timeout(DEADLINE, TcpStream::connect(self.address))
            .await
            .expect("loopback connection should settle")
            .expect_err("TCP listener must be fenced before registration is acknowledged");
        assert_eq!(error.kind(), std::io::ErrorKind::ConnectionRefused);
    }

    async fn assert_serves(&self, ca: &TestCa, expected: &rcgen::CertifiedKey, epoch: &str) {
        let client = reqwest::Client::builder()
            .no_proxy()
            .resolve("localhost", self.address)
            .resolve("home.example.test", self.address)
            .http1_only()
            .timeout(DEADLINE)
            .tls_certs_only([reqwest::Certificate::from_der(ca.cert.der()).unwrap()])
            .tls_info(true)
            .build()
            .unwrap();
        let challenge_id = uuid::Uuid::new_v4().to_string();
        let response = client
            .post(format!("{}/.well-known/build-bridge", self.origin))
            .json(&json!({"challenge_id": challenge_id, "nonce": "n".repeat(43)}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let peer = response
            .extensions()
            .get::<reqwest::tls::TlsInfo>()
            .unwrap();
        assert_eq!(peer.peer_certificate(), Some(expected.cert.der().as_ref()));
        let body: Value = response.json().await.unwrap();
        let claims = verify_proof(
            &self.identity,
            &body,
            "build-http-discovery+jwt",
            &format!("{ISSUER}/api/bridge-discovery/complete"),
        );
        assert_eq!(claims["challenge_id"], challenge_id);
        assert_eq!(claims["origin"], self.origin);
        assert_eq!(claims["option_id"], json!(self.option_id));
        assert_eq!(claims["endpoint_epoch"], epoch);
        let record = EndpointRecord::current(&self.state_path).unwrap().unwrap();
        assert_eq!(record.registered_epoch.as_deref(), Some(epoch));
    }

    async fn stop(mut self, issuer: &mut Issuer) {
        // The issuer runs on this same runtime. Keep shutdown's five-second
        // budget from expiring while the test is servicing the withdrawal.
        // Certificate rotation, expiry and recovery have already run in real time.
        tokio::time::pause();
        with_manual_time(async {
            self.shutdown.send_replace(true);
            let withdrawal = issuer.next(&self, false).await;
            self.assert_not_listening().await;
            withdrawal.acknowledge();
            (&mut self.task).await.unwrap().unwrap();
        })
        .await;
        tokio::time::resume();
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.shutdown.send_replace(true);
        self.task.abort();
    }
}

fn replace(path: &Path, contents: &[u8]) {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap()).unwrap();
    file.write_all(contents).unwrap();
    file.persist(path).unwrap();
}

struct Issuer {
    base: String,
    requests: mpsc::Receiver<(Value, oneshot::Sender<Value>)>,
    task: JoinHandle<()>,
}

impl Issuer {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (sender, requests) = mpsc::channel(8);
        let app = Router::new()
            .route(
                "/api/devices/{device}/http-endpoint/challenge",
                post(challenge),
            )
            .route("/api/devices/{device}/http-endpoint", post(register))
            .with_state(sender);
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            base,
            requests,
            task,
        }
    }

    async fn next(&mut self, listener: &Listener, enabled: bool) -> PendingRegistration {
        let (body, answer) = tokio::time::timeout(DEADLINE, self.requests.recv())
            .await
            .expect("listener should submit endpoint registration")
            .unwrap();
        let audience = format!(
            "{ISSUER}/api/devices/{}/http-endpoint",
            listener.identity.device_id
        );
        let claims = verify_proof(
            &listener.identity,
            &body,
            if listener.option_id.is_some() {
                "build-http-option-registration+jwt"
            } else {
                "build-http-registration+jwt"
            },
            &audience,
        );
        assert_eq!(claims["option_id"], json!(listener.option_id));
        assert_eq!(claims["enabled"], enabled);
        assert_eq!(claims["origin"], listener.origin);
        assert_eq!(claims["iss"], listener.identity.device_id);
        PendingRegistration { claims, answer }
    }
}

impl Drop for Issuer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct PendingRegistration {
    claims: Value,
    answer: oneshot::Sender<Value>,
}

impl PendingRegistration {
    fn epoch(&self) -> &str {
        self.claims["endpoint_epoch"].as_str().unwrap()
    }

    fn acknowledge(self) -> String {
        let epoch = self.epoch().to_owned();
        self.answer
            .send(json!({
                "origin": self.claims["origin"],
                "endpoint_epoch": epoch,
                "enabled": self.claims["enabled"],
                "option_id": self.claims["option_id"],
            }))
            .unwrap();
        epoch
    }
}

async fn challenge() -> Json<Value> {
    Json(json!({
        "challenge_id": "registration-fixture",
        "http_options": true,
        "nonce": "registration-nonce",
        "expires_at": unix_now().unwrap() + 60,
    }))
}

async fn register(
    State(requests): State<mpsc::Sender<(Value, oneshot::Sender<Value>)>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let (answer, pending) = oneshot::channel();
    requests.send((body, answer)).await.unwrap();
    Json(pending.await.unwrap_or(Value::Null))
}

fn verify_proof(identity: &StoredIdentity, body: &Value, purpose: &str, audience: &str) -> Value {
    let proof = body["proof"].as_str().unwrap();
    let header = jsonwebtoken::decode_header(proof).unwrap();
    assert_eq!(header.typ.as_deref(), Some(purpose));
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::EdDSA);
    validation.set_audience(&[audience]);
    let public = STANDARD_NO_PAD
        .decode(identity.identity_public_key_b64.trim_end_matches('='))
        .unwrap();
    jsonwebtoken::decode::<Value>(
        proof,
        &jsonwebtoken::DecodingKey::from_ed_der(&public),
        &validation,
    )
    .unwrap()
    .claims
}
