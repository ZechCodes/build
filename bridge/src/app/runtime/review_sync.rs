//! Daemon registration and post-persistence invalidation only.
use crate::app::scopes::{OwnerChain, Reservation, ScopeLevel, ScopeSet};
use crate::app::snapshot_projection::{WorkspaceReviewObservation, WorkspaceReviewReader};
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::changes::{BoardLists, Kind};
use crate::reviews::sync::{self, reconcile::SyncResult, ReviewSyncHandle};
use crate::store::Store;
use crate::timing::{FrameTimer, LoggedAppLock};
use std::sync::{Arc, Weak};

impl AppState {
    /// Explicit daemon startup; constructing an AppState never starts Git work.
    pub async fn spawn_review_sync(state: Arc<AppMutex>) -> Option<ReviewSyncHandle> {
        let weak = Arc::downgrade(&state);
        let (store, reader, clock) = off_the_workers(move || {
            let app = LoggedAppLock::lock_device_read(&state, "review.sync.start");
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
            Arc::new(move || alive.strong_count() > 0),
            Arc::new(move |result| {
                let Some(state) = weak.upgrade() else {
                    return;
                };
                // Reconciliation has returned and dropped its capture journal
                // and receiver ref locks before publication reserves any keys.
                let timer = clock.frame("review.sync.publish");
                Self::apply_review_sync_result(
                    &state,
                    &timer,
                    &publication_store,
                    &reader,
                    &result,
                );
            }),
            admission,
        ))
    }
    fn apply_review_sync_result(
        state: &AppMutex,
        timer: &FrameTimer,
        store: &Store,
        reader: &WorkspaceReviewReader,
        result: &SyncResult,
    ) {
        let Some(observed) = reader.load(&result.workspace_id) else {
            return;
        };
        let ancestors = match store.task_stall_ancestor_ids(&result.project_path, &result.task_id) {
            Ok(ancestors) => ancestors,
            Err(error) => {
                eprintln!("review sync task ancestors {}: {error}", result.task_id);
                Vec::new()
            }
        };
        let Some((project, grant)) =
            Self::reserve_review_sync_publication(state, timer, result, &ancestors)
        else {
            return;
        };

        // Keep Task/Workspace reserved while reading the committed task write.
        // Close and explicit refresh can commit off lock, so the task and
        // workspace results must agree on the exact review version.
        let publication = match store.load_review_sync_task_publication(
            &result.project_path,
            &result.task_id,
            &ancestors,
        ) {
            Ok(Some(publication)) => publication,
            Ok(_) => return,
            Err(error) => {
                eprintln!("review sync task observation {}: {error}", result.task_id);
                return;
            }
        };
        if !publication
            .current
            .review
            .as_ref()
            .is_some_and(|summary| observed.matches(summary))
        {
            return;
        }
        let mut app = timer.lock_reserved(state, grant);
        if app.workspaces.get(&result.workspace_id).is_none()
            || app.install_workspace_review_observation(&result.workspace_id, observed)
        {
            app.publish_review_sync_tasks(&project, &publication);
            app.changes.note_kind(&result.workspace_id, Kind::State);
            app.changes.note_board_lists(BoardLists::WORKSPACES);
        }
    }

    fn reserve_review_sync_publication(
        state: &AppMutex,
        timer: &FrameTimer,
        result: &SyncResult,
        ancestors: &[String],
    ) -> Option<(String, Reservation)> {
        let (project, claims) = LoggedAppLock::lock_device_read(state, "review.sync.claims")
            .review_sync_publication_claims(result, ancestors)?;
        let grant = state
            .scopes()
            .reserve(timer.family(), claims.clone(), None)
            .ok()?;
        let app = timer.lock_reserved(state, grant);
        if app.review_sync_publication_claims(result, ancestors)? != (project.clone(), claims)
            || app.workspace_review_publication_pending(&result.workspace_id)
        {
            return None;
        }
        Some((project, Reservation::from(app)))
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
            task: Some(result.task_id),
            workspaces: vec![result.workspace_id],
            ..OwnerChain::project(sibling)
        };
        assert!(claims.includes(
            &ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Task)
                .exclusive(&owner, ScopeLevel::Workspace)
                .build()
        ));
        assert!(!claims.includes(&ScopeSet::legacy_exclusive()));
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
