use super::*;
use crate::agent::derived_agent_id;
use crate::app::scopes::{observe_queued_scope, Reservation, ScopeKey, ScopeMode, ScopeSet};
use crate::store::Store;

fn seed_unread(fixture: &Fixture, owner: &str) -> Value {
    let agent = derived_agent_id(owner);
    let mut app = fixture.state.lock().unwrap();
    let mut run = app.take_run(owner).unwrap();
    let thread = &mut run.agents.by_id_mut(&agent).unwrap().thread;
    thread.post_agent("Please review this", None, now_rfc3339());
    let params = json!({
        "entity_id": owner, "agent_id": agent, "thread_id": thread.id,
        "read_through_sequence": thread.last_sequence(),
    });
    app.finish_run_mutation(owner.into(), run).unwrap();
    params
}

fn agent_row(fixture: &Fixture, owner: &str) -> Value {
    fixture
        .state
        .read_view()
        .load()
        .get("agent.list", owner)
        .unwrap()["agents"][0]
        .clone()
}

fn call_seen(handler: &FrameHandler, params: Value) -> Value {
    handler.call(SessionSender::detached("seen"), req("entity.seen", params))
}

fn seen(fixture: &Fixture, params: Value) -> impl FnOnce() + Send + 'static {
    let handler = AppState::handler(Arc::clone(&fixture.state));
    move || {
        let reply = call_seen(&handler, params);
        assert_eq!(reply["ok"], true, "{reply}");
    }
}

fn bind_alias(app: &mut AppState) {
    app.edit_agent_record(
        "bind seen fixture alias",
        B,
        &derived_agent_id(B),
        |agent| {
            agent.bind_conversation(derived_agent_id(A));
        },
    );
}

#[test]
fn named_seen_advances_durable_cursor_with_one_ownership_validation() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let through = params["read_through_sequence"].as_u64().unwrap();
    let (_, counts) =
        crate::app::workspaces::ownership_work_counts::measure(seen(&fixture, params));
    assert_eq!(counts.validations, 1);
    assert_eq!(counts.input_builds, 0);
    assert_eq!(agent_row(&fixture, A)["read_through_sequence"], through);
    assert_eq!(reopened_cursor(fixture, A), through);
}

#[test]
fn named_seen_publishes_while_an_unrelated_record_saves() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let through = params["read_through_sequence"].clone();
    assert_eq!(agent_row(&fixture, A)["unread_count"], 1);
    let blocked = during_save(
        fixture.activity(1, "unrelated narration"),
        seen(&fixture, params),
        || {
            let row = agent_row(&fixture, A);
            assert_eq!(row["unread_count"], 0, "{row}");
            assert_eq!(row["read_through_sequence"], through, "{row}");
        },
    );
    assert!(!blocked, "named seen waited for an unrelated roster save");
}

#[test]
fn named_seen_waits_for_saves_on_the_same_conversation_including_aliases() {
    for owner in [A, B] {
        let fixture = Fixture::new();
        let mut params = seed_unread(&fixture, A);
        if owner == B {
            bind_alias(&mut fixture.state.lock().unwrap());
            params["entity_id"] = json!(B);
            params["agent_id"] = json!(derived_agent_id(B));
            params["conversation_id"] = json!(derived_agent_id(A));
        }
        let set = |verb| {
            let timer = FrameClock::new().frame(verb);
            let app = fixture
                .state
                .dispatch_lock(&timer, verb, &params, None)
                .unwrap();
            app.reservation().set().clone()
        };
        let seen_scope = set("entity.seen");
        assert_ne!(seen_scope, ScopeSet::legacy_exclusive());
        assert_eq!(seen_scope, set("thread.post"));
        assert_eq!(agent_row(&fixture, owner)["unread_count"], 1);
        assert!(during_save(
            fixture.activity(0, "same conversation"),
            seen(&fixture, params),
            || {},
        ));
        assert_eq!(agent_row(&fixture, owner)["unread_count"], 0);
        if owner == B {
            assert_eq!(agent_row(&fixture, A)["unread_count"], 1);
        }
    }
}

#[test]
fn named_seen_refuses_a_target_rebound_while_queued() {
    let fixture = Fixture::new();
    seed_unread(&fixture, A);
    let mut params = seed_unread(&fixture, B);
    // An unversioned report against the old binding must not retarget itself.
    params.as_object_mut().unwrap().remove("thread_id");
    let handler = AppState::handler(Arc::clone(&fixture.state));
    let mut app = fixture.state.lock().unwrap();
    let (queued, waiting) = mpsc::channel();
    let caller = std::thread::spawn(move || {
        observe_queued_scope(queued);
        call_seen(&handler, params)
    });
    let set = waiting.recv_timeout(WATCHDOG).unwrap();
    assert_ne!(*set, ScopeSet::legacy_exclusive());
    bind_alias(&mut app);
    drop(app);

    let reply = caller.join().unwrap();
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["retryable"], true, "{reply}");
    assert_eq!(agent_row(&fixture, B)["unread_count"], 1);
    assert_eq!(agent_row(&fixture, B)["read_through_sequence"], 0);
    assert_eq!(
        fixture.state.store().unwrap().load_attention()[B].cursor_for(&derived_agent_id(B)),
        0
    );
}

#[test]
fn named_seen_waits_behind_an_older_device_reservation() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let see = seen(&fixture, params);
    let timer = FrameClock::new().frame("thread.post");
    let held = fixture
        .state
        .dispatch_lock(&timer, "thread.post", &json!({"entity_id": B}), None)
        .unwrap();
    assert!(!held
        .reservation()
        .covers(&ScopeKey::Device, ScopeMode::Exclusive));
    let reservation = Reservation::from(held);

    let (device_queued, device_waiting) = mpsc::channel();
    let (device_entered, entered) = mpsc::channel();
    let (release, released) = mpsc::channel();
    let state = Arc::clone(&fixture.state);
    let device = std::thread::spawn(move || {
        observe_queued_scope(device_queued);
        let _app = state.lock().unwrap();
        device_entered.send(()).unwrap();
        released.recv_timeout(WATCHDOG).unwrap();
    });
    let set = device_waiting.recv_timeout(WATCHDOG).unwrap();
    assert_eq!(*set, ScopeSet::legacy_exclusive());

    let (seen_queued, seen_waiting) = mpsc::channel();
    let caller = std::thread::spawn(move || {
        observe_queued_scope(seen_queued);
        see();
    });
    let set = seen_waiting.recv_timeout(WATCHDOG).unwrap();
    assert_ne!(*set, ScopeSet::legacy_exclusive());
    drop(reservation);
    entered.recv_timeout(WATCHDOG).unwrap();
    assert_eq!(agent_row(&fixture, A)["unread_count"], 1);
    release.send(()).unwrap();
    device.join().unwrap();
    caller.join().unwrap();
    assert_eq!(agent_row(&fixture, A)["unread_count"], 0);
}

fn reopened_cursor(fixture: Fixture, owner: &str) -> u64 {
    let Fixture { _dir, state, .. } = fixture;
    drop(state);
    Store::new(_dir.path().join("store"))
        .unwrap()
        .load_attention()[owner]
        .cursor_for(&derived_agent_id(owner))
}

#[test]
fn named_seen_survives_an_older_status_writers_owner_attention_save() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, B);
    let sequence = params["read_through_sequence"].as_u64().unwrap();
    let store = fixture.state.store().unwrap();
    let unpruned = store.terminal_attention_fence("unpruned");
    let blocked = during_save(fixture.status(), seen(&fixture, params), || {
        assert!(unpruned.current());
        assert_eq!(
            store.load_attention()[B].cursor_for(&derived_agent_id(B)),
            sequence
        );
    });
    assert!(!blocked);
    assert!(unpruned.current());
    assert!(store.load_attention()[A].working_observed_at.is_some());
    drop(store);
    assert_eq!(reopened_cursor(fixture, B), sequence);
}

#[test]
fn named_seen_holds_the_app_mutex_between_commit_and_publication() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let sequence = params["read_through_sequence"].as_u64().unwrap();
    let state = Arc::clone(&fixture.state);
    let blocked = during_save(
        seen(&fixture, params),
        move || {
            let stored = state.store().unwrap().load_attention();
            assert_eq!(stored[A].cursor_for(&derived_agent_id(A)), sequence);
            let snapshot = state.read_view().load();
            let published = snapshot.get("agent.list", A).unwrap();
            assert_eq!(published["agents"][0]["unread_count"], 1);
            // A disjoint writer can take B's reservation while seen owns A's.
            let timer = FrameClock::new().frame("thread.post");
            let mut app = state
                .dispatch_lock(&timer, "thread.post", &json!({"entity_id": B}), None)
                .unwrap();
            assert!(!app
                .reservation()
                .covers(&ScopeKey::Device, ScopeMode::Exclusive));
            app.persist_attention_for_owner(B);
        },
        || {},
    );
    assert!(
        blocked,
        "full save slipped between the seen commit and install"
    );
    assert_eq!(agent_row(&fixture, A)["unread_count"], 0);
    assert_eq!(reopened_cursor(fixture, A), sequence);
}

#[test]
fn named_seen_retries_a_failed_save_without_advancing_the_cursor() {
    check_failed_seen_save(false);
}

#[test]
fn whole_entry_seen_retries_a_failed_save_without_advancing_the_cursor() {
    check_failed_seen_save(true);
}

#[test]
fn whole_entry_seen_leaves_an_unrelated_live_attention_row_untouched() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let through = params["read_through_sequence"].as_u64().unwrap();
    seen(&fixture, seed_unread(&fixture, B))();
    let store = fixture.state.store().unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER forbid_other_attention_delete BEFORE DELETE ON attention
         WHEN OLD.entity_id = 'run-save-b' BEGIN SELECT RAISE(ABORT, 'unrelated delete'); END;
         CREATE TRIGGER forbid_other_attention_insert BEFORE INSERT ON attention
         WHEN NEW.entity_id = 'run-save-b' BEGIN SELECT RAISE(ABORT, 'unrelated write'); END;",
        )
        .unwrap();
    let peer = store.load_attention()[B].clone();
    seen(&fixture, json!({"entity_id": A}))();
    assert_eq!(store.load_attention()[B], peer);
    drop(store);
    assert_eq!(reopened_cursor(fixture, A), through);
}

fn check_failed_seen_save(whole_entry: bool) {
    let fixture = Fixture::new();
    let named = seed_unread(&fixture, A);
    let sequence = named["read_through_sequence"].as_u64().unwrap();
    let params = if whole_entry {
        json!({"entity_id": A})
    } else {
        named
    };
    let handler = AppState::handler(Arc::clone(&fixture.state));
    let store = fixture.state.store().unwrap();
    store
        .writer_for_test()
        .execute_batch(
            "CREATE TRIGGER reject_seen BEFORE INSERT ON attention
         WHEN NEW.entity_id = 'run-save-a' BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END;",
        )
        .unwrap();
    let before = store.load_attention()[A].clone();
    let reply = call_seen(&handler, params.clone());
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error_code"], "busy", "{reply}");
    assert_eq!(reply["retryable"], true, "{reply}");
    let row = agent_row(&fixture, A);
    assert_eq!(row["unread_count"], 1, "{row}");
    assert_eq!(row["read_through_sequence"], 0, "{row}");
    let mut app = fixture.state.lock().unwrap();
    assert_eq!(app.board.attention().attention(A), Some(&before));
    assert_eq!(store.load_attention()[A], before);
    store
        .writer_for_test()
        .execute_batch("DROP TRIGGER reject_seen")
        .unwrap();
    app.persist_attention_for_owner(B);
    drop(app);
    assert_eq!(store.load_attention()[A], before);
    let reply = call_seen(&handler, params);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(agent_row(&fixture, A)["unread_count"], 0);
    drop(handler);
    drop(store);
    assert_eq!(reopened_cursor(fixture, A), sequence);
}

#[test]
fn dirty_registry_seen_saves_the_unchanged_target() {
    check_dirty_registry_seen(false);
}

#[test]
fn dirty_registry_seen_refuses_a_target_rebound_before_the_device_grant() {
    check_dirty_registry_seen(true);
}

fn check_dirty_registry_seen(rebind: bool) {
    let fixture = Fixture::new();
    seed_unread(&fixture, A);
    let mut params = seed_unread(&fixture, B);
    params.as_object_mut().unwrap().remove("thread_id");
    let sequence = params["read_through_sequence"].as_u64().unwrap();
    let handler = AppState::handler(Arc::clone(&fixture.state));
    let timer = FrameClock::new().frame("thread.post");
    let held = fixture
        .state
        .dispatch_lock(&timer, "thread.post", &json!({"entity_id": A}), None)
        .unwrap();
    held.mark_device_lifecycle_dirty().unwrap();

    // The read takes B's grant but waits for A's app guard. An older Device
    // waiter gets to change the target after the read gives back B's grant.
    let (lock_wait, waiting_for_app) = mpsc::channel();
    let (seen_queued, waiting_for_device) = mpsc::channel();
    let caller = std::thread::spawn(move || {
        install_test_lock_witness(lock_wait);
        observe_queued_scope(seen_queued);
        call_seen(&handler, params)
    });
    waiting_for_app.recv_timeout(WATCHDOG).unwrap();
    assert!(fixture.state.scopes().is_held(&ScopeKey::Run(B.into())));

    let (queued, waiting) = mpsc::channel();
    let state = Arc::clone(&fixture.state);
    let older = std::thread::spawn(move || {
        observe_queued_scope(queued);
        let mut app = state.lock().unwrap();
        if rebind {
            bind_alias(&mut app);
        }
    });
    assert_eq!(
        *waiting.recv_timeout(WATCHDOG).unwrap(),
        ScopeSet::legacy_exclusive()
    );
    let reservation = Reservation::from(held);
    assert_eq!(
        *waiting_for_device.recv_timeout(WATCHDOG).unwrap(),
        ScopeSet::legacy_exclusive()
    );
    drop(reservation);
    older.join().unwrap();

    let reply = caller.join().unwrap();
    let expected = if rebind { 0 } else { sequence };
    assert_eq!(reply["ok"], !rebind, "{reply}");
    if rebind {
        assert_eq!(reply["error"], "read target changed during admission");
    }
    assert_eq!(agent_row(&fixture, B)["unread_count"], u8::from(rebind));
    assert_eq!(agent_row(&fixture, B)["read_through_sequence"], expected);
    assert_eq!(reopened_cursor(fixture, B), expected);
}

#[test]
fn named_seen_preserves_terminal_interaction_and_leaves_pruning_to_device_seen() {
    let fixture = Fixture::new();
    let params = seed_unread(&fixture, A);
    let store = fixture.state.store().unwrap();
    let last = "2099-01-01T01:00:00Z";
    let resume = "2099-01-01T00:00:00Z";
    store
        .save_terminal_interaction(A, last, Some(resume), true, None)
        .unwrap();
    let orphan = "closed-external-checkout";
    store
        .save_terminal_interaction(
            orphan,
            last,
            Some(resume),
            false,
            Some(&store.terminal_attention_fence(orphan)),
        )
        .unwrap();

    seen(&fixture, params)();
    let durable = store.load_attention();
    assert_eq!(durable[A].last_interaction_at.as_deref(), Some(last));
    assert_eq!(durable[A].resume_at.as_deref(), Some(resume));
    assert!(durable.contains_key(orphan));

    seen(&fixture, json!({"entity_id": B}))();
    let durable = store.load_attention();
    assert_eq!(durable[A].last_interaction_at.as_deref(), Some(last));
    assert_eq!(durable[A].resume_at.as_deref(), Some(resume));
    assert!(!durable.contains_key(orphan));
}
