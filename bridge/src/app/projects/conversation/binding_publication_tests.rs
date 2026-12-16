use super::*;
use crate::app::scopes::{Reservation, ScopeKey, ScopeLevel, ScopeMode, ScopeSet};
use crate::app::AppMutex;
use crate::timing::{install_test_lock_witness, FrameClock};
use std::sync::{mpsc, Arc};
use std::time::Duration;

struct RebindFixture {
    _root: tempfile::TempDir,
    app: AppState,
    previous_project: String,
    next_project: String,
    owner: String,
}

impl RebindFixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let mut app =
            AppState::new_unrooted(root.path().join("worktrees"), "main", true, "unused.sock");
        let previous_project = add_project(&mut app, root.path().join("previous"));
        let next_project = add_project(&mut app, root.path().join("next"));
        let created = app
            .project_ensure_conversation(&json!({ "project_id": next_project }))
            .unwrap();
        let owner = created["run_id"].as_str().unwrap().to_owned();

        // The existing pinned owner is on the next project's scratch path.
        // Stage it unbound, as when recovery finds the recorded project away,
        // with retained metadata that resolves it to its previous project.
        let previous_key = app
            .projects
            .get(&previous_project)
            .unwrap()
            .project_key
            .clone();
        app.projects.unbind_live_entity(&owner);
        app.projects.retain_entity_path(owner.clone(), previous_key);
        app.initialize_snapshot_projection();
        app.initialize_read_context();
        let published = app
            .resolve_scope_owner(Some(&ScopeKey::Run(owner.clone())), None)
            .unwrap();
        assert_eq!(
            published.project.as_deref(),
            Some(previous_project.as_str())
        );

        Self {
            _root: root,
            app,
            previous_project,
            next_project,
            owner,
        }
    }
}

fn add_project(app: &mut AppState, path: PathBuf) -> String {
    std::fs::create_dir(&path).unwrap();
    app.add_project(path, "main".into())
}

fn first_grant_after_rebind(
    fixture: RebindFixture,
    rebind: impl FnOnce(&mut AppState, &str, &str),
) -> Reservation {
    let RebindFixture {
        _root,
        app,
        next_project,
        owner,
        ..
    } = fixture;
    let published = Arc::clone(&app.read_context);
    let state = Arc::new(AppMutex::new(app));
    let mut guard = state.lock().unwrap();
    let record = ScopeKey::Run(owner.clone());
    let worker_state = Arc::clone(&state);
    let (waiting, queued) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let clock = FrameClock::new();
        let timer = clock.frame("agent.activity");
        install_test_lock_witness(waiting);
        // Use the scope gate with a narrow record resolver while the agent
        // dispatcher still runs on exclusive Device.
        let guard = worker_state
            .reserve_dispatch(&timer, || {
                let owner = published
                    .load()
                    .as_ref()?
                    .resolve_scope_owner(Some(&record), None)
                    .ok()?;
                Some(
                    ScopeSet::builder()
                        .exclusive(&owner, ScopeLevel::Record)
                        .build(),
                )
            })
            .unwrap();
        Reservation::from(guard)
    });
    queued.recv_timeout(Duration::from_secs(5)).unwrap();
    rebind(&mut guard, &owner, &next_project);
    assert_eq!(
        guard.projects.project_id_of(&owner),
        Some(next_project.as_str())
    );
    drop(guard);
    worker.join().unwrap()
}

#[test]
fn restored_project_owner_dispatch_uses_the_new_binding_on_first_grant() {
    let fixture = RebindFixture::new();
    let new_project = ScopeKey::Project(fixture.next_project.clone());
    let old_project = ScopeKey::Project(fixture.previous_project.clone());
    let grant = first_grant_after_rebind(fixture, |app, owner, project| {
        let pinned = app.project_pin(owner).unwrap().to_owned();
        let restored = app
            .project_ensure_conversation(&json!({ "project_id": project }))
            .unwrap();
        assert_eq!(restored["run_id"], owner);
        assert_eq!(app.project_pin(owner), Some(pinned.as_str()));
    });
    assert!(!grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(grant.covers(&new_project, ScopeMode::Shared));
    assert!(!grant.covers(&old_project, ScopeMode::Shared));
}

#[test]
fn bare_project_rebind_leaves_the_first_dispatch_grant_stale() {
    let fixture = RebindFixture::new();
    let new_project = ScopeKey::Project(fixture.next_project.clone());
    let old_project = ScopeKey::Project(fixture.previous_project.clone());
    let grant = first_grant_after_rebind(fixture, |app, owner, project| {
        app.projects.bind_entity(owner.into(), project.into());
    });
    assert!(!grant.covers(&ScopeKey::Device, ScopeMode::Exclusive));
    assert!(grant.covers(&old_project, ScopeMode::Shared));
    assert!(!grant.covers(&new_project, ScopeMode::Shared));
}
