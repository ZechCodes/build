use super::*;
use crate::harness::surfaces::SurfaceAgent;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Clone, Default)]
struct ChangingSession {
    surfaces: Arc<AtomicUsize>,
    work: Arc<AtomicUsize>,
}

impl AgentSession for ChangingSession {
    fn surfaces(&self) -> Option<AgentSurfaces> {
        let revision = self.surfaces.fetch_add(1, Ordering::Relaxed);
        Some(AgentSurfaces {
            subagents: vec![SurfaceAgent {
                id: format!("child-{revision}"),
                ..Default::default()
            }],
            ..Default::default()
        })
    }

    fn work_state(&self) -> (AgentStatus, bool) {
        // Allow one List and one Detail read before the turn closes.
        (self.status(), self.work.fetch_add(1, Ordering::Relaxed) < 2)
    }

    fn status(&self) -> AgentStatus {
        AgentStatus::Working
    }

    fn send_turn(&self, _: &Turn) -> Result<(), HarnessError> {
        unreachable!()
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

#[tokio::test]
async fn maintenance_shares_live_digests_only_within_one_candidate() {
    let (_tmp, app) = fixture_with_count(1);
    let owner = "run-00";
    let id = agent(&app, owner);
    let root = app.entity_agent_root(owner).unwrap();
    let state = app.shared();
    let session = ChangingSession::default();
    state.lock().unwrap().session_registry.test_insert_tab(
        TabKey::agent(&root, &id),
        dictated_agent_tab(&root, owner, &id, session.clone()),
    );
    for tick in 0..2 {
        let inputs = state.lock().unwrap().capture_maintenance_inputs();
        let results = inputs.load();
        let captured = {
            let mut app = state.lock().unwrap();
            app.mark_snapshot_owner_pending(owner);
            app.install_maintenance_results(results).unwrap()
        };
        let delta = captured.assemble();
        let app = state.lock().unwrap();
        let before = app.read_view.load();
        app.publish_prepared_snapshot_projection(delta);
        let view = app.read_view.load();
        assert!(view.facts_version > before.facts_version);

        assert_shared(&view, owner);
        let branch = board_node(&view, owner).unwrap().materialize();
        let detail = &branch["agents"][0];
        let workspace = view
            .get_owned("workspace.get", &format!("workspace-00/{id}"))
            .unwrap();
        let board = view.get_owned("board.list", "").unwrap();
        let list = &board["runs"][0]["agents"][0];
        let agents = view.get_owned("agent.list", owner).unwrap();
        assert_eq!(detail["id"], id);
        assert_eq!(list["id"], id);
        assert_eq!(
            detail["surfaces"]["subagents"][0]["id"],
            format!("child-{tick}")
        );
        assert_eq!(list["turn_open"], tick == 0);
        assert!(list.get("surfaces").is_none());
        assert_eq!(
            (&workspace["run"]["agents"][0], &agents["agents"][0]),
            (detail, list)
        );
        assert_eq!(&workspace["agents"][0], detail);
        assert_eq!(session.surfaces.load(Ordering::Relaxed), tick + 1);
        assert_eq!(session.work.load(Ordering::Relaxed), 2 * (tick + 1));
    }
}
