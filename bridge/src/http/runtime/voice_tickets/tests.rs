mod selections;

use super::*;
use crate::execution::{session::HttpIdentity, ExecutionService, FrameHandler};
use crate::http::{auth::AuthError, listener::OutputAuthority, policy::HttpPolicy};
use crate::test_support::private_tempdir;
use crate::timing::FrameClock;
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN};
use std::net::IpAddr;
use tower::ServiceExt;

const APP: &str = "https://app.test";
const OTHER_APP: &str = "https://another.test";
const DEVICE: &str = "https://device.test";

struct Fixture {
    endpoint: String,
}

impl Default for Fixture {
    fn default() -> Self {
        Self {
            endpoint: DEVICE.into(),
        }
    }
}

#[async_trait::async_trait]
impl super::super::GrantVerifier for Fixture {
    async fn verify(
        &self,
        bearer: &str,
        _source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        let scopes = match bearer {
            "read" => vec!["bridge:read".into()],
            "write" | "rotated" | "foreign" | "unrelated" | "brief" => {
                vec!["bridge:read".into(), "bridge:write".into()]
            }
            _ => return Err(AuthError::Expired),
        };
        Ok(VerifiedAuthority {
            identity: HttpIdentity {
                issuer: "https://issuer.test".into(),
                account_id: if bearer == "unrelated" {
                    "visitor"
                } else {
                    "account"
                }
                .into(),
                device_id: "device".into(),
                family_id: if matches!(bearer, "foreign" | "unrelated") {
                    bearer
                } else {
                    "family"
                }
                .into(),
                origin: self.endpoint.clone(),
                endpoint_epoch: "endpoint".into(),
                authorization_epoch: 1,
            },
            deadline: Instant::now() + Duration::from_secs(if bearer == "brief" { 2 } else { 60 }),
            live: Arc::new(|| true),
            scopes: scopes.into(),
            credential_digest: Sha256::digest(bearer.as_bytes()).into(),
            changed: Arc::default(),
        })
    }

    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        _renewal: Option<crate::http::auth::OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        self.verify(bearer, source).await
    }
}

struct Harness {
    runtime: super::super::HttpRuntime,
    policy: HttpPolicy,
    opening: serde_json::Value,
}

impl Harness {
    async fn open() -> Self {
        Self::open_with(VoiceService::for_test(1024)).await
    }

    async fn open_with(voice: VoiceService) -> Self {
        let execution = ExecutionService::new(
            FrameHandler::new(FrameClock::new(), |_, _, _| unreachable!("no RPC"))
                .with_greeting_reads(|epoch| json!({"bridge_epoch": epoch, "capabilities": []})),
        );
        let runtime = super::super::runtime_with(execution, Arc::new(Fixture::default()))
            .with_voice(Some(Arc::new(voice)));
        let policy = HttpPolicy::new(DEVICE, &[APP.into(), OTHER_APP.into()]).unwrap();
        let response = policy
            .clone()
            .apply(runtime.router())
            .oneshot(request(
                "POST",
                "/v1/sessions",
                APP,
                "write",
                json!({"api_range": ">=3 <4"}),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let bytes = axum::body::to_bytes(response.into_body(), 65_536)
            .await
            .unwrap();
        Self {
            runtime,
            policy,
            opening: serde_json::from_slice(&bytes).unwrap(),
        }
    }

    fn session_id(&self) -> &str {
        self.opening["session_id"].as_str().unwrap()
    }

    fn generation(&self) -> &str {
        self.opening["opening_generation"].as_str().unwrap()
    }

    async fn issue(
        &self,
        tickets: &VoiceTickets,
        bearer: &str,
        origin: &str,
        generation: &str,
    ) -> HttpResult<String> {
        self.issue_body(
            tickets,
            bearer,
            origin,
            json!({"opening_generation": generation}),
        )
        .await
    }

    async fn issue_body(
        &self,
        tickets: &VoiceTickets,
        bearer: &str,
        origin: &str,
        body: serde_json::Value,
    ) -> HttpResult<String> {
        let state = &self.runtime.state;
        let mut request = request("POST", TICKET_PATH, origin, bearer, body);
        request.extensions_mut().insert(self.policy.clone());
        request.headers_mut().insert(
            "X-Build-Session",
            HeaderValue::from_str(self.session_id()).unwrap(),
        );
        let response = issue_response(
            state,
            tickets,
            &state.voice.as_ref().unwrap().service,
            request,
        )
        .await?;
        assert_eq!(response.status(), StatusCode::CREATED);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(response.into_body(), 16_384)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["opening_generation"], self.generation());
        Ok(json["ticket"].as_str().unwrap().to_owned())
    }

    fn redeem(
        &self,
        tickets: &VoiceTickets,
        token: &str,
        origin: &str,
    ) -> HttpResult<Arc<VoiceAdmission>> {
        let mut request = request("GET", VOICE_PATH, origin, "", json!(null));
        request.extensions_mut().insert(self.policy.clone());
        let bytes = URL_SAFE_NO_PAD.decode(token).unwrap().try_into().unwrap();
        tickets
            .redeem(
                &self.runtime.state,
                &bytes,
                policy::socket_origin(&request)?,
                || Ok(()),
            )
            .map(|(admission, ())| admission)
    }
}

fn request(
    method: &str,
    path: &str,
    origin: &str,
    bearer: &str,
    body: serde_json::Value,
) -> Request<Body> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(HOST, "device.test")
        .header(ORIGIN, origin)
        .header(CONTENT_TYPE, "application/json")
        .header(AUTHORIZATION, format!("Bearer {bearer}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    request.extensions_mut().insert(OutputAuthority::default());
    request
}

fn expect_refusal<T>(result: HttpResult<T>, status: StatusCode) {
    assert_eq!(result.err().expect("must refuse").status(), status);
}

#[tokio::test(start_paused = true)]
async fn tickets_are_bound_to_scope_exact_opening_and_initiating_origin() {
    let h = Harness::open().await;
    let tickets = VoiceTickets::default();
    assert_eq!(h.opening["transport"]["voice_websocket"]["version"], 1);
    expect_refusal(
        h.issue(&tickets, "read", APP, h.generation()).await,
        StatusCode::FORBIDDEN,
    );
    expect_refusal(
        h.issue(&tickets, "foreign", APP, h.generation()).await,
        StatusCode::UNAUTHORIZED,
    );
    expect_refusal(
        h.issue(&tickets, "write", APP, "old").await,
        StatusCode::UNAUTHORIZED,
    );
    expect_refusal(
        h.issue(&tickets, "write", "https://foreign.test", h.generation())
            .await,
        StatusCode::FORBIDDEN,
    );

    let first = h
        .issue(&tickets, "write", APP, h.generation())
        .await
        .unwrap();
    let next = h
        .issue(&tickets, "write", APP, h.generation())
        .await
        .unwrap();
    expect_refusal(h.redeem(&tickets, &first, APP), StatusCode::UNAUTHORIZED);
    expect_refusal(h.redeem(&tickets, &next, OTHER_APP), StatusCode::FORBIDDEN);
    let voice = h.redeem(&tickets, &next, APP).unwrap();
    assert!(!voice.local_debug);
    expect_refusal(h.redeem(&tickets, &next, APP), StatusCode::UNAUTHORIZED);
    assert!(voice.is_live());
    expect_refusal(
        h.issue(&tickets, "write", APP, h.generation()).await,
        StatusCode::CONFLICT,
    );
    assert!(voice.is_live());
}

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[tokio::test]
async fn redeemed_debug_consent_expires_with_the_exact_owner() {
    let root = private_tempdir();
    selections::set_legacy(root.path(), 1024);
    let voice = VoiceService::load(root.path());
    let inventory = voice.list("disposable", false).await;
    let legacy = &inventory.services[0];
    let h = Harness::open_with(voice).await;
    let tickets = VoiceTickets::default();
    let token = h
        .issue_body(
            &tickets,
            "write",
            APP,
            json!({
                "opening_generation": h.generation(), "service_id": legacy.id,
                "binding": legacy.binding, "local_debug": true,
            }),
        )
        .await
        .unwrap();
    let admission = h.redeem(&tickets, &token, APP).unwrap();
    assert!(admission.local_debug && admission.is_live());
    let replacement = super::super::GrantVerifier::verify(&Fixture::default(), "unrelated", None)
        .await
        .unwrap();
    admission.proof.renew(&replacement);
    admission.ended().await;
    assert!(!admission.is_live());
}

#[tokio::test(start_paused = true)]
async fn expiry_rotation_scope_loss_and_opening_close_retire_voice() {
    let h = Harness::open().await;
    let tickets = VoiceTickets::default();
    let brief = h
        .issue(&tickets, "brief", APP, h.generation())
        .await
        .unwrap();
    tokio::time::advance(Duration::from_secs(2)).await;
    expect_refusal(h.redeem(&tickets, &brief, APP), StatusCode::UNAUTHORIZED);
    let old = h
        .issue(&tickets, "write", APP, h.generation())
        .await
        .unwrap();
    tokio::time::advance(Duration::from_secs(15)).await;
    expect_refusal(h.redeem(&tickets, &old, APP), StatusCode::UNAUTHORIZED);
    let voice_scope = h.runtime.state.openings.lock().unwrap()[h.session_id()]
        .voice_scope
        .clone();

    for replacement in ["write", "rotated", "read"] {
        let token = h
            .issue(&tickets, "write", APP, h.generation())
            .await
            .unwrap();
        let voice = h.redeem(&tickets, &token, APP).unwrap();
        let fresh = super::super::GrantVerifier::verify(&Fixture::default(), replacement, None)
            .await
            .unwrap();
        tickets
            .renew(&fresh, &voice_scope, None, || Ok(voice.session.clone()))
            .unwrap();
        assert_eq!(voice.is_live(), replacement != "read");
        if replacement == "read" {
            voice.ended().await;
        }
    }
    expect_refusal(
        h.issue(&tickets, "write", APP, h.generation()).await,
        StatusCode::FORBIDDEN,
    );

    let h = Harness::open().await;
    let next = h
        .issue(&tickets, "write", APP, h.generation())
        .await
        .unwrap();
    let voice = h.redeem(&tickets, &next, APP).unwrap();
    h.runtime.shutdown();
    voice.ended().await;
    assert!(!voice.is_live());
}

#[tokio::test]
async fn a_contender_that_cannot_reserve_model_keeps_its_ticket() {
    let h = Harness::open().await;
    let tickets = VoiceTickets::default();
    let next = h
        .issue(&tickets, "write", APP, h.generation())
        .await
        .unwrap();
    let mut request = request("GET", VOICE_PATH, APP, "", json!(null));
    request.extensions_mut().insert(h.policy.clone());
    let raw = URL_SAFE_NO_PAD.decode(&next).unwrap().try_into().unwrap();
    expect_refusal(
        tickets.redeem::<()>(
            &h.runtime.state,
            &raw,
            policy::socket_origin(&request).unwrap(),
            || Err(busy()),
        ),
        StatusCode::CONFLICT,
    );
    assert_eq!(
        tickets.sockets.available_permits(),
        crate::http::limits::MAX_VOICE_SOCKETS
    );
    assert!(h.redeem(&tickets, &next, APP).unwrap().is_live());
}

type ClientSocket =
    tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>;

struct MountedTls {
    address: std::net::SocketAddr,
    endpoint: String,
    tls: tokio_rustls::TlsConnector,
    http: reqwest::Client,
    voice: Arc<crate::voice::VoiceService>,
    stop: tokio::sync::watch::Sender<bool>,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl MountedTls {
    async fn start(provider_port: u16) -> Self {
        Self::start_with(VoiceService::for_test(provider_port)).await
    }

    async fn start_with(voice: VoiceService) -> Self {
        use crate::http::listener::terminal_upgrade::tests::tls_fixture;

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let endpoint = format!("https://localhost:{}", address.port());
        let policy = HttpPolicy::new(&endpoint, &[APP.into(), OTHER_APP.into()]).unwrap();
        let (config, tls, ca) = tls_fixture();
        let fixture = Fixture {
            endpoint: endpoint.clone(),
        };
        let execution = ExecutionService::new(
            FrameHandler::new(FrameClock::new(), |_, _, _| unreachable!("no RPC"))
                .with_greeting_reads(|epoch| json!({"bridge_epoch": epoch, "capabilities": []})),
        );
        let voice = Arc::new(voice);
        let runtime = super::super::runtime_with(execution, Arc::new(fixture))
            .with_voice(Some(voice.clone()));
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let server = tokio::spawn(super::super::serve_mounted(
            listener, config, policy, runtime, stopped,
        ));
        let http = reqwest::Client::builder()
            .no_proxy()
            .http1_only()
            .resolve("localhost", address)
            .add_root_certificate(reqwest::Certificate::from_pem(ca.as_bytes()).unwrap())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        Self {
            address,
            endpoint,
            tls,
            http,
            voice,
            stop,
            server,
        }
    }

    fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        bearer: &str,
    ) -> reqwest::RequestBuilder {
        self.http
            .request(method, self.endpoint.clone() + path)
            .bearer_auth(bearer)
            .header(ORIGIN, APP)
    }

    async fn open(&self, bearer: &str) -> serde_json::Value {
        let response = self
            .request(reqwest::Method::POST, "/v1/sessions", bearer)
            .json(&json!({"api_range": ">=3 <4"}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        response.json().await.unwrap()
    }

    async fn patch(&self, opening: &serde_json::Value, bearer: &str) -> reqwest::Response {
        self.request(
            reqwest::Method::PATCH,
            &format!("/v1/sessions/{}", opening["session_id"].as_str().unwrap()),
            bearer,
        )
        .send()
        .await
        .unwrap()
    }

    async fn ticket(&self, opening: &serde_json::Value) -> reqwest::Response {
        self.request_ticket(opening, "write", APP, None).await
    }

    async fn request_ticket(
        &self,
        opening: &serde_json::Value,
        bearer: &str,
        origin: &str,
        takeover: Option<&serde_json::Value>,
    ) -> reqwest::Response {
        let mut body = json!({"opening_generation": opening["opening_generation"]});
        if let Some(takeover) = takeover {
            body["takeover"] = takeover.clone();
        }
        self.send_ticket(opening, bearer, origin, body).await
    }

    async fn send_ticket(
        &self,
        opening: &serde_json::Value,
        bearer: &str,
        origin: &str,
        body: serde_json::Value,
    ) -> reqwest::Response {
        self.http
            .post(self.endpoint.clone() + TICKET_PATH)
            .bearer_auth(bearer)
            .header(ORIGIN, origin)
            .header("X-Build-Session", opening["session_id"].as_str().unwrap())
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn upgrade(&self, token: &str, origin: &str) -> (u64, Option<ClientSocket>) {
        use crate::http::listener::terminal_upgrade::tests::{read_head, status, write_request};
        use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

        let tcp = tokio::net::TcpStream::connect(self.address).await.unwrap();
        let mut stream = self
            .tls
            .connect("localhost".try_into().unwrap(), tcp)
            .await
            .unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            HOST,
            format!("localhost:{}", self.address.port())
                .parse()
                .unwrap(),
        );
        headers.insert(ORIGIN, origin.parse().unwrap());
        headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        headers.insert(
            header::SEC_WEBSOCKET_VERSION,
            HeaderValue::from_static("13"),
        );
        headers.insert(
            header::SEC_WEBSOCKET_KEY,
            HeaderValue::from_static("dGhlIHNhbXBsZSBub25jZQ=="),
        );
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            format!("build.voice.v1, ticket.{token}").parse().unwrap(),
        );
        write_request(&mut stream, VOICE_PATH, &headers).await;
        let status_code = status(&read_head(&mut stream).await);
        if status_code != 101 {
            return (status_code, None);
        }
        (
            status_code,
            Some(WebSocketStream::from_raw_socket(stream, Role::Client, None).await),
        )
    }

    async fn join(self) {
        self.stop.send_replace(true);
        tokio::time::timeout(Duration::from_secs(6), self.server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

async fn voice_packet(socket: &mut ClientSocket) -> serde_json::Value {
    use futures_util::StreamExt;
    let packet = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data();
    serde_json::from_slice(&packet).unwrap()
}

#[tokio::test]
async fn duplex_over_tls_survives_token_rotation_and_retires_on_scope_loss() {
    use base64::engine::general_purpose::STANDARD;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    let (provider_port, join_provider) = crate::voice::synthetic_provider().await;
    let bridge = MountedTls::start(provider_port).await;
    let reader = bridge.open("read").await;
    assert!(reader["transport"].get("voice_websocket").is_none());
    assert_eq!(bridge.ticket(&reader).await.status(), StatusCode::FORBIDDEN);
    let owner = bridge.open("write").await;
    assert_eq!(owner["greeting"]["voice"]["adapter"], "edgeinstant");
    let registry_contract: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/api/voice/services.json"
    ))
    .unwrap();
    assert_eq!(
        owner["greeting"]["capabilities"],
        registry_contract["greetings"]["opening_with_legacy"]["greeting"]["capabilities"]
    );
    assert_eq!(
        owner["transport"]["voice_websocket"],
        json!({"version": 1, "protocol": "build.voice.v1"})
    );

    let ticket_response = bridge.ticket(&owner).await;
    assert_eq!(ticket_response.status(), StatusCode::CREATED);
    let ticket: serde_json::Value = ticket_response.json().await.unwrap();
    let ticket = ticket["ticket"].as_str().unwrap();
    assert_eq!(bridge.upgrade(ticket, OTHER_APP).await.0, 403);
    let (first, second) = tokio::join!(bridge.upgrade(ticket, APP), bridge.upgrade(ticket, APP));
    assert!(matches!((first.0, second.0), (101, 401) | (401, 101)));
    let mut socket = first.1.or(second.1).unwrap();
    let mut provider = tokio::time::timeout(Duration::from_secs(5), join_provider)
        .await
        .unwrap()
        .unwrap();
    let ready = voice_packet(&mut socket).await;
    assert_eq!(ready["kind"], "session.created");
    let stream = ready["stream"].as_str().unwrap();
    let marker = STANDARD.encode([11u8; 1920]);

    socket
        .send(Message::Binary(
            serde_json::to_vec(&json!({
                "v":1, "stream":stream, "seq":0, "kind":"input_audio_buffer.append",
                "start":0, "audio":marker,
            }))
            .unwrap(),
        ))
        .await
        .unwrap();
    let first = tokio::time::timeout(Duration::from_secs(5), provider.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let first: serde_json::Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert_eq!(first["audio"], marker);

    let other_opening = bridge.open("write").await;
    let busy = bridge.ticket(&other_opening).await;
    assert_eq!(busy.status(), StatusCode::CONFLICT);
    assert_eq!(
        busy.json::<serde_json::Value>().await.unwrap()["error_code"],
        "takeover_available"
    );
    assert_eq!(
        bridge.patch(&owner, "foreign").await.status(),
        StatusCode::NOT_FOUND
    );
    let rotated = bridge.patch(&owner, "rotated").await;
    assert_eq!(rotated.status(), StatusCode::OK);
    let rotated: serde_json::Value = rotated.json().await.unwrap();
    assert_eq!(rotated["opening_generation"], owner["opening_generation"]);
    assert_eq!(
        rotated["greeting"]["capabilities"],
        owner["greeting"]["capabilities"]
    );

    crate::voice::send_synthetic_response(&mut provider, 97).await;
    for _ in 0..2 {
        let playback = voice_packet(&mut socket).await;
        assert_eq!(playback["stream"], stream);
        assert_eq!(playback["kind"], "response.output_audio.delta");
        assert_eq!(playback["delta"], STANDARD.encode([97u8; 1920]));
    }

    let narrowed = bridge.patch(&owner, "read").await;
    assert_eq!(narrowed.status(), StatusCode::OK);
    let narrowed: serde_json::Value = narrowed.json().await.unwrap();
    assert!(narrowed["transport"].get("voice_websocket").is_none());
    assert_eq!(bridge.ticket(&owner).await.status(), StatusCode::FORBIDDEN);
    let end = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap();
    assert!(!matches!(
        end,
        Some(Ok(Message::Binary(_) | Message::Close(_)))
    ));
    assert!(!bridge.voice.is_busy());
    bridge.join().await;
}

/// `rtc/voice/tests.rs` has the same test over a peer connection.
#[tokio::test]
async fn a_page_is_told_of_ignored_speech_once_it_takes_notices() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;

    let (provider_port, provider) = crate::voice::synthetic_provider().await;
    let bridge = MountedTls::start(provider_port).await;
    let owner = bridge.open("write").await;
    let ticket: serde_json::Value = bridge.ticket(&owner).await.json().await.unwrap();
    let (_, socket) = bridge
        .upgrade(ticket["ticket"].as_str().unwrap(), APP)
        .await;
    let mut socket = socket.unwrap();
    let mut provider = provider.await.unwrap();
    let ready = voice_packet(&mut socket).await;

    crate::voice::send_ignored_speech(&mut provider).await;
    crate::voice::send_synthetic_response(&mut provider, 97).await;
    for _ in 0..2 {
        let reply = voice_packet(&mut socket).await;
        assert_eq!(reply["kind"], "response.output_audio.delta");
    }

    for (seq, kind) in ["build.notices", "heartbeat"].into_iter().enumerate() {
        let frame = json!({"v":1, "stream":ready["stream"], "seq":seq, "kind":kind});
        socket
            .send(Message::Binary(serde_json::to_vec(&frame).unwrap()))
            .await
            .unwrap();
    }
    assert_eq!(voice_packet(&mut socket).await["kind"], "heartbeat");
    crate::voice::send_ignored_speech(&mut provider).await;
    let notice = voice_packet(&mut socket).await;
    assert_eq!(
        (&notice["kind"], &notice["spoken"]),
        (&json!("build.speech_ignored"), &json!(true))
    );
    drop(socket);
    bridge.join().await;
}

#[tokio::test]
async fn confirmed_takeover_replaces_only_the_same_owners_exact_live_slot() {
    use futures_util::StreamExt;

    let (provider_port, mut providers) =
        crate::voice::synthetic_provider_sequence(Default::default()).await;
    let bridge = MountedTls::start(provider_port).await;
    let original = bridge.open("write").await;
    let other = bridge.open("foreign").await;
    let unrelated = bridge.open("unrelated").await;
    let backup = bridge.open("write").await;
    let old_contender: serde_json::Value = bridge
        .request_ticket(&unrelated, "unrelated", APP, None)
        .await
        .json()
        .await
        .unwrap();
    let ticket: serde_json::Value = bridge.ticket(&original).await.json().await.unwrap();
    let (_, socket) = bridge
        .upgrade(ticket["ticket"].as_str().unwrap(), APP)
        .await;
    let mut socket = socket.unwrap();
    let mut provider = providers.recv().await.unwrap();
    let initial = voice_packet(&mut socket).await;
    assert_eq!(initial["kind"], "session.created");

    let response = bridge
        .request_ticket(&unrelated, "unrelated", APP, None)
        .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let response: serde_json::Value = response.json().await.unwrap();
    assert_eq!(response["error_code"], "busy");
    assert!(response.get("takeover").is_none());

    let offer = bridge.request_ticket(&other, "foreign", APP, None).await;
    assert_eq!(offer.status(), StatusCode::CONFLICT);
    assert_eq!(offer.headers()[header::CACHE_CONTROL], "no-store");
    let offer: serde_json::Value = offer.json().await.unwrap();
    assert_eq!(offer["error_code"], "takeover_available");
    let takeover = &offer["takeover"];
    let backup_offer: serde_json::Value = bridge.ticket(&backup).await.json().await.unwrap();
    assert_eq!(backup_offer["error_code"], "takeover_available");

    for response in [
        bridge
            .request_ticket(&original, "write", APP, Some(takeover))
            .await,
        bridge
            .request_ticket(&other, "foreign", OTHER_APP, Some(takeover))
            .await,
    ] {
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap()["error_code"],
            "takeover_stale"
        );
    }
    crate::voice::send_synthetic_response(&mut provider, 1).await;
    for _ in 0..2 {
        assert_eq!(
            voice_packet(&mut socket).await["kind"],
            "response.output_audio.delta"
        );
    }

    let confirmed = bridge
        .request_ticket(&other, "foreign", APP, Some(takeover))
        .await;
    assert_eq!(confirmed.status(), StatusCode::CREATED);
    let replacement: serde_json::Value = confirmed.json().await.unwrap();
    let end = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap();
    let Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(reason)))) = end else {
        panic!("the replaced socket was not told why: {end:?}");
    };
    assert_eq!(u16::from(reason.code), 4001);
    assert_eq!(reason.reason, "taken_over");
    assert!(!bridge.voice.is_busy());

    let replay = bridge
        .request_ticket(&other, "foreign", APP, Some(takeover))
        .await;
    assert_eq!(replay.status(), StatusCode::CONFLICT);
    assert_eq!(
        replay.json::<serde_json::Value>().await.unwrap()["error_code"],
        "takeover_stale"
    );
    assert_eq!(
        bridge
            .upgrade(old_contender["ticket"].as_str().unwrap(), APP)
            .await
            .0,
        409,
    );
    let retry = bridge.request_ticket(&other, "foreign", APP, None).await;
    assert_eq!(retry.status(), StatusCode::CREATED);
    let retry: serde_json::Value = retry.json().await.unwrap();
    assert_eq!(
        bridge
            .upgrade(replacement["ticket"].as_str().unwrap(), APP)
            .await
            .0,
        401,
    );
    let (status, next) = bridge.upgrade(retry["ticket"].as_str().unwrap(), APP).await;
    assert_eq!(status, 101);
    let mut next = next.unwrap();
    let _replacement_provider = providers.recv().await.unwrap();
    let new_session = voice_packet(&mut next).await;
    assert_eq!(new_session["kind"], "session.created");
    assert_ne!(initial["stream"], new_session["stream"]);
    let stale = bridge
        .request_ticket(&backup, "write", APP, Some(&backup_offer["takeover"]))
        .await;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    assert_eq!(
        stale.json::<serde_json::Value>().await.unwrap()["error_code"],
        "takeover_stale"
    );
    assert_eq!(
        bridge.patch(&original, "write").await.status(),
        StatusCode::OK
    );
    assert!(!matches!(
        tokio::time::timeout(Duration::from_secs(2), provider.next())
            .await
            .unwrap(),
        Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(_)))
    ));
    bridge.join().await;
}
