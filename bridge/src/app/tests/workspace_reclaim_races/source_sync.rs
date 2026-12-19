use super::*;
use crate::app::{DeferredJob, SyncPass};
use crate::source_sync::SyncLock;
use std::time::{Duration, Instant};

const SYNC_TIME: i64 = 912_000;
const REMOVALS: [&str; 2] = ["workspace.delete", "workspace.reclaim"];

struct Fixture {
    _temp: tempfile::TempDir,
    state: Arc<AppMutex>,
    project: String,
    workspace: String,
    source: String,
    source_path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let (temp, state, project, workspace, task) = linked_workspace();
        finish(&state, &task);
        let (source, source_path) = {
            let app = state.lock().unwrap();
            let source = &app.projects.get(&project).unwrap().sources[0];
            (source.id.clone(), source.path.clone())
        };
        Self {
            _temp: temp,
            state,
            project,
            workspace,
            source,
            source_path,
        }
    }

    fn request_sync(&self) {
        let reply = call(
            &self.state,
            "project.sync_source",
            json!({ "project_id": self.project, "source_id": self.source }),
        );
        assert_eq!(reply["ok"], true, "{reply:?}");
    }

    fn last_sync(&self) -> Option<i64> {
        self.state
            .lock()
            .unwrap()
            .projects
            .get(&self.project)
            .unwrap()
            .sources[0]
            .sync_status
            .as_ref()
            .map(|status| status.last_attempt_ms)
    }

    fn removal_params(&self) -> Value {
        json!({ "workspace_id": self.workspace })
    }

    fn dispatch_removal(
        &self,
        method: &str,
    ) -> (Result<Value, crate::api::ApiError>, Option<DeferredJob>) {
        self.state
            .lock()
            .unwrap()
            .dispatch_deferring(method, &self.removal_params())
    }

    fn finish_removal(&self, method: &str, mut work: DeferredJob) {
        loop {
            let done = work.run();
            let next = self.state.lock().unwrap().apply_deferred_stage(
                method,
                &self.removal_params(),
                done,
            );
            match next {
                DeferredNext::Again(next) => work = next,
                DeferredNext::Answered(answer) => {
                    assert!(answer.is_ok(), "{method}: {answer:?}");
                    return;
                }
            }
        }
    }
}

#[test]
fn workspace_removal_refuses_an_in_progress_source_sync() {
    let f = Fixture::new();
    f.request_sync();
    let original = f.last_sync();
    std::thread::scope(|scope| {
        let (ready, locked) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        let path = f.source_path.as_path();
        let git = scope.spawn(move || {
            let (_held, _) = SyncLock::acquire(path, Duration::ZERO).unwrap();
            ready.send(()).unwrap();
            let _ = released.recv();
        });
        locked.recv_timeout(Duration::from_secs(15)).unwrap();
        let state = &f.state;
        let sync =
            scope.spawn(move || AppState::sync_sources(state, SyncPass::Requested, SYNC_TIME));
        let deadline = Instant::now() + Duration::from_secs(15);
        while !f.state.lock().unwrap().path_filesystem_busy(&f.source_path) {
            assert!(
                Instant::now() < deadline && !sync.is_finished(),
                "source sync never claimed its checkout"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(f.last_sync(), original, "the service still waits for Git");

        let refusals = REMOVALS.map(|method| f.dispatch_removal(method));
        release.send(()).unwrap();
        git.join().unwrap();
        sync.join().unwrap();
        for (refused, work) in refusals {
            assert_eq!(refused.unwrap_err().message(), crate::reclaim::BUSY);
            assert!(work.is_none());
        }
    });
    assert_eq!(f.last_sync(), Some(SYNC_TIME));
}

#[test]
fn source_sync_resumes_after_workspace_removal_releases_its_claim() {
    for method in REMOVALS {
        let f = Fixture::new();
        let original = f.last_sync();
        let (answer, pending) = f.dispatch_removal(method);
        assert!(answer.is_ok(), "{method}: {answer:?}");

        f.request_sync();
        AppState::sync_sources(&f.state, SyncPass::Requested, SYNC_TIME);
        assert_eq!(f.last_sync(), original, "sync ran during {method}");

        f.finish_removal(method, pending.unwrap());
        AppState::sync_sources(&f.state, SyncPass::Requested, SYNC_TIME);
        assert_eq!(
            f.last_sync(),
            Some(SYNC_TIME),
            "sync still blocked after {method}"
        );
    }
}
