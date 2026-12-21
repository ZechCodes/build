//! No review fence calls back into the app while it is held (#11 S1).
//!
//! Each fenced job runs while another thread holds the app, that is an
//! exclusive Device reservation. A job that waits for the app under a fence
//! never finishes there; one that checks versions it captured at admission,
//! or publishes after releasing the fence, does.
use super::*;
use crate::app::AppMutex;
use std::sync::mpsc;
use std::time::Duration;

const FENCE_BOUND: Duration = Duration::from_secs(20);

struct Fixture {
    _home: tempfile::TempDir,
    _repository: tempfile::TempDir,
    state: Arc<AppMutex>,
    handler: FrameHandler,
    workspace: String,
}

impl Fixture {
    fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let (repository, mut app, project) = tracked(home.path());
        let workspace = workspace(&mut app, &project, "review fences");
        let state = Arc::new(AppMutex::new(app));
        state.lock().unwrap().self_handle = Some(Arc::downgrade(&state));
        let handler = AppState::handler(Arc::clone(&state));
        Self {
            _home: home,
            _repository: repository,
            state,
            handler,
            workspace,
        }
    }

    fn call(&self, method: &str, params: Value) -> Value {
        let answer = self.handler.call(
            SessionSender::detached("review-fence-callbacks"),
            req(method, params),
        );
        assert_eq!(answer["ok"], true, "{answer}");
        answer["result"].clone()
    }

    /// Admit `method` under the app, run its deferred job while another
    /// reservation holds the app, then settle it.
    fn call_while_app_held(&self, method: &str, params: Value) -> Result<Value, String> {
        let job = {
            let (answer, job) = self
                .state
                .lock()
                .unwrap()
                .dispatch_deferring(method, &params);
            answer.unwrap();
            job.expect("review verbs defer their fenced work")
        };
        let done = run_while_app_held(&self.state, move || job.run());
        self.state
            .lock()
            .unwrap()
            .apply_deferred(method, &params, done)
    }

    /// Claim the deferred work a verb called directly on the app returns.
    fn claim(
        &self,
        verb: impl FnOnce(&mut AppState) -> Result<crate::app::VerbReply, String>,
    ) -> crate::app::runtime::deferred::DeferredJob {
        let mut app = self.state.lock().unwrap();
        let (_, work) = verb(&mut app).unwrap().into_parts();
        app.claim_deferred(work.expect("the verb defers its fenced work"), None)
    }

    fn open(&self, request_id: &str) -> Value {
        self.call("tasks.review.open", self.open_params(request_id))
    }

    fn open_params(&self, request_id: &str) -> Value {
        json!({
            "workspace_id":self.workspace,"request_id":request_id,
            "title":"Fence callbacks","description":"Review fence fixture",
        })
    }
}

/// Run `work` while another thread holds the app. Fails if `work` does not
/// finish within the bound, then releases the app so the worker can end.
fn run_while_app_held<T: Send>(state: &AppMutex, work: impl FnOnce() -> T + Send) -> T {
    let (held, holding) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let _app = state.lock().unwrap();
            held.send(()).unwrap();
            let _ = released.recv();
        });
        holding.recv().unwrap();
        let (finished, outcome) = mpsc::channel();
        scope.spawn(move || {
            let _ = finished.send(work());
        });
        let result = outcome.recv_timeout(FENCE_BOUND);
        drop(release);
        result.unwrap_or_else(|error| {
            panic!("the review fence waited for the app another reservation holds: {error}")
        })
    })
}

fn commit(working: &Path, name: &str) -> String {
    std::fs::write(working.join(name), "review fence fixture\n").unwrap();
    git_in(working, &["add", name]);
    git_in(working, &["commit", "-m", name]);
    git2::Repository::open(working)
        .unwrap()
        .head()
        .unwrap()
        .target()
        .unwrap()
        .to_string()
}

#[test]
fn opening_journal_publishes_without_the_app() {
    let fixture = Fixture::new();
    let opened = fixture
        .call_while_app_held("tasks.review.open", fixture.open_params("fenced-open"))
        .unwrap();
    assert_eq!(opened["opening_state"], "published", "{opened}");
    let detail = fixture.call("workspace.get", json!({"workspace_id":fixture.workspace}));
    assert_eq!(detail["active_review"]["task_id"], opened["task"]["id"]);
}

#[test]
fn opening_journal_cancels_without_the_app() {
    use crate::api::v1::reviews::{ReviewCancelOpeningParams, ReviewOpenParams};
    use crate::reviews::opening::before_source_lock_for_test;

    let fixture = Fixture::new();
    let (_, creator) = {
        let mut app = fixture.state.lock().unwrap();
        let project = app
            .workspaces
            .get(&fixture.workspace)
            .unwrap()
            .project_id
            .clone();
        project_agent(&mut app, &project)
    };
    let job = fixture.claim(|app| {
        app.review_open(
            serde_json::from_value::<ReviewOpenParams>(fixture.open_params("fenced-cancel"))
                .unwrap(),
            crate::tracker::Actor::Agent {
                agent_id: creator.clone(),
            },
        )
    });
    // Interrupt preparation after its plan is journaled, as a crash would.
    let interrupted = std::thread::spawn(move || {
        before_source_lock_for_test(0, || panic!("interrupt review preparation"));
        job.run()
    })
    .join();
    assert!(interrupted.is_err());
    let opening = {
        let app = fixture.state.lock().unwrap();
        let project = &app.workspaces.get(&fixture.workspace).unwrap().project_id;
        let path = app.tracker_project_path(project).unwrap();
        app.tracker_store()
            .unwrap()
            .load_review_opening(&path, "fenced-cancel")
            .unwrap()
            .unwrap()
    };
    assert!(!opening.bindings.is_empty(), "{opening:?}");

    let params = ReviewCancelOpeningParams {
        workspace_id: fixture.workspace.clone(),
        request_id: "fenced-cancel".into(),
    };
    let job = fixture.claim(|app| app.review_cancel_opening(&params, &creator));
    let done = run_while_app_held(&fixture.state, move || job.run());
    let cancelled = fixture
        .state
        .lock()
        .unwrap()
        .apply_deferred("tasks.review.cancel_opening", &Value::Null, done)
        .unwrap();
    assert_eq!(cancelled["opening_state"], "cancelled", "{cancelled}");
}

#[test]
fn reopen_fences_check_the_workspace_without_the_app() {
    let fixture = Fixture::new();
    let opened = fixture.open("fenced-reopen");
    let closed = fixture.call(
        "tasks.review.close",
        json!({
            "task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],
            "description":"Close before reopening",
        }),
    );
    let reopened = fixture
        .call_while_app_held(
            "tasks.review.reopen",
            json!({"task_id":closed["review"]["task_id"],"expected_version":closed["review"]["version"]}),
        )
        .unwrap();
    assert_eq!(
        reopened["review"]["pull_request"]["status"], "open",
        "{reopened}"
    );
}

#[test]
fn publication_fences_push_and_update_bases_without_the_app() {
    let fixture = Fixture::new();
    let opened = fixture.open("fenced-publication");
    let binding = &opened["review"]["bindings"][0];
    let working = Path::new(binding["working_repository"].as_str().unwrap());
    let source = Path::new(binding["source_repository"].as_str().unwrap());
    git_in(source, &["branch", "release"]);
    let head = commit(working, "pushed.txt");
    let pushed = fixture
        .call_while_app_held(
            "tasks.review.push",
            json!({
                "task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],
                "sources":[{"directory_id":binding["directory_id"],"expected_head":head,
                    "expected_received_head":binding["last_received_head"]}],
            }),
        )
        .unwrap();
    assert_eq!(pushed["sources"][0]["status"], "published", "{pushed}");

    let updated = fixture
        .call_while_app_held(
            "tasks.review.update",
            json!({
                "task_id":opened["task"]["id"],"expected_version":pushed["review"]["version"],
                "bases":[{"directory_id":binding["directory_id"],"branch":"release"}],
            }),
        )
        .unwrap();
    assert_eq!(
        updated["review"]["bindings"][0]["base_branch_ref"],
        "refs/heads/release"
    );
}

#[test]
fn merge_lease_reports_progress_without_the_app() {
    let fixture = Fixture::new();
    let opened = fixture.open("fenced-merge");
    let binding = &opened["review"]["bindings"][0];
    let working = Path::new(binding["working_repository"].as_str().unwrap());
    commit(working, "merged.txt");
    git_in(working, &["push"]);
    let snapshot = fixture.call(
        "tasks.review.snapshot",
        json!({
            "task_id":opened["task"]["id"],"workspace_id":fixture.workspace,
            "expected_version":opened["review"]["version"],
        }),
    );
    let mut merge = snapshot.clone();
    merge["task"] = opened["task"].clone();
    let merged = fixture
        .call_while_app_held(
            "tasks.review.merge",
            super::wire_actions::merge_params(&merge),
        )
        .unwrap();
    assert_eq!(
        merged["review"]["pull_request"]["status"], "merged",
        "{merged}"
    );
    let detail = fixture.call("workspace.get", json!({"workspace_id":fixture.workspace}));
    assert_eq!(detail["active_review"]["status"], "merged", "{detail}");
}

// A reclaim reservation that arrives after admission, while the review job
// holds its Device lease: removal is refused, and the job's fenced check sees
// the reservation through the writer revisions it captured. Opening has its
// own case in `opening.rs`.

impl Fixture {
    /// Admit `method`, then, under the same app guard, show removal is
    /// refused and reserve the workspace for reclaim before the job runs.
    fn call_reserved_after_admission(&self, method: &str, params: Value) -> String {
        let job = {
            let mut app = self.state.lock().unwrap();
            let (answer, job) = app.dispatch_deferring(method, &params);
            answer.unwrap();
            let removal = app.handle(req(
                "workspace.delete",
                json!({"workspace_id":self.workspace}),
            ));
            assert_eq!(removal["error_code"], "busy", "{removal}");
            app.reserve_workspace_for_test(&self.workspace);
            job.expect("review verbs defer their fenced work")
        };
        let done = job.run();
        let mut app = self.state.lock().unwrap();
        let error = app.apply_deferred(method, &params, done).unwrap_err();
        app.release_workspace_reservation_for_test(&self.workspace);
        error
    }

    fn review(&self, task_id: &Value) -> Value {
        self.call("tasks.review.get", json!({"task_id":task_id}))["review"].clone()
    }
}

fn assert_reserved(error: String) {
    assert!(error.contains(crate::reclaim::RESERVED), "{error}");
    assert_eq!(crate::api::ApiError::classify(error).code(), "busy");
}

#[test]
fn a_push_checks_a_reclaim_reservation_made_after_admission() {
    let fixture = Fixture::new();
    let opened = fixture.open("reserved-push");
    let binding = &opened["review"]["bindings"][0];
    let working = Path::new(binding["working_repository"].as_str().unwrap());
    let head = commit(working, "reserved.txt");
    assert_reserved(fixture.call_reserved_after_admission(
        "tasks.review.push",
        json!({
            "task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],
            "sources":[{"directory_id":binding["directory_id"],"expected_head":head,
                "expected_received_head":binding["last_received_head"]}],
        }),
    ));
    let review = fixture.review(&opened["task"]["id"]);
    assert_eq!(
        review["bindings"][0]["last_received_head"], binding["last_received_head"],
        "{review}"
    );
}

#[test]
fn a_base_update_checks_a_reclaim_reservation_made_after_admission() {
    let fixture = Fixture::new();
    let opened = fixture.open("reserved-update");
    let binding = &opened["review"]["bindings"][0];
    let source = Path::new(binding["source_repository"].as_str().unwrap());
    git_in(source, &["branch", "release"]);
    assert_reserved(fixture.call_reserved_after_admission(
        "tasks.review.update",
        json!({
            "task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],
            "bases":[{"directory_id":binding["directory_id"],"branch":"release"}],
        }),
    ));
    let review = fixture.review(&opened["task"]["id"]);
    assert_eq!(
        review["bindings"][0]["base_branch_ref"], binding["base_branch_ref"],
        "{review}"
    );
}

#[test]
fn a_reopen_checks_a_reclaim_reservation_made_after_admission() {
    let fixture = Fixture::new();
    let opened = fixture.open("reserved-reopen");
    let closed = fixture.call(
        "tasks.review.close",
        json!({
            "task_id":opened["task"]["id"],"expected_version":opened["review"]["version"],
            "description":"Close before reopening",
        }),
    );
    assert_reserved(fixture.call_reserved_after_admission(
        "tasks.review.reopen",
        json!({"task_id":closed["review"]["task_id"],"expected_version":closed["review"]["version"]}),
    ));
    let review = fixture.review(&opened["task"]["id"]);
    assert_eq!(review["pull_request"]["status"], "closed", "{review}");
}
