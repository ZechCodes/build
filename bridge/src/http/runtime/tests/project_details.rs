//! Project activity and disk usage over their HTTP routes: what each answers,
//! and the code of a refusal. A refusal of the handler's is a `200` with
//! `ok: false`; the statuses are for what never reached it.

use super::*;
use crate::app::{AppMutex, AppState};
use serde_json::Value;
use std::time::{Duration, Instant};

const NO_PROJECT: &str = "nope";

struct Fixture {
    _root: tempfile::TempDir,
    app: Router,
    session: String,
    project: String,
}

impl Fixture {
    async fn new() -> Self {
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
        let execution = ExecutionService::new(AppState::handler(Arc::new(AppMutex::new(state))));
        let app = runtime_with(
            execution,
            Arc::new(WitnessVerifier {
                calls: Arc::default(),
                authority: Some(authority()),
            }),
        )
        .router();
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
