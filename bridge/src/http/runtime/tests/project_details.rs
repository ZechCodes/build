//! Project activity and disk usage over their HTTP routes: what each answers,
//! and the code of a refusal. A refusal of the handler's is a `200` with
//! `ok: false`; the statuses are for what never reached it.

use super::*;
use crate::app::{AppMutex, AppState};
use serde_json::Value;
use std::time::{Duration, Instant};

const NO_PROJECT: &str = "nope";
const WITHOUT_READ: &str = "fixture-without-read";

struct FixtureVerifier(VerifiedAuthority);

#[async_trait]
impl GrantVerifier for FixtureVerifier {
    async fn verify(
        &self,
        bearer: &str,
        _source: Option<IpAddr>,
    ) -> Result<VerifiedAuthority, AuthError> {
        let mut authority = self.0.clone();
        if bearer == WITHOUT_READ {
            authority.scopes = vec!["bridge:write".into()].into();
        }
        Ok(authority)
    }

    async fn revalidate(
        &self,
        bearer: &str,
        source: Option<IpAddr>,
        _opening_renewal: Option<OpeningRenewalPermit>,
    ) -> Result<VerifiedAuthority, AuthError> {
        self.verify(bearer, source).await
    }
}

struct Fixture {
    _root: tempfile::TempDir,
    app: Router,
    session: String,
    project: String,
    state: Arc<AppMutex>,
    intake: Arc<crate::carrier::FrameIntake>,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_tasks(0).await
    }

    async fn with_tasks(count: usize) -> Self {
        Self::with_task_data(count, |_| {}, |_, _, _| {}).await
    }

    async fn with_task_data(
        count: usize,
        drafts: impl FnOnce(&mut [crate::tracker::Task]),
        projections: impl FnOnce(&crate::store::Store, &str, &[crate::tracker::Task]),
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let repo = crate::git_fixture::init_repo_named(&root, "repo");
        let context =
            crate::harness::HarnessContext::resolved(root.join("mcp.sock"), root.clone()).unwrap();
        let mut state =
            AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
                .with_task_store(root.join("store"))
                .unwrap();
        let project = state.add_project(repo, "main".into());
        if count > 0 {
            let store = state.attached_store_for_test().unwrap();
            let key = store
                .writer_for_test()
                .query_row(
                    "SELECT path FROM device_project_ids WHERE project_id=?1",
                    [&project],
                    |row| row.get::<_, String>(0),
                )
                .unwrap();
            let mut tasks = (1..=count)
                .map(|i| {
                    let mut task = crate::tracker::Task::drafted(
                        &key,
                        &format!("Task {i}"),
                        crate::tracker::Actor::User,
                        "2027-01-01T10:00:00Z",
                    );
                    task.status = if i % 2 == 0 { "ready" } else { "done" }.into();
                    task.labels = vec![if i % 4 == 0 { "Bridge" } else { "SPA" }.into()];
                    task.body = "Body content for the legacy task list. ".repeat(25);
                    task
                })
                .collect::<Vec<_>>();
            drafts(&mut tasks);
            let tasks = store.seed_tracker_tasks_for_test(tasks).unwrap();
            projections(&store, &key, &tasks);
        }
        let state = Arc::new(AppMutex::new(state));
        let intake = crate::carrier::FrameIntake::new(
            AppState::handler(state.clone()),
            crate::transport::generate_transport_keypair(),
        );
        let app = runtime_with(intake.execution(), Arc::new(FixtureVerifier(authority()))).router();
        let opened = app
            .clone()
            .oneshot(open_request(Body::from(r#"{"api_range":">=3 <4"}"#)))
            .await
            .unwrap();
        Self {
            _root: dir,
            app,
            session: opening_id(opened).await,
            project,
            state,
            intake,
        }
    }

    /// `resource` of `project`: posted when there is a body, read otherwise.
    async fn ask(&self, project: &str, resource: &str, body: Option<Value>) -> (StatusCode, Value) {
        let method = if body.is_some() { "POST" } else { "GET" };
        let uri = format!("/v1/projects/{project}/{resource}");
        resource_json(&self.app, method, uri, &self.session, body).await
    }

    async fn answered(&self, resource: &str, body: Option<Value>) -> Value {
        let (status, reply) = self.ask(&self.project, resource, body).await;
        assert_eq!(status, StatusCode::OK, "{resource}: {reply}");
        assert_eq!(reply["ok"], true, "{resource}: {reply}");
        reply["result"].clone()
    }
}

fn around_now() -> Value {
    let at = |days| {
        (time::OffsetDateTime::now_utc() + time::Duration::days(days))
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap()
    };
    json!({"from": at(-1), "to": at(1)})
}

#[tokio::test]
async fn commits_are_counted_and_listed_over_http() {
    let fixture = Fixture::new().await;
    let counted = fixture
        .answered("activity-queries", Some(around_now()))
        .await;
    assert!(counted["total"].as_u64() > Some(0), "{counted}");
    let listed = fixture
        .answered("activity-commit-queries", Some(around_now()))
        .await;
    assert_eq!(listed["revision"], counted["revision"]);
    assert_eq!(
        listed["commits"].as_array().unwrap().len() as u64,
        counted["total"].as_u64().unwrap()
    );
}

#[tokio::test]
async fn a_measurement_asked_for_over_http_is_what_the_next_read_answers() {
    let fixture = Fixture::new().await;
    let before = fixture.answered("disk", None).await;
    assert_eq!(before["measurement"], Value::Null, "{before}");
    let asked = fixture.answered("disk-measurements", Some(json!({}))).await;
    assert_ne!(asked["state"], "idle", "{asked}");

    let deadline = Instant::now() + Duration::from_secs(30);
    let answer = loop {
        let answer = fixture.answered("disk", None).await;
        if answer["state"] == "idle" {
            break answer;
        }
        assert!(Instant::now() < deadline, "the walk never ended: {answer}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    assert!(
        answer["measurement"]["total_bytes"].as_u64() > Some(0),
        "{answer}"
    );
}

#[tokio::test]
async fn every_route_answers_not_found_for_an_unknown_project() {
    let fixture = Fixture::new().await;
    for (resource, body) in [
        ("activity-queries", Some(around_now())),
        ("activity-commit-queries", Some(around_now())),
        ("disk", None),
        ("disk-measurements", Some(json!({}))),
    ] {
        let (status, reply) = fixture.ask(NO_PROJECT, resource, body).await;
        assert_eq!(status, StatusCode::OK, "{resource}: {reply}");
        assert_eq!(reply["ok"], false, "{resource}: {reply}");
        assert_eq!(reply["error_code"], "not_found", "{resource}: {reply}");
        assert_eq!(reply["error"], "unknown project: nope", "{resource}");
    }
}

#[tokio::test]
async fn a_range_that_ends_before_it_starts_is_refused() {
    let fixture = Fixture::new().await;
    let range = around_now();
    let backwards = json!({"from": range["to"], "to": range["from"]});
    for resource in ["activity-queries", "activity-commit-queries"] {
        let (status, reply) = fixture
            .ask(&fixture.project, resource, Some(backwards.clone()))
            .await;
        assert_eq!(status, StatusCode::OK, "{resource}: {reply}");
        assert_eq!(reply["ok"], false, "{resource}: {reply}");
        assert_eq!(reply["error_code"], "invalid_params", "{resource}: {reply}");
    }
}

#[tokio::test]
async fn v2_task_list_uses_verified_opening_and_typed_errors() {
    let fixture = Fixture::new().await;
    let target = format!("/v2/projects/{}/tasks", fixture.project);
    let (status, body) = resource_json(&fixture.app, "GET", &target, &fixture.session, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["items"], json!([]));
    assert_eq!(body["next_cursor"], Value::Null);
    for (session, target, request_body, code, expected) in [
        (
            "wrong",
            target.clone(),
            None,
            "unauthorized",
            StatusCode::UNAUTHORIZED,
        ),
        (
            &*fixture.session,
            format!("{target}?limit=1&limit=2"),
            None,
            "invalid_query",
            StatusCode::BAD_REQUEST,
        ),
        (
            &*fixture.session,
            format!("{target}?cursor=other"),
            None,
            "invalid_cursor",
            StatusCode::BAD_REQUEST,
        ),
        (
            &*fixture.session,
            "/v2/projects/absent/tasks".into(),
            None,
            "not_found",
            StatusCode::NOT_FOUND,
        ),
        (
            &*fixture.session,
            target.clone(),
            Some(json!({})),
            "invalid_request",
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (status, body) =
            resource_json(&fixture.app, "GET", target, session, request_body).await;
        assert_eq!(status, expected, "{body}");
        assert_eq!(body["code"], code);
        assert_eq!(body["status"], expected.as_u16());
        assert_eq!(body["retryable"], false);
        assert!(body["request_id"].is_string());
    }
}

impl Fixture {
    async fn v2_https(
        &self,
        method: &str,
        target: &str,
        authorized: bool,
    ) -> (u16, HeaderMap, axum::body::Bytes) {
        self.v2_https_with_token(method, target, authorized, "account-bound-token")
            .await
    }

    async fn v2_https_with_token(
        &self,
        method: &str,
        target: &str,
        authorized: bool,
        token: &str,
    ) -> (u16, HeaderMap, axum::body::Bytes) {
        let request = self.v2_request(method, target, authorized, token);
        self.https_response(request).await
    }

    fn v2_request(
        &self,
        method: &str,
        target: &str,
        authorized: bool,
        token: &str,
    ) -> Request<Body> {
        Request::builder()
            .method(method)
            .uri(target)
            .header("X-Build-Request-Id", "parity")
            .header("X-Build-Priority", "background")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(
                "X-Build-Session",
                if authorized {
                    self.session.as_str()
                } else {
                    "wrong-opening"
                },
            )
            .body(Body::empty())
            .unwrap()
    }

    async fn https_response(
        &self,
        mut request: Request<Body>,
    ) -> (u16, HeaderMap, axum::body::Bytes) {
        request
            .extensions_mut()
            .insert(super::super::super::listener::OutputAuthority::default());
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), 9 * 1024 * 1024)
            .await
            .unwrap();
        (status, headers, bytes)
    }

    async fn v2_rtc(&self, method: &str, target: &str, authorized: bool) -> (u16, Value, String) {
        let request = json!({"method": method, "path":target, "headers":{"x-build-request-id":"parity","x-build-priority":"background"}, "length":0});
        let message = if authorized {
            crate::rtc::clear_tests::v2_resource_reply(self.intake.clone(), request).await
        } else {
            use crate::carrier::SessionSender;
            let (sender, mut replies, _) = SessionSender::observable_clear("unverified");
            crate::api::v2::rtc::accept(
                &self.intake.execution(),
                sender,
                json!({"id":"parity","request":request.to_string()}),
            )
            .await;
            let envelope = replies.try_recv().unwrap();
            SessionSender::decrypt_push("", &envelope)["resource"]
                .as_str()
                .unwrap()
                .into()
        };
        decode_rtc_response(&message)
    }

    async fn v2_answer(
        &self,
        method: &str,
        target: &str,
        authorized: bool,
        expected: u16,
    ) -> Value {
        let (status, headers, body) = self.v2_https(method, target, authorized).await;
        let rtc = self.v2_rtc(method, target, authorized).await;
        assert_eq!(status, expected, "{target}");
        assert_carrier_parity(status, &headers, &body, rtc, target);
        serde_json::from_slice(&body).unwrap()
    }
}

fn decode_rtc_response(message: &str) -> (u16, Value, String) {
    let (head, body) = message.split_once('\n').unwrap();
    let meta: Value = serde_json::from_str(head).unwrap();
    assert_eq!(meta["length"], body.len());
    (
        meta["status"].as_u64().unwrap() as u16,
        meta["headers"].clone(),
        body.into(),
    )
}

fn assert_carrier_parity(
    status: u16,
    headers: &HeaderMap,
    body: &[u8],
    (rtc_status, rtc_headers, rtc_body): (u16, Value, String),
    target: &str,
) {
    assert_eq!(status, rtc_status, "{target}");
    assert_eq!(body, rtc_body.as_bytes(), "{target}");
    for (name, value) in rtc_headers.as_object().unwrap() {
        assert_eq!(
            headers[name].to_str().unwrap(),
            value.as_str().unwrap(),
            "{name}"
        );
    }
}

#[tokio::test]
async fn v2_task_list_preserves_background_priority_on_both_carriers() {
    let fixture = Fixture::new().await;
    let observed = Arc::new(Mutex::new(Vec::new()));
    let requests = observed.clone();
    fixture
        .intake
        .execution()
        .dispatcher
        .handler()
        .clock
        .observe_requests(Arc::new(move |frame, phase, _| {
            if phase == "admitted" && frame.payload["method"] == "v2.tasks.list" {
                requests
                    .lock()
                    .unwrap()
                    .push(frame.payload["priority"].clone());
            }
        }));
    fixture
        .v2_answer(
            "GET",
            &format!("/v2/projects/{}/tasks", fixture.project),
            true,
            200,
        )
        .await;
    assert_eq!(
        *observed.lock().unwrap(),
        vec![json!("background"), json!("background")]
    );
}

#[tokio::test]
async fn v2_task_list_has_identical_https_and_rtc_pages_and_permission_refusals() {
    let fixture = Fixture::with_tasks(12).await;
    let tasks = format!("/v2/projects/{}/tasks", fixture.project);
    let filters = format!("{tasks}?status=ready&status=done&label=bridge&limit=2");
    let page = fixture.v2_answer("GET", &filters, true, 200).await;
    assert_eq!(page["items"][0]["number"], 12);
    assert_eq!(page["items"][1]["number"], 8);
    let cursor = page["next_cursor"].as_str().unwrap();
    let next = fixture
        .v2_answer("GET", &format!("{filters}&cursor={cursor}"), true, 200)
        .await;
    assert_eq!(next["items"][0]["number"], 4);
    assert_eq!(next["next_cursor"], Value::Null);
    let changed = fixture
        .v2_answer(
            "GET",
            &format!("{tasks}?status=done&cursor={cursor}"),
            true,
            400,
        )
        .await;
    assert_eq!(changed["code"], "invalid_cursor");
    let absent = fixture
        .v2_answer("GET", &format!("{tasks}?number=999"), true, 200)
        .await;
    assert_eq!(absent["items"], json!([]));
    for (method, target, authorized, code, status) in [
        ("GET", tasks.clone(), false, "unauthorized", 401),
        (
            "GET",
            "/v2/projects/missing/tasks?number=4".into(),
            true,
            "not_found",
            404,
        ),
        (
            "GET",
            format!("{tasks}?limit=1&limit=2"),
            true,
            "invalid_query",
            400,
        ),
        (
            "GET",
            format!("{tasks}?label=%FF"),
            true,
            "invalid_query",
            400,
        ),
        ("POST", tasks, true, "method_not_allowed", 405),
    ] {
        let error = fixture.v2_answer(method, &target, authorized, status).await;
        assert_eq!(error["code"], code);
    }
}

#[tokio::test]
async fn v2_task_list_matches_filters_and_sort_pages_on_both_carriers() {
    use crate::tracker::{Actor, Assignee, TaskPriority};

    let fixture = Fixture::with_task_data(
        4,
        |tasks| {
            let parent = tasks[0].id.clone();
            tasks[1].links.parent_task_id = Some(parent);
            tasks[1].links.workspace_ids.push("workspace-one".into());
            tasks[0].assignee = Some(Assignee::User);
            tasks[2].watched = true;
            for (task, (created, updated, priority)) in tasks.iter_mut().zip([
                (2, 4, TaskPriority::High),
                (1, 5, TaskPriority::Low),
                (3, 3, TaskPriority::Medium),
            ]) {
                task.created_at = format!("2027-01-0{created}T10:00:00Z");
                task.updated_at = format!("2027-01-0{updated}T10:00:00Z");
                task.priority = priority;
            }
        },
        |store, key, tasks| {
            store
                .edit_waiting_on(
                    key,
                    &tasks[1].id,
                    std::slice::from_ref(&tasks[3].id),
                    &[],
                    &Actor::User,
                    &tasks[1].updated_at,
                )
                .unwrap();
            // Seed the review projection without opening a review or talking to Git hosting.
            store
                .writer_for_test()
                .execute(
                    "UPDATE tracker_task_query_facts SET review_mode='snapshot' WHERE task_id=?1",
                    [&tasks[2].id],
                )
                .unwrap();
        },
    )
    .await;
    let tasks = format!("/v2/projects/{}/tasks", fixture.project);
    let parent = fixture
        .v2_answer("GET", &format!("{tasks}?number=1"), true, 200)
        .await;
    let parent_selector = format!("parent={}", parent["items"][0]["id"].as_str().unwrap());
    for (selector, expected) in [
        ("assignee=user", vec![1]),
        ("exclude_assignee=user", vec![4, 3, 2]),
        ("watched=true", vec![3]),
        ("blocked=true", vec![2]),
        ("workspace=workspace-one", vec![2]),
        ("review=snapshot", vec![3]),
        ("exclude_review=snapshot", vec![4, 2, 1]),
        (parent_selector.as_str(), vec![2]),
    ] {
        let reply = fixture
            .v2_answer("GET", &format!("{tasks}?{selector}"), true, 200)
            .await;
        assert_eq!(page_numbers(&reply), expected, "{selector}");
    }

    for (sort, expected) in [
        ("number", [1, 2, 3]),
        ("-number", [3, 2, 1]),
        ("updated", [3, 1, 2]),
        ("-updated", [2, 1, 3]),
        ("priority", [2, 3, 1]),
        ("-priority", [1, 3, 2]),
        ("anchor", [2, 1, 3]),
        ("-anchor", [3, 1, 2]),
    ] {
        let target = format!("{tasks}?number=1&number=2&number=3&sort={sort}&limit=2");
        let page = fixture.v2_answer("GET", &target, true, 200).await;
        assert_eq!(page_numbers(&page), expected[..2], "{sort}");
        let cursor = page["next_cursor"].as_str().unwrap();
        let final_page = fixture
            .v2_answer("GET", &format!("{target}&cursor={cursor}"), true, 200)
            .await;
        assert_eq!(page_numbers(&final_page), expected[2..], "{sort}");
        assert!(final_page["next_cursor"].is_null(), "{sort}");
    }
}

fn page_numbers(page: &Value) -> Vec<u64> {
    page["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|task| task["number"].as_u64().unwrap())
        .collect()
}

async fn first_v2_task(fixture: &Fixture) -> String {
    let target = format!("/v2/projects/{}/tasks?number=1", fixture.project);
    let page = fixture.v2_answer("GET", &target, true, 200).await;
    page["items"][0]["id"].as_str().unwrap().into()
}

#[tokio::test]
async fn v2_task_detail_revalidates_the_opening_before_a_bodyless_304_on_both_carriers() {
    use axum::http::header::{ETAG, IF_NONE_MATCH};

    let fixture = Fixture::with_tasks(1).await;
    let task = first_v2_task(&fixture).await;
    let target = format!("/v2/tasks/{task}");
    let (status, headers, body) = fixture.v2_https("GET", &target, true).await;
    assert_eq!(status, 200);
    let detail: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(detail["id"], task);
    assert!(detail.get("timeline").is_none());
    let etag = headers[ETAG].to_str().unwrap();
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    assert_carrier_parity(
        status,
        &headers,
        &body,
        fixture.v2_rtc("GET", &target, true).await,
        &target,
    );

    let mut request = fixture.v2_request("GET", &target, true, "account-bound-token");
    request
        .headers_mut()
        .insert(IF_NONE_MATCH, headers[ETAG].clone());
    let (status, unchanged, body) = fixture.https_response(request).await;
    assert_eq!(status, 304);
    assert_eq!(unchanged[ETAG], headers[ETAG]);
    assert!(body.is_empty());
    let rtc = crate::rtc::clear_tests::v2_resource_reply(
        fixture.intake.clone(),
        json!({"method":"GET","path":target,"headers":{"x-build-request-id":"parity","if-none-match":etag},"length":0}),
    )
    .await;
    assert_carrier_parity(
        status,
        &unchanged,
        &body,
        decode_rtc_response(&rtc),
        &target,
    );

    let mut request = fixture.v2_request("GET", &target, false, "account-bound-token");
    request
        .headers_mut()
        .insert(IF_NONE_MATCH, headers[ETAG].clone());
    assert_eq!(fixture.https_response(request).await.0, 401);

    let store = crate::store::Store::new(fixture._root.path().join("store")).unwrap();
    let mut changed = store.load_tracker_task(&task).unwrap().unwrap();
    changed.title = "Changed task".into();
    store
        .save_tracker_task_activity(&changed, &[], &[])
        .unwrap();
    let mut request = fixture.v2_request("GET", &target, true, "account-bound-token");
    request
        .headers_mut()
        .insert(IF_NONE_MATCH, headers[ETAG].clone());
    let (status, after_edit, body) = fixture.https_response(request).await;
    assert_eq!(status, 200);
    assert_ne!(after_edit[ETAG], headers[ETAG]);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["title"],
        "Changed task"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn v2_task_history_reads_while_the_app_lock_is_held() {
    let fixture = Fixture::with_tasks(1).await;
    let task = first_v2_task(&fixture).await;
    let state = fixture.state.clone();
    let (ready, arrived) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let _guard = state.lock().unwrap();
        ready.send(()).unwrap();
        let _ = released.recv_timeout(Duration::from_secs(10));
    });
    arrived.recv_timeout(Duration::from_secs(5)).unwrap();
    let reading = tokio::spawn(async move {
        let target = format!("/v2/tasks/{task}/timeline?include=task&limit=1");
        fixture.v2_https("GET", &target, true).await.0
    });
    let status = tokio::time::timeout(Duration::from_secs(5), reading).await;
    let _ = release.send(());
    holder.join().unwrap();
    assert_eq!(
        status
            .expect("bounded history should finish before releasing the app lock")
            .unwrap(),
        200
    );
}

#[tokio::test]
async fn v2_task_timeline_uses_the_live_view_sync_cursor() {
    use crate::api::v2::{operations, TASK_TIMELINE_CAPABILITY};
    use crate::application_events::watch::Target;

    let fixture = Fixture::with_tasks(1).await;
    let task_id = first_v2_task(&fixture).await;
    let target = format!("/v2/tasks/{task_id}/timeline?include=task");
    let operations: Vec<_> = operations()
        .filter(|op| op.method == "GET" && op.path == "/v2/tasks/{task}/timeline")
        .map(|op| op.id)
        .collect();
    assert_eq!(operations, [TASK_TIMELINE_CAPABILITY]);

    let read_view = fixture.intake.execution().event_views().unwrap();
    let snapshot = read_view(&Target::Task { task_id })
        .unwrap()
        .current()
        .unwrap();
    let Ok(snapshot) = Arc::try_unwrap(snapshot) else {
        panic!("comparison holds the only snapshot reference");
    };
    let snapshot = snapshot.response();
    let page = fixture.v2_answer("GET", &target, true, 200).await;
    assert_eq!(page["timeline_order"], "newest_first");
    assert_eq!(page["sync_cursor"], snapshot["sync_cursor"]);
    assert_eq!(
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .collect::<Vec<_>>(),
        snapshot["items"]
            .as_array()
            .unwrap()
            .iter()
            .collect::<Vec<_>>(),
    );
}

#[tokio::test]
async fn v2_task_history_continues_within_the_first_page_after_an_append() {
    let fixture =
        Fixture::with_task_data(1, |tasks| tasks[0].status = "ready".into(), |_, _, _| {}).await;
    let task_id = first_v2_task(&fixture).await;
    let root = fixture._root.path().join("store");
    let store = crate::store::Store::new(&root).unwrap();
    let task = store.load_tracker_task(&task_id).unwrap().unwrap();
    let comment = |index: usize| -> crate::tracker::TaskComment {
        serde_json::from_value(json!({
            "id":crate::tracker::new_comment_id(),"task_id":task_id,"author":{"kind":"user"},
            "body":format!("Comment {index}"),
            "created_at":format!("2027-01-01T10:{:02}:{:02}Z", index / 60, index % 60),
        }))
        .unwrap()
    };
    let comments: Vec<_> = (0..310).map(comment).collect();
    store
        .save_tracker_task_activity(&task, &comments, &[])
        .unwrap();

    let timeline = format!("/v2/tasks/{task_id}/timeline");
    let forbidden = fixture
        .v2_answer("GET", &format!("{timeline}?include=secret_refs"), true, 403)
        .await;
    assert_eq!(forbidden["code"], "forbidden");
    let page = fixture
        .v2_answer(
            "GET",
            &format!("{timeline}?include=task&limit=40"),
            true,
            200,
        )
        .await;
    assert_eq!(page["task"]["id"], task_id);
    assert!(page["sync_cursor"].is_string());
    assert_eq!(page["items"][0]["id"], comments[309].id);
    let saved = page["next_cursor"].as_str().unwrap();
    let mismatch = fixture
        .v2_answer("GET", &format!("{timeline}?cursor={saved}"), true, 400)
        .await;
    assert_eq!(mismatch["code"], "invalid_cursor");
    let mut cursor = page["next_cursor"].as_str().map(str::to_owned);
    let task = store.load_tracker_task(&task_id).unwrap().unwrap();
    let inserted = comment(200);
    store
        .save_tracker_task_activity(&task, &[inserted], &[])
        .unwrap();

    let ids = |page: &Value| {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let mut seen = ids(&page);
    while let Some(next) = cursor {
        let page = fixture
            .v2_answer(
                "GET",
                &format!("{timeline}?include=task&limit=40&cursor={next}"),
                true,
                200,
            )
            .await;
        seen.extend(ids(&page));
        assert!(seen.len() <= comments.len());
        cursor = page["next_cursor"].as_str().map(str::to_owned);
    }
    assert_eq!(
        seen,
        comments
            .iter()
            .rev()
            .map(|c| c.id.clone())
            .collect::<Vec<_>>()
    );

    let comments_route = format!("/v2/tasks/{task_id}/comments");
    let anchored = fixture
        .v2_answer(
            "GET",
            &format!("{comments_route}?anchor={}&limit=2", comments[5].id),
            true,
            200,
        )
        .await;
    assert_eq!(
        ids(&anchored),
        [comments[5].id.clone(), comments[4].id.clone()]
    );
    let forward = fixture
        .v2_answer(
            "GET",
            &format!("{comments_route}?after={}&limit=2", comments[5].id),
            true,
            200,
        )
        .await;
    assert_eq!(
        ids(&forward),
        [comments[7].id.clone(), comments[6].id.clone()]
    );

    store
        .writer_for_test()
        .execute(
            "UPDATE meta SET value='retired-fixture-incarnation' WHERE key='sync_incarnation'",
            [],
        )
        .unwrap();
    let expired = fixture
        .v2_answer(
            "GET",
            &format!("{timeline}?include=task&limit=40&cursor={saved}"),
            true,
            410,
        )
        .await;
    assert_eq!(expired["code"], "cursor_expired");
}

#[tokio::test]
async fn v2_task_list_denies_an_authenticated_caller_without_read_scope() {
    use crate::carrier::SessionSender;

    let fixture = Fixture::new().await;
    let target = format!("/v2/projects/{}/tasks", fixture.project);
    let (status, headers, body) = fixture
        .v2_https_with_token("GET", &target, true, WITHOUT_READ)
        .await;
    assert_eq!(status, 403);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["code"],
        "forbidden"
    );

    // RTC currently authenticates owner devices. Exercise a read-scope refusal
    // at the RTC authorization callback with a verified, greeted sender.
    let (sender, mut replies, _) = SessionSender::observable_clear("read-scope-refusal");
    let sender = sender.with_verified_relay_device(Some("device-1".into()));
    sender.opening().mark_greeted();
    let request =
        json!({"method":"GET","path":target,"headers":{"x-build-request-id":"parity"},"length":0});
    crate::api::v2::rtc::accept_with_scope(
        &fixture.intake.execution(),
        sender,
        json!({"id":"parity", "request":request.to_string()}),
        |scope| {
            assert_eq!(scope, "bridge:read");
            false
        },
    )
    .await;
    let envelope = replies.try_recv().unwrap();
    let reply = SessionSender::decrypt_push("", &envelope);
    let rtc = decode_rtc_response(reply["resource"].as_str().unwrap());
    assert_carrier_parity(status, &headers, &body, rtc, &target);
}

#[tokio::test]
#[ignore = "run separately on the timing lane"]
async fn v2_task_list_measures_encoded_bytes_and_latency_on_2200_tasks() {
    const ROUNDS: usize = 24;
    const ORDERINGS: [[usize; 3]; 6] = [
        [0, 1, 2],
        [1, 2, 0],
        [2, 0, 1],
        [0, 2, 1],
        [2, 1, 0],
        [1, 0, 2],
    ];
    let fixture = Fixture::with_tasks(2200).await;
    let v2_target = format!(
        "/v2/projects/{}/tasks?status=ready&label=bridge&limit=100",
        fixture.project
    );
    let v1_target = format!("/v1/projects/{}/task-queries", fixture.project);
    let request = |variant| {
        if variant == 0 {
            return fixture.v2_request("GET", &v2_target, true, "account-bound-token");
        }
        let params = json!({"status":"ready","label":"bridge","limit":100,"summary":variant == 1});
        Request::post(v1_target.as_str())
            .header(AUTHORIZATION, "Bearer account-bound-token")
            .header("X-Build-Session", fixture.session.as_str())
            .header("X-Build-Request-Id", "parity")
            .header("X-Build-Priority", "background")
            .header(CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_vec(&params).unwrap()))
            .unwrap()
    };
    for variant in 0..3 {
        assert_eq!(fixture.https_response(request(variant)).await.0, 200);
    }

    let load_before = std::fs::read_to_string("/proc/loadavg").unwrap();
    let mut latencies = [[0; ROUNDS]; 3];
    let mut sizes = [[0; ROUNDS]; 3];
    for round in 0..ROUNDS {
        let mut ids = [Vec::new(), Vec::new(), Vec::new()];
        for variant in ORDERINGS[round % ORDERINGS.len()] {
            let request = request(variant);
            let start = Instant::now();
            let (status, _, body) = fixture.https_response(request).await;
            latencies[variant][round] = start.elapsed().as_micros() as i128;
            sizes[variant][round] = body.len() as i128;
            assert_eq!(status, 200, "round {round}, variant {variant}");
            let page: Value = serde_json::from_slice(&body).unwrap();
            let rows = if variant == 0 {
                &page["items"]
            } else {
                assert_eq!(page["ok"], true);
                &page["result"]["tasks"]
            };
            ids[variant] = rows
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].as_str().unwrap().to_owned())
                .collect();
        }
        assert_eq!(ids[0].len(), 100, "round {round}");
        assert_eq!(ids[0], ids[1], "v1 summary page in round {round}");
        assert_eq!(ids[0], ids[2], "v1 full page in round {round}");
    }
    let load_after = std::fs::read_to_string("/proc/loadavg").unwrap();
    eprintln!(
        "2200 tasks, 100 rows per response, {ROUNDS} alternating rounds. Host load (1/5/15 min): before {}, after {}.",
        load_before.split_whitespace().take(3).collect::<Vec<_>>().join("/"),
        load_after.split_whitespace().take(3).collect::<Vec<_>>().join("/"),
    );
    let names = ["v2", "v1 summary", "v1 full"];
    for (variant, name) in names.iter().enumerate() {
        let (median, low, high) = timing_spread(latencies[variant]);
        let (bytes, _, _) = timing_spread(sizes[variant]);
        eprintln!(
            "{name}: {bytes} bytes per response, {median} us median (p25–p75 {low}–{high} us)"
        );
    }
    for legacy in [1, 2] {
        let differences = std::array::from_fn::<_, ROUNDS, _>(|round| {
            latencies[0][round] - latencies[legacy][round]
        });
        let (median, low, high) = timing_spread(differences);
        eprintln!(
            "paired v2 minus {}: {median} us median (p25–p75 {low}–{high} us)",
            names[legacy]
        );
    }
}

fn timing_spread<const N: usize>(mut values: [i128; N]) -> (i128, i128, i128) {
    values.sort_unstable();
    (
        (values[(N - 1) / 2] + values[N / 2]) / 2,
        values[(N - 1) / 4],
        values[3 * (N - 1) / 4],
    )
}

#[tokio::test]
async fn v2_full_opening_is_retryable_and_keeps_its_session() {
    let fixture = Fixture::new().await;
    let sessions = fixture.intake.execution().sessions();
    let mut held = (0..32)
        .map(|_| {
            sessions
                .resume_with_request_authority(authority().caller(), &fixture.session)
                .unwrap()
                .1
        })
        .collect::<Vec<_>>();
    let target = format!("/v2/projects/{}/tasks", fixture.project);
    let (status, reply) = resource_json(&fixture.app, "GET", &target, &fixture.session, None).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{reply}");
    assert_eq!(reply["code"], "overloaded");
    assert_eq!(reply["retryable"], true);

    drop(held.pop());
    let (status, reply) = resource_json(&fixture.app, "GET", target, &fixture.session, None).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["items"], json!([]));
}

#[tokio::test]
async fn application_event_rtc_watch_uses_the_bound_app_channel() {
    let fixture = Fixture::with_tasks(1).await;
    crate::rtc::clear_tests::application_event_rtc_watch(fixture.intake, &fixture.project).await;
}
