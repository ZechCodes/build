use super::*;
use crate::app::scopes::{self, OwnerChain, ScopeKey, ScopeLevel, ScopeSet};
use crate::app::Tab;
use crate::harness::{AgentSession, HarnessError};
use crate::orchestrator::{ActiveRun, AgentTurn};
use crate::run::RunId;
use crate::timing::{install_test_lock_witness, FrameClock};
use std::sync::mpsc;
use std::time::Duration;

fn target() -> (tempfile::TempDir, Arc<AppMutex>, PendingAgentTurn) {
    let root = tempfile::tempdir().unwrap();
    let mut app = AppState::new(
        root.path().to_owned(),
        root.path().join("worktrees"),
        "main",
        true,
        "unused",
    );
    let mut run = ActiveRun::workspace_conversation(
        RunId::new("target"),
        "target".into(),
        root.path().into(),
        Default::default(),
    );
    let turn = PendingAgentTurn::for_run(
        "target",
        &mut run,
        AgentTurn {
            cold: "hello".into(),
            warm: "hello".into(),
            phase: "test",
        },
    );
    run.agents
        .primary_mut()
        .unwrap()
        .thread
        .post_user("hello", None, now_rfc3339());
    app.runs.insert("target".into(), run);
    app.projects.bind_entity("target".into(), "proj-1".into());
    app.initialize_snapshot_projection();
    app.initialize_read_context();
    (root, Arc::new(AppMutex::new(app)), turn)
}

#[test]
fn preflight_uses_observed_checkout() {
    let (_root, state, turn) = target();
    let clock = FrameClock::new();
    let (plan, probes) = crate::app::workspaces::count_path_canonicalizations(|| {
        preflight_delivery(&state, &turn, &clock.frame("agent.deliver"))
    });
    assert!(matches!(
        plan,
        DeliveryPreflight::Proceed { force_fresh: false }
    ));
    assert_eq!(probes, 0);
}

#[test]
fn preflight_plain_legacy_text_needs_no_attachment_root() {
    let (_root, state, turn) = target();
    let app = state.lock().unwrap();
    let (frozen, probes) = crate::app::workspaces::count_path_canonicalizations(|| {
        app.freeze_legacy_delivery(&turn.owner, &turn.agent_id)
    });
    assert_eq!(frozen.unwrap().unwrap().payload.messages[0].body, "hello");
    assert_eq!(probes, 0);
}

fn waits_during_save(
    state: &Arc<AppMutex>,
    owner: &str,
    work: impl FnOnce(&FrameTimer) + Send,
) -> bool {
    let record = OwnerChain {
        record: Some(ScopeKey::Run(owner.into())),
        ..OwnerChain::project("proj-1")
    };
    let keys = ScopeSet::builder()
        .exclusive(&record, ScopeLevel::Record)
        .build();
    let grant = state.scopes().reserve("save", keys, None).unwrap();
    let (signal, observed) = mpsc::channel();
    let result = std::thread::scope(|threads| {
        threads.spawn(|| {
            install_test_lock_witness(signal);
            work(&FrameClock::new().frame("agent.deliver"));
        });
        // A contended admission signals before parking. An independent
        // worker exits and drops the sender while the grant is still held.
        let result = observed.recv_timeout(Duration::from_secs(5));
        drop(grant);
        result
    });
    assert_ne!(result, Err(mpsc::RecvTimeoutError::Timeout));
    result.is_ok()
}

#[test]
fn preflight_waits_only_for_the_target_record() {
    let (_root, state, turn) = target();
    for owner in ["target", "sibling"] {
        let waited = waits_during_save(&state, owner, |timer| {
            assert!(matches!(
                preflight_delivery(&state, &turn, timer),
                DeliveryPreflight::Proceed { force_fresh: false }
            ));
        });
        assert_eq!(waited, owner == "target", "save on {owner}");
    }
}

struct Session;

impl AgentSession for Session {
    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        assert!(!scopes::is_entered());
        Ok(())
    }
    fn status(&self) -> AgentStatus {
        AgentStatus::Waiting
    }
    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }
    fn exited_within(&self, _: Duration) -> bool {
        false
    }
    fn backdate_last_output(&self, _: Duration) {}
    fn end(&self) {}
}

fn warm_session(app: &mut AppState, turn: &PendingAgentTurn) {
    let key = turn.tab_key();
    let instance = app
        .record_agent_session_start(
            &turn.owner,
            &turn.agent_id,
            &turn.root,
            &turn.model_choice,
            turn.phase,
        )
        .unwrap();
    let tab = Tab {
        tab_id: key.tab_id.clone(),
        root: key.root.clone(),
        role: TabRole::Agent {
            owner: turn.owner.clone(),
            agent_id: turn.agent_id.clone(),
            provider: turn.model_choice.provider,
        },
        project_source: None,
        created_at: now_rfc3339(),
        session: Arc::new(Session),
        session_instance: Some(instance),
        screen: None,
        live: true,
        end: Default::default(),
        call_sequences: Default::default(),
        last_delivered_at: None,
    };
    app.session_registry.test_insert_tab(key, tab);
}

#[test]
fn preflight_and_warm_delivery_settle_during_a_sibling_save() {
    let (_root, state, turn) = target();
    warm_session(&mut state.lock().unwrap(), &turn);
    assert!(!waits_during_save(&state, "sibling", |timer| {
        assert!(matches!(
            deliver(&state, &turn, timer).unwrap(),
            DeliveryOutcome::Delivered(Some((_, Spawned::Warm)))
        ));
    }));
    let app = state.lock().unwrap();
    let tab = app.session_registry.test_tab(&turn.tab_key()).unwrap();
    assert!(tab.last_delivered_at.is_some());
    let thread = app
        .agent_conversation(&turn.owner, Some(&turn.agent_id))
        .unwrap();
    assert!(thread.items.iter().any(|item| matches!(item,
        crate::thread::ThreadItem::Message(message)
            if message.body == "hello"
                && message.delivery_status == Some(crate::thread::MessageDeliveryStatus::Sent)
    )));
}

#[test]
fn preflight_compaction_settles_during_a_sibling_save() {
    let (_root, state, turn) = target();
    {
        let mut app = state.lock().unwrap();
        warm_session(&mut app, &turn);
        app.compactions
            .request(&turn.owner, &turn.agent_id, "keep notes", false);
    }
    assert!(!waits_during_save(&state, "sibling", |timer| {
        assert!(matches!(
            compact_before_turn(&state, &turn, Spawned::Warm, Some("hello"), timer),
            Some(DeliveryOutcome::Deferred)
        ));
    }));
    let mut app = state.lock().unwrap();
    let instance = app
        .session_registry
        .execution_instance(&turn.owner, &turn.agent_id)
        .cloned()
        .unwrap();
    assert!(app.compactions.take_sent(&instance).is_some());
}
