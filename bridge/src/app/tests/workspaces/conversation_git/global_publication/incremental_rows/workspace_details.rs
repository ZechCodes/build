use super::*;
use crate::app::snapshot_projection::work_counts::{detail_scans, elapsed_clock};
use std::collections::BTreeMap;
use time::macros::datetime;

fn warm_detail_fixture(state: &mut AppState) {
    seed_clocks(state);
    let projects = state
        .capture_project_snapshot_observations()
        .into_iter()
        .map(|row| (row.project_id.clone(), row.render()))
        .collect();
    state.install_project_snapshot_observations(projects);
    state.warm_snapshot_observations_for_test();
    for owner in state.runs.keys() {
        state.mark_snapshot_owner_pending(owner);
    }
    state.publish_all_snapshot_projection();
}

fn agent_id(state: &AppState, owner: &str, index: usize) -> String {
    state.runs[owner]
        .agents
        .iter()
        .nth(index)
        .unwrap()
        .id
        .clone()
}

fn detail_rows(view: &ReadView) -> BTreeMap<String, Value> {
    view.keys()
        .filter(|key| key.method == "workspace.get")
        .map(|key| {
            (
                key.owner.clone(),
                view.get_owned(key.method, &key.owner).unwrap(),
            )
        })
        .collect()
}

fn assert_detail_full_oracle(state: &AppState, actual: &ReadView) {
    let expected = detail_rows(actual);
    state.publish_all_snapshot_projection();
    assert_eq!(expected, detail_rows(&state.read_view.load()));
}

fn active_detail_measurement(size: usize) -> (usize, detail_scans::Counts) {
    const START: &str = "2026-01-01T00:00:00Z";
    let (_tmp, mut state, _) = ownership_fixture(size, false);
    add_tip_agents(&mut state, 1);
    for number in 0..12 {
        state
            .runs
            .get_mut(&format!("run-{number:02}"))
            .unwrap()
            .agents
            .iter_mut()
            .next()
            .unwrap()
            .working_since = Some(START.into());
    }
    elapsed_clock::at(datetime!(2026-01-01 00:00:05 UTC), || {
        warm_detail_fixture(&mut state);
        // The first full seed installs the histories alongside its fragments.
        // Measure once the fragment inputs include those accepted histories.
        state.publish_snapshot_projection();
    });
    let old = state.read_view.load();
    let retained = detail_rows(&old);
    let workspaces = state.workspaces.list(None).len();
    let agent = agent_id(&state, "run-00", 0);
    state
        .runs
        .get_mut("run-00")
        .unwrap()
        .agents
        .by_id_mut(&agent)
        .unwrap()
        .topic = Some("one changed owner with incidental active clocks".into());
    let tick = datetime!(2026-01-01 00:00:12 UTC);
    let (_, count) = elapsed_clock::at(tick, || {
        detail_scans::measure(|| state.publish_owner_snapshot_projection("run-00"))
    });
    let actual = state.read_view.load();
    assert_eq!(
        actual.get_owned("workspace.get", "workspace-00").unwrap()["agents"][0]["topic"],
        "one changed owner with incidental active clocks"
    );
    for number in 1..12 {
        let base = format!("workspace-{number:02}");
        let agent = agent_id(&state, &format!("run-{number:02}"), 0);
        for key in [format!("{base}/{agent}"), base] {
            let before = &retained[&key]["agents"][0]["working_time"];
            assert_eq!(before, &json!({"since": START, "seconds": 5}));
            let now = actual.get_owned("workspace.get", &key).unwrap();
            assert_eq!(
                now["agents"][0]["working_time"],
                json!({"since": START, "seconds": 12}),
                "{key}"
            );
        }
    }
    assert_eq!(
        detail_rows(&old),
        retained,
        "the accepted old root must remain immutable"
    );
    assert!(old
        .get_shared("workspace.get", "workspace-31")
        .unwrap()
        .ptr_eq(actual.get_shared("workspace.get", "workspace-31").unwrap()));
    elapsed_clock::at(tick, || assert_detail_full_oracle(&state, &actual));
    let (_, full) = detail_scans::measure(|| state.publish_snapshot_projection());
    assert_eq!(
        full.registry_scans, 1,
        "full None refresh must still enumerate the registry"
    );
    assert_eq!(full.registry_rows, workspaces);
    (size, count)
}

fn assert_indexed_detail_work(count: detail_scans::Counts) {
    assert_eq!(
        count.registry_scans, 0,
        "scoped details enumerated the registry: {count:?}"
    );
    assert_eq!(
        count.registry_rows, 1,
        "current lookups should only visit the selected workspace"
    );
    assert_eq!(
        count.previous_bases, 1,
        "only the accepted base for the changed owner should be visited"
    );
    assert!(
        count.tombstone_keys <= 2,
        "only the selected base and variant can need tombstones: {count:?}"
    );
    assert!(
        (2..=22).contains(&count.elapsed_keys),
        "elapsed clocks should visit only the eleven elapsed owners' base and variant rows: {count:?}"
    );
    assert_eq!(
        count.base_renders, 1,
        "only the changed owner needs a full detail row"
    );
    assert_eq!(
        count.variant_renders, 1,
        "only the changed owner's agent variant needs rendering"
    );
}

#[test]
fn workspace_detail_lookups_stay_bounded_for_twelve_active_owners() {
    // Observe both real producer sizes before reporting the count regression.
    let measurements = [32, 190].map(active_detail_measurement);
    for (size, count) in measurements {
        eprintln!("{size} workspaces / 12 active owner detail producer: {count:?}");
        assert_indexed_detail_work(count);
    }
}

fn alias_detail_fixture() -> (tempfile::TempDir, AppState, String, String) {
    let (tmp, mut state, _) = ownership_fixture(8, false);
    add_tip_agents(&mut state, 2);
    let canonical = agent_id(&state, "run-00", 0);
    let alias = agent_id(&state, "run-01", 1);
    state
        .runs
        .get_mut("run-00")
        .unwrap()
        .agents
        .by_id_mut(&canonical)
        .unwrap()
        .thread
        .post_agent("canonical opening", None, "2026-01-01T00:00:00Z");
    let row = state
        .runs
        .get_mut("run-01")
        .unwrap()
        .agents
        .by_id_mut(&alias)
        .unwrap();
    row.thread
        .post_agent("owned fallback", None, "2026-01-01T00:00:00Z");
    row.bind_conversation(&canonical);
    let shared = state.runs["run-00"].worktree.path.clone();
    state.runs.get_mut("run-01").unwrap().worktree.path = shared.clone();
    let project = state.projects.project_id_of("run-00").unwrap().to_owned();
    for id in ["run-00", "run-01", "removed-workspace"] {
        state.workspaces.adopt_root(
            &project,
            id.into(),
            id.into(),
            shared.clone(),
            "source-1".into(),
            false,
        );
    }
    warm_detail_fixture(&mut state);
    (tmp, state, canonical, alias)
}

#[test]
fn workspace_detail_batch_renders_shared_root_and_canonical_alias_closure_once() {
    let (_tmp, mut state, canonical, alias) = alias_detail_fixture();
    let old = state.read_view.load();
    let retained = detail_rows(&old);
    state
        .runs
        .get_mut("run-00")
        .unwrap()
        .agents
        .by_id_mut(&canonical)
        .unwrap()
        .thread
        .post_agent("new canonical message", None, "2026-01-01T00:00:01Z");
    let (_, count) = detail_scans::measure(|| state.publish_owner_snapshot_projection("run-00"));
    let actual = state.read_view.load();
    let alias_key = format!("run-01/{alias}");
    assert_eq!(
        old.get_owned("workspace.get", &alias_key).unwrap()["thread"]["last_sequence"],
        1
    );
    assert_eq!(
        actual.get_owned("workspace.get", &alias_key).unwrap()["thread"]["last_sequence"],
        2
    );
    assert_eq!(
        actual.get_owned("workspace.get", "run-00").unwrap()["run_id"],
        "run-00"
    );
    assert_eq!(
        actual.get_owned("workspace.get", "run-01").unwrap()["run_id"],
        "run-01"
    );
    assert_eq!(detail_rows(&old), retained);
    assert_detail_full_oracle(&state, &actual);
    eprintln!("shared-root alias detail producer: {count:?}");
    assert_eq!(count.registry_scans, 0);
    assert_eq!(
        count.base_renders, 4,
        "overlapping current/previous dependencies must render each base once"
    );
    assert_eq!(
        count.variant_renders, 8,
        "each overlapping agent variant must render once"
    );
}

#[test]
fn workspace_detail_scopes_keep_previous_aliases_removed_agents_and_tombstones() {
    let (_tmp, mut state, canonical, alias) = alias_detail_fixture();
    let old = state.read_view.load();
    let retained = detail_rows(&old);
    let removed_variant = format!("run-00/{canonical}");
    let alias_key = format!("run-01/{alias}");
    assert!(old.get_shared("workspace.get", &removed_variant).is_some());
    assert!(old
        .get_shared("workspace.get", "removed-workspace")
        .is_some());
    assert!(old
        .workspace_details
        .contains_workspace_for_test("removed-workspace"));
    state
        .runs
        .get_mut("run-00")
        .unwrap()
        .agents
        .remove(&canonical)
        .unwrap();
    state
        .runs
        .get_mut("run-01")
        .unwrap()
        .agents
        .by_id_mut(&alias)
        .unwrap()
        .bind_conversation(&alias);
    state.workspaces.forget("removed-workspace");
    let _context = state.begin_snapshot_ownership();
    let delta = state.prepare_workspace_snapshot_details(
        SnapshotDelta::new(state.read_view.next_version()),
        &old,
        Some("run-00"),
    );
    state.publish_prepared_snapshot_projection(delta);
    drop(_context);
    let actual = state.read_view.load();
    assert!(actual
        .get_shared("workspace.get", &removed_variant)
        .is_none());
    assert!(actual.keys().all(|key| key.method != "workspace.get"
        || (key.owner != "removed-workspace" && !key.owner.starts_with("removed-workspace/"))));
    assert!(!actual
        .workspace_details
        .contains_workspace_for_test("removed-workspace"));
    assert_eq!(
        actual.get_owned("workspace.get", &alias_key).unwrap()["thread"]["agent"]["id"],
        alias
    );
    assert_eq!(detail_rows(&old), retained);
    assert!(old
        .get_shared("workspace.get", "workspace-07")
        .unwrap()
        .ptr_eq(actual.get_shared("workspace.get", "workspace-07").unwrap()));
    assert_detail_full_oracle(&state, &actual);
}

fn publish_scoped_details(state: &AppState, owners: &BTreeSet<String>) -> detail_scans::Counts {
    let previous = state.read_view.load();
    let (delta, count) = detail_scans::measure(|| {
        state.prepare_workspace_snapshot_details_for_owners(
            SnapshotDelta::new(state.read_view.next_version()),
            &previous,
            owners,
        )
    });
    state.publish_prepared_snapshot_projection(delta);
    count
}

fn publish_indexed_details(state: &AppState, owner: &str) -> detail_scans::Counts {
    let context = state.begin_snapshot_ownership();
    let count = publish_scoped_details(state, &BTreeSet::from([owner.into()]));
    drop(context);
    assert_eq!(count.registry_scans, 0);
    count
}

#[test]
fn workspace_detail_index_finds_a_new_conversation_alias() {
    let (_tmp, mut state, _) = ownership_fixture(3, false);
    add_tip_agents(&mut state, 1);
    warm_detail_fixture(&mut state);
    let old = state.read_view.load();
    let canonical = agent_id(&state, "run-00", 0);
    let alias = agent_id(&state, "run-01", 0);
    let key = format!("workspace-01/{alias}");
    assert_eq!(
        old.get_owned("workspace.get", &key).unwrap()["thread"]["agent"]["id"],
        alias
    );
    state
        .runs
        .get_mut("run-01")
        .unwrap()
        .agents
        .by_id_mut(&alias)
        .unwrap()
        .bind_conversation(&canonical);
    let count = publish_indexed_details(&state, "run-00");
    let next = state.read_view.load();
    assert_eq!(
        next.get_owned("workspace.get", &key).unwrap()["thread"]["agent"]["id"],
        canonical
    );
    assert_detail_full_oracle(&state, &next);
    assert_eq!(count.base_renders, 2);
}

#[test]
fn workspace_detail_index_tracks_new_retired_and_moved_owners() {
    let (tmp, mut state, _) = ownership_fixture(3, false);
    add_tip_agents(&mut state, 1);
    warm_detail_fixture(&mut state);
    let owner = "new-owner";
    let workspace = "moving-workspace";
    let project = state.projects.project_id_of("run-00").unwrap().to_owned();
    let root = tmp.path().join(workspace);
    std::fs::create_dir(&root).unwrap();
    let mut run = crate::orchestrator::ActiveRun::workspace_conversation(
        crate::run::RunId::new(owner),
        workspace.into(),
        root.clone(),
        Default::default(),
    );
    let agent = run
        .agents
        .add(owner, Default::default(), "2026-01-01T00:00:00Z")
        .id
        .clone();
    state.board.attention_mut().restore_entity_clocks(
        owner.into(),
        "2026-01-01T00:00:00Z".into(),
        "2026-01-01T00:00:00Z".into(),
        "2026-01-01T00:00:00Z".into(),
        crate::app::run_state_str(&run.run.state),
    );
    state.projects.bind_entity(owner.into(), project.clone());
    state.runs.insert(owner.into(), run);
    state.workspaces.adopt_root(
        &project,
        workspace.into(),
        workspace.into(),
        root,
        "source-1".into(),
        false,
    );
    assert_eq!(publish_indexed_details(&state, owner).base_renders, 1);
    let attached = state.read_view.load();
    assert_eq!(
        attached.get_owned("workspace.get", workspace).unwrap()["entity_id"],
        owner
    );
    assert_detail_full_oracle(&state, &attached);

    state.runs.remove(owner).unwrap();
    assert_eq!(publish_indexed_details(&state, owner).base_renders, 1);
    let retired = state.read_view.load();
    assert!(retired.get_owned("workspace.get", workspace).unwrap()["entity_id"].is_null());
    assert!(retired
        .get_shared("workspace.get", &format!("{workspace}/{agent}"))
        .is_none());
    assert_detail_full_oracle(&state, &retired);
    assert_eq!(publish_indexed_details(&state, owner).registry_rows, 0);

    let mut moved = state.workspaces.get(workspace).unwrap().clone();
    moved.root.clone_from(&state.runs["run-01"].worktree.path);
    state.workspaces.forget(workspace);
    state.workspaces.install_prepared_root_adoption(moved);
    let count = publish_indexed_details(&state, "run-01");
    assert_eq!(count.base_renders, 2);
    let moved = state.read_view.load();
    assert_eq!(
        moved.get_owned("workspace.get", workspace).unwrap()["entity_id"],
        "run-01"
    );
    assert_detail_full_oracle(&state, &moved);

    state.workspaces.forget(workspace);
    assert_eq!(publish_indexed_details(&state, "run-01").base_renders, 1);
    let removed = state.read_view.load();
    assert!(removed.get_shared("workspace.get", workspace).is_none());
    assert_detail_full_oracle(&state, &removed);
}

#[test]
fn workspace_detail_scans_current_registry_without_an_ownership_capture() {
    let (_tmp, mut state, _) = ownership_fixture(3, false);
    add_tip_agents(&mut state, 1);
    warm_detail_fixture(&mut state);
    let agent = agent_id(&state, "run-00", 0);
    state
        .runs
        .get_mut("run-00")
        .unwrap()
        .agents
        .by_id_mut(&agent)
        .unwrap()
        .topic = Some("scoped fallback".into());
    assert!(state.snapshot_ownership_context().is_none());
    let count = publish_scoped_details(&state, &BTreeSet::from(["run-00".into()]));
    let actual = state.read_view.load();
    assert_eq!(
        actual.get_owned("workspace.get", "workspace-00").unwrap()["agents"][0]["topic"],
        "scoped fallback"
    );
    assert_detail_full_oracle(&state, &actual);
    assert_eq!(count.registry_scans, 1);
    assert_eq!(count.registry_rows, state.workspaces.list(None).len());
    assert_eq!(count.base_renders, 1);
}

mod sharing;
