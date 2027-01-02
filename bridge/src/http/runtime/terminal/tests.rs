use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};

use axum::http::{header, HeaderMap};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::SinkExt;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{watch, Notify},
    task::JoinHandle,
    time::{timeout, Instant},
};
use tokio_rustls::{client::TlsStream, TlsConnector};
use tokio_tungstenite::{
    tungstenite::protocol::{
        frame::{
            coding::{Data, OpCode},
            Frame,
        },
        Role,
    },
    WebSocketStream,
};

use crate::{
    execution::{
        session::{DeliveryError, EncodedEvent, EventSink, ReplySink, StreamClass},
        FrameHandler,
    },
    http::{
        listener::terminal_upgrade::{
            tests::{read_head, status, tls_fixture, write_request},
            PROTOCOL,
        },
        policy::HttpPolicy,
        runtime::{runtime_with, serve_mounted, GrantVerifier, VerifiedAuthority},
    },
    timing::FrameClock,
};

use super::*;

type ClientIo = TlsStream<TcpStream>;
type Client = WebSocketStream<ClientIo>;
const TIMEOUT: Duration = Duration::from_secs(10);

pub(super) fn fixture() -> &'static Value {
    static FIXTURE: OnceLock<Value> = OnceLock::new();
    FIXTURE.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../../../fixtures/api/http/terminal-websocket-v1.json"
        ))
        .unwrap()
    })
}

fn case_text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn origin() -> &'static str {
    case_text(&fixture()["endpoint"]["caller_origin"])
}

fn origins() -> Vec<String> {
    serde_json::from_value(fixture()["endpoint"]["allowed_caller_origins"].clone()).unwrap()
}

struct Verifier {
    bridge: String,
    read_scope: AtomicBool,
    revoked: Arc<AtomicBool>,
    changed: Arc<Notify>,
    proof_lifetime: Duration,
}

#[async_trait::async_trait]
impl GrantVerifier for Verifier {
    async fn verify(
        &self,
        bearer: &str,
        _source: Option<std::net::IpAddr>,
    ) -> Result<VerifiedAuthority, crate::http::auth::AuthError> {
        let writer = bearer != "opening";
        let revoked = self.revoked.clone();
        let mut scopes = vec!["bridge:write".into()];
        if self.read_scope.load(Ordering::Acquire) {
            scopes.push("bridge:read".into());
        }
        Ok(VerifiedAuthority {
            identity: crate::execution::session::HttpIdentity {
                issuer: "https://issuer.test".into(),
                account_id: "account".into(),
                device_id: self.bridge.clone(),
                family_id: bearer
                    .strip_prefix("event-family-")
                    .map_or("family", |_| bearer)
                    .into(),
                origin: self.bridge.clone(),
                endpoint_epoch: "endpoint".into(),
                authorization_epoch: 1,
            },
            deadline: Instant::now()
                + if writer {
                    self.proof_lifetime
                } else {
                    self.proof_lifetime.max(TIMEOUT * 6)
                },
            live: Arc::new(move || !writer || !revoked.load(Ordering::Acquire)),
            scopes: scopes.into(),
            credential_digest: match bearer {
                "event-family-a" => [3; 32],
                "event-family-b" => [4; 32],
                _ if writer => [1; 32],
                _ => [2; 32],
            },
            changed: self.changed.clone(),
        })
    }

    async fn revalidate(
        &self,
        bearer: &str,
        _source: Option<std::net::IpAddr>,
        _opening_renewal: Option<crate::http::auth::OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, crate::http::auth::AuthError> {
        self.verify(bearer, None).await
    }
}

struct Server {
    port: u16,
    state: HttpState,
    client: TlsConnector,
    certificate: String,
    stop: watch::Sender<bool>,
    serving: JoinHandle<std::io::Result<()>>,
    verifier: Arc<Verifier>,
    ticket_requests: AtomicUsize,
    upgrades: AtomicUsize,
}

impl Server {
    async fn start(handler: FrameHandler) -> Self {
        Self::start_with(handler, TIMEOUT * 6).await
    }

    async fn start_with(handler: FrameHandler, proof_lifetime: Duration) -> Self {
        Self::mount(handler, proof_lifetime, true).await
    }

    async fn mount(handler: FrameHandler, proof_lifetime: Duration, terminal: bool) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        Self::mount_on(handler, proof_lifetime, terminal, listener).await
    }

    async fn mount_on(
        handler: FrameHandler,
        proof_lifetime: Duration,
        terminal: bool,
        listener: TcpListener,
    ) -> Self {
        let port = listener.local_addr().unwrap().port();
        let (tls, client, certificate) = tls_fixture();
        let bridge = format!("https://localhost:{port}");
        let policy = HttpPolicy::new(&bridge, &origins()).unwrap();
        let verifier = Arc::new(Verifier {
            bridge,
            read_scope: AtomicBool::new(true),
            revoked: Arc::default(),
            changed: Arc::default(),
            proof_lifetime,
        });
        let mut runtime = runtime_with(ExecutionService::new(handler), verifier.clone());
        if !terminal {
            runtime.state.terminal_tickets = None;
        }
        let state = runtime.state.clone();
        let (stop, shutdown) = watch::channel(false);
        let serving = tokio::spawn(serve_mounted(listener, tls, policy, runtime, shutdown));
        Self {
            port,
            state,
            client,
            certificate,
            stop,
            serving,
            verifier,
            ticket_requests: AtomicUsize::new(0),
            upgrades: AtomicUsize::new(0),
        }
    }

    async fn connect(&self) -> ClientIo {
        let tcp = TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        self.client
            .connect("localhost".try_into().unwrap(), tcp)
            .await
            .unwrap()
    }

    async fn json(
        &self,
        method: &str,
        path: &str,
        bearer: &str,
        session: &str,
        body: Value,
    ) -> (u64, Value) {
        self.json_with_binding(method, path, bearer, session, None, body)
            .await
    }

    async fn json_with_binding(
        &self,
        method: &str,
        path: &str,
        bearer: &str,
        session: &str,
        binding: Option<&str>,
        body: Value,
    ) -> (u64, Value) {
        let mut stream = self.connect().await;
        let body = body.to_string();
        let binding = binding
            .map(|value| format!("X-Build-Subscription: {value}\r\n"))
            .unwrap_or_default();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: {}\r\n\
             Authorization: Bearer {bearer}\r\nX-Build-Session: {session}\r\n\
             {binding}Connection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            self.port, origin(), body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let head = read_head(&mut stream).await;
        let code = status(&head);
        let body = if code == 204 {
            Value::Null
        } else {
            read_json_body(&mut stream, &head).await
        };
        (code, body)
    }

    async fn opening(&self) -> Value {
        let (status, opening) = self
            .json(
                "POST",
                "/v1/sessions",
                "opening",
                "",
                json!({"api_range":">=3 <4"}),
            )
            .await;
        assert_eq!(status, 201, "{opening:?}");
        opening
    }

    async fn issue(&self, opening: &Value) -> (u64, Value) {
        self.ticket_requests.fetch_add(1, Ordering::Relaxed);
        self.json(
            "POST",
            terminal_tickets::PATH,
            "writer",
            case_text(&opening["session_id"]),
            json!({"opening_generation": opening["opening_generation"]}),
        )
        .await
    }

    async fn ticket(&self, opening: &Value) -> String {
        let (status, body) = self.issue(opening).await;
        assert_eq!(status, 201, "{body:?}");
        case_text(&body["ticket"]).to_owned()
    }

    fn handshake(&self, token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (key, value) in fixture()["handshake"]["request"]["headers"]
            .as_object()
            .unwrap()
        {
            headers.insert(
                axum::http::HeaderName::try_from(key).unwrap(),
                case_text(value).parse().unwrap(),
            );
        }
        headers.insert(
            header::HOST,
            format!("localhost:{}", self.port).parse().unwrap(),
        );
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            format!("{PROTOCOL}, ticket.{token}").parse().unwrap(),
        );
        headers
    }

    async fn upgrade(&self, headers: &HeaderMap) -> (Vec<u8>, ClientIo) {
        self.upgrade_with_reader(headers, false).await
    }

    async fn upgrade_with_reader(
        &self,
        headers: &HeaderMap,
        small_buffer: bool,
    ) -> (Vec<u8>, ClientIo) {
        let tcp = TcpStream::connect(("127.0.0.1", self.port)).await.unwrap();
        if small_buffer {
            socket2::SockRef::from(&tcp)
                .set_recv_buffer_size(4096)
                .unwrap();
        }
        self.upgrade_on(headers, tcp).await
    }

    async fn upgrade_on(&self, headers: &HeaderMap, tcp: TcpStream) -> (Vec<u8>, ClientIo) {
        self.upgrades.fetch_add(1, Ordering::Relaxed);
        let mut client = self
            .client
            .connect("localhost".try_into().unwrap(), tcp)
            .await
            .unwrap();
        write_request(&mut client, PATH, headers).await;
        let head = read_head(&mut client).await;
        (head, client)
    }

    async fn socket(&self, ticket: &str) -> Client {
        self.socket_with_reader(ticket, false).await
    }

    async fn socket_with_reader(&self, ticket: &str, small_buffer: bool) -> Client {
        let (head, io) = self
            .upgrade_with_reader(&self.handshake(ticket), small_buffer)
            .await;
        assert_eq!(status(&head), 101, "{}", String::from_utf8_lossy(&head));
        assert!(!String::from_utf8_lossy(&head).contains(ticket));
        WebSocketStream::from_raw_socket(io, Role::Client, None).await
    }

    async fn stop(self) {
        self.stop.send(true).unwrap();
        timeout(TIMEOUT, self.serving)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

async fn read_json_body(stream: &mut ClientIo, head: &[u8]) -> Value {
    let length: usize = String::from_utf8_lossy(head)
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse().unwrap())
        })
        .expect("JSON response has a content length");
    let mut bytes = vec![0; length];
    timeout(TIMEOUT, stream.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn fake_handler() -> FrameHandler {
    FrameHandler::new(FrameClock::new(), |_, frame, _| {
        panic!("unexpected terminal dispatch {}", frame.payload["method"]);
    })
    .with_greeting_reads(|epoch| json!({"api_version": api::API_VERSION, "bridge_epoch":epoch}))
}

struct UnusedReply;

impl ReplySink for UnusedReply {
    fn try_send(&self, _: EncodedEvent) -> Result<(), DeliveryError> {
        Err(DeliveryError::InvalidPayload)
    }
}

async fn send(socket: &mut Client, id: &str, method: &str, params: Value) {
    socket
        .send(Message::Binary(
            json!({"id":id,"method":method,"params":params})
                .to_string()
                .into_bytes(),
        ))
        .await
        .unwrap();
}

async fn next(socket: &mut Client) -> Message {
    timeout(TIMEOUT, socket.next())
        .await
        .unwrap()
        .expect("terminal frame")
        .unwrap()
}

async fn object(socket: &mut Client) -> Value {
    let Message::Binary(bytes) = next(socket).await else {
        panic!("expected binary terminal JSON")
    };
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(value["bridge_epoch"], crate::bridge_epoch::current());
    value
}

async fn call(socket: &mut Client, id: &str, method: &str, params: Value) -> Value {
    send(socket, id, method, params).await;
    loop {
        let value = object(socket).await;
        if value["id"] == id {
            return value;
        }
    }
}

async fn assert_closed(socket: &mut Client, expected: Option<u16>) {
    let answer = timeout(TIMEOUT, socket.next()).await.unwrap();
    match expected {
        Some(code) => assert!(
            matches!(&answer, Some(Ok(Message::Close(Some(frame)))) if u16::from(frame.code) == code),
            "{answer:?}"
        ),
        None => assert!(
            answer.as_ref().is_none_or(|result| result.is_err()),
            "{answer:?}"
        ),
    }
}

struct ApplicationSink(Arc<AtomicUsize>);

impl EventSink for ApplicationSink {
    fn try_send(&self, _event: EncodedEvent) -> Result<(), DeliveryError> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

fn application_binding(
    server: &Server,
    opening: &Value,
) -> (crate::execution::session::EventBinding, Arc<AtomicUsize>) {
    let session = server.state.openings.lock().unwrap()[case_text(&opening["session_id"])]
        .session
        .clone();
    let count = Arc::new(AtomicUsize::new(0));
    let binding = server
        .state
        .execution
        .sessions()
        .bind_events(
            &session,
            StreamClass::Application,
            Arc::new(ApplicationSink(count.clone())),
        )
        .unwrap();
    (binding, count)
}

fn greeting(handler: FrameHandler) -> FrameHandler {
    handler.with_greeting_reads(|epoch| {
        json!({
            "api_version": api::API_VERSION,
            "bridge_epoch": epoch,
            "capabilities": api::capabilities(false),
            "journal_incarnation": fixture()["opening"]["base"]["greeting"]["journal_incarnation"],
        })
    })
}

#[tokio::test]
async fn mounted_default_serves_terminal_routes_and_advertises_wss() {
    let handler = greeting(FrameHandler::new(FrameClock::new(), |_, frame, _| {
        success(&frame, json!({}))
    }));
    let server = Server::start(handler).await;
    let opened = server.opening().await;
    let session_id = case_text(&opened["session_id"]);
    let (renew_status, renewed) = server
        .json(
            "PATCH",
            &format!("/v1/sessions/{session_id}"),
            "opening",
            session_id,
            Value::Null,
        )
        .await;
    assert_eq!(renew_status, 200, "{renewed:?}");
    assert_eq!(renewed["session_id"], opened["session_id"]);
    assert_eq!(renewed["opening_generation"], opened["opening_generation"]);

    let ticket = server.ticket(&renewed).await;
    let (headers, _) = server.upgrade(&server.handshake(&ticket)).await;
    assert_eq!(status(&headers), 101);

    let contract = &fixture()["opening"];
    let resources: Value = serde_json::from_str(include_str!(
        "../../../../../fixtures/api/http/resource-manifest.json"
    ))
    .unwrap();
    for opening in [&opened, &renewed] {
        let transport = &opening["transport"];
        assert_eq!(
            transport[case_text(&contract["descriptor_field"])],
            contract["descriptor"]
        );
        assert_eq!(
            transport["terminal"],
            contract["base"]["transport"]["terminal"]
        );
        assert_eq!(transport["resource_manifest_version"], resources["version"]);
        crate::http::runtime::tests::advertised::assert_advertised_operations(
            &transport["operation_ids"],
            false,
        );
        assert!(opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&contract["capability"]));
    }

    server.stop().await;
}

#[tokio::test]
async fn unmounted_terminal_routes_stay_unavailable_with_capability() {
    let server = Server::mount(greeting(fake_handler()), TIMEOUT * 6, false).await;
    let opened = server.opening().await;
    let session_id = case_text(&opened["session_id"]);
    let (status_code, renewed) = server
        .json(
            "PATCH",
            &format!("/v1/sessions/{session_id}"),
            "opening",
            session_id,
            Value::Null,
        )
        .await;
    assert_eq!(status_code, 200);
    for opening in [&opened, &renewed] {
        assert_eq!(opening["transport"]["terminal"], "webrtc");
        assert!(opening["transport"].get("terminal_websocket").is_none());
        assert!(opening["greeting"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("term.websocket")));
    }
    assert_eq!(server.issue(&opened).await.0, 404);
    let mut handshake = server.handshake(&"A".repeat(43));
    handshake.insert(header::AUTHORIZATION, "Bearer writer".parse().unwrap());
    let (head, _) = server.upgrade(&handshake).await;
    assert_eq!(status(&head), 404);
    server.stop().await;
}

fn success(frame: &crate::transport::Frame, result: Value) -> Value {
    api::reply(frame.payload["id"].clone(), Ok(result))
}

mod admission;
mod dispatch;
mod flow;
mod qualification;
mod snapshot_slots;
mod update_drain;
mod wire;

#[tokio::test]
async fn application_event_ticket_is_single_use_and_replacement_retires_old_socket() {
    use crate::http::listener::terminal_upgrade::{EVENTS_PATH, EVENTS_PROTOCOL};
    use futures_util::StreamExt;

    let fixture = Server::start(fake_handler()).await;
    let opening = fixture.opening().await;
    let session = case_text(&opening["session_id"]);
    let issue = |predecessor: Option<&str>| {
        let fixture = &fixture;
        let predecessor = predecessor.map(str::to_owned);
        async move {
            fixture
                .json_with_binding(
                    "POST",
                    "/v2/event-tickets",
                    "writer",
                    session,
                    predecessor.as_deref(),
                    json!({}),
                )
                .await
        }
    };
    let dial = |ticket: String| {
        let fixture = &fixture;
        async move {
            let mut headers = fixture.handshake(&ticket);
            headers.insert(
                header::SEC_WEBSOCKET_PROTOCOL,
                format!("{EVENTS_PROTOCOL}, ticket.{ticket}")
                    .parse()
                    .unwrap(),
            );
            let mut io = fixture.connect().await;
            write_request(&mut io, EVENTS_PATH, &headers).await;
            let head = read_head(&mut io).await;
            assert!(!String::from_utf8_lossy(&head).contains(&ticket));
            (
                status(&head),
                WebSocketStream::from_raw_socket(io, Role::Client, None).await,
            )
        }
    };
    async fn receive(socket: &mut Client) -> Value {
        let text = timeout(TIMEOUT, socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .into_text()
            .unwrap();
        serde_json::from_str(text.as_str()).unwrap()
    }
    let (code, first) = issue(None).await;
    assert_eq!(code, 201, "{first}");
    assert_eq!(first["path"], EVENTS_PATH);
    let ticket = case_text(&first["ticket"]).to_owned();
    let (code, mut old) = dial(ticket.clone()).await;
    assert_eq!(code, 101);
    old.send(tokio_tungstenite::tungstenite::Message::Text(
        r#"{"type":"ping","nonce":"immediate"}"#.into(),
    ))
    .await
    .unwrap();
    let hello = receive(&mut old).await;
    assert_eq!(hello["type"], "hello");
    assert!(hello["database_id"].is_string());
    assert_eq!(
        receive(&mut old).await,
        json!({"type":"pong","nonce":"immediate"})
    );
    assert_eq!(dial(ticket).await.0, 401);
    assert_eq!(issue(None).await.0, 409);

    old.send(tokio_tungstenite::tungstenite::Message::Text(
        r#"{"type":"ping","nonce":"client\u002dprobe"}"#.into(),
    ))
    .await
    .unwrap();
    assert_eq!(
        receive(&mut old).await,
        json!({"type":"pong","nonce":"client-probe"})
    );
    let (code, next) = issue(Some(case_text(&hello["binding"]))).await;
    assert_eq!(code, 201, "{next}");
    let (code, mut current) = dial(case_text(&next["ticket"]).to_owned()).await;
    assert_eq!(code, 101);
    let new_hello = receive(&mut current).await;
    assert_ne!(new_hello["binding"], hello["binding"]);
    assert_eq!(new_hello["database_id"], hello["database_id"]);
    assert!(timeout(TIMEOUT, old.next())
        .await
        .unwrap()
        .is_none_or(|message| message.is_err() || message.unwrap().is_close()));
    drop(current);
    fixture.stop().await;
}

#[tokio::test]
async fn application_event_watch_accepts_browser_preflight_and_honors_create_precondition() {
    use crate::http::listener::terminal_upgrade::{EVENTS_PATH, EVENTS_PROTOCOL};
    use futures_util::StreamExt;

    let fixture = Server::start(FrameHandler::new(FrameClock::new(), |_, frame, _| {
        let result = match frame.payload["method"].as_str() {
            Some("session.hello") => json!({}),
            Some("changes.subscribe") => json!({"subscription_id": frame.payload["params"]["subscription_id"], "watch": "live"}),
            Some("changes.unsubscribe") => json!({}),
            method => panic!("unexpected dispatch: {method:?}"),
        };
        crate::api::reply(frame.payload["id"].clone(), Ok(result))
    })).await;
    let opening = fixture.opening().await;
    let session = case_text(&opening["session_id"]);
    let (code, ticket) = fixture
        .json("POST", "/v2/event-tickets", "writer", session, json!({}))
        .await;
    assert_eq!(code, 201, "{ticket}");
    let ticket = case_text(&ticket["ticket"]);
    let mut headers = fixture.handshake(ticket);
    headers.insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        format!("{EVENTS_PROTOCOL}, ticket.{ticket}")
            .parse()
            .unwrap(),
    );
    let mut io = fixture.connect().await;
    write_request(&mut io, EVENTS_PATH, &headers).await;
    assert_eq!(status(&read_head(&mut io).await), 101);
    let mut socket = WebSocketStream::from_raw_socket(io, Role::Client, None).await;
    let hello = timeout(TIMEOUT, socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    let hello: Value = serde_json::from_str(hello.as_str()).unwrap();
    let binding = case_text(&hello["binding"]);
    let (code, result) = fixture
        .json_with_binding(
            "PUT",
            "/v2/session/client",
            "writer",
            session,
            Some(binding),
            json!({}),
        )
        .await;
    assert_eq!(code, 200, "{result}");

    let mut preflight = fixture.connect().await;
    let request = format!("OPTIONS /v2/subscriptions/t9 HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: {}\r\nAccess-Control-Request-Method: PUT\r\nAccess-Control-Request-Headers: authorization, x-build-session, x-build-subscription, content-type, if-none-match\r\nConnection: close\r\n\r\n", fixture.port, origin());
    preflight.write_all(request.as_bytes()).await.unwrap();
    preflight.flush().await.unwrap();
    let head = read_head(&mut preflight).await;
    assert_eq!(status(&head), 200);
    assert!(String::from_utf8_lossy(&head)
        .to_lowercase()
        .contains("if-none-match"));

    let put = || async {
        let body = r#"{"topic":"task","task_id":"t9"}"#;
        let mut io = fixture.connect().await;
        let request = format!("PUT /v2/subscriptions/t9 HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: {}\r\nAuthorization: Bearer writer\r\nX-Build-Session: {session}\r\nX-Build-Subscription: {binding}\r\nIf-None-Match: *\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", fixture.port, origin(), body.len());
        io.write_all(request.as_bytes()).await.unwrap();
        io.flush().await.unwrap();
        status(&read_head(&mut io).await)
    };
    assert_eq!(put().await, 201);
    assert_eq!(put().await, 412);
    let sessions = fixture.state.execution.sessions();
    let authority = fixture.verifier.verify("writer", None).await.unwrap();
    let lease = sessions.resume(authority.caller(), session).unwrap();
    let mut occupied = Vec::new();
    for _ in 0..32 {
        occupied.push(
            sessions
                .request(&lease, Arc::new(UnusedReply), None)
                .unwrap(),
        );
    }
    let delete = || {
        fixture.json_with_binding(
            "DELETE",
            "/v2/subscriptions/t9",
            "writer",
            session,
            Some(binding),
            json!({}),
        )
    };
    let (code, refusal) = delete().await;
    assert_eq!(code, 429, "{refusal}");
    assert_eq!(refusal["retryable"], true);
    drop(occupied);
    let (code, _) = fixture
        .json_with_binding(
            "PUT",
            "/v2/subscriptions/t9",
            "writer",
            session,
            Some(binding),
            json!({"topic":"task", "task_id":"t9"}),
        )
        .await;
    assert_eq!(code, 200);
    assert_eq!(delete().await.0, 204);
    drop(socket);
    fixture.stop().await;
}

#[tokio::test]
async fn application_event_agent_change_is_buffered_before_http_put_replies() {
    overlapping_event_watches(false).await;
}

#[tokio::test]
async fn application_event_overlapping_watches_work_over_sse() {
    overlapping_event_watches(true).await;
}

#[tokio::test]
async fn application_event_renewal_read_scope_loss_retires_the_socket() {
    use futures_util::StreamExt;

    let server = Server::start(fake_handler()).await;
    let opening = server.opening().await;
    let session = case_text(&opening["session_id"]);
    let (handle, stream) = TestEventStream::open(&server, session, false).await;
    let TestEventStream::Socket(mut socket) = stream else {
        panic!("the fixture must have mounted a WebSocket");
    };
    let streams = server
        .state
        .openings
        .lock()
        .unwrap()
        .get(session)
        .unwrap()
        .streams
        .clone();
    let binding = streams.binding(Some(&handle)).unwrap().binding;
    assert!(binding.is_live());
    server.verifier.read_scope.store(false, Ordering::Release);
    let (code, refusal) = server
        .json(
            "PATCH",
            &format!("/v1/sessions/{session}"),
            "writer",
            session,
            Value::Null,
        )
        .await;
    assert_eq!(code, 403, "{refusal}");
    assert_eq!(refusal["error_code"], "forbidden_scope");
    assert!(binding
        .events()
        .push(json!({"type":"event","body":"after withdrawal"}))
        .is_err());
    assert!(timeout(TIMEOUT, socket.next())
        .await
        .unwrap()
        .is_none_or(|message| message.is_err() || message.unwrap().is_close()));
    drop(socket);
    server.stop().await;
}

#[tokio::test]
async fn application_event_full_opening_is_retryable_and_keeps_its_socket() {
    let handler = FrameHandler::new(FrameClock::new(), |_, frame, _| {
        assert_eq!(frame.payload["method"], "session.hello");
        crate::api::reply(frame.payload["id"].clone(), Ok(json!({})))
    });
    let server = Server::start(handler).await;
    let opening = server.opening().await;
    let session = case_text(&opening["session_id"]);
    let (handle, mut stream) = TestEventStream::open(&server, session, false).await;
    let sessions = server.state.execution.sessions();
    let authority = server.verifier.verify("writer", None).await.unwrap();
    let mut retained = Vec::new();
    for _ in 0..32 {
        let (_, held) = sessions
            .resume_with_request_authority(authority.caller(), session)
            .unwrap();
        retained.push(held);
    }
    for (method, path) in [("POST", "/v2/event-tickets"), ("PUT", "/v2/session/client")] {
        let (code, refusal) = server
            .json_with_binding(method, path, "writer", session, Some(&handle), json!({}))
            .await;
        assert_eq!(code, 429, "{refusal}");
        assert_eq!(refusal["retryable"], true);
    }
    let (code, _) = server
        .json_with_binding(
            "POST",
            "/v2/event-tickets",
            "event-family-b",
            session,
            Some(&handle),
            json!({}),
        )
        .await;
    assert_eq!(code, 401);
    drop(retained.pop());
    let (code, registered) = server
        .json_with_binding(
            "PUT",
            "/v2/session/client",
            "writer",
            session,
            Some(&handle),
            json!({}),
        )
        .await;
    assert_eq!(code, 200, "{registered}");
    assert_eq!(registered["binding"], handle);
    let TestEventStream::Socket(socket) = &mut stream else {
        panic!("expected WebSocket");
    };
    socket
        .send(tokio_tungstenite::tungstenite::Message::Text(
            r#"{"type":"ping","nonce":"still-live"}"#.into(),
        ))
        .await
        .unwrap();
    assert_eq!(
        stream.next().await,
        json!({"type":"pong","nonce":"still-live"})
    );
    drop(stream);
    server.stop().await;
}

enum TestEventStream {
    Socket(Box<Client>),
    Sse(reqwest::Response, Vec<u8>),
}

impl TestEventStream {
    async fn open(server: &Server, session: &str, sse: bool) -> (String, Self) {
        if sse {
            return Self::sse(server, session).await;
        }
        Self::websocket(server, session, "writer", false).await
    }

    async fn websocket(
        server: &Server,
        session: &str,
        bearer: &str,
        small_buffer: bool,
    ) -> (String, Self) {
        use crate::http::listener::terminal_upgrade::{EVENTS_PATH, EVENTS_PROTOCOL};
        let (status_code, reply) = server
            .json(
                "POST",
                "/v2/event-tickets",
                bearer,
                session,
                json!({"changed_data":true}),
            )
            .await;
        assert_eq!(status_code, 201, "{reply}");
        let ticket = case_text(&reply["ticket"]);
        let mut headers = server.handshake(ticket);
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            format!("{EVENTS_PROTOCOL}, ticket.{ticket}")
                .parse()
                .unwrap(),
        );
        let mut io = if small_buffer {
            let tcp = tokio::net::TcpSocket::new_v4().unwrap();
            tcp.set_recv_buffer_size(4096).unwrap();
            let tcp = tcp
                .connect(([127, 0, 0, 1], server.port).into())
                .await
                .unwrap();
            server
                .client
                .connect("localhost".try_into().unwrap(), tcp)
                .await
                .unwrap()
        } else {
            server.connect().await
        };
        write_request(&mut io, EVENTS_PATH, &headers).await;
        assert_eq!(status(&read_head(&mut io).await), 101);
        let mut stream = Self::Socket(Box::new(
            WebSocketStream::from_raw_socket(io, Role::Client, None).await,
        ));
        let hello = stream.next().await;
        assert_eq!(hello["type"], "hello");
        (case_text(&hello["binding"]).into(), stream)
    }

    async fn sse(server: &Server, session: &str) -> (String, Self) {
        let (code, created) = server
            .json(
                "POST",
                "/v1/subscriptions",
                "writer",
                session,
                json!({"kind":"application"}),
            )
            .await;
        assert_eq!(code, 201, "{created}");
        let client = reqwest::Client::builder()
            .add_root_certificate(
                reqwest::Certificate::from_pem(server.certificate.as_bytes()).unwrap(),
            )
            .no_proxy()
            .build()
            .unwrap();
        let reply = client
            .get(format!(
                "https://localhost:{}{}",
                server.port,
                case_text(&created["events_path"])
            ))
            .header("origin", origin())
            .header("x-build-session", session)
            .header("accept", "text/event-stream; build-events=2")
            .bearer_auth("writer")
            .send()
            .await
            .unwrap();
        assert_eq!(reply.status(), 200);
        let mut stream = Self::Sse(reply, Vec::new());
        let hello = stream.next().await;
        assert_eq!(hello["changed_data"], true);
        (case_text(&hello["subscription_id"]).into(), stream)
    }

    async fn next(&mut self) -> Value {
        use futures_util::StreamExt;
        timeout(TIMEOUT, async {
            match self {
                Self::Socket(socket) => {
                    let text = socket.next().await.unwrap().unwrap().into_text().unwrap();
                    serde_json::from_str(text.as_str()).unwrap()
                }
                Self::Sse(reply, held) => loop {
                    if let Some(end) = held.windows(2).position(|bytes| bytes == b"\n\n") {
                        let bytes: Vec<_> = held.drain(..end + 2).collect();
                        if let Some(data) = std::str::from_utf8(&bytes)
                            .unwrap()
                            .lines()
                            .find_map(|line| line.strip_prefix("data: "))
                        {
                            break serde_json::from_str(data).unwrap();
                        }
                    } else {
                        held.extend_from_slice(
                            &reply
                                .chunk()
                                .await
                                .unwrap()
                                .expect("SSE ended before the event"),
                        );
                    }
                },
            }
        })
        .await
        .unwrap()
    }

    async fn change(&mut self) -> Value {
        loop {
            let event = self.next().await;
            if event["type"] == "changed" {
                return event;
            }
        }
    }
}

#[tokio::test]
async fn application_event_ten_live_sockets_isolate_a_stalled_reader() {
    let server = Server::start(fake_handler()).await;
    let (witness, mut outputs) = tokio::sync::mpsc::unbounded_channel();
    *server.state.output_observer.lock().unwrap() = Some(Arc::new(move |authority| {
        let _ = witness.send(authority);
    }));
    let mut live = Vec::new();
    let mut stalled = None;
    for index in 0..10 {
        let bearer = if index < 5 {
            "event-family-a"
        } else {
            "event-family-b"
        };
        let (code, opening) = server
            .json(
                "POST",
                "/v1/sessions",
                bearer,
                "",
                json!({"api_range":">=3 <4"}),
            )
            .await;
        assert_eq!(code, 201, "{opening}");
        let session = case_text(&opening["session_id"]);
        let (handle, stream) =
            TestEventStream::websocket(&server, session, bearer, index == 0).await;
        let authority = timeout(TIMEOUT, outputs.recv()).await.unwrap().unwrap();
        if index == 0 {
            let streams = server
                .state
                .openings
                .lock()
                .unwrap()
                .get(session)
                .unwrap()
                .streams
                .clone();
            stalled = Some((stream, streams.binding(Some(&handle)).unwrap(), authority));
        } else {
            live.push(stream);
        }
    }
    let (slow, stream, output) = stalled.unwrap();
    async fn ping_all(clients: &mut [TestEventStream]) {
        for client in clients.iter_mut() {
            let TestEventStream::Socket(socket) = client else {
                panic!("expected WebSocket");
            };
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    r#"{"type":"ping","nonce":"healthy"}"#.into(),
                ))
                .await
                .unwrap();
        }
        for client in clients {
            assert_eq!(
                client.next().await,
                json!({"type":"pong","nonce":"healthy"})
            );
        }
    }
    ping_all(&mut live).await;
    park_application_output(&stream, &output).await;
    ping_all(&mut live).await;
    assert!(
        output.has_pending_write(),
        "all nine peers answered while the tenth writer was pending"
    );
    drop(slow);
    drop(live);
    server.stop().await;
}

async fn park_application_output(
    stream: &super::super::subscriptions::HttpStream,
    output: &crate::http::listener::OutputAuthority,
) {
    let payload = json!({"type":"event","body":"x".repeat(256 * 1024)});
    for _ in 0..32 {
        if output.has_pending_write() {
            break;
        }
        assert!(stream.binding.events().push(payload.clone()).is_ok());
        timeout(TIMEOUT, async {
            while stream.queued().0 > 0 && !output.has_pending_write() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
    assert!(
        output.has_pending_write(),
        "application output must be blocked"
    );
}

/// A server over a real project conversation, with the agent a client watches.
struct WatchedAgent {
    _root: tempfile::TempDir,
    bus: Arc<crate::changes::ChangeBus>,
    owner: String,
    agent: String,
    server: Server,
}

impl WatchedAgent {
    async fn start() -> Self {
        use crate::app::{AppMutex, AppState};

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let repo = crate::git_fixture::init_repo_named(&root, "repo");
        let context =
            crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.clone()).unwrap();
        let mut app =
            AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
                .with_task_store(root.join("store"))
                .unwrap();
        let project = app.add_project(repo, "main".into());
        let conversation = app
            .project_ensure_conversation(&json!({"project_id":project}))
            .unwrap();
        let owner = case_text(&conversation["entity_id"]).to_owned();
        let agents = app.agent_list(&json!({"entity_id":owner})).unwrap();
        let agent = case_text(&agents["agents"][0]["id"]).to_owned();
        assert_ne!(owner, agent);
        let bus = app.changes();
        let server = Server::start(AppState::handler(Arc::new(AppMutex::new(app)))).await;
        Self {
            _root: temp,
            bus,
            owner,
            agent,
            server,
        }
    }

    async fn watch(&self, session: &str, binding: &str, id: &str) -> (u64, Value) {
        self.server
            .json_with_binding(
                "PUT",
                &format!("/v2/subscriptions/{id}"),
                "writer",
                session,
                Some(binding),
                json!({"topic":"agent","agent_id":self.agent}),
            )
            .await
    }

    fn note_state(&self) {
        self.bus.note_kind(&self.owner, crate::changes::Kind::State);
    }
}

async fn register_event_client(server: &Server, session: &str, binding: &str) {
    let (status, registered) = server
        .json_with_binding(
            "PUT",
            "/v2/session/client",
            "writer",
            session,
            Some(binding),
            json!({}),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(registered["binding"], binding);
}

#[tokio::test]
async fn application_event_watch_rotates_over_one_mounted_socket() {
    let watched = WatchedAgent::start().await;
    let server = &watched.server;
    let opening = server.opening().await;
    let session = case_text(&opening["session_id"]);
    let (binding, mut stream) = TestEventStream::open(server, session, false).await;
    register_event_client(server, session, &binding).await;

    for sequence in 1..=520 {
        let id = format!("watch-seq:{sequence}");
        let (installed, reply) = watched.watch(session, &binding, &id).await;
        assert_eq!(installed, 201, "{id}: {reply}");
        let (removed, reply) = server
            .json_with_binding(
                "DELETE",
                &format!("/v2/subscriptions/{id}"),
                "writer",
                session,
                Some(&binding),
                Value::Null,
            )
            .await;
        assert_eq!(removed, 204, "{id}: {reply}");
    }

    let next = "watch-seq:521";
    assert_eq!(watched.watch(session, &binding, next).await.0, 201);
    assert_eq!(watched.watch(session, &binding, "watch-seq:1").await.0, 409);
    watched.note_state();
    assert!(watched.bus.flush() > 0);
    assert_eq!(stream.change().await["subscription"], next);
    drop(stream);
    watched.server.stop().await;
}

/// Drive `answer` until `reached` fires. Answering first is the failure.
async fn reached_before_answer(
    reached: &tokio::sync::Notify,
    answer: impl std::future::Future<Output = (u64, Value)> + Unpin,
) {
    tokio::select! {
        result = timeout(TIMEOUT, reached.notified()) => result.unwrap(),
        answer = answer => panic!("watch answered without holding the PUT: {answer:?}"),
    }
}

async fn overlapping_event_watches(sse: bool) {
    let watched = WatchedAgent::start().await;
    let server = &watched.server;
    let opening = server.opening().await;
    let session = case_text(&opening["session_id"]);
    let (binding, mut stream) = TestEventStream::open(server, session, sse).await;
    register_event_client(server, session, &binding).await;

    let gate = Arc::new(crate::http::runtime::event_socket::WatchReplyGate::default());
    *server.state.event_watch_reply.lock().unwrap() = Some(gate.clone());
    let first = watched.watch(session, &binding, "agent");
    tokio::pin!(first);
    reached_before_answer(&gate.installed, first.as_mut()).await;
    timeout(TIMEOUT, gate.entering.notified()).await.unwrap();
    watched.note_state();
    watched.bus.flush();
    assert_eq!(stream.change().await["subscription"], "agent");

    let second = watched.watch(session, &binding, "successor");
    tokio::pin!(second);
    reached_before_answer(&gate.entering, second.as_mut()).await;
    server.state.event_watch_reply.lock().unwrap().take();
    gate.release.notify_one();
    let (first, second) = timeout(TIMEOUT, async { tokio::join!(first, second) })
        .await
        .unwrap();
    assert_eq!((first.0, second.0), (201, 201));

    watched.note_state();
    tokio::time::sleep(watched.bus.window()).await;
    watched.bus.flush();
    assert_both_watches_hear_it(&mut stream).await;
}

async fn assert_both_watches_hear_it(stream: &mut TestEventStream) {
    let first = stream.change().await;
    let second = stream.change().await;
    assert_eq!(
        std::collections::BTreeSet::from([
            case_text(&first["subscription"]),
            case_text(&second["subscription"])
        ]),
        std::collections::BTreeSet::from(["agent", "successor"])
    );
}

#[tokio::test]
async fn application_event_rebinding_replaces_sse_and_websocket_in_one_slot() {
    use crate::http::listener::terminal_upgrade::{EVENTS_PATH, EVENTS_PROTOCOL};
    use futures_util::StreamExt;

    let server = Server::start(fake_handler()).await;
    let opening = server.opening().await;
    let session = case_text(&opening["session_id"]);
    let (_, prior) = server
        .json(
            "POST",
            "/v1/subscriptions",
            "writer",
            session,
            json!({"kind":"application"}),
        )
        .await;
    let prior = case_text(&prior["subscription_id"]);
    let (observed, mut output) = tokio::sync::mpsc::unbounded_channel();
    *server.state.output_observer.lock().unwrap() = Some(Arc::new(move |authority| {
        let _ = observed.send(authority);
    }));
    let tcp = tokio::net::TcpSocket::new_v4().unwrap();
    tcp.set_recv_buffer_size(4096).unwrap();
    let tcp = tcp
        .connect(([127, 0, 0, 1], server.port).into())
        .await
        .unwrap();
    let mut sse = server
        .client
        .connect("localhost".try_into().unwrap(), tcp)
        .await
        .unwrap();
    let path = format!("/v1/subscriptions/{prior}/events");
    let headers = HeaderMap::from_iter([
        (
            header::HOST,
            format!("localhost:{}", server.port).parse().unwrap(),
        ),
        (header::ORIGIN, origin().parse().unwrap()),
        (header::AUTHORIZATION, "Bearer writer".parse().unwrap()),
        (
            axum::http::HeaderName::from_static("x-build-session"),
            session.parse().unwrap(),
        ),
    ]);
    write_request(&mut sse, &path, &headers).await;
    assert_eq!(status(&read_head(&mut sse).await), 200);
    let streams = server
        .state
        .openings
        .lock()
        .unwrap()
        .get(session)
        .unwrap()
        .streams
        .clone();
    let old_stream = streams.binding(Some(prior)).unwrap();
    let old = &old_stream.binding;
    let output = timeout(TIMEOUT, output.recv()).await.unwrap().unwrap();
    assert!(old.is_live());
    park_application_output(&old_stream, &output).await;

    let (code, ticket) = server
        .json_with_binding(
            "POST",
            "/v2/event-tickets",
            "writer",
            session,
            Some(prior),
            json!({}),
        )
        .await;
    assert_eq!(code, 201, "{ticket}");
    let ticket = case_text(&ticket["ticket"]);
    let mut headers = server.handshake(ticket);
    headers.insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        format!("{EVENTS_PROTOCOL}, ticket.{ticket}")
            .parse()
            .unwrap(),
    );
    let mut io = server.connect().await;
    write_request(&mut io, EVENTS_PATH, &headers).await;
    assert_eq!(status(&read_head(&mut io).await), 101);
    let mut socket = WebSocketStream::from_raw_socket(io, Role::Client, None).await;
    let hello = timeout(TIMEOUT, socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_text()
        .unwrap();
    let hello: Value = serde_json::from_str(hello.as_str()).unwrap();
    assert!(!old.is_live());
    timeout(TIMEOUT, async {
        while output.has_pending_write() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the old write ends without reader progress");
    assert!(old
        .events()
        .push(json!({"type":"event","body":"retired"}))
        .is_err());
    let binding = case_text(&hello["binding"]);
    let (code, _) = server
        .json_with_binding(
            "POST",
            "/v1/subscriptions",
            "writer",
            session,
            Some(binding),
            json!({"kind":"application"}),
        )
        .await;
    assert_eq!(code, 201);
    assert!(timeout(TIMEOUT, socket.next())
        .await
        .unwrap()
        .is_none_or(|message| message.is_err() || message.unwrap().is_close()));
    drop(sse);
    server.stop().await;
}
