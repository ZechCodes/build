use crate::app::transactions::AgentWrite;
use crate::app::AppMutex;
#[cfg(test)]
use crate::app::OffLockGate;
use crate::source_sync::{SyncLock, SERVICE_FETCH_DEADLINE};
use crate::timing::LoggedAppLock;
use crate::workspace::TopologyRevision;
use serde_json::Value;
use std::path::Path;
use std::time::Instant;

use super::super::AppState;
use super::GitScope;

/// One `git.*` verb: the checkout the app mutex resolved for it, the git call
/// to make there with the mutex released, and whether its answer invalidates
/// the summaries the board reads.
///
/// A `git status` walks the whole worktree and a `git fetch` waits on a
/// network; the review surfaces poll both. Neither may hold the daemon still.
pub(in crate::app) struct DeferredGit {
    pub(in crate::app) call: Box<dyn DeferredGitWork>,
    pub(in crate::app) params: Value,
    /// Whether a successful call made the scope's cached summaries stale.
    pub(in crate::app) invalidates: bool,
    /// This job can change durable project/workspace registry observations.
    pub(in crate::app) registry_change: bool,
    #[cfg(test)]
    pub(in crate::app) gate: Option<OffLockGate>,
}

pub(in crate::app) struct TrackerCommentSettlement<'a> {
    pub task_id: &'a str,
    pub caller: Option<&'a crate::app::mcp::McpConversationGeneration>,
    pub may_notify_parent: bool,
    pub has_files: bool,
}

impl GitCallScope for GitScope {
    fn changes_device_registry(&self) -> bool {
        true
    }
    fn mutation_path(&self) -> Option<&std::path::Path> {
        // Selector identity does not determine repository identity: adopted
        // workspace aliases can reach the original source, and linked worktrees
        // share refs. SyncLock canonicalizes the resolved common Git directory.
        Some(self.repo_path.as_path())
    }

    fn validate(&self, app: &AppState) -> Result<(), String> {
        if let Some(source) = &self.source {
            app.validate_source_location(source)?;
        } else if let Some(project_id) = &self.project_id {
            if self.run.is_none()
                && self.worktree.is_none()
                && !app
                    .projects
                    .get(project_id)
                    .is_some_and(|project| project.repo_path == self.repo_path)
            {
                return Err(super::super::projects::MOVED_GIT_SOURCE.to_string());
            }
        }
        Ok(())
    }

    fn capture_topology(
        &self,
        app: &mut AppState,
        params: &Value,
    ) -> Result<Vec<TopologyRevision>, String> {
        let project = self.project_id.as_deref().or(self
            .worktree
            .as_ref()
            .map(|worktree| worktree.project_id.as_str()));
        let source_revision = self.source.as_ref().and_then(|source| {
            app.projects
                .source_topology_revision(&source.project_id, &source.source_id)
        });
        let project_revision = project.and_then(|id| app.projects.project_topology_revision(id));
        let source_move = project
            .map(|id| {
                app.projects
                    .project_source_move_revision(id)
                    .ok_or_else(|| crate::app::projects::MOVED_GIT_SOURCE.to_string())
            })
            .transpose()?;
        let workspace_id = params.get("workspace_id").and_then(Value::as_str);
        Ok(app
            .workspaces
            .iter()
            .filter(|workspace| {
                Some(workspace.id.as_str()) == workspace_id
                    || workspace.root == self.repo_path
                    || workspace
                        .directories
                        .iter()
                        .any(|dir| dir.path == self.repo_path)
            })
            .filter_map(|workspace| app.workspaces.topology_revision(&workspace.id))
            .chain(source_revision)
            .chain(project_revision)
            .chain(source_move)
            .collect())
    }

    fn invalidate(&self, app: &mut AppState) {
        // The completed write belongs to this checkout even if its original
        // owner moved, or a workspace selected it without a legacy owner.
        if app.git_scope_is_current(self) {
            app.invalidate_git_scope_caches(self);
        }
    }
}

impl<S: GitCallScope> DeferredGitWork for ScopedGitCall<S> {
    fn filesystem_paths(&self) -> Option<Vec<&Path>> {
        self.scope.mutation_path().map(|path| vec![path])
    }

    fn run(&self, params: &Value) -> Result<Value, String> {
        let state = self.state.as_ref().and_then(std::sync::Weak::upgrade);
        let validate = || {
            if let Some(state) = &state {
                let app = LoggedAppLock::lock_device_read(state, "git.deferred.validate");
                self.scope.validate(&app)?;
            }
            validate_topology(&self.topology)
        };
        let path = self.scope.mutation_path().filter(|_| self.serialized);
        let result = match path {
            Some(path) => {
                let _held = acquire_validated(
                    path,
                    Instant::now() + SERVICE_FETCH_DEADLINE,
                    "Another source operation is still running; try again.",
                    validate,
                )?;
                validate_topology(&self.topology)?;
                (self.work)(&self.scope, params)
            }
            None => {
                validate()?;
                (self.work)(&self.scope, params)
            }
        };
        if let (Some(refresh), Some(path)) = (&self.environments, self.scope.mutation_path()) {
            if let Some(state) = state {
                let app = LoggedAppLock::lock_device_read(&state, "git.deferred.recapture");
                refresh.recapture(&app);
            }
            refresh.observe(&[path.to_path_buf()]);
        }
        result
    }

    fn settle(&self, app: &mut AppState, result: Value) -> Result<crate::app::VerbReply, String> {
        if self.serialized {
            validate_topology(&self.topology)?;
            self.scope.validate(app)?;
        }
        Ok(result.into())
    }

    fn invalidate(&self, app: &mut AppState) {
        if let Some(refresh) = &self.environments {
            refresh.install(app);
        }
        if validate_topology(&self.topology).is_ok() {
            self.scope.invalidate(app);
        }
    }

    fn invalidates_on_error(&self) -> bool {
        // A mutating Git command may have landed part of its work before
        // failing, or its status read may fail after the mutation succeeded.
        self.serialized
    }
}

pub(in crate::app) fn validate_topology(revisions: &[TopologyRevision]) -> Result<(), String> {
    if revisions.iter().all(TopologyRevision::is_current) {
        Ok(())
    } else {
        Err(crate::app::projects::MOVED_GIT_SOURCE.to_string())
    }
}

/// A wait may have let a source move finish. Recheck its guarded identity
/// before trying again, and let the caller check the lock-free revision after
/// acquiring without a wait. A single deadline covers every Git wait.
pub(in crate::app) fn acquire_validated(
    path: &Path,
    deadline: Instant,
    busy: &str,
    mut validate: impl FnMut() -> Result<(), String>,
) -> Result<SyncLock, String> {
    loop {
        validate()?;
        let (held, waited) =
            SyncLock::acquire(path, deadline.saturating_duration_since(Instant::now()))
                .ok_or_else(|| busy.to_string())?;
        if !waited {
            return Ok(held);
        }
        drop(held);
    }
}

impl DeferredGit {
    pub(in crate::app) fn run(&self) -> Result<Value, String> {
        self.call.run(&self.params)
    }
}

/// The git call a verb handed to the drain: what to run with the mutex
/// released, and which cached summaries to drop once it has changed the tree
/// underneath them.
pub(in crate::app) trait DeferredGitWork: Send {
    /// Jobs with their own filesystem fences can skip the drain's lease.
    fn blocks_unrelated_filesystem(&self) -> bool {
        true
    }

    /// A missing footprint keeps the device-wide lease for compatibility.
    fn filesystem_paths(&self) -> Option<Vec<&std::path::Path>> {
        None
    }

    /// Git registrations this job will remove or whose refs it will prune.
    fn git_removal_sources(&self) -> Vec<&std::path::Path> {
        Vec::new()
    }

    /// Checkout content excluded from writes until this removal settles.
    fn checkout_removal_root(&self) -> Option<&Path> {
        None
    }

    /// A tracker comment settles against a fresh task and recipient grant.
    /// Git validation retains the filesystem lease, never the task grant.
    fn tracker_comment(&self) -> Option<TrackerCommentSettlement<'_>> {
        None
    }

    fn settle_tracker_comment(&self, _writer: &mut AgentWrite<'_>) -> Result<Value, String> {
        unreachable!("only an anchored tracker comment has a scoped settlement")
    }

    /// Both reclaim probes settle under the reclaim grant: every workspace
    /// overlapping the target, exclusively, under shared ancestors.
    fn reclaim_probe(&self) -> Option<&str> {
        None
    }

    /// A workspace removal settles under the rows it removes and notes.
    fn removal_scope(&self) -> Option<crate::app::workspaces::removal_scope::RemovalScope<'_>> {
        None
    }

    fn run(&self, params: &Value) -> Result<Value, String>;

    /// A refused settlement released a checkout that can receive queued turns.
    fn wake_delivery_after_refusal(&self, _app: &AppState) -> bool {
        false
    }
    fn invalidate(&self, app: &mut AppState);

    /// The job publishes its own affected views and notices during invalidation.
    fn publishes_changes(&self) -> bool {
        false
    }

    /// Write the result back. A stage that hands a next stage on returns it
    /// as the reply's work, for the drain to claim under this same guard.
    fn settle(&self, _app: &mut AppState, result: Value) -> Result<crate::app::VerbReply, String> {
        Ok(result.into())
    }

    /// Provisioning can durably record partial progress before returning an
    /// error. Its in-memory view must still reconcile with that journal.
    fn invalidates_on_error(&self) -> bool {
        false
    }
}

/// A resolution the app mutex made for a git verb — which checkout, which
/// project, which cached summaries describe it — and what to drop from those
/// caches once a call against it has changed the tree.
pub(in crate::app) trait GitCallScope: Send {
    fn changes_device_registry(&self) -> bool {
        false
    }
    fn invalidate(&self, app: &mut AppState);
    fn mutation_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn validate(&self, _app: &AppState) -> Result<(), String> {
        Ok(())
    }
    fn capture_topology(
        &self,
        _app: &mut AppState,
        _params: &Value,
    ) -> Result<Vec<TopologyRevision>, String> {
        Ok(Vec::new())
    }
}

/// One resolved scope and the call to make against it.
///
/// The scope and the function are one value because they are one decision —
/// the verb that defers the work picks both at once. The preflight captures
/// live app identity before acquiring Git. The revision is checked again
/// after acquisition and when settlement reenters app state.
pub(in crate::app) struct ScopedGitCall<S: GitCallScope> {
    pub(in crate::app) scope: S,
    pub(in crate::app) work: fn(&S, &Value) -> Result<Value, String>,
    pub(in crate::app) serialized: bool,
    pub(in crate::app) environments: Option<crate::app::snapshot_projection::RepositoryRefresh>,
    pub(in crate::app) state: Option<std::sync::Weak<AppMutex>>,
    pub(in crate::app) topology: Vec<TopologyRevision>,
}

/// First force the worker to wait for Git. Then hold Device during its
/// revalidation and inspect the checkout before letting the guard enter.
#[cfg(test)]
pub(in crate::app) fn assert_git_free_at_app_wait<T: Send>(
    state: &AppMutex,
    path: &std::path::Path,
    inspect: impl FnOnce(),
    run: impl FnOnce() -> T + Send,
) -> T {
    use crate::app::scopes::ScopeSet;
    use crate::source_sync::install_test_sync_lock_wait_witness;
    use std::sync::mpsc;
    use std::time::Duration;

    let (initial_git, _) = SyncLock::acquire_elsewhere(path, Duration::ZERO).unwrap();
    let (waiting_for_git, git_wait) = mpsc::channel();
    let (waiting_for_app, app_wait) = mpsc::channel();
    std::thread::scope(|scope| {
        let worker = scope.spawn(move || {
            install_test_sync_lock_wait_witness(move || {
                crate::timing::install_test_lock_witness(waiting_for_app);
                let _ = waiting_for_git.send(());
            });
            run()
        });
        git_wait
            .recv_timeout(Duration::from_secs(10))
            .expect("the worker must first wait for Git");
        let held = state
            .scopes()
            .reserve(
                "test.git_app_wait",
                ScopeSet::legacy_exclusive(),
                Some(Instant::now() + Duration::from_secs(10)),
            )
            .expect("Device must be available while the worker waits for Git");
        drop(initial_git);
        app_wait
            .recv_timeout(Duration::from_secs(10))
            .expect("the worker must return to app admission");
        assert!(
            SyncLock::acquire(path, Duration::ZERO).is_some(),
            "Git must be released at app revalidation"
        );
        inspect();
        drop(held);
        worker.join().unwrap()
    })
}

/// Hold a disjoint Project from the phase's entry until it either completes
/// or reports a queued lock acquisition.
#[cfg(test)]
pub(in crate::app) fn assert_worker_passes_unrelated_project<T: Send>(
    state: &AppMutex,
    lock_label: &str,
    phase_entry: crate::app::OffLockGateHandle,
    run: impl FnOnce() -> T + Send,
) -> T {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;
    use std::time::Duration;

    let patience = Duration::from_secs(15);
    let (signal, event) = mpsc::channel();
    let (complete, completed) = mpsc::channel();
    std::thread::scope(move |threads| {
        let entry = phase_entry;
        let worker = threads.spawn(move || {
            crate::timing::install_test_lock_witness(signal.clone());
            let mut result = None;
            let holds = crate::timing::capture_raw_holds_for_test(|| result = Some(run()));
            complete.send(()).unwrap();
            signal.send(()).unwrap();
            (result.unwrap(), holds)
        });
        entry.wait_for_arrival();
        let unrelated = state
            .scopes()
            .reserve(
                "test.unrelated_project",
                ScopeSet::builder()
                    .exclusive(
                        &OwnerChain::project("unrelated-project"),
                        ScopeLevel::Project,
                    )
                    .build(),
                Some(Instant::now() + patience),
            )
            .expect("unrelated Project must be available at phase entry");
        entry.release();
        event.recv_timeout(patience).unwrap();
        let finished = completed.try_recv().is_ok();
        drop(unrelated);
        let (result, holds) = worker.join().unwrap();
        assert!(finished, "{lock_label} waited for an unrelated Project");
        let expected_hold = format!("app_lock_hold={lock_label}/");
        assert!(
            holds.iter().any(|hold| hold.starts_with(&expected_hold)),
            "{lock_label} did not run: {holds:?}"
        );
        result
    })
}

#[cfg(test)]
struct StageFixture {
    _temp: tempfile::TempDir,
    repo: std::path::PathBuf,
    state: std::sync::Arc<AppMutex>,
    params: Value,
}

#[cfg(test)]
impl StageFixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let repo = crate::git_fixture::init_repo_named(temp.path(), "repo");
        let mut app = AppState::new_unrooted(
            temp.path().join("worktrees"),
            "main",
            true,
            "/tmp/test-mcp.sock",
        );
        let project = app.add_project(repo.clone(), "main".into());
        let state = app.shared();
        std::fs::write(repo.join("added.txt"), "added\n").unwrap();
        let params = serde_json::json!({"project_id": project, "paths": ["added.txt"]});
        Self {
            _temp: temp,
            repo,
            state,
            params,
        }
    }

    fn stage(&self) -> crate::app::DeferredJob {
        let (accepted, deferred) = self
            .state
            .lock()
            .unwrap()
            .dispatch_deferring("git.stage", &self.params);
        assert!(accepted.is_ok(), "{accepted:?}");
        deferred.expect("git.stage must defer")
    }

    fn apply_stage(&self, done: crate::app::runtime::deferred::DeferredDone) {
        self.state
            .lock()
            .unwrap()
            .apply_deferred("git.stage", &self.params, done)
            .unwrap();
    }

    fn published_remote(&self) -> Value {
        self.state
            .read_view()
            .load()
            .get("project.list", "")
            .unwrap()["projects"][0]["sources"][0]["remote"]
            .clone()
    }
}

#[cfg(test)]
#[test]
fn git_validation_passes_unrelated_project_without_recapture() {
    let f = StageFixture::new();
    let validating = {
        let mut app = f.state.lock().unwrap();
        let scope = app.resolve_git_scope(&f.params).unwrap();
        let topology = scope.capture_topology(&mut app, &f.params).unwrap();
        ScopedGitCall {
            scope,
            work: |scope, _| scope.status_payload(),
            serialized: true,
            environments: None,
            state: app.source_validation_handle(),
            topology,
        }
    };
    let (begin, phase) = OffLockGate::new();
    assert_worker_passes_unrelated_project(&f.state, "git.deferred.validate", phase, || {
        begin.arrive();
        validating.run(&f.params)
    })
    .unwrap();
}

#[cfg(test)]
#[test]
fn git_recapture_passes_unrelated_project_after_validation() {
    struct PauseGitWork {
        path: std::path::PathBuf,
        pause: OffLockGate,
    }
    impl GitCallScope for PauseGitWork {
        fn mutation_path(&self) -> Option<&Path> {
            Some(&self.path)
        }

        fn invalidate(&self, _: &mut AppState) {}
    }

    let f = StageFixture::new();
    let (pause, phase) = OffLockGate::new();
    let recapturing = {
        let app = f.state.lock().unwrap();
        ScopedGitCall {
            scope: PauseGitWork {
                path: f.repo.clone(),
                pause,
            },
            work: |scope, _| {
                scope.pause.arrive();
                Ok(Value::Null)
            },
            serialized: true,
            environments: Some(app.capture_repository_refresh()),
            state: app.source_validation_handle(),
            topology: Vec::new(),
        }
    };
    assert_worker_passes_unrelated_project(&f.state, "git.deferred.recapture", phase, || {
        recapturing.run(&f.params)
    })
    .unwrap();
}

#[cfg(test)]
#[test]
fn older_git_recapture_cannot_replace_newer_project_origin() {
    let f = StageFixture::new();
    let repository = git2::Repository::open(&f.repo).unwrap();
    repository
        .remote("origin", "https://example.invalid/old.git")
        .unwrap();
    let older = f.stage();
    let (pause, settlement) = OffLockGate::new();
    let newer_origin = "https://example.invalid/new.git";

    std::thread::scope(|threads| {
        let apply_gate = settlement;
        let fixture = &f;
        let older = threads.spawn(move || {
            let done = older.run();
            pause.arrive();
            fixture.apply_stage(done);
        });
        apply_gate.wait_for_arrival();
        repository.remote_set_url("origin", newer_origin).unwrap();
        f.apply_stage(f.stage().run());
        assert_eq!(f.published_remote(), newer_origin);

        apply_gate.release();
        older.join().unwrap();
        assert_eq!(f.published_remote(), newer_origin);
    });
}

#[cfg(test)]
#[test]
fn delayed_git_repository_read_cannot_replace_newer_project_origin() {
    let f = StageFixture::new();
    let repository = git2::Repository::open(&f.repo).unwrap();
    repository
        .remote("origin", "https://example.invalid/old.git")
        .unwrap();
    let (pause, probe) = OffLockGate::new();
    f.state.lock().unwrap().off_lock_environment_probe_gate = Some(pause);
    let older = f.stage();
    f.state.lock().unwrap().off_lock_environment_probe_gate = None;
    let newer_origin = "https://example.invalid/new.git";

    std::thread::scope(|threads| {
        let read_gate = probe;
        let older = threads.spawn(move || older.run());
        // The older job has its observation version but has yet to read Git.
        read_gate.wait_for_arrival();
        repository.remote_set_url("origin", newer_origin).unwrap();
        f.apply_stage(f.stage().run());
        assert_eq!(f.published_remote(), newer_origin);

        // Give the delayed reader a different disk value so a stale
        // publication would be visible.
        repository
            .remote_set_url("origin", "https://example.invalid/late-disk.git")
            .unwrap();
        read_gate.release();
        f.apply_stage(older.join().unwrap());
        assert_eq!(f.published_remote(), newer_origin);
    });
}

#[cfg(test)]
#[test]
fn git_lock_released_before_app_admission_for_stage() {
    use crate::app::DeferredWork;
    use serde_json::json;

    let temp = tempfile::tempdir().unwrap();
    let repo = crate::git_fixture::init_repo_named(temp.path(), "repo");
    let mut app = AppState::new_unrooted(
        temp.path().join("worktrees"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project = app.add_project(repo.clone(), "main".into());
    let state = app.shared();
    std::fs::write(repo.join("added.txt"), "added\n").unwrap();
    let git = {
        let mut app = state.lock().unwrap();
        let reply = app
            .git_stage(&json!({"project_id": project, "paths": ["added.txt"]}))
            .unwrap();
        let Ok(DeferredWork::Git(git)) = reply.into_work() else {
            panic!("stage must defer");
        };
        git
    };

    assert_git_free_at_app_wait(
        &state,
        &repo,
        || {
            let index = git2::Repository::open(&repo).unwrap().index().unwrap();
            assert!(index.get_path(Path::new("added.txt"), 0).is_none());
        },
        move || git.run(),
    )
    .unwrap();
}

#[cfg(test)]
#[test]
fn git_stage_settle_refuses_source_repointed_away_and_back() {
    use crate::app::projects::{SourceRecord, MOVED_GIT_SOURCE};
    use serde_json::json;
    use std::time::Duration;

    let temp = tempfile::tempdir().unwrap();
    let home = crate::git_fixture::init_repo_named(temp.path(), "home");
    let repo = crate::git_fixture::init_repo_named(temp.path(), "repo");
    let other = crate::git_fixture::init_repo_named(temp.path(), "other");
    let mut app = AppState::new_unrooted(
        temp.path().join("worktrees"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project = app.add_project(home, "main".into());
    let mut sources = app.sources_for(&project).unwrap();
    sources.push(crate::app::projects::ProjectSource::added(
        "source-2".into(),
        "repo".into(),
        "repo".into(),
        repo.clone(),
        true,
        "main".into(),
    ));
    assert!(app.projects.set_sources(&project, sources));
    let (gate, control) = OffLockGate::new();
    app.off_lock_repository_publication_gate = Some(gate);
    let state = app.shared();
    std::fs::write(repo.join("added.txt"), "added\n").unwrap();
    let params = json!({"project_id": project, "source_id": "source-2", "source_path": repo, "paths": ["added.txt"]});
    let (result, job) = state
        .lock()
        .unwrap()
        .dispatch_deferring("git.stage", &params);
    assert!(result.is_ok(), "{result:?}");
    let work = std::thread::spawn(move || job.unwrap().run());

    control.wait_for_arrival();
    let git_was_free = SyncLock::acquire(&repo, Duration::ZERO).is_some();
    {
        let mut app = state.lock().unwrap();
        for (from, path) in [(&repo, other.clone()), (&other, repo.clone())] {
            app.projects
                .update_source(
                    &project,
                    "source-2",
                    from,
                    SourceRecord {
                        name: None,
                        path,
                        is_git: true,
                        base_branch: "main".into(),
                        sync_base: None,
                    },
                )
                .unwrap();
        }
    }
    control.release();
    let done = work.join().unwrap();
    let result = state
        .lock()
        .unwrap()
        .apply_deferred("git.stage", &params, done);
    assert!(
        git_was_free,
        "repository observation must start after Git is released"
    );
    assert_eq!(result.unwrap_err(), MOVED_GIT_SOURCE);
}
