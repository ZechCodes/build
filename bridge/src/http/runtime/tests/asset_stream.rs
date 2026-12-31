use super::*;

#[tokio::test]
async fn asset_stream_is_advertised_on_open_and_renewal() {
    let app = router_with(
        execution(),
        Arc::new(WitnessVerifier {
            calls: Arc::default(),
            authority: Some(authority()),
        }),
    );
    let (status, opening) = resource_json(
        &app,
        "POST",
        "/v1/sessions",
        "",
        Some(json!({"api_range":">=3 <4"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let session = opening["session_id"].as_str().unwrap();
    let (status, renewed) = resource_json(
        &app,
        "PATCH",
        format!("/v1/sessions/{session}"),
        session,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    for response in [opening, renewed] {
        assert_eq!(response["transport"]["asset_stream"], json!({"version":1}));
        assert_eq!(
            response["transport"]["library_asset_stream"],
            json!({"version":1})
        );
    }
}

use crate::app::AppState;
use crate::http::limits::OpeningBudget;
use crate::http::policy::HttpPolicy;
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_ORIGIN, ACCESS_CONTROL_EXPOSE_HEADERS,
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, ETAG, LOCATION,
    X_CONTENT_TYPE_OPTIONS,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::Value;
use std::{io, path::PathBuf, time::Duration};

const ORIGIN: &str = "https://app.example";
const ASSET_SIZE: u64 = 24 * 1024 * 1024;

struct AssetFixture {
    _root: tempfile::TempDir,
    repo: PathBuf,
    project: String,
    other_project: String,
    task: String,
    other_task: String,
    task_path: Value,
    owner: String,
    other_owner: String,
    agent: String,
    thread_path: Value,
    runtime: HttpRuntime,
    session: String,
    live: Arc<AtomicBool>,
    last_source: Arc<Mutex<Option<IpAddr>>>,
    outputs: tokio::sync::mpsc::UnboundedReceiver<super::super::super::listener::OutputAuthority>,
    client: reqwest::Client,
    connector: tokio_rustls::TlsConnector,
    base: String,
    port: u16,
    stop: tokio::sync::watch::Sender<bool>,
    server: tokio::task::JoinHandle<io::Result<()>>,
}

struct AssetVerifier {
    live: Arc<AtomicBool>,
    last_source: Arc<Mutex<Option<IpAddr>>>,
}

#[async_trait]
impl GrantVerifier for AssetVerifier {
    async fn verify(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        *self.last_source.lock().unwrap() = source;
        let mut authority = authority_with(self.live.clone(), Duration::from_secs(60));
        match bearer {
            "account-bound-token" => authority.scopes = vec!["bridge:read".into()].into(),
            "no-read" => authority.scopes = vec!["bridge:write".into()].into(),
            "different-account" => authority.identity.account_id = "account-2".into(),
            _ => return Err(AuthError::InvalidCredential),
        }
        Ok(authority)
    }

    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        _permit: Option<OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        self.verify(bearer, source).await
    }
}

struct AttachedFiles {
    task: String,
    other_task: String,
    task_path: Value,
    owner: String,
    other_owner: String,
    agent: String,
    thread_path: Value,
}

fn attached_files(app: &mut AppState, project: &str, other_project: &str) -> AttachedFiles {
    let task_file = app.tasks_attach(&json!({
        "project_id":project, "filename":"task.svg", "content_b64":crate::encoding::b64encode(b"<svg/>"),
    })).unwrap();
    let create = |app: &mut AppState, title| {
        app.tasks_create(&json!({"project_id":project,"title":title}))
            .unwrap()
            .answered()
            .unwrap()["task"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let task = create(app, "Attachment owner");
    let other_task = create(app, "Unrelated task");
    let comment = app
        .tasks_comment(&json!({
            "task_id":task, "body":"contains a file", "attachments":[task_file],
        }))
        .unwrap();
    assert!(comment.answered().is_some());

    let workspace = |app: &mut AppState, project| {
        app.project_ensure_conversation(&json!({"project_id":project}))
            .unwrap()["entity_id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let owner = workspace(app, project);
    let other_owner = workspace(app, other_project);
    let roster = app
        .agent_list(&json!({"entity_id":owner,"include_project_workers":true}))
        .unwrap();
    let agent = roster["pinned_agent_id"].as_str().unwrap().to_owned();
    let thread_file = app
        .thread_attach(&json!({
            "entity_id":owner,"agent_id":agent,"filename":"thread.png",
            "content_b64":crate::encoding::b64encode(b"\x89PNG\r\n\x1a\nsynthetic"),
        }))
        .unwrap();
    AttachedFiles {
        task,
        other_task,
        task_path: task_file["path"].clone(),
        owner,
        other_owner,
        agent,
        thread_path: thread_file["path"].clone(),
    }
}

impl AssetFixture {
    async fn start(hosted: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let root_path = root.path().canonicalize().unwrap();
        let repo = crate::git_fixture::init_repo_named(&root_path, "repo");
        let other = crate::git_fixture::init_repo_named(&root_path, "other");
        let context =
            crate::harness::HarnessContext::resolved(root_path.join("mcp.sock"), root_path.clone())
                .unwrap();
        let mut app =
            AppState::new_unrooted_configured(root_path.join("worktrees"), "main", true, context)
                .with_task_store(root_path.join("store"))
                .unwrap();
        let project = app.add_project(repo.clone(), "main".into());
        let other_project = app.add_project(other, "main".into());
        let AttachedFiles {
            task,
            other_task,
            task_path,
            owner,
            other_owner,
            agent,
            thread_path,
        } = attached_files(&mut app, &project, &other_project);

        let (cert, tls) = self_signed_tls(&root_path);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("https://localhost:{port}");
        let policy = HttpPolicy::new(&base, &[ORIGIN.into()]).unwrap();
        let live = Arc::new(AtomicBool::new(true));
        let last_source = Arc::default();
        let execution = ExecutionService::new(AppState::handler(Arc::new(AppMutex::new(app))));
        let runtime = runtime_with(
            execution,
            Arc::new(AssetVerifier {
                live: live.clone(),
                last_source: Arc::clone(&last_source),
            }),
        );
        let (output_tx, outputs) = tokio::sync::mpsc::unbounded_channel();
        *runtime.state.output_observer.lock().unwrap() = Some(Arc::new(move |output| {
            let _ = output_tx.send(output);
        }));
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let server = if hosted {
            tokio::spawn(serve_hosted_mounted(
                listener,
                tls,
                policy,
                runtime.clone(),
                stopped,
            ))
        } else {
            tokio::spawn(serve_mounted(
                listener,
                tls,
                policy,
                runtime.clone(),
                stopped,
            ))
        };
        let client = control_client(&cert);
        let session = super::project_unread::open_fixture(&client, &base).await;
        Self {
            _root: root,
            repo,
            project,
            other_project,
            task,
            other_task,
            task_path,
            owner,
            other_owner,
            agent,
            thread_path,
            runtime,
            session,
            live,
            last_source,
            outputs,
            client,
            connector: tls_connector(&cert),
            base,
            port,
            stop,
            server,
        }
    }

    fn file(&self, path: &str) -> Value {
        json!({"kind":"file","project_id":self.project,"path":path})
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    fn authenticated(&self, request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        request
            .header("origin", ORIGIN)
            .header("x-build-session", &self.session)
            .bearer_auth("account-bound-token")
    }

    fn asset(&self, locator: Value) -> reqwest::RequestBuilder {
        self.authenticated(self.client.get(self.url("/v1/assets")))
            .header("x-build-asset", encode(locator))
    }

    fn prepare_large(&self) {
        std::fs::File::create(self.repo.join("large.bin"))
            .unwrap()
            .set_len(ASSET_SIZE)
            .unwrap();
    }

    async fn park(&mut self) -> TlsSocket {
        self.park_asset(self.file("large.bin")).await
    }

    async fn park_asset(&mut self, locator: Value) -> TlsSocket {
        while self.outputs.try_recv().is_ok() {}
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(64 * 1024).unwrap();
        let socket = socket
            .connect((std::net::Ipv4Addr::LOCALHOST, self.port).into())
            .await
            .unwrap();
        let name = rustls::pki_types::ServerName::try_from("localhost").unwrap();
        let mut socket = self.connector.connect(name, socket).await.unwrap();
        let request = format!(
            "GET /v1/assets HTTP/1.1\r\nHost: localhost:{}\r\nOrigin: {ORIGIN}\r\nAuthorization: Bearer account-bound-token\r\nX-Build-Session: {}\r\nX-Build-Asset: {}\r\nConnection: close\r\n\r\n",
            self.port, self.session, encode(locator)
        );
        socket.write_all(request.as_bytes()).await.unwrap();
        let output = tokio::time::timeout(Duration::from_secs(3), self.outputs.recv())
            .await
            .unwrap()
            .unwrap();
        wait_for_pending_output(&output).await;
        socket
    }

    async fn stop(self) {
        self.stop.send(true).unwrap();
        self.server.await.unwrap().unwrap();
    }

    fn opening_budget(&self) -> Arc<OpeningBudget> {
        self.runtime.state.openings.lock().unwrap()[&self.session]
            .budget
            .clone()
    }
}

async fn wait_for_capacity(budget: &OpeningBudget) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if let (Some(_), Some(_)) = (budget.try_asset_read(), budget.try_asset_read()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both per-Opening permits return after the sockets close");
}

fn encode(locator: Value) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(&locator).unwrap())
}

fn assert_asset_policy(response: &reqwest::Response) {
    let headers = response.headers();
    assert_eq!(headers[CACHE_CONTROL], "private, no-store, no-transform");
    assert_eq!(headers["cdn-cache-control"], "no-store");
    assert_eq!(headers["cloudflare-cdn-cache-control"], "no-store");
    assert_eq!(headers[X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert!(!headers.contains_key(LOCATION));
}

fn library_fixture(f: &AssetFixture) -> crate::project_library::ProjectLibrary {
    use crate::project_library::{library_root, ProjectLibrary};
    ProjectLibrary::new(library_root(f._root.path()))
}

fn library_version(
    library: &crate::project_library::ProjectLibrary,
    project: &str,
    asset_id: Option<String>,
    file_name: &str,
    bytes: &[u8],
) -> String {
    library
        .publish_asset(
            project,
            crate::project_library::NewVersion {
                asset_id,
                name: None,
                file_name: file_name.into(),
                mime: "image/svg+xml".into(),
                content: bytes.to_vec(),
                agent_id: "fixture-agent".into(),
                task: None,
                note: None,
                created_at: "2026-12-31T00:00:00Z".into(),
            },
        )
        .unwrap()
        .id
}

fn project_asset(project: &str, id: &str, version: u64) -> Value {
    json!({"kind":"project_asset","project_id":project,"asset_id":id,"version":version})
}

#[tokio::test]
async fn asset_stream_http_reads_only_a_projects_exact_catalogued_version() {
    for hosted in [false, true] {
        let f = AssetFixture::start(hosted).await;
        let library = library_fixture(&f);
        let asset_id = library_version(&library, &f.project, None, "drawing.svg", b"<svg/>");
        let asset = |version| f.asset(project_asset(&f.project, &asset_id, version));
        let original = asset(1).send().await.unwrap();
        assert_eq!(original.status(), StatusCode::OK);
        assert_asset_policy(&original);
        assert_eq!(original.headers()[CONTENT_TYPE], "application/octet-stream");
        assert_eq!(original.headers()[CONTENT_DISPOSITION], "attachment");
        let original_etag = original.headers()[ETAG].clone();
        assert_eq!(original.bytes().await.unwrap(), "<svg/>");

        library_version(
            &library,
            &f.project,
            Some(asset_id.clone()),
            "drawing.html",
            b"<script/>",
        );
        let response = asset(1)
            .header("range", "bytes=1-3")
            .header("if-match", &original_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes 1-3/6");
        assert_eq!(response.bytes().await.unwrap(), "svg");
        let stale = asset(2)
            .header("if-match", &original_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(stale.status(), StatusCode::PRECONDITION_FAILED);
        let new = asset(2).send().await.unwrap();
        assert_eq!(new.status(), StatusCode::OK);
        assert_eq!(new.headers()[CONTENT_DISPOSITION], "attachment");
        assert_eq!(new.bytes().await.unwrap(), "<script/>");

        for locator in [
            project_asset(&f.other_project, &asset_id, 1),
            project_asset("missing-project", &asset_id, 1),
            project_asset(&f.project, &asset_id, 3),
        ] {
            for range in [None, Some("bytes=0-1")] {
                let mut request = f.asset(locator.clone());
                if let Some(range) = range {
                    request = request.header("range", range);
                }
                let response = request.send().await.unwrap();
                assert_asset_policy(&response);
                assert_eq!(response.status(), StatusCode::NOT_FOUND);
            }
        }

        let legacy = f
            .authenticated(f.client.post(f.url(&format!(
                "/v1/projects/{}/assets/{asset_id}/content-queries",
                f.project
            ))))
            .json(&json!({"version":1}))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(
            legacy["result"]["content_b64"],
            crate::encoding::b64encode(b"<svg/>")
        );

        let home = library.project_home(&f.project);
        let catalog_path = home.join("library.json");
        let mut catalog: Value =
            serde_json::from_slice(&std::fs::read(&catalog_path).unwrap()).unwrap();
        catalog["assets"][0]["versions"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        std::fs::write(&catalog_path, serde_json::to_vec(&catalog).unwrap()).unwrap();
        assert!(home.join("assets").join(&asset_id).join("v1").is_file());
        let removed = asset(1)
            .header("range", "bytes=0-1")
            .header("if-match", original_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            asset(1).send().await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            asset(2).send().await.unwrap().bytes().await.unwrap(),
            "<script/>"
        );
        f.stop().await;
    }
}

#[tokio::test]
async fn asset_stream_http_library_stalls_leave_board_reads_free_and_stop_on_revocation() {
    let mut f = AssetFixture::start(true).await;
    let library = library_fixture(&f);
    let bytes = vec![42; ASSET_SIZE as usize];
    let asset = library_version(&library, &f.project, None, "large.bin", &bytes);
    let locator = project_asset(&f.project, &asset, 1);
    let mut revoked = f.park_asset(locator.clone()).await;
    let cancelled = f.park_asset(locator.clone()).await;
    assert_eq!(
        f.asset(locator.clone()).send().await.unwrap().status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let board = tokio::time::timeout(
        Duration::from_secs(2),
        f.authenticated(f.client.get(f.url("/v1/board"))).send(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(board.status(), StatusCode::OK);
    let budget = f.opening_budget();
    drop(cancelled);

    f.live.store(false, Ordering::SeqCst);
    let response = read_response(&mut revoked).await;
    assert_eq!(response.content_length, bytes.len());
    assert!(response.received < response.content_length);
    assert_eq!(
        f.asset(locator)
            .header("range", "bytes=0-1")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    f.runtime.state.reap_ended();
    assert_eq!(f.runtime.opening_count(), 0);
    wait_for_capacity(&budget).await;
    f.stop().await;
}

#[tokio::test]
async fn asset_stream_http_full_ranges_and_legacy_json_coexist() {
    let f = AssetFixture::start(false).await;
    std::fs::write(f.repo.join("example.bin"), b"0123456789").unwrap();
    std::fs::write(f.repo.join("empty.bin"), b"").unwrap();
    let asset = || f.asset(f.file("example.bin"));

    let response = asset().send().await.unwrap();
    assert_asset_policy(&response);
    assert_eq!(response.status(), StatusCode::OK);
    let version = response.headers()[ETAG].clone();
    assert_eq!(response.headers()[CONTENT_LENGTH], "10");
    assert_eq!(response.bytes().await.unwrap(), "0123456789");

    for (range, bounds, expected) in [
        ("bytes=2-3", "2-3", "23"),
        ("bytes=7-", "7-9", "789"),
        ("bytes=-2", "8-9", "89"),
        ("bytes=8-500", "8-9", "89"),
        ("bytes=-500", "0-9", "0123456789"),
    ] {
        let response = asset()
            .header("range", range)
            .header("if-match", &version)
            .send()
            .await
            .unwrap();
        assert_asset_policy(&response);
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            response.headers()[CONTENT_RANGE],
            format!("bytes {bounds}/10")
        );
        assert_eq!(response.headers()[ETAG], version);
        assert_eq!(
            response.headers()[CONTENT_LENGTH],
            expected.len().to_string()
        );
        assert_eq!(response.bytes().await.unwrap(), expected);
    }
    for range in [
        "bytes=20-",
        "bytes=7-2",
        "bytes=-0",
        "items=1-2",
        "bytes=0-1,4-5",
        "bytes=+1-2",
    ] {
        let response = asset().header("range", range).send().await.unwrap();
        assert_asset_policy(&response);
        assert_eq!(
            response.status(),
            StatusCode::RANGE_NOT_SATISFIABLE,
            "{range}"
        );
        assert_eq!(response.headers()[CONTENT_RANGE], "bytes */10");
        let length = response.content_length().unwrap();
        assert_eq!(response.bytes().await.unwrap().len() as u64, length);
    }
    let empty = f.asset(f.file("empty.bin")).send().await.unwrap();
    assert_eq!(empty.status(), StatusCode::OK);
    assert_eq!(empty.content_length(), Some(0));
    assert!(empty.bytes().await.unwrap().is_empty());
    let empty_range = f
        .asset(f.file("empty.bin"))
        .header("range", "bytes=-1")
        .send()
        .await
        .unwrap();
    assert_eq!(empty_range.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(empty_range.headers()[CONTENT_RANGE], "bytes */0");

    let multi_chunk = vec![42; 2 * 1024 * 1024 + 1];
    std::fs::write(f.repo.join("multi.bin"), &multi_chunk).unwrap();
    let response = f.asset(f.file("multi.bin")).send().await.unwrap();
    assert_eq!(response.content_length(), Some(multi_chunk.len() as u64));
    assert_eq!(&response.bytes().await.unwrap()[..], multi_chunk);

    std::fs::write(f.repo.join("active.html"), "<script>example</script>").unwrap();
    let active = f.asset(f.file("active.html")).send().await.unwrap();
    assert_asset_policy(&active);
    assert_eq!(active.headers()[CONTENT_TYPE], "application/octet-stream");
    assert_eq!(active.headers()[CONTENT_DISPOSITION], "attachment");
    assert_eq!(active.bytes().await.unwrap(), "<script>example</script>");

    let legacy = f
        .authenticated(f.client.post(f.url("/v1/files/content-queries")))
        .json(&json!({"project_id":f.project,"path":"example.bin"}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        legacy["result"]["content_b64"],
        crate::encoding::b64encode(b"0123456789")
    );
    std::fs::write(f.repo.join("replacement"), b"abcdefghij").unwrap();
    std::fs::rename(f.repo.join("replacement"), f.repo.join("example.bin")).unwrap();
    let stale = asset()
        .header("range", "bytes=0-2")
        .header("if-match", version)
        .send()
        .await
        .unwrap();
    assert_asset_policy(&stale);
    assert_eq!(stale.status(), StatusCode::PRECONDITION_FAILED);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["error_code"],
        "asset_changed"
    );
    f.stop().await;
}

#[tokio::test]
async fn asset_stream_http_cors_scope_source_and_attachment_ownership() {
    let f = AssetFixture::start(true).await;
    let task = |id| json!({"kind":"task_attachment","task_id":id,"path":f.task_path});
    let png = json!({"kind":"thread_attachment","entity_id":f.owner,"agent_id":f.agent,"path":f.thread_path});
    let unrelated =
        json!({"kind":"thread_attachment","entity_id":f.other_owner,"path":f.thread_path});
    let offered = "authorization,x-build-session,x-build-asset,range,if-match";
    let preflight = |origin| {
        f.client
            .request(reqwest::Method::OPTIONS, f.url("/v1/assets"))
            .header("origin", origin)
            .header("access-control-request-method", "GET")
            .header("access-control-request-headers", offered)
    };
    let allowed = preflight(ORIGIN).send().await.unwrap();
    assert_asset_policy(&allowed);
    assert_eq!(allowed.status(), StatusCode::OK);
    assert_eq!(allowed.headers()[ACCESS_CONTROL_ALLOW_ORIGIN], ORIGIN);
    let allowed_headers = allowed.headers()[ACCESS_CONTROL_ALLOW_HEADERS]
        .to_str()
        .unwrap();
    for name in offered.split(',') {
        assert!(
            allowed_headers
                .split(',')
                .any(|allowed| allowed.trim() == name),
            "{name}"
        );
    }
    let denied = preflight("https://different.example").send().await.unwrap();
    assert_asset_policy(&denied);
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(!denied.headers().contains_key(ACCESS_CONTROL_ALLOW_ORIGIN));

    let response = f
        .asset(png)
        .header("range", "bytes=0-7")
        .header("cf-connecting-ip", "192.0.2.10")
        .send()
        .await
        .unwrap();
    assert_asset_policy(&response);
    assert_eq!(
        *f.last_source.lock().unwrap(),
        Some("192.0.2.10".parse().unwrap())
    );
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()[CONTENT_TYPE], "image/png");
    let exposed = response.headers()[ACCESS_CONTROL_EXPOSE_HEADERS]
        .to_str()
        .unwrap();
    for name in ["etag", "content-range"] {
        assert!(
            exposed
                .split(',')
                .any(|exposed| exposed.trim().eq_ignore_ascii_case(name)),
            "{name}"
        );
    }
    assert_eq!(&response.bytes().await.unwrap()[..], b"\x89PNG\r\n\x1a\n");

    let owned = f.asset(task(&f.task)).send().await.unwrap();
    assert_asset_policy(&owned);
    assert_eq!(owned.status(), StatusCode::OK);
    assert_eq!(owned.headers()[CONTENT_TYPE], "application/octet-stream");
    assert_eq!(owned.headers()[CONTENT_DISPOSITION], "attachment");
    assert_eq!(owned.bytes().await.unwrap(), "<svg/>");
    for locator in [task(&f.other_task), unrelated] {
        let response = f.asset(locator).send().await.unwrap();
        assert_asset_policy(&response);
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    for (token, session, status) in [
        (
            "invalid-token",
            f.session.as_str(),
            StatusCode::UNAUTHORIZED,
        ),
        ("no-read", f.session.as_str(), StatusCode::FORBIDDEN),
        (
            "different-account",
            f.session.as_str(),
            StatusCode::UNAUTHORIZED,
        ),
        (
            "account-bound-token",
            "wrong-opening",
            StatusCode::UNAUTHORIZED,
        ),
    ] {
        let response = f
            .client
            .get(f.url("/v1/assets"))
            .bearer_auth(token)
            .header("origin", ORIGIN)
            .header("x-build-session", session)
            .header("x-build-asset", encode(task(&f.task)))
            .header("range", "bytes=0-1")
            .send()
            .await
            .unwrap();
        assert_asset_policy(&response);
        assert_eq!(response.status(), status);
        assert!(!response.headers().contains_key(CONTENT_RANGE));
    }
    f.stop().await;
}

#[tokio::test]
async fn asset_stream_http_replacement_revocation_and_cancel_release_stalled_reads() {
    let mut f = AssetFixture::start(false).await;
    f.prepare_large();
    let mut stale = f.park().await;
    let cancelled = f.park().await;
    let blocked = f.asset(f.file("large.bin")).send().await.unwrap();
    assert_asset_policy(&blocked);
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    let board = tokio::time::timeout(
        Duration::from_secs(2),
        f.authenticated(f.client.get(f.url("/v1/board"))).send(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(board.status(), StatusCode::OK);
    assert_eq!(board.json::<Value>().await.unwrap()["ok"], true);

    drop(cancelled);
    std::fs::write(f.repo.join("new.bin"), "replacement").unwrap();
    std::fs::rename(f.repo.join("new.bin"), f.repo.join("large.bin")).unwrap();
    let response = read_response(&mut stale).await;
    assert_eq!(response.content_length, ASSET_SIZE as usize);
    assert!(
        response.received < response.content_length,
        "old stream was cut after replacement"
    );
    wait_for_capacity(&f.opening_budget()).await;

    f.prepare_large();
    let mut revoked = f.park().await;
    f.live.store(false, Ordering::SeqCst);
    let response = read_response(&mut revoked).await;
    assert_eq!(response.content_length, ASSET_SIZE as usize);
    assert!(
        response.received < response.content_length,
        "revoked stream was cut"
    );
    let response = f
        .asset(f.file("large.bin"))
        .header("range", "bytes=0-1")
        .send()
        .await
        .unwrap();
    assert_asset_policy(&response);
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    f.stop().await;
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[tokio::test]
async fn asset_stream_http_reads_through_search_only_directories() {
    use std::os::unix::fs::PermissionsExt;

    if rustix::process::geteuid().is_root() {
        // A privileged process cannot exercise the missing listing permission.
        return;
    }

    let f = AssetFixture::start(false).await;
    let directory = f.repo.join("search-only");
    std::fs::create_dir_all(directory.join("nested")).unwrap();
    let path = "search-only/nested/example.bin";
    let bytes = b"known name";
    std::fs::write(f.repo.join(path), bytes).unwrap();
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o100)).unwrap();
    assert_eq!(
        std::fs::read_dir(&directory).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );

    let legacy = f
        .authenticated(f.client.post(f.url("/v1/files/content-queries")))
        .json(&json!({"project_id":f.project,"path":path}))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy.status(), StatusCode::OK);
    let legacy = legacy.json::<Value>().await.unwrap();
    assert_eq!(
        legacy["result"]["content_b64"],
        crate::encoding::b64encode(bytes)
    );

    let streamed = f.asset(f.file(path)).send().await.unwrap();
    assert_eq!(streamed.status(), StatusCode::OK);
    let version = streamed.headers()[ETAG].clone();
    assert_eq!(&streamed.bytes().await.unwrap()[..], bytes);
    let range = f
        .asset(f.file(path))
        .header("range", "bytes=1-3")
        .header("if-match", version)
        .send()
        .await
        .unwrap();
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.headers()[CONTENT_RANGE], "bytes 1-3/10");
    assert_eq!(&range.bytes().await.unwrap()[..], b"now");
    std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
    f.stop().await;
}

#[tokio::test]
async fn asset_stream_final_checked_read_survives_replacement_but_output_requires_authority() {
    use crate::http::listener::{BoundedIo, OutputAuthority};
    use futures_util::StreamExt;

    let f = AssetFixture::start(false).await;
    let path = f.repo.join("version.bin");
    let original = vec![42; 256 * 1024 + 1];
    std::fs::write(&path, &original).unwrap();

    // Drive the real response body separately from the socket so a rename
    // lands exactly after the checked final read and before output.
    let read = || async {
        let output = OutputAuthority::default();
        let mut request = Request::get("/v1/assets")
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("x-build-session", &f.session)
            .header("x-build-asset", encode(f.file("version.bin")))
            .body(Body::empty())
            .unwrap();
        request.extensions_mut().insert(output.clone());
        let response = f.runtime.router().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        (response, output)
    };
    let replacement = f.repo.join("replacement.bin");
    let (response, _) = read().await;
    let mut body = response.into_body().into_data_stream();
    let first_chunk = body.next().await.unwrap().unwrap();
    assert!(first_chunk.len() < original.len());
    assert_eq!(&first_chunk[..], &original[..first_chunk.len()]);
    std::fs::write(&replacement, b"old version").unwrap();
    std::fs::rename(&replacement, &path).unwrap();
    assert!(body.next().await.unwrap().is_err());
    drop(body);

    let (response, output) = read().await;
    let version = response.headers()[ETAG].clone();
    let length = response.headers()[CONTENT_LENGTH]
        .to_str()
        .unwrap()
        .parse::<usize>()
        .unwrap();
    let mut body = response.into_body().into_data_stream();
    let final_chunk = body.next().await.unwrap().unwrap();
    assert_eq!(final_chunk.len(), length);

    std::fs::write(&replacement, b"new version").unwrap();
    std::fs::rename(&replacement, &path).unwrap();
    assert!(body.next().await.is_none());
    drop(body);
    let (socket, peer) = tokio::io::duplex(length);
    write_and_flush_duplex(BoundedIo::new(socket, output), final_chunk.to_vec())
        .await
        .unwrap();
    assert_eq!(drain_duplex(peer).await, b"old version");

    let stale = f
        .asset(f.file("version.bin"))
        .header("range", "bytes=0-2")
        .header("if-match", version)
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::PRECONDITION_FAILED);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["error_code"],
        "asset_changed"
    );

    let (response, output) = read().await;
    let final_chunk = response
        .into_body()
        .into_data_stream()
        .next()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&final_chunk[..], b"new version");
    f.live.store(false, Ordering::SeqCst);
    let mut socket = BoundedIo::new(tokio::io::sink(), output);
    assert_eq!(
        socket.write_all(&final_chunk).await.unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
    f.stop().await;
}
