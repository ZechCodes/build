//! Daemon registration and post-persistence invalidation only.
use crate::app::scopes::{OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::snapshot_projection::{WorkspaceReviewObservation, WorkspaceReviewReader};
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::changes::{BoardLists, Kind};
use crate::reviews::sync::{self, reconcile::SyncResult, PublicationOutcome, ReviewSyncHandle};
use crate::store::{Store, TrackerTaskPublication};
use crate::timing::{FrameTimer, LoggedAppLock};
use std::sync::{Arc, Weak};

enum PublicationClaim {
    Finished,
    Retry,
    Reserved(String, Reservation),
}

impl AppState {
    /// Explicit daemon startup; constructing an AppState never starts Git work.
    pub async fn spawn_review_sync(state: Arc<AppMutex>) -> Option<ReviewSyncHandle> {
        let weak = Arc::downgrade(&state);
        let (request_retry, retry_requests) = tokio::sync::mpsc::unbounded_channel();
        let (store, reader, clock) = off_the_workers(move || {
            let app = LoggedAppLock::lock_device_read(&state, "review.sync.start");
            if app.store.is_some() {
                app.snapshot_observations
                    .review_publication_retry
                    .attach(request_retry);
            }
            (
                app.store.clone(),
                app.workspace_review_reader(),
                app.frame_clock.clone(),
            )
        })
        .await;
        let store = store?;
        let alive = weak.clone();
        let admission_state = weak.clone();
        let authority = store.clone();
        let publication_store = store.clone();
        let admission = Arc::new(move |task: &str| {
            // Immutable task ownership is resolved off the app lock; archive
            // and lease acquisition then serialize under that lock.
            let (key, _) = authority.task_project_authority(task).ok()??;
            ReviewSyncLease::enter(&admission_state, &key)
                .map(|lease| Box::new(lease) as Box<dyn Send>)
        });
        Some(sync::spawn_admitted(
            store,
            Arc::new(move || review_sync_can_run(&alive, crate::logline::say)),
            Arc::new(move |result| {
                let Some(state) = weak.upgrade() else {
                    return PublicationOutcome::Complete;
                };
                // Reconciliation has returned and dropped its capture journal
                // and receiver ref locks before publication reserves any keys.
                let timer = clock.frame("review.sync.publish");
                Self::apply_review_sync_result(&state, &timer, &publication_store, &reader, result)
            }),
            admission,
            retry_requests,
        ))
    }

    #[cfg(test)]
    pub(in crate::app) fn request_review_publication_retry(&self, result: SyncResult) {
        self.snapshot_observations
            .review_publication_retry
            .request(result);
    }

    fn apply_review_sync_result(
        state: &AppMutex,
        timer: &FrameTimer,
        store: &Store,
        reader: &WorkspaceReviewReader,
        result: &SyncResult,
    ) -> PublicationOutcome {
        let Some(observed) = reader.load(&result.workspace_id) else {
            // A failed SQL observation leaves the saved change queued.
            return PublicationOutcome::SqlError;
        };
        let ancestors = match store.task_stall_ancestor_ids(&result.project_path, &result.task_id) {
            Ok(ancestors) => ancestors,
            Err(error) => {
                eprintln!("review sync task ancestors {}: {error}", result.task_id);
                return PublicationOutcome::SqlError;
            }
        };
        let (project, grant) =
            match Self::reserve_review_sync_publication(state, timer, result, &ancestors) {
                PublicationClaim::Reserved(project, grant) => (project, grant),
                PublicationClaim::Finished => return PublicationOutcome::Complete,
                PublicationClaim::Retry => return PublicationOutcome::Retry,
            };

        // Keep Task/Workspace reserved while reading the committed task write off lock.
        let publication = match store.load_review_sync_task_publication(
            &result.project_path,
            &result.task_id,
            &ancestors,
        ) {
            Ok(publication) => publication,
            Err(error) => {
                eprintln!("review sync task observation {}: {error}", result.task_id);
                return PublicationOutcome::SqlError;
            }
        };
        let mut app = timer.lock_reserved(state, grant);
        let Some(publication) = publication else {
            // The task was removed or moved. Its old owner still needs invalidation.
            app.note_review_sync_invalidations(&project, result, &ancestors);
            return PublicationOutcome::Complete;
        };
        app.install_review_publication(&project, &result.workspace_id, observed, &publication)
    }

    pub(in crate::app) fn install_review_publication(
        &mut self,
        project: &str,
        workspace: &str,
        observed: WorkspaceReviewObservation,
        publication: &TrackerTaskPublication,
    ) -> PublicationOutcome {
        let task = &publication.current.task.id;
        if self.workspaces.get(workspace).is_some() {
            let matches_task = |observation: &WorkspaceReviewObservation| {
                publication
                    .current
                    .review
                    .as_ref()
                    .is_some_and(|summary| observation.matches(summary))
            };
            if matches_task(&observed) {
                self.install_workspace_review_observation(workspace, observed);
            } else if observed.names_task(task)
                && !self
                    .workspace_review_observation(workspace)
                    .is_some_and(matches_task)
            {
                // Close or refresh committed between the SQL reads. Read both again.
                return PublicationOutcome::Retry;
            }
            if self
                .workspace_review_observation(workspace)
                .is_some_and(|current| current.names_task(task) && !matches_task(current))
            {
                // A newer observation won installation, or the workspace's
                // replacement is still settling. Retry without changing that row.
                return PublicationOutcome::Retry;
            }
        }
        // A retained task can outlive its workspace or link to a historical review.
        // Maintenance may already have installed both rows. Subscribers still need notices.
        self.publish_review_sync_tasks(project, publication);
        self.note_review_sync_workspace(workspace);
        PublicationOutcome::Complete
    }

    fn note_review_sync_invalidations(
        &self,
        project: &str,
        result: &SyncResult,
        ancestors: &[String],
    ) {
        let tasks = std::iter::once(result.task_id.clone())
            .chain(ancestors.iter().cloned())
            .collect::<Vec<_>>();
        self.changes.note_tasks(project, &tasks);
        self.note_review_sync_workspace(&result.workspace_id);
    }

    fn note_review_sync_workspace(&self, workspace: &str) {
        self.changes.note_kind(workspace, Kind::State);
        self.changes.note_board_lists(BoardLists::WORKSPACES);
    }

    fn reserve_review_sync_publication(
        state: &AppMutex,
        timer: &FrameTimer,
        result: &SyncResult,
        ancestors: &[String],
    ) -> PublicationClaim {
        let app = LoggedAppLock::lock_device_read(state, "review.sync.claims");
        let Some(project) = app.project_by_key(&result.project_path) else {
            // There is no registered owner to notify. Project retirement owns its notices.
            return PublicationClaim::Finished;
        };
        let Some((project, claims)) = app.review_sync_publication_claims(result, ancestors) else {
            // A workspace rehomed under another project must keep its new owner's data.
            app.note_review_sync_invalidations(&project.id, result, ancestors);
            return PublicationClaim::Finished;
        };
        drop(app);
        let grant = state
            .scopes()
            .reserve(timer.family(), claims.clone(), None)
            .expect("unbounded review publication reservation");
        let app = timer.lock_reserved(state, grant);
        if app.review_sync_publication_claims(result, ancestors) != Some((project.clone(), claims))
            || app.workspace_review_publication_pending(&result.workspace_id)
        {
            // Re-resolve moved owners and wait for a lifecycle producer to settle or drop.
            return PublicationClaim::Retry;
        }
        PublicationClaim::Reserved(project, Reservation::from(app))
    }

    fn review_sync_publication_claims(
        &self,
        result: &SyncResult,
        ancestors: &[String],
    ) -> Option<(String, ScopeSet)> {
        let project = &self.project_by_key(&result.project_path)?.id;
        if self
            .workspaces
            .get(&result.workspace_id)
            .is_some_and(|workspace| workspace.project_id != *project)
        {
            return None;
        }
        let owner = OwnerChain {
            task: Some(result.task_id.clone()),
            workspaces: vec![result.workspace_id.clone()],
            ..OwnerChain::project(project)
        };
        let mut claims = ScopeSet::builder()
            .exclusive(&owner, ScopeLevel::Task)
            .exclusive(&owner, ScopeLevel::Workspace);
        // A received revision can move the task and clear a parent's stall.
        for task in ancestors {
            let owner = OwnerChain {
                task: Some(task.clone()),
                ..OwnerChain::project(project)
            };
            claims = claims.exclusive(&owner, ScopeLevel::Task);
        }
        Some((project.clone(), claims.build()))
    }
}

fn review_sync_can_run(state: &Weak<AppMutex>, log: impl FnOnce(&'static str)) -> bool {
    let Some(state) = state.upgrade() else {
        return false;
    };
    if state.is_poisoned() {
        log("review sync: stopped because app state is poisoned. Restart the bridge to resume review sync.");
        return false;
    }
    true
}

/// Held through Git reconciliation, persistence and publication. It closes
/// the archive race without holding the app mutex over Git or SQL work.
struct ReviewSyncLease {
    _filesystem: FilesystemLease,
}
impl ReviewSyncLease {
    fn enter(state: &Weak<AppMutex>, key: &str) -> Option<Self> {
        let shared = state.upgrade()?;
        let mut app = LoggedAppLock::lock_planned(&shared, "review.sync.admit", |app| {
            let project = app.project_id_for_archive_key(key)?;
            Some(
                ScopeSet::builder()
                    .exclusive(&OwnerChain::project(&project), ScopeLevel::Project)
                    .build(),
            )
        });
        if app
            .archived_project_keys()
            .iter()
            .any(|archived| archived == key)
        {
            return None;
        }
        let lease = match app.project_id_for_archive_key(key) {
            Some(project) => app.claim_project_filesystem(&project),
            None => app.claim_device_filesystem(),
        };
        Some(Self { _filesystem: lease })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn poisoned_app_state_stops_review_sync_and_logs_the_restart() {
        let dir = tempfile::tempdir().unwrap();
        let app = AppState::new_unrooted(dir.path().join("worktrees"), "main", true, "unused");
        let state = Arc::new(AppMutex::new(app));
        let weak = Arc::downgrade(&state);
        let publication_state = state.clone();
        let (log, mut lines) = tokio::sync::mpsc::unbounded_channel();
        let (requests, pending) = tokio::sync::mpsc::unbounded_channel();
        let _worker = sync::spawn_admitted(
            Store::new(dir.path().join("store")).unwrap(),
            Arc::new(move || review_sync_can_run(&weak, |line| log.send(line).unwrap())),
            Arc::new(move |_| {
                let _app = publication_state.lock().unwrap();
                panic!("inject poisoned app state from the review worker");
            }),
            Arc::new(|_| panic!("a worker must never admit work through poisoned state")),
            pending,
        );
        requests
            .send(SyncResult {
                task_id: "review".into(),
                project_path: String::new(),
                workspace_id: String::new(),
                persisted: true,
                retry: false,
            })
            .unwrap();

        tokio::time::timeout(Duration::from_secs(45), async {
            assert_eq!(
                lines.recv().await,
                Some("review sync: stopped because app state is poisoned. Restart the bridge to resume review sync.")
            );
            assert_eq!(lines.recv().await, None, "worker exits after one diagnostic");
        })
        .await
        .expect("review sync exits on poisoned app state");
        assert!(state.is_poisoned());
    }

    #[test]
    fn autosync_lease_blocks_archive_until_persistence_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let mut app = AppState::new_unrooted(dir.path(), "main", true, "unused");
        let project = app.add_project(dir.path().to_path_buf(), "main".into());
        let key = app.project(&project).unwrap().project_key.clone();
        let shared = app.shared();
        let weak = Arc::downgrade(&shared);
        let lease = ReviewSyncLease::enter(&weak, &key).unwrap();
        let refusal = shared
            .lock()
            .unwrap()
            .project_archive(&project)
            .unwrap_err();
        assert_eq!(refusal.code(), "conflict");
        drop(lease);
        let mut app = shared.lock().unwrap();
        assert_eq!(app.filesystem_job_count(), 0);
        app.projects.at_mut(0).archived_at = Some(1);
        drop(app);
        assert!(ReviewSyncLease::enter(&weak, &key).is_none());
    }

    #[test]
    fn environments_extra_identity_review_sync_routes_uuid_keyed_project() {
        let dir = tempfile::tempdir().unwrap();
        let context = crate::harness::HarnessContext::resolved(
            dir.path().join("mcp.sock"),
            dir.path().to_path_buf(),
        )
        .unwrap();
        let mut app =
            AppState::new_unrooted_configured(dir.path().join("worktrees"), "main", true, context);
        let migrated = app.add_project(dir.path().to_path_buf(), "main".into());
        let sibling = crate::app::projects::test_support::register_sibling(&mut app, &migrated);
        let result = sync::reconcile::SyncResult {
            project_path: app.project(&sibling).unwrap().project_key.clone(),
            task_id: "review-task".into(),
            workspace_id: "review-workspace".into(),
            persisted: true,
            retry: false,
        };
        let (project, claims) = app.review_sync_publication_claims(&result, &[]).unwrap();
        assert_eq!(project, sibling);
        let owner = OwnerChain {
            task: Some(result.task_id.clone()),
            workspaces: vec![result.workspace_id.clone()],
            ..OwnerChain::project(&sibling)
        };
        assert!(claims.includes(
            &ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Task)
                .exclusive(&owner, ScopeLevel::Workspace)
                .build()
        ));
        assert!(!claims.includes(&ScopeSet::legacy_exclusive()));

        let store = Store::new(dir.path().join("tasks")).unwrap();
        app.store = Some(store.clone());
        let reader = app.workspace_review_reader();
        let clock = app.frame_clock.clone();
        let bus = crate::changes::ChangeBus::new(Duration::ZERO);
        app.changes = bus.clone();
        let (sender, _rx, _) = crate::carrier::SessionSender::observable("uuid-review-sync");
        for (id, entity, kind) in [
            ("tasks", sibling.as_str(), "tasks"),
            ("workspace", result.workspace_id.as_str(), "state"),
        ] {
            bus.try_subscribe(
                &sender,
                serde_json::from_value(serde_json::json!({
                    "subscription_id":id, "scope":{"kind":"entity","id":entity}, "kinds":[kind]
                }))
                .unwrap(),
            )
            .unwrap();
        }
        let state = AppMutex::new(app);
        let timer = clock.frame("review.sync.publish");
        let before = bus.board_revision();
        assert_eq!(
            AppState::apply_review_sync_result(&state, &timer, &store, &reader, &result),
            PublicationOutcome::Complete
        );
        assert!(
            bus.board_revision() > before,
            "UUID-keyed review sync must publish board invalidation"
        );
        assert_eq!(
            bus.flush(),
            2,
            "UUID-keyed review sync must notify its task and workspace subscribers"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn startup_waits_for_app_mutex_off_the_runtime_worker() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new_unrooted(dir.path(), "main", true, "unused").shared();
        let (held, held_rx) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let holding = state.clone();
        let holder = std::thread::spawn(move || {
            let _guard = holding.lock().unwrap();
            held.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(3)).is_ok()
        });
        held_rx.await.unwrap();
        let registration = tokio::spawn(AppState::spawn_review_sync(state));
        // On one worker, a startup locking directly would prevent this timer.
        tokio::time::sleep(Duration::from_millis(30)).await;
        release.send(()).unwrap();
        assert!(holder.join().unwrap(), "startup blocked the sole worker");
        assert!(registration.await.unwrap().is_none());
    }
}
