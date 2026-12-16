//! Interleaving tests for scoped tracker operations.

use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};

#[test]
#[should_panic(expected = "missing exclusive owner scope for Agent")]
fn task_authority_checks_the_agent_key_even_when_the_marker_is_absent() {
    let home = tempfile::tempdir().unwrap();
    let (_repo, app, _) = super::tracker::tracked(home.path());
    let state = app.shared();
    let clock = state.lock().unwrap().frame_clock.clone();
    let wrong = OwnerChain {
        agent: Some("unrelated-agent".into()),
        ..OwnerChain::default()
    };
    let scope = ScopeSet::builder()
        .exclusive(&wrong, ScopeLevel::Agent)
        .build();
    let grant = state
        .scopes()
        .reserve("test.task_authority", scope, None)
        .unwrap();
    let timer = clock.frame("test.task_authority");
    let app = timer.lock_reserved(&state, grant);
    let _ = app.task_failure_operation("expected-agent");
}
