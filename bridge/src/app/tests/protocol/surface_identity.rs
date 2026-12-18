use super::*;

fn agent_digest(state: &AppState, run_id: &str) -> Value {
    state.agent_digests(run_id, DigestScope::Detail)[0].clone()
}

#[test]
fn surface_cache_identity_tracks_the_process_even_without_a_surface_snapshot() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-surface-identity");
    let agent_id = primary_agent_id(&state, &run_id);
    let root = state.entity_agent_root(&run_id).expect("the run checkout");
    let key = TabKey::agent(&root, &agent_id);

    let mut first = dictated_agent_tab(
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Working),
    );
    first.session_instance.as_mut().unwrap().id = "process-generation-one".into();
    state.session_registry.test_insert_tab(key.clone(), first);

    let first_digest = agent_digest(&state, &run_id);
    assert_eq!(
        first_digest["surface_session_generation"],
        "process-generation-one"
    );
    assert!(first_digest.get("surfaces").is_none(), "{first_digest:?}");

    let mut replacement = dictated_agent_tab(
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Working),
    );
    replacement.session_instance.as_mut().unwrap().id = "process-generation-two".into();
    state
        .session_registry
        .test_insert_tab(key.clone(), replacement);

    let replacement_digest = agent_digest(&state, &run_id);
    assert_eq!(
        replacement_digest["surface_session_generation"],
        "process-generation-two"
    );
    assert!(
        replacement_digest.get("surfaces").is_none(),
        "{replacement_digest:?}"
    );

    state.session_registry.test_remove_tab(&key);
    assert_eq!(
        agent_digest(&state, &run_id)["surface_session_generation"],
        Value::Null,
        "absence tells the client to discard the prior process snapshot"
    );
}

#[test]
fn list_and_detail_digests_carry_the_same_surface_process_identity() {
    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-surface-wire");
    let agent_id = primary_agent_id(&state, &run_id);
    let root = state.entity_agent_root(&run_id).expect("the run checkout");
    let key = TabKey::agent(&root, &agent_id);
    let mut tab = dictated_agent_tab(
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Working),
    );
    tab.session_instance.as_mut().unwrap().id = "process-generation-wire".into();
    state.session_registry.test_insert_tab(key, tab);

    for scope in [DigestScope::List, DigestScope::Detail] {
        let digest = state.agent_digests(&run_id, scope)[0].clone();
        assert_eq!(
            digest["surface_session_generation"], "process-generation-wire",
            "{scope:?}: {digest:?}"
        );
    }
}

#[test]
fn compact_surface_activity_survives_roster_reads_without_surface_bodies() {
    use crate::harness::surfaces::{AgentSurfaces, SurfaceAgent, SurfaceShell};

    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-surface-activity");
    let agent_id = primary_agent_id(&state, &run_id);
    let root = state.entity_agent_root(&run_id).expect("the run checkout");
    let key = TabKey::agent(&root, &agent_id);
    let surfaces = AgentSurfaces {
        subagents: vec![SurfaceAgent {
            state: Some("running".into()),
            started_at: Some(2000),
            ..Default::default()
        }],
        shells: vec![
            SurfaceShell {
                state: Some("running".into()),
                started_at: Some(1000),
                tail: vec!["detail only".into()],
                ..Default::default()
            },
            SurfaceShell {
                state: Some("done".into()),
                started_at: Some(500),
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let tab = dictated_agent_tab(
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Waiting).showing_surfaces(surfaces),
    );
    state.session_registry.test_insert_tab(key.clone(), tab);

    let read_roster = |state: &AppState| {
        let list = state.agent_list(&json!({"entity_id": run_id})).unwrap();
        let typed: crate::api::v1::thread::AgentList = serde_json::from_value(list).unwrap();
        serde_json::to_value(typed).unwrap()["agents"][0].clone()
    };
    let listed = read_roster(&state);
    assert_eq!(listed["working"], false);
    assert!(listed.get("surfaces").is_none());
    assert_eq!(
        listed["surface_activity"],
        json!({"agents_running": 1, "background_running": true, "since": 1000})
    );
    assert_eq!(
        listed["surface_activity"],
        agent_digest(&state, &run_id)["surface_activity"]
    );
    state.session_registry.test_tab_mut(&key).unwrap().live = false;
    assert_eq!(
        read_roster(&state)["surface_activity"],
        json!({"agents_running": 0, "background_running": false, "since": null})
    );
}

#[test]
fn retained_agent_digest_only_shows_finished_execution_history() {
    use crate::app::runtime::sessions::{CapturedAgentSurfaces, MintedCallRow};
    use crate::harness::surfaces::{AgentSurfaces, SurfaceAgent, SurfaceShell, SurfaceWorkflow};

    let (dir, repo) = init_repo();
    let mut state = qa_state(&repo, dir.path());
    let run_id = adopted_run(&mut state, &repo, dir.path(), "feature-retained-surfaces");
    let agent_id = primary_agent_id(&state, &run_id);
    let root = state.entity_agent_root(&run_id).expect("the run checkout");
    let key = TabKey::agent(&root, &agent_id);
    let surfaces = AgentSurfaces {
        shells: vec![
            SurfaceShell {
                id: "active-shell".into(),
                state: Some("running".into()),
                ..Default::default()
            },
            SurfaceShell {
                id: "done-shell".into(),
                state: Some("done".into()),
                ..Default::default()
            },
        ],
        subagents: vec![
            SurfaceAgent {
                id: "active-subagent".into(),
                state: Some("running".into()),
                spawning_call_id: Some("active-call".into()),
                ..Default::default()
            },
            SurfaceAgent {
                id: "finished-subagent".into(),
                state: Some("done".into()),
                spawning_call_id: Some("finished-call".into()),
                ..Default::default()
            },
        ],
        workflows: vec![SurfaceWorkflow {
            id: "active-workflow".into(),
            state: Some("running".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut tab = dictated_agent_tab(
        &root,
        &run_id,
        &agent_id,
        DictatedSession::reporting(AgentStatus::Working).showing_surfaces(surfaces),
    );
    for (id, sequence) in [("active-call", 10), ("finished-call", 20)] {
        tab.call_sequences.insert(
            id.into(),
            MintedCallRow {
                sequence,
                answered: true,
            },
        );
    }
    state.session_registry.test_insert_tab(key.clone(), tab);

    let live = agent_digest(&state, &run_id);
    assert_eq!(live["surfaces"]["shells"][0]["id"], "active-shell");
    assert_eq!(live["surfaces"]["subagents"][0]["call_sequence"], 10);
    state.session_registry.test_tab_mut(&key).unwrap().live = false;
    let captured = state
        .session_registry
        .agent_digest_facts(&key, true)
        .unwrap();
    let CapturedAgentSurfaces::Detail { sequences, .. } = captured.surfaces else {
        panic!("retained execution has a detail snapshot");
    };
    assert_eq!(sequences.len(), 1);
    assert_eq!(sequences.get("finished-call"), Some(&20));
    let held = agent_digest(&state, &run_id);
    assert_eq!(held["working"], false);
    assert_eq!(held["surfaces"]["shells"].as_array().unwrap().len(), 1);
    assert_eq!(held["surfaces"]["shells"][0]["id"], "done-shell");
    assert!(held["surfaces"].get("workflows").is_none());
    assert_eq!(held["surfaces"]["subagents"].as_array().unwrap().len(), 1);
    assert_eq!(held["surfaces"]["subagents"][0]["id"], "finished-subagent");
    assert_eq!(held["surfaces"]["subagents"][0]["call_sequence"], 20);
    assert_eq!(
        held["surface_session_generation"],
        live["surface_session_generation"]
    );
}
