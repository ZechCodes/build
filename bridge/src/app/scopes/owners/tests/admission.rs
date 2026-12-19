use super::*;

fn owner_changes_during_mutex_wait(retire: bool) {
    use crate::app::scopes::{Reservation, ScopeLevel, ScopeMode, ScopeSet};
    use crate::timing::FrameClock;
    use std::sync::mpsc;
    use std::time::Duration;

    let (root, mut app) = fixture();
    adopt_workspace(&mut app, "old", root.path());
    insert_run(&mut app, "one", root.path());
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    let owners = Arc::clone(&app.read_context);
    let state = Arc::new(crate::app::AppMutex::new(app));
    let clock = FrameClock::new();
    let timer = clock.frame("other");
    // The only possible contention before publication is on the app mutex.
    let unrelated = ScopeSet::builder()
        .exclusive(&OwnerChain::project("other"), ScopeLevel::Project)
        .build();
    let mut holder = timer.lock_reserved(
        &state,
        state.scopes().try_reserve("holder", unrelated).unwrap(),
    );
    let (signal, blocked) = mpsc::channel();
    let worker = Arc::clone(&state);
    let caller = std::thread::spawn(move || {
        let clock = FrameClock::new();
        let timer = clock.frame("agent.activity");
        crate::timing::install_test_lock_witness(signal);
        let guard = worker
            .reserve_dispatch(&timer, || {
                let owner = owners
                    .load()
                    .as_ref()?
                    .resolve_scope_owner(Some(&run_key("one")), None)
                    .ok()?;
                Some(
                    ScopeSet::builder()
                        .exclusive(&owner, ScopeLevel::Record)
                        .build(),
                )
            })
            .unwrap();
        if !retire {
            let old = OwnerChain {
                workspaces: vec!["old".into()],
                ..OwnerChain::project("proj-1")
            };
            let exclusive = ScopeSet::builder()
                .exclusive(&old, ScopeLevel::Workspace)
                .build();
            let table = worker.scopes().clone();
            // Check while the caller still holds the returned app guard.
            assert!(
                std::thread::spawn(move || table.try_reserve("old", exclusive).is_some())
                    .join()
                    .unwrap()
            );
        }
        Reservation::from(guard)
    });
    blocked.recv_timeout(Duration::from_secs(5)).unwrap();
    if retire {
        holder.runs.remove("one").unwrap();
        holder.forget_read_owner(&run_key("one"));
    } else {
        holder.workspaces.forget("old");
        adopt_workspace(&mut holder, "new", root.path());
        holder.publish_read_metadata_only();
    }
    drop(holder);
    let mut admitted = caller.join().unwrap();
    assert_eq!(admitted.take_frame_wait(), None);
    assert_eq!(
        admitted.covers(&ScopeKey::Device, ScopeMode::Exclusive),
        retire
    );
    assert!(admitted.covers(&ScopeKey::Workspace("new".into()), ScopeMode::Shared));
    assert!(admitted.covers(&run_key("one"), ScopeMode::Exclusive));
    drop(admitted);
    assert!(state.try_lock().is_ok());
}

#[test]
fn revalidates_the_alias_under_the_mutex_before_dispatch() {
    owner_changes_during_mutex_wait(false);
}

#[test]
fn unresolved_owner_under_the_mutex_retries_with_device() {
    owner_changes_during_mutex_wait(true);
}

#[test]
fn cold_paths_do_not_authorize_a_narrow_record_grant() {
    use crate::app::scopes::{Reservation, ScopeLevel, ScopeMode, ScopeSet};
    let (root, mut app) = fixture();
    insert_run(&mut app, "run", root.path());
    app.initialize_read_context();
    let chain = app
        .resolve_scope_owner(Some(&run_key("run")), None)
        .unwrap();
    let state = crate::app::AppMutex::new(app);
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame("agent.activity");
    let guard = state
        .reserve_dispatch(&timer, || {
            Some(
                ScopeSet::builder()
                    .exclusive(&chain, ScopeLevel::Record)
                    .build(),
            )
        })
        .unwrap();
    assert!(Reservation::from(guard).covers(&ScopeKey::Device, ScopeMode::Exclusive));
}

#[test]
fn a_new_observation_before_metadata_publication_requires_device() {
    use crate::app::scopes::{Reservation, ScopeLevel, ScopeMode, ScopeSet};
    let (root, mut app) = fixture();
    insert_run(&mut app, "run", root.path());
    adopt_workspace(&mut app, "old", root.path());
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    let context = app.read_context.load_full().unwrap();
    let key = run_key("run");
    let old = context.resolve_scope_owner(Some(&key), None).unwrap();
    assert_eq!(old.workspaces, ["old"]);
    app.record_snapshot_root_observation(root.path(), &root.path().join("different"));
    let state = crate::app::AppMutex::new(app);
    let clock = crate::timing::FrameClock::new();
    let timer = clock.frame("agent.activity");
    let guard = state
        .reserve_dispatch(&timer, || {
            let chain = context.resolve_scope_owner(Some(&key), None).ok()?;
            Some(
                ScopeSet::builder()
                    .exclusive(&chain, ScopeLevel::Record)
                    .build(),
            )
        })
        .unwrap();
    assert!(Reservation::from(guard).covers(&ScopeKey::Device, ScopeMode::Exclusive));
}
