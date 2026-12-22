use crate::app::tests::dictated_agent_tab;
use crate::app::{AppState, TabKey};
use crate::harness::surfaces::{AgentSurfaces, SurfaceAgent};
use crate::harness::{AgentSession, AgentStatus, HarnessError, Turn};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)]
pub(super) struct LiveSession(Arc<Mutex<SessionState>>);

struct SessionState {
    label: String,
    turn: TurnState,
}

#[derive(PartialEq, Eq)]
enum TurnState {
    Open,
    CloseAfterSample,
    Closed,
}

impl LiveSession {
    pub(super) fn register(app: &mut AppState, owner: &str) -> Self {
        let session = Self(Arc::new(Mutex::new(SessionState {
            label: "Initial subagent label".into(),
            turn: TurnState::Open,
        })));
        let root = app.entity_agent_snapshot_root(owner).unwrap();
        let agent = app
            .entity_agents(owner)
            .unwrap()
            .primary()
            .unwrap()
            .id
            .clone();
        app.session_registry.test_insert_tab(
            TabKey::agent(&root, &agent),
            dictated_agent_tab(&root, owner, &agent, session.clone()),
        );
        session
    }

    pub(super) fn set_label(&self, label: &str) {
        self.0.lock().unwrap().label = label.into();
    }

    // The parent turn ends between two digest samples while background work
    // keeps the aggregate session status at Working.
    pub(super) fn close_turn_after_next_sample(&self) {
        self.0.lock().unwrap().turn = TurnState::CloseAfterSample;
    }
}

impl AgentSession for LiveSession {
    fn status(&self) -> AgentStatus {
        AgentStatus::Working
    }

    fn work_state(&self) -> (AgentStatus, bool) {
        let mut state = self.0.lock().unwrap();
        let turn_open = state.turn != TurnState::Closed;
        if state.turn == TurnState::CloseAfterSample {
            state.turn = TurnState::Closed;
        }
        (self.status(), turn_open)
    }

    fn surfaces(&self) -> Option<AgentSurfaces> {
        Some(AgentSurfaces {
            subagents: vec![SurfaceAgent {
                id: "child".into(),
                label: self.0.lock().unwrap().label.clone(),
                ..Default::default()
            }],
            ..Default::default()
        })
    }

    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        unreachable!("publication must not send a turn")
    }

    fn quiet_for(&self) -> Duration {
        Duration::ZERO
    }

    fn exited_within(&self, _: Duration) -> bool {
        false
    }

    fn end(&self) {}

    fn backdate_last_output(&self, _: Duration) {}
}
