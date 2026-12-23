//! Daemon-only retention service. No database or filesystem work under app guards.
use crate::app::scopes::ScopeSet;
use crate::app::tracker::scoped::mutation::add_agent_claims;
use crate::app::{off_the_workers, AppMutex, AppState};
use crate::retention::RetentionConfig;
use crate::store::{RetentionBoundary, Store, StoreError};
use crate::timing::LoggedAppLock;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime};

const DISCOVERY_PAGE: usize = 100;
const ATTACHMENT_GRACE: Duration = Duration::from_secs(3600);

/// Owned by daemon startup; shutdown prevents further batches immediately.
pub struct RetentionHandle(tokio::task::JoinHandle<()>);
impl Drop for RetentionHandle {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl AppState {
    /// Start once, then repeat while the daemon remains alive. Constructing an
    /// AppState in a test or utility does not start maintenance work.
    pub async fn spawn_retention(
        state: Arc<AppMutex>,
        interval: Duration,
    ) -> Option<RetentionHandle> {
        let weak = Arc::downgrade(&state);
        let (store, config) = off_the_workers(move || {
            let app = LoggedAppLock::lock_device_read(&state, "retention.start");
            (app.store.clone(), app.retention)
        })
        .await;
        let store = store?;
        assert!(!interval.is_zero(), "retention interval must be positive");
        Some(RetentionHandle(tokio::spawn(async move {
            loop {
                if weak.strong_count() == 0 {
                    break;
                }
                if let Err(error) = history_cycle(&weak, &store, config).await {
                    eprintln!("conversation retention: {error}");
                }
                // Orphan cleanup is independent of whether history pruning is enabled.
                if let Err(error) = attachment_cycle(&weak, &store, config).await {
                    eprintln!("attachment retention: {error}");
                }
                tokio::time::sleep(interval).await;
            }
        })))
    }

    pub(in crate::app) fn publish_pruned_boundary(
        state: &AppMutex,
        conversation_id: &str,
        boundary: RetentionBoundary,
        deleted: usize,
    ) {
        let mut app = LoggedAppLock::lock_planned(state, "retention.publish", |app| {
            let owner = app.entity_of_agent(conversation_id)?;
            add_agent_claims(app, ScopeSet::builder(), &owner, conversation_id)
                .map(|claims| claims.build())
        });
        app.publish_retention_boundary(conversation_id, boundary, deleted);
    }

    /// Copy only registered paths while holding the guard; never probe the disk.
    fn retention_attachment_homes(&self) -> Vec<PathBuf> {
        let roots = self
            .runs
            .values()
            .map(|run| run.worktree.path.clone())
            .chain(
                self.plans
                    .values()
                    .filter_map(|plan| plan.workspace.as_ref().map(|w| w.checkout.clone())),
            )
            .chain(self.project_snapshot_scratch_paths())
            .chain(self.workspaces.iter().map(|w| w.root.clone()))
            .chain(
                self.workspaces
                    .iter()
                    .flat_map(|w| w.directories.iter().map(|d| d.path.clone())),
            );
        let mut homes: Vec<_> = roots
            .map(|root| root.join(".build/attachments"))
            .chain([self.local_attachments_dir()])
            .collect();
        homes.sort();
        homes.dedup();
        homes
    }
}

async fn history_cycle(
    state: &Weak<AppMutex>,
    store: &Store,
    config: RetentionConfig,
) -> Result<(), StoreError> {
    let now = crate::store::now_rfc3339();
    let mut after = None;
    let mut conversations = 0u64;
    let mut candidates = 0u64;
    let mut protected = 0u64;
    loop {
        if state.strong_count() == 0 {
            break;
        }
        let listing = store.clone();
        let cursor = after.clone();
        let ids = off_the_workers(move || {
            listing.retention_conversations_after(cursor.as_deref(), DISCOVERY_PAGE)
        })
        .await?;
        if ids.is_empty() {
            break;
        }
        after = ids.last().cloned();
        for id in ids {
            conversations += 1;
            if config.enabled {
                prune(state, store, &id, config, &now).await?;
            } else {
                let reporting = store.clone();
                let timestamp = now.clone();
                let report = off_the_workers(move || {
                    reporting.retention_report_conversation(&id, config.policy(), &timestamp)
                })
                .await?;
                candidates += report.items_to_prune;
                protected += u64::from(report.protected);
            }
            tokio::task::yield_now().await;
        }
    }
    if !config.enabled {
        eprintln!("conversation retention dry run: {conversations} conversations, {candidates} older items, {protected} protected conversations; pruning disabled");
    }
    Ok(())
}

async fn prune(
    state: &Weak<AppMutex>,
    store: &Store,
    id: &str,
    config: RetentionConfig,
    now: &str,
) -> Result<(), StoreError> {
    loop {
        if state.strong_count() == 0 {
            return Ok(());
        }
        let pruning = store.clone();
        let conversation_id = id.to_owned();
        let timestamp = now.to_owned();
        let batch = off_the_workers(move || {
            pruning.prune_conversation_batch(&conversation_id, config.policy(), &timestamp)
        })
        .await?;
        if batch.items_deleted > 0 {
            if let (Some(boundary), Some(state)) = (batch.boundary, state.upgrade()) {
                let conversation_id = id.to_owned();
                off_the_workers(move || {
                    AppState::publish_pruned_boundary(
                        &state,
                        &conversation_id,
                        boundary,
                        batch.items_deleted,
                    )
                })
                .await;
            }
        }
        if !batch.has_more {
            return Ok(());
        }
        tokio::task::yield_now().await;
    }
}

async fn attachment_cycle(
    state: &Weak<AppMutex>,
    store: &Store,
    config: RetentionConfig,
) -> Result<(), StoreError> {
    let Some(snapshot_state) = state.upgrade() else {
        return Ok(());
    };
    let homes = off_the_workers(move || {
        LoggedAppLock::lock_device_read(&snapshot_state, "retention.attachment_homes")
            .retention_attachment_homes()
    })
    .await;
    let sweeping = store.clone();
    let cutoff = SystemTime::now()
        .checked_sub(ATTACHMENT_GRACE)
        .unwrap_or(SystemTime::UNIX_EPOCH);
    off_the_workers(move || {
        // Expiry is bounded and shares the configured history window. Pending
        // delivery reservations remain roots until their operation settles.
        sweeping.cleanup_conversation_attachment_uploads(
            config.window_days,
            &crate::store::now_rfc3339(),
            1000,
        )
    })
    .await?;
    let mut total_removed = 0;
    loop {
        if state.strong_count() == 0 {
            break;
        }
        let sweeping = store.clone();
        let batch_homes = homes.clone();
        let removed =
            off_the_workers(move || sweeping.sweep_unreferenced_attachments(&batch_homes, cutoff))
                .await?;
        if removed == 0 {
            break;
        }
        total_removed += removed;
        // Each storage call bounds its writer/admission guard. Yield between
        // calls so a large orphan backlog does not monopolize maintenance.
        tokio::task::yield_now().await;
    }
    if total_removed > 0 {
        eprintln!("attachment retention: removed {total_removed} unreferenced files");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::app::AppState;
    use serde_json::json;
    use std::time::Duration;

    fn fixture(root: &std::path::Path) -> AppState {
        let context =
            crate::harness::HarnessContext::resolved("unused".into(), root.to_path_buf()).unwrap();
        AppState::new_unrooted_configured(root.join("worktrees"), "main", true, context)
    }

    const OWNER: &str = "retention-run";
    const AT: &str = "2026-12-14T12:00:00Z";
    const POLICY: super::RetentionConfig = super::RetentionConfig {
        enabled: true,
        min_messages: 4,
        max_messages: 4,
        window_days: 7,
    };

    fn history_fixture(root: &std::path::Path) -> (super::AppMutex, super::Store, String) {
        let store = super::Store::new(root.join("store")).unwrap();
        let mut agent = crate::agent::Agent::new("agent", OWNER, Default::default(), 0, "now");
        for _ in 0..6 {
            agent
                .thread
                .post_agent("words", None, "2026-12-01T12:00:00Z");
        }
        let conversation = agent.thread.agent.id.clone();
        let mut record: crate::store::PersistedRun = serde_json::from_value(json!({
            "id":OWNER, "goal":"test", "project_path":root, "base_branch":"main",
            "state":"Created", "branch":"retention", "worktree_name":"retention",
            "worktree_path":root, "created_at":"now", "updated_at":"now"
        }))
        .unwrap();
        record.agents = vec![agent];
        store.save_run(&record).unwrap();

        // Model a restored owner whose earlier rows are in the Store only.
        let thread = &mut record.agents[0].thread;
        thread.adopt_stored_tail(thread.items[4..].to_vec(), 4, thread.last_sequence());
        let mut app = fixture(root);
        app.store = Some(store.clone());
        app.runs.insert(
            OWNER.into(),
            crate::orchestrator::ActiveRun::reattach(&record, ".build/plan.md".into()),
        );
        app.initialize_snapshot_projection();
        (super::AppMutex::new(app), store, conversation)
    }

    fn sequences(page: &serde_json::Value) -> Vec<u64> {
        page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["data"]["sequence"].as_u64().unwrap())
            .collect()
    }

    #[tokio::test]
    async fn retention_keeps_in_flight_page_consistent_and_next_page_stops_at_floor() {
        let dir = tempfile::tempdir().unwrap();
        let (state, store, conversation) = history_fixture(dir.path());
        let context = state.lock().unwrap().thread_read_context();
        let previous = state.read_view().load();
        let mut reader = store.read_pool().acquire().await;
        let page = |tx: &crate::store::ReadTransaction<'_>, params: &serde_json::Value| {
            context.read(Some(tx), "thread.page", params).unwrap()
        };
        let tip = reader
            .read(|tx| page(tx, &json!({"entity_id":OWNER, "limit":2})))
            .unwrap();
        assert_eq!(sequences(&tip), [5, 6]);
        assert_eq!(tip["has_more"], true);

        let earlier =
            json!({"entity_id":OWNER, "before_sequence":tip["oldest_sequence"], "limit":10});
        reader
            .read(|tx| {
                let started = page(tx, &earlier);
                assert_eq!(sequences(&started), [1, 2, 3, 4]);

                let batch = store
                    .prune_conversation_batch(&conversation, POLICY.policy(), AT)
                    .unwrap();
                assert_eq!(batch.items_deleted, 2);
                AppState::publish_pruned_boundary(
                    &state,
                    &conversation,
                    batch.boundary.unwrap(),
                    batch.items_deleted,
                );
                assert_eq!(
                    page(tx, &earlier),
                    started,
                    "the open SQLite snapshot is consistent"
                );
            })
            .unwrap();

        let next = reader.read(|tx| page(tx, &earlier)).unwrap();
        assert_eq!(sequences(&next), [3, 4]);
        assert_eq!(next["history_start_sequence"], 3);
        assert_eq!(next["has_more"], false);
        let at_floor =
            json!({"entity_id":OWNER, "before_sequence":next["oldest_sequence"], "limit":10});
        let oldest = reader.read(|tx| page(tx, &at_floor)).unwrap();
        assert!(sequences(&oldest).is_empty());

        let latest = state.read_view().load();
        assert_eq!(
            sequences(&latest.history(&conversation).unwrap().render(&json!({}))),
            [3, 4, 5, 6]
        );
        assert_eq!(
            sequences(&previous.history(&conversation).unwrap().render(&json!({}))),
            [1, 2, 3, 4, 5, 6]
        );
    }

    #[tokio::test]
    async fn retention_rollback_after_delete_leaves_published_rows() {
        let dir = tempfile::tempdir().unwrap();
        let (state, store, conversation) = history_fixture(dir.path());
        let state = std::sync::Arc::new(state);
        let previous = state.read_view().load();
        let stored = store.thread_items(&conversation).unwrap();
        store
            .writer_for_test()
            .execute_batch(
                "CREATE TEMP TRIGGER refuse_retention_floor BEFORE INSERT ON conversation_retention
                 WHEN NOT EXISTS (
                     SELECT 1 FROM thread_items WHERE agent_id=NEW.agent_id AND sequence<3
                 )
                 BEGIN SELECT RAISE(ABORT, 'injected failure after retention delete'); END;",
            )
            .unwrap();

        let failure = super::prune(
            &std::sync::Arc::downgrade(&state),
            &store,
            &conversation,
            POLICY,
            AT,
        )
        .await
        .unwrap_err();
        assert!(
            failure
                .to_string()
                .contains("injected failure after retention delete"),
            "{failure}",
        );
        assert_eq!(store.thread_items(&conversation).unwrap(), stored);
        assert!(store
            .thread_retention_boundary(&conversation)
            .unwrap()
            .is_none());
        let latest = state.read_view().load();
        assert!(std::sync::Arc::ptr_eq(&latest, &previous));
        assert_eq!(
            sequences(&latest.history(&conversation).unwrap().render(&json!({}))),
            [1, 2, 3, 4, 5, 6]
        );
    }

    #[test]
    fn config_is_preserved_by_settings_persistence_and_invalid_config_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let policy = json!({"enabled":true,"min_messages":10,"max_messages":25,"window_days":3});
        std::fs::write(&path, json!({"retention":policy}).to_string()).unwrap();
        let app = fixture(dir.path()).with_config(&path).unwrap();
        assert!(app.retention.enabled);
        let persisted = app.config_value(&app.projects_dir, app.default_harness, app.isolation);
        assert_eq!(persisted["retention"], policy);
        std::fs::write(
            &path,
            json!({"retention":{"enabled":true,"max_messages":0}}).to_string(),
        )
        .unwrap();
        assert!(fixture(dir.path()).with_config(path).is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn startup_waits_for_app_mutex_off_the_runtime_worker() {
        let dir = tempfile::tempdir().unwrap();
        let state = fixture(dir.path()).shared();
        let (held, held_rx) = tokio::sync::oneshot::channel();
        let (release, released) = std::sync::mpsc::channel();
        let holding = state.clone();
        let holder = std::thread::spawn(move || {
            let _guard = holding.lock().unwrap();
            held.send(()).unwrap();
            released.recv_timeout(Duration::from_secs(3)).is_ok()
        });
        held_rx.await.unwrap();
        let registration =
            tokio::spawn(AppState::spawn_retention(state, Duration::from_secs(3600)));
        tokio::time::sleep(Duration::from_millis(30)).await;
        release.send(()).unwrap();
        assert!(holder.join().unwrap(), "startup blocked the sole worker");
        assert!(registration.await.unwrap().is_none());
    }
    #[tokio::test]
    async fn disabled_history_still_sweeps_on_startup_and_periodically() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path()).unwrap();
        let home = store.attachments_dir();
        std::fs::create_dir_all(&home).unwrap();
        let old_file = |name: &str| {
            let path = home.join(name);
            let file = std::fs::File::create(&path).unwrap();
            file.set_times(
                std::fs::FileTimes::new().set_modified(std::time::SystemTime::UNIX_EPOCH),
            )
            .unwrap();
            path
        };
        let mut app = fixture(dir.path());
        app.store = Some(store);
        app.retention.enabled = false;
        let state = app.shared();
        let startup = old_file("startup.png");
        let service = AppState::spawn_retention(state.clone(), Duration::from_millis(30))
            .await
            .unwrap();
        async fn wait_for_sweep(path: &std::path::Path) {
            tokio::time::timeout(Duration::from_secs(3), async {
                while path.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
        }
        wait_for_sweep(&startup).await;
        let periodic = old_file("periodic.png");
        wait_for_sweep(&periodic).await;
        drop(service);
    }
    #[tokio::test]
    async fn startup_drains_more_than_one_bounded_sweep_before_the_next_interval() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(dir.path()).unwrap();
        let home = store.attachments_dir();
        std::fs::create_dir_all(&home).unwrap();
        for n in 0..140 {
            let file = std::fs::File::create(home.join(format!("orphan-{n}.png"))).unwrap();
            file.set_times(
                std::fs::FileTimes::new().set_modified(std::time::SystemTime::UNIX_EPOCH),
            )
            .unwrap();
        }
        let mut app = fixture(dir.path());
        app.store = Some(store);
        app.retention.enabled = false;
        let state = app.shared();
        let _service = AppState::spawn_retention(state.clone(), Duration::from_secs(3600))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            while std::fs::read_dir(&home).unwrap().next().is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("all startup orphans should drain without waiting one hour");
    }
}
