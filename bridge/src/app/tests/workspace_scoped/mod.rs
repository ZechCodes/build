//! Interleaving tests for scoped workspace operations.

use super::project_agent::workspace;
use super::tracker::tracked;
use super::workflow::lifecycle_offlock::frame_on_a_thread;
use super::*;
use crate::app::runtime::deferred::ReadSubject;
use crate::source_sync::{install_test_sync_lock_wait_witness, SyncLock};
use std::time::Duration;

#[test]
fn deferred_diff_read_blocks_its_workspace_but_allows_sibling_delete() {
    let state = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(state.path());
    let reading = workspace(&mut app, &project, "Reading workspace");
    let sibling = workspace(&mut app, &project, "Sibling workspace");
    let repository = app.workspaces.get(&reading).unwrap().directories[0]
        .path
        .clone();
    app.defer_read(
        ReadSubject::Unpublished {
            repo_path: repository,
        },
        None,
    );
    let read = app.take_deferred().expect("workspace diff was deferred");

    let same = app.handle(req("workspace.delete", json!({"workspace_id": reading})));
    assert_eq!(same["error"], crate::reclaim::BUSY, "{same}");
    let other = app.handle(req("workspace.delete", json!({"workspace_id": sibling})));
    assert_eq!(other["ok"], true, "{other}");

    let _ = app.apply_deferred("git.changeset_diff", &Value::Null, read.run());
    let after = app.handle(req("workspace.delete", json!({"workspace_id": reading})));
    assert_eq!(after["ok"], true, "{after}");
}

#[test]
fn sibling_record_admission_stays_uncontended_during_removal_and_sync() {
    let disk = tempfile::tempdir().unwrap();
    let (_repo, mut app, project) = tracked(disk.path());
    let removing = workspace(&mut app, &project, "Remove this workspace");
    let syncing = workspace(&mut app, &project, "Keep the syncing workspace");
    let active = workspace(&mut app, &project, "Keep the active workspace");
    let registered = &app.projects.get(&project).unwrap().sources[0];
    let source = registered.id.clone();
    let source_path = registered.path.clone();
    let original_status = registered.sync_status.clone();
    let state = app.shared();
    let params = json!({"workspace_id": removing});
    let (answer, deletion) = state
        .lock()
        .unwrap()
        .dispatch_deferring("workspace.delete", &params);
    answer.unwrap();

    let sync = frame_on_a_thread(
        &state,
        "source-sync",
        "project.sync_source",
        json!({"project_id": project, "source_id": source}),
    )
    .recv_timeout(Duration::from_secs(20))
    .unwrap();
    assert_eq!(sync["ok"], true, "{sync}");
    AppState::sync_sources(&state, crate::app::SyncPass::Requested, 789_000);
    {
        let app = state.lock().unwrap();
        assert!(app
            .source_sync_requested
            .contains_key(&(project.clone(), source)));
        assert_eq!(
            app.projects.get(&project).unwrap().sources[0].sync_status,
            original_status
        );
    }
    assert_uncontended_record_access(state.clone(), &project, &active);

    let done = deletion.unwrap().run();
    state
        .lock()
        .unwrap()
        .apply_deferred("workspace.delete", &params, done)
        .unwrap();
    let (held, _) = SyncLock::acquire(&source_path, Duration::ZERO).unwrap();
    let (waiting, git_wait) = std::sync::mpsc::channel();
    std::thread::scope(|workers| {
        let syncing_state = state.clone();
        let worker = workers.spawn(move || {
            install_test_sync_lock_wait_witness(move || {
                let _ = waiting.send(());
            });
            AppState::sync_sources(&syncing_state, crate::app::SyncPass::Requested, 790_000);
        });
        git_wait
            .recv_timeout(Duration::from_secs(20))
            .expect("the service must reach the Git wait");
        {
            let app = state.lock().unwrap();
            assert!(
                app.path_filesystem_busy(&source_path),
                "the sync owns its source lease"
            );
            assert!(app.source_sync_requested.is_empty());
            assert_eq!(
                app.projects.get(&project).unwrap().sources[0].sync_status,
                original_status
            );
        }
        assert_uncontended_record_access(state.clone(), &project, &active);
        drop(held);
        worker.join().unwrap();
    });
    let app = state.lock().unwrap();
    assert!(app.workspaces.get(&removing).is_none());
    assert!(app.workspaces.get(&syncing).is_some());
    assert!(app.workspaces.get(&active).is_some());
    let status = app.projects.get(&project).unwrap().sources[0]
        .sync_status
        .as_ref()
        .unwrap();
    assert_eq!(status.last_attempt_ms, 790_000);
}

fn assert_uncontended_record_access(
    state: std::sync::Arc<crate::app::AppMutex>,
    project: &str,
    workspace: &str,
) {
    use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};

    let chain = OwnerChain {
        project: Some(project.into()),
        workspaces: vec![workspace.into()],
        record: Some(ScopeKey::Run("stand-in-record".into())),
        ..OwnerChain::default()
    };
    let (witness, signal) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        crate::timing::install_test_lock_witness(witness);
        let clock = crate::timing::FrameClock::new();
        let timer = clock.frame("test.sibling.activity");
        let scope = ScopeSet::builder()
            .exclusive(&chain, ScopeLevel::Record)
            .build();
        let grant = state.scopes().reserve(timer.family(), scope, None).unwrap();
        let app = timer.lock_reserved(&state, grant);
        assert!(app.workspaces.get(&chain.workspaces[0]).is_some());
    })
    .join()
    .unwrap();
    assert!(matches!(
        signal.try_recv(),
        Err(std::sync::mpsc::TryRecvError::Disconnected)
    ));
}
