//! Read-only observation preparation and execution, independent of AppState.
//! Publication supplies committed identities; each job owns all external inputs.

pub(in crate::app) mod mixed;
mod publication;
pub(in crate::app) mod scopes;
mod unfenced;
pub(in crate::app) use publication::{ObservationPatch, ObservationReceipts};

#[cfg(test)]
pub(in crate::app) mod capture_metrics;

use super::read_view::ReadViewSlot;
use super::AppState;
use crate::api::{self, ApiError};
use crate::app::AppMutex;
use crate::device_metrics::DeviceMetricsService;
use crate::execution::{AfterReply, FrameReply, PreparedObservation};
use crate::project_details::ProjectDetails;
use crate::project_library::ProjectLibrary;
use crate::rift_install::RiftInstallService;
use crate::store::{ReadConnection, ReadTransaction};
use crate::transcription::TranscriptionService;
use crate::transport::Frame;
use serde_json::{json, Value};
use std::sync::{Arc, Weak};

// Diagnostic phases disappear entirely outside test builds.
#[cfg(test)]
macro_rules! trace_phase {
    ($clock:expr, $frame:expr, $start:literal, $end:literal, $work:expr) => {{
        if let Some(frame) = ($frame).as_ref() {
            ($clock).mark_request(frame, $start, std::time::Instant::now());
        }
        let measured = $work;
        if let Some(frame) = ($frame).as_ref() {
            ($clock).mark_request(frame, $end, std::time::Instant::now());
        }
        measured
    }};
}

#[cfg(not(test))]
macro_rules! trace_phase {
    ($clock:expr, $frame:expr, $start:literal, $end:literal, $work:expr) => {
        $work
    };
}

// Terminal verbs retain their legacy, permissive wire contract.
fn normalize_observation_params(method: &str, params: &Value) -> Result<Value, ApiError> {
    if method == "term.list" {
        Ok(params.clone())
    } else {
        api::v1::normalize_read_params(method, params)
    }
}

fn check_observation_result(method: &str, result: Value) -> Result<Value, ApiError> {
    if method == "term.list" {
        Ok(result)
    } else {
        api::v1::check_read_result(method, result)
    }
}

#[derive(Clone)]
pub(in crate::app) struct ObservationContext {
    versions: imbl::OrdMap<publication::InputKey, u64>,
    base_version: u64,
    pub scopes: scopes::ScopeReadContext,
    pub mixed: mixed::MixedReadContext,
    deleting_project: bool,
}

pub(in crate::app) use scopes::{indexed_workspace_aliases, PublishedScopeRoots};

impl ObservationContext {
    pub(in crate::app) fn deleting_project(&self) -> bool {
        self.deleting_project
    }

    pub(in crate::app) fn with_base_version(&self, version: u64) -> Self {
        let mut context = self.clone();
        context.base_version = version;
        context
    }
    pub fn capture(app: &AppState) -> Self {
        #[cfg(test)]
        capture_metrics::record("full", "");
        #[cfg(test)]
        let observed = app.frame_clock.observes_requests().then(|| Frame {
            session_id: "observation-diagnostic".into(),
            message_id: "observation.capture".into(),
            sender: "bridge".into(),
            created_at: String::new(),
            frame_type: "diagnostic".into(),
            payload: json!({"id":0,"method":"observation.capture"}),
        });
        trace_phase!(
            &app.frame_clock,
            &observed,
            "publication_capture_start",
            "publication_capture_end",
            Self {
                versions: Default::default(),
                base_version: 0,
                scopes: scopes::ScopeReadContext::capture(app),
                mixed: mixed::MixedReadContext::capture(app),
                deleting_project: app.project_deletion_in_progress,
            }
        )
    }
}

#[derive(Clone)]
pub(in crate::app) struct ObservationService {
    view: ReadViewSlot,
    pub(super) admission: Option<Arc<crate::update::AdmissionGate>>,
    github: crate::github::GithubCli,
    device_metrics: Arc<DeviceMetricsService>,
    project_details: Arc<ProjectDetails>,
    pub(super) project_library: Arc<ProjectLibrary>,
    transcription: Option<Arc<TranscriptionService>>,
    rift_install: Option<Arc<RiftInstallService>>,
    #[cfg(test)]
    gate: Option<crate::test_support::off_lock::OffLockGate>,
    clock: Arc<crate::timing::FrameClock>,
    state: Weak<AppMutex>,
}

enum Job {
    Scope(scopes::ScopeReadJob),
    Mixed(mixed::MixedJob),
    Unfenced(unfenced::UnfencedJob),
}

enum Fence {
    Scope(scopes::ScopeReadFence),
    Mixed(mixed::MixedFence),
    /// No later commit can outdate the answer.
    Unfenced,
}

impl AppState {
    pub(in crate::app) fn observation_service(&self) -> ObservationService {
        ObservationService {
            view: self.read_view.clone(),
            admission: self.update_admission(),
            github: self.github.clone(),
            device_metrics: self.device_metrics.clone(),
            project_details: self.project_details.clone(),
            project_library: self.project_library.clone(),
            transcription: self.transcription_service(),
            rift_install: self.rift_install_service(),
            #[cfg(test)]
            gate: self.off_lock_gate.clone(),
            clock: self.frame_clock.clone(),
            state: self.self_handle.clone().unwrap_or_default(),
        }
    }
}

impl ObservationService {
    pub(in crate::app) fn with_state(mut self, state: &Arc<AppMutex>) -> Self {
        self.state = Arc::downgrade(state);
        self
    }

    #[cfg(test)]
    pub fn prepare(
        &self,
        frame: Frame,
        connection: Option<ReadConnection>,
    ) -> crate::carrier::PreparedObservation {
        let job = self.prepare_reply(frame, connection);
        Box::new(move || job().into_payload())
    }

    /// SQL preparation ends here. The returned closure owns no read connection.
    pub fn prepare_reply(
        &self,
        frame: Frame,
        connection: Option<ReadConnection>,
    ) -> PreparedObservation {
        let id = frame.payload.get("id").cloned().unwrap_or(Value::Null);
        let method = frame.payload["method"].as_str().unwrap_or("").to_owned();
        let params = frame
            .payload
            .get("params")
            .cloned()
            .unwrap_or_else(|| json!({}));
        #[cfg(test)]
        let observed = self.clock.request_frame(&frame);
        let prepared = trace_phase!(
            &self.clock,
            &observed,
            "prepare_start",
            "prepare_end",
            self.prepare_job(
                &method,
                &params,
                connection,
                #[cfg(test)]
                &observed
            )
        );
        let service = self.clone();
        Box::new(move || {
            FrameReply::capture(|after_reply| {
                let result = prepared.and_then(|(job, fence, _lease)| {
                    let result = trace_phase!(
                        &service.clock,
                        &observed,
                        "external_start",
                        "external_end",
                        match job {
                            Job::Scope(job) => {
                                #[cfg(test)]
                                if let Some(gate) = &service.gate {
                                    gate.arrive();
                                }
                                job.run_with_reply_work(after_reply)
                            }
                            Job::Mixed(job) => job.run(),
                            Job::Unfenced(job) => job.run(),
                        }
                    )?;
                    trace_phase!(
                        &service.clock,
                        &observed,
                        "validation_start",
                        "validation_end",
                        service
                            .validate(
                                &method,
                                &fence,
                                #[cfg(test)]
                                &observed
                            )
                            .and_then(|()| {
                                trace_phase!(
                                    &service.clock,
                                    &observed,
                                    "result_check_start",
                                    "result_check_end",
                                    check_observation_result(&method, result)
                                )
                            })
                    )
                });
                if result.is_err() {
                    *after_reply = AfterReply::default();
                }
                api::reply(id, result)
            })
        })
    }

    fn prepare_job(
        &self,
        method: &str,
        params: &Value,
        mut connection: Option<ReadConnection>,
        #[cfg(test)] observed: &Option<Frame>,
    ) -> Result<(Job, Fence, Option<crate::update::AdmissionLease>), ApiError> {
        let lease = self
            .admission
            .as_ref()
            .map(|gate| {
                gate.try_enter_read()
                    .ok_or_else(|| ApiError::busy("bridge update handoff in progress"))
            })
            .transpose()?;
        let params = trace_phase!(
            &self.clock,
            observed,
            "prepare_normalize_start",
            "prepare_normalize_end",
            normalize_observation_params(method, params)
        )?;
        let context = trace_phase!(
            &self.clock,
            observed,
            "prepare_context_start",
            "prepare_context_end",
            self.context()
        )?;
        if context.deleting_project && !super::rpc::allowed_during_project_deletion(method) {
            return Err(ApiError::unavailable(
                super::rpc::PROJECT_DELETION_IN_PROGRESS,
            ));
        }
        #[cfg(test)]
        if let Some(frame) = observed {
            self.clock
                .mark_request(frame, "prepare_family_start", std::time::Instant::now());
        }
        let unfenced = unfenced::UnfencedJob::prepare(self, &context.scopes, method, &params)?;
        let (job, fence) = if let Some(job) = unfenced {
            (Job::Unfenced(job), Fence::Unfenced)
        } else if scopes::METHODS.contains(&method) {
            let job = self.prepare_scoped(&context.scopes, method, &params)?;
            let fence = job.fence();
            (Job::Scope(job), Fence::Scope(fence))
        } else {
            let prepare = |transaction: Option<&ReadTransaction<'_>>| {
                context.mixed.prepare(method, &params, transaction)
            };
            let job = match connection.as_mut() {
                Some(connection) => connection
                    .read(|transaction| prepare(Some(transaction)))
                    .map_err(|error| ApiError::classify(error.to_string()))??,
                None => prepare(None)?,
            };
            let fence = job.fence();
            (Job::Mixed(job), Fence::Mixed(fence))
        };
        #[cfg(test)]
        if let Some(frame) = observed {
            self.clock
                .mark_request(frame, "prepare_family_end", std::time::Instant::now());
        }
        #[cfg(test)]
        if let Some(frame) = observed {
            self.clock.mark_request(
                frame,
                "prepare_connection_release_start",
                std::time::Instant::now(),
            );
        }
        drop(connection);
        #[cfg(test)]
        if let Some(frame) = observed {
            self.clock.mark_request(
                frame,
                "prepare_connection_release_end",
                std::time::Instant::now(),
            );
        }
        Ok((job, fence, lease))
    }

    fn prepare_scoped(
        &self,
        scopes: &scopes::ScopeReadContext,
        method: &str,
        params: &Value,
    ) -> Result<scopes::ScopeReadJob, ApiError> {
        if method == "term.list" {
            return scopes
                .prepare_terminal_list(params, self)
                .map_err(|error| super::rpc::terminal_session_refusal(method, params, error));
        }
        scopes.prepare(method, params)
    }

    pub(super) fn context(&self) -> Result<Arc<ObservationContext>, ApiError> {
        self.view
            .load()
            .observations
            .clone()
            .ok_or_else(|| ApiError::unavailable("observation context is not initialized"))
    }

    fn validate(
        &self,
        method: &str,
        fence: &Fence,
        #[cfg(test)] observed: &Option<Frame>,
    ) -> Result<(), ApiError> {
        let context = trace_phase!(
            &self.clock,
            observed,
            "validation_context_start",
            "validation_context_end",
            self.context()
        )?;
        if context.deleting_project && !super::rpc::allowed_during_project_deletion(method) {
            return Err(ApiError::unavailable(
                super::rpc::PROJECT_DELETION_IN_PROGRESS,
            ));
        }
        trace_phase!(
            &self.clock,
            observed,
            "validation_fence_start",
            "validation_fence_end",
            match fence {
                Fence::Scope(fence) => context.scopes.validate(fence),
                Fence::Mixed(fence) => context.mixed.validate(fence),
                Fence::Unfenced => Ok(()),
            }
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::read_view::SnapshotDelta;

    #[test]
    fn project_deletion_keeps_allowed_observations_and_refuses_task_reads() {
        let root = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            "/tmp/observation-delete.sock",
        );
        app.project_deletion_in_progress = true;
        app.read_view.publish_delta(
            SnapshotDelta::new(app.read_view.next_version())
                .set_observations(Arc::new(ObservationContext::capture(&app))),
        );
        let service = app.observation_service();
        let frame = |method: &str, params: Value| Frame {
            session_id: "observation-test".into(),
            message_id: "observation-message".into(),
            sender: "client".into(),
            created_at: String::new(),
            frame_type: "data".into(),
            payload: json!({"id":1,"method":method,"params":params}),
        };
        let allowed = service.prepare(frame("fs.list", json!({"path":root.path()})), None)();
        assert_eq!(allowed["ok"], true, "{allowed}");
        let metrics = service.prepare(frame("device.metrics", json!({})), None)();
        assert_eq!(metrics["ok"], true, "{metrics}");
        let params = api::v1::testing::fixture("tasks.review.get")["params"].clone();
        let refused = service.prepare(frame("tasks.review.get", params), None)();
        assert_eq!(refused["error_code"], "unavailable", "{refused}");
        assert_eq!(
            refused["error"],
            super::super::rpc::PROJECT_DELETION_IN_PROGRESS
        );
    }
}

#[cfg(all(test, unix))]
mod github_tests {
    use super::*;
    use crate::carrier::SessionSender;
    use crate::github::{GithubCli, GH_DEADLINE};
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    fn handler(
        script: &str,
        deadline: Duration,
    ) -> (
        tempfile::TempDir,
        Arc<crate::app::AppMutex>,
        crate::carrier::FrameHandler,
    ) {
        let root = tempfile::tempdir().unwrap();
        let executable = root.path().join("fixture-gh");
        std::fs::write(&executable, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        let app = AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            "/tmp/observation-github.sock",
        )
        .with_github_cli(
            GithubCli::at(executable, "fixture-machine").with_deadline_for_test(deadline),
        );
        let state = app.shared();
        let handler = AppState::handler(state.clone());
        (root, state, handler)
    }

    fn request() -> Frame {
        Frame {
            session_id: "github-fixture".into(),
            message_id: "github-request".into(),
            sender: "client".into(),
            created_at: String::new(),
            frame_type: "data".into(),
            payload: json!({"id":7,"method":"github.repos","params":{}}),
        }
    }

    #[test]
    fn independent_github_handler_preserves_refusal_while_the_app_is_held() {
        let (_root, state, handler) = handler("exit 4", GH_DEADLINE);
        let _app = state.lock().unwrap();
        let answer = handler.call(SessionSender::detached("github-fixture"), request());
        assert_eq!(answer["id"], 7);
        assert_eq!(answer["error_code"], "unavailable", "{answer}");
        assert_eq!(answer["error"], "Build cannot list GitHub repositories on fixture-machine because gh is not signed in. Run `gh auth login` on fixture-machine.");
    }

    #[test]
    fn independent_github_handler_preserves_the_external_command_deadline() {
        let (_root, state, handler) = handler("exec /bin/sleep 30", Duration::from_millis(250));
        let _app = state.lock().unwrap();
        let started = Instant::now();
        let answer = handler.call(SessionSender::detached("github-fixture"), request());
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(10),
            "fixture did not use its shortened command deadline: {elapsed:?}"
        );
        assert_eq!(answer["error_code"], "unavailable", "{answer}");
        assert_eq!(answer["error"], "Build cannot list GitHub repositories on fixture-machine because gh did not answer within 20 seconds.");
    }
}

#[cfg(test)]
mod unfenced_tests {
    use super::*;
    use crate::carrier::SessionSender;

    /// What `method` answers while something else holds the app mutex.
    fn answered_while_held(state: &Arc<AppMutex>, method: &str, params: Value) -> Value {
        let handler = AppState::handler(state.clone());
        let _app = state.lock().unwrap();
        handler.call(
            SessionSender::detached("unfenced"),
            Frame {
                session_id: "unfenced".into(),
                message_id: "unfenced-request".into(),
                sender: "client".into(),
                created_at: String::new(),
                frame_type: "data".into(),
                payload: json!({"id":7,"method":method,"params":params}),
            },
        )
    }

    fn app(root: &tempfile::TempDir) -> AppState {
        AppState::new_unrooted(
            root.path().join("worktrees"),
            "main",
            true,
            "/tmp/observation-unfenced.sock",
        )
    }

    #[test]
    fn device_metrics_answer_while_the_app_is_held() {
        let root = tempfile::tempdir().unwrap();
        let answer = answered_while_held(&app(&root).shared(), "device.metrics", json!({}));
        assert_eq!(answer["ok"], true, "{answer}");
        assert!(answer["result"]["now"].is_string(), "{answer}");
        assert!(answer["result"]["disks"]["drives"].is_array(), "{answer}");
    }

    #[test]
    fn device_metrics_history_answers_while_the_app_is_held() {
        let root = tempfile::tempdir().unwrap();
        let state = app(&root).shared();
        let method = "device.metrics_history";
        let answer = answered_while_held(&state, method, json!({"range":"7d"}));
        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(answer["result"]["range"], "7d", "{answer}");
        assert!(answer["result"]["series"].is_array(), "{answer}");
        let refused = answered_while_held(&state, method, json!({"range":"1y"}));
        assert_eq!(refused["error_code"], "invalid_params", "{refused}");
    }

    #[test]
    fn an_unknown_projects_details_are_not_found_while_the_app_is_held() {
        let root = tempfile::tempdir().unwrap();
        let state = app(&root).shared();
        for method in [
            "project.activity",
            "project.activity_commits",
            "project.disk",
            "project.library",
            "project.page",
            "project.asset_read",
        ] {
            let mut params = api::v1::testing::fixture(method)["params"].clone();
            params["project_id"] = json!("nope");
            let refused = answered_while_held(&state, method, params);
            assert_eq!(refused["error_code"], "not_found", "{method}: {refused}");
        }
    }
}
