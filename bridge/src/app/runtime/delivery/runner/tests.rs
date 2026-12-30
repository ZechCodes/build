use super::*;
use crate::agent::AgentRoster;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::harness::usage_limit::UsageLimited;
use crate::models::AgentProvider;
use crate::orchestrator::{ActiveRun, AgentTurn};
use crate::run::RunId;
use crate::timing::{install_test_lock_witness, FrameClock};
use std::sync::mpsc;
use std::time::Duration;

/// A witness reports the first contended admission or app lock. An uncontended
/// worker exits and drops its sender while the sibling still owns its record.
fn while_sibling_saves(state: Arc<AppMutex>, drain: fn(&Arc<AppMutex>, &FrameTimer)) {
    let sibling = OwnerChain {
        record: Some(ScopeKey::Run("sibling".into())),
        ..OwnerChain::project("proj-1")
    };
    let keys = ScopeSet::builder()
        .exclusive(&sibling, ScopeLevel::Record)
        .build();
    let grant = state.scopes().reserve("save", keys, None).unwrap();
    let (signal, observed) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        install_test_lock_witness(signal);
        let clock = FrameClock::new();
        drain(&state, &clock.frame(AGENT_DELIVERY_METHOD));
    });
    let outcome = observed.recv_timeout(Duration::from_secs(5));
    drop(grant);
    worker.join().unwrap();
    assert_eq!(outcome, Err(mpsc::RecvTimeoutError::Disconnected));
}

#[test]
fn empty_drains_do_not_queue_behind_a_sibling_save() {
    let root = tempfile::tempdir().unwrap();
    let app = AppState::new_unrooted(root.path(), "main", true, "unused");
    while_sibling_saves(Arc::new(AppMutex::new(app)), |state, timer| {
        DeliveryRunner::drain(state, timer);
        DeliveryRunner::drain_admitted(state, timer, None);
    });
}

#[test]
fn a_future_reset_with_a_wake_does_not_block_unrelated_drains() {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new_unrooted(root.path(), "main", true, "unused");
    let now = time::OffsetDateTime::now_utc();
    let reset = now + time::Duration::hours(1);
    let limit = UsageLimited {
        said: "try again later".into(),
        resets_at: Some(reset),
    };
    app.usage_limits
        .observe(AgentProvider::ClaudeAdk, "other", "other", &limit, now);
    assert_eq!(app.usage_limit_wake_due(), Some(reset));
    while_sibling_saves(Arc::new(AppMutex::new(app)), DeliveryRunner::drain);
}

fn queued_target() -> (tempfile::TempDir, Arc<AppMutex>) {
    with_queued_turn(|app, checkout, prompt| {
        let mut run = ActiveRun::workspace_conversation(
            RunId::new("target"),
            "target".into(),
            checkout.into(),
            Default::default(),
        );
        run.agents = AgentRoster::with_first("target", Default::default(), "");
        let turn = PendingAgentTurn::for_run("target", &mut run, prompt);
        app.runs.insert("target".into(), run);
        turn
    })
}

fn with_queued_turn(
    build: impl FnOnce(&mut AppState, &std::path::Path, AgentTurn) -> PendingAgentTurn,
) -> (tempfile::TempDir, Arc<AppMutex>) {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new(
        root.path().to_owned(),
        root.path().join("worktrees"),
        "main",
        true,
        "unused",
    );
    let mut turn = build(
        &mut app,
        root.path(),
        AgentTurn {
            cold: "hello".into(),
            warm: "hello".into(),
            phase: "test",
        },
    );
    // A stale operation exercises ticket creation, claim, settlement and the
    // follow-up drain synchronously without ever reaching a provider.
    turn.operation_id = Some("no-longer-queued".into());
    app.projects.bind_entity("target".into(), "proj-1".into());
    app.delivery_queue.enqueue(turn);
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    (root, Arc::new(AppMutex::new(app)))
}

#[test]
fn unlinked_plan_drains_during_a_sibling_save() {
    let (_root, state) = with_queued_turn(|app, checkout, prompt| {
        let mut plan = app.projects.get("proj-1").unwrap().orch.create_plan(
            crate::plan::PlanId::new("target"),
            "goal",
            "main",
            Default::default(),
        );
        plan.workspace = Some(crate::orchestrator::PlanWorkspace {
            checkout: checkout.into(),
            docs_dir: checkout.join("docs"),
        });
        let turn = PendingAgentTurn::for_plan("target", &plan, prompt).unwrap();
        app.plans.insert("target".into(), plan);
        turn
    });
    while_sibling_saves(Arc::clone(&state), DeliveryRunner::drain);
    assert!(state.lock().unwrap().delivery_queue.is_idle());
}

#[test]
fn delivery_claim_and_ticket_settlement_do_not_wait_for_a_sibling_save() {
    let (_root, state) = queued_target();
    while_sibling_saves(Arc::clone(&state), |state, timer| {
        DeliveryRunner::drain_admitted(state, timer, None);
    });
    assert!(state.lock().unwrap().delivery_queue.is_idle());
}

#[test]
fn background_delivery_keeps_the_recipient_scope_during_a_sibling_save() {
    let (_root, state) = queued_target();
    while_sibling_saves(Arc::clone(&state), |state, timer| {
        let mut pending = BackgroundDrain::default();
        pending.request();
        pending.run(state, timer.clock(), "test.discover", "test.claim");
        assert!(!pending.pending, "a sibling save cannot block this handoff");
    });
    assert!(state.lock().unwrap().delivery_queue.is_idle());
}

#[test]
fn a_retry_owed_after_queue_discovery_is_released_by_the_same_drain() {
    use crate::agent::derived_agent_id;

    let (_root, state) = queued_target();
    let agent = derived_agent_id("target");
    let owner = state
        .lock()
        .unwrap()
        .resolve_scope_owner(Some(&ScopeKey::Run("target".into())), Some(&agent))
        .unwrap();
    let keys = ScopeSet::builder()
        .exclusive(&owner, ScopeLevel::Record)
        .exclusive(&owner, ScopeLevel::Conversation)
        .exclusive(&owner, ScopeLevel::Agent)
        .build();
    let grant = state.scopes().reserve("status", keys, None).unwrap();
    let worker = Arc::clone(&state);
    let drain = std::thread::spawn(move || {
        let clock = FrameClock::new();
        let timer = clock.frame(AGENT_DELIVERY_METHOD);
        let mut app = drain::claim(&worker, &timer, drain::discover(&worker, &timer)).unwrap();
        // The stale operation below triggers a follow-up drain. Check the
        // first take before that second chance can hide missed usage debt.
        assert!(device(&app), "new debt must widen the first claim");
        let turns = app.take_pending_turns();
        assert!(!app
            .usage_limits
            .has_pending_retry("target", &derived_agent_id("target")));
        drop(app);
        DeliveryRunner::run(&worker, turns);
    });
    state.scopes().wait_for_queue_len(1);
    {
        let clock = FrameClock::new();
        let timer = clock.frame("agent.poll_status");
        let mut app = timer.lock_reserved(&state, grant);
        let limits = &mut app.usage_limits;
        let provider = AgentProvider::ClaudeAdk;
        let limit = UsageLimited {
            said: "try again".into(),
            resets_at: None,
        };
        limits.observe(
            provider,
            "target",
            &agent,
            &limit,
            time::OffsetDateTime::now_utc(),
        );
        // A success removed the provider report. The retry could not run
        // then, so no visible usage-limit record or timer advertises it.
        limits.response_succeeded(provider, "other", "other", |_| false);
        assert!(limits.has_pending_retry("target", &agent));
    }
    drain.join().unwrap();
    let app = state.lock().unwrap();
    assert!(!app.usage_limits.has_pending_retry("target", &agent));
    assert!(app.delivery_queue.is_idle());
    let conversation = app.agent_conversation("target", Some(&agent)).unwrap();
    let retries = conversation.items.iter().filter(|item| {
        matches!(item, crate::thread::ThreadItem::Message(message)
            if message.from_build && message.body.contains("try again"))
    });
    assert_eq!(
        retries.count(),
        1,
        "the follow-up drain must not retry twice"
    );
}
