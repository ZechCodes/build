//! Separate fresh dirty closure from the next accepted incidental active set.
use super::*;
use crate::app::snapshot_projection::work_counts::{
    self, detail_scans, elapsed_clock, owner_closure as work,
};
use crate::harness::{AgentStatus, SessionStatusSnapshot};
use time::macros::datetime;

fn ids(values: &[&str]) -> BTreeSet<String> {
    values.iter().map(|id| (*id).into()).collect()
}

fn agent_id(app: &AppState, owner: &str) -> String {
    app.runs[owner].agents.iter().next().unwrap().id.clone()
}

fn set_working(app: &mut AppState, owner: &str, working: bool) {
    app.runs
        .get_mut(owner)
        .unwrap()
        .agents
        .iter_mut()
        .next()
        .unwrap()
        .working_since = working.then(|| "2999-01-01T00:00:00Z".into());
}

fn active(root: &ReadView) -> &BTreeSet<String> {
    root.global.as_ref().unwrap().active_owners_for_test()
}

fn output(count: &work::Counts) -> &work::Output {
    assert_eq!(
        count.outputs.len(),
        1,
        "must exercise one fast refresh: {count:?}"
    );
    &count.outputs[0]
}

fn prepare(app: &AppState, owners: &BTreeSet<String>) -> (SnapshotDelta, work::Counts) {
    let _guard = app.begin_snapshot_ownership();
    work::measure(|| {
        app.prepare_incremental_owner_snapshot(
            SnapshotDelta::new(app.read_view.next_version()),
            &app.read_view.load(),
            owners,
        )
        .expect("unchanged structural layout must remain fast eligible")
    })
}

fn publish(app: &AppState, owner: &str) -> work::Counts {
    let (_, count) = work::measure(|| app.publish_owner_snapshot_projection(owner));
    output(&count);
    count
}

// Generic Full preserves the same named-agent/history admission as a global
// publication. Incidental active owner refresh does not name unrelated agent.list
// chunks; using FullAll here would change that separate legacy contract.
fn assert_global_reference(app: &AppState, root: &ReadView, requests: &[FactsRequest]) {
    let before = image(root, requests);
    app.publish_snapshot_projection();
    assert_eq!(before, image(&app.read_view.load(), requests));
    assert_eq!(
        before,
        image(root, requests),
        "full reference mutated old root"
    );
}

fn register_status_tab(
    app: &mut AppState,
    owner: &str,
    status: AgentStatus,
) -> tokio::sync::watch::Sender<SessionStatusSnapshot> {
    let root = app.runs[owner].worktree.path.clone();
    let agent = agent_id(app, owner);
    let (sender, receiver) = tokio::sync::watch::channel(SessionStatusSnapshot::new(status));
    let tab = dictated_agent_tab(
        &root,
        owner,
        &agent,
        DictatedSession::reporting(status)
            .watching_status(receiver)
            .moving_surfaces_on(crate::harness::surfaces::SurfaceRevision::default())
            .interruptible(),
    );
    app.session_registry
        .test_insert_tab(crate::app::TabKey::agent(&root, &agent), tab);
    sender
}

fn full_row_builds(label: &str, publish: impl FnOnce()) -> [usize; 6] {
    let (((), rows), details) = detail_scans::measure(|| work_counts::measure(publish));
    eprintln!(
        "{label}: run={} branch={} workspace_list={} workspace_detail={} workspace_variant={} agent_digest={}",
        rows.run_rows, rows.branches, rows.workspace_list_rows, details.base_renders,
        details.variant_renders, rows.agents
    );
    [
        rows.run_rows,
        rows.branches,
        rows.workspace_list_rows,
        details.base_renders,
        details.variant_renders,
        rows.agents,
    ]
}

fn assert_pushed_seconds(app: &AppState, seconds: u64) {
    let view = app.read_view.load();
    for owner in app.runs.keys() {
        let row = view.facts.state_for_test(owner).unwrap().materialize();
        assert_eq!(row["working_time"]["seconds"], seconds, "{owner}");
        assert_eq!(
            row["agents"][0]["working_time"]["seconds"], seconds,
            "{owner}"
        );
    }
}

#[test]
fn forty_active_agents_reuse_unchanged_rows_across_topic_edit_and_clock_tick() {
    let ((_tmp, mut app), statuses) = elapsed_clock::at(datetime!(2026-01-01 00:00:05 UTC), || {
        let (tmp, mut app) = fixture_with_run_seed(40, |app, owner, mut active| {
            active.agents.iter_mut().next().unwrap().working_since = Some(CLOCK.into());
            app.persist_run_record(&owner, &active)?;
            app.runs.insert(owner, active);
            Ok(())
        });
        let owners: Vec<_> = app.runs.keys().cloned().collect();
        for owner in &owners {
            app.board.attention_mut().seed_anchor(owner, CLOCK);
        }
        let statuses = owners
            .iter()
            .map(|owner| register_status_tab(&mut app, owner, AgentStatus::Working))
            .collect::<Vec<_>>();
        app.publish_all_snapshot_projection();
        // Seed stable owner inputs from the same root that now holds history.
        app.publish_snapshot_projection();
        ((tmp, app), statuses)
    });
    let requests = requests(&app);
    let old = app.read_view.load();
    let before = image(&old, &requests);
    assert_eq!(active(&old).len(), 40);
    assert_eq!(statuses.len(), 40);

    let topic_builds = elapsed_clock::at(datetime!(2026-01-01 00:00:05 UTC), || {
        let id = agent_id(&app, "run-00");
        let builds = full_row_builds("40 active agents, one topic edit", || {
            app.set_agent_topic("run-00", &id, "one changed topic")
                .unwrap();
        });
        let edited = app.read_view.load();
        let row = edited.facts.state_for_test("run-00").unwrap().materialize();
        assert_eq!(row["agents"][0]["topic"], "one changed topic");
        assert_pushed_seconds(&app, 5);
        assert_global_reference(&app, &edited, &requests);
        builds
    });
    let tick_builds = elapsed_clock::at(datetime!(2026-01-01 00:00:12 UTC), || {
        let builds = full_row_builds("40 active agents, one elapsed tick", || {
            let (delta, _) = prepare(&app, &BTreeSet::new());
            app.publish_prepared_snapshot_projection(delta);
        });
        assert_pushed_seconds(&app, 12);
        assert_global_reference(&app, &app.read_view.load(), &requests);
        builds
    });
    let periodic_builds = elapsed_clock::at(datetime!(2026-01-01 00:00:19 UTC), || {
        let builds = full_row_builds("40 active agents, one periodic elapsed tick", || {
            let periodic = {
                let _ownership = app.begin_snapshot_ownership();
                app.capture_periodic_projection().unwrap()
            };
            app.publish_prepared_snapshot_projection(periodic.assemble());
        });
        assert_pushed_seconds(&app, 19);
        assert_global_reference(&app, &app.read_view.load(), &requests);
        builds
    });
    assert_eq!(
        before,
        image(&old, &requests),
        "reusing rows mutated the old root"
    );
    // A changed owner can render its run for both list and detail, and a
    // digest for each scope. The elapsed tick changes only existing fields.
    let bounds = [2, 1, 1, 1, 1, 2];
    assert!(
        topic_builds
            .into_iter()
            .zip(bounds)
            .all(|(actual, limit)| actual <= limit)
            && tick_builds == [0; 6]
            && periodic_builds == [0; 6],
        "full row builds exceeded the bounds: topic {topic_builds:?}, tick {tick_builds:?}, periodic {periodic_builds:?}"
    );
}

#[test]
fn incremental_rows_keep_live_status_attention_and_usage_transitions() {
    elapsed_clock::at(datetime!(2026-01-01 00:00:05 UTC), || {
        let (_tmp, mut app) = fixture();
        let owner = "run-01";
        let agent = agent_id(&app, owner);
        let statuses = register_status_tab(&mut app, owner, AgentStatus::Starting);
        let requests = requests(&app);
        for (status, working, lifecycle) in [
            (AgentStatus::Starting, false, "live"),
            (AgentStatus::Working, true, "live"),
            (AgentStatus::Waiting, false, "live"),
            (AgentStatus::Ended { code: Some(0) }, false, "idle"),
        ] {
            statuses.send(SessionStatusSnapshot::new(status)).unwrap();
            set_working(&mut app, owner, working);
            // Change only the other owner’s publication, independent of the
            // status observer that eventually publishes the named agent list.
            app.publish_owner_snapshot_projection("run-00");
            let root = app.read_view.load();
            let row = root.facts.state_for_test(owner).unwrap().materialize();
            assert_eq!(row["agents"][0]["state"], lifecycle, "{status:?}");
            assert_eq!(row["agents"][0]["working"], working, "{status:?}");
            assert_eq!(row["agents"][0]["turn_open"], working, "{status:?}");
            assert_eq!(row["agents"][0]["can_interrupt"], working, "{status:?}");
            assert_eq!(row["working"], working, "{status:?}");
            assert_global_reference(&app, &root, &requests);
        }
        app.entity_mute(&json!({"entity_id": owner, "muted": true}))
            .unwrap();
        app.publish_owner_snapshot_projection("run-00");
        let root = app.read_view.load();
        assert_eq!(
            root.facts.state_for_test(owner).unwrap().materialize()["muted"],
            true
        );
        assert_global_reference(&app, &root, &requests);

        let mut status = SessionStatusSnapshot::new(AgentStatus::Ended { code: None });
        status.usage_limit = Some(crate::harness::usage_limit::UsageLimited {
            said: "Test session usage limit".into(),
            resets_at: None,
        });
        app.record_usage_limit(owner, &agent, &status, &mut Default::default());
        app.publish_owner_snapshot_projection("run-00");
        let root = app.read_view.load();
        assert_eq!(
            root.get_owned("board.list", "").unwrap()["usage_limits"][0]["said"],
            "Test session usage limit"
        );
        assert_global_reference(&app, &root, &requests);
    });
}

fn register_retained(app: &mut AppState, owner: &str) {
    let root = app.runs[owner].worktree.path.clone();
    let agent = agent_id(app, owner);
    let key = crate::app::TabKey::agent(&root, &agent);
    let mut tab = dictated_agent_tab(
        &root,
        owner,
        &agent,
        DictatedSession::reporting(crate::harness::AgentStatus::Waiting),
    );
    tab.live = false;
    app.session_registry.test_insert_tab(key, tab);
}

// A count fixture warms once, without persisting N owners through N finishers.
fn count_fixture(count: usize) -> (tempfile::TempDir, AppState) {
    let (tmp, mut app, _) = ownership_fixture(count, false);
    add_tip_agents(&mut app, 1);
    for (owner, run) in &app.runs {
        app.board.attention_mut().restore_entity_clocks(
            owner.clone(),
            CLOCK.into(),
            CLOCK.into(),
            CLOCK.into(),
            crate::app::run_state_str(&run.run.state),
        );
    }
    register_retained(&mut app, "run-01");
    set_working(&mut app, "run-02", true);
    let projects = app
        .capture_project_snapshot_observations()
        .into_iter()
        .map(|row| (row.project_id.clone(), row.render()))
        .collect();
    app.install_project_snapshot_observations(projects);
    app.warm_snapshot_observations_for_test();
    for owner in app.runs.keys() {
        app.mark_snapshot_owner_pending(owner);
    }
    app.publish_all_snapshot_projection();
    app.publish_snapshot_projection();
    (tmp, app)
}

#[test]
fn incremental_owner_closure_actual_source_probe_covers_full_seed() {
    let (_tmp, app) = count_fixture(4);
    let requests = requests(&app);
    let old = app.read_view.load();
    let retained = image(&old, &requests);
    let (_, count) = work::measure(|| app.publish_snapshot_projection());
    let expected = (0..4)
        .map(|number| (format!("run-{number:02}"), 1))
        .collect::<BTreeMap<_, _>>();
    assert_eq!(count.index_builds, 1);
    assert_eq!(count.index_owners, 4);
    assert_eq!(count.discoveries, 1);
    assert_eq!(count.discovery_owners, 4);
    assert_eq!(count.registry_tabs, 1);
    assert_eq!(count.indexed_by_owner, expected);
    assert_eq!(count.discovered_by_owner, expected);
    assert!(
        count.outputs.is_empty(),
        "full seed is not an incremental refresh"
    );
    assert_eq!(active(&app.read_view.load()), &ids(&["run-01", "run-02"]));
    assert_eq!(retained, image(&app.read_view.load(), &requests));
    assert_eq!(retained, image(&old, &requests));
}

fn measure_owner_task_and_periodic(size: usize) -> [work::Counts; 3] {
    let (_tmp, mut app) = count_fixture(size);
    let requests = requests(&app);
    let old = app.read_view.load();
    let retained = image(&old, &requests);
    assert_eq!(active(&old), &ids(&["run-01", "run-02"]));
    app.runs.get_mut("run-00").unwrap().run.goal = "one explicitly changed goal".into();
    let owner = publish(&app, "run-00");
    assert_eq!(output(&owner).dirty, ids(&["run-00"]));
    assert_eq!(output(&owner).active, ids(&["run-01", "run-02"]));
    let root = app.read_view.load();
    assert!(format!("{:?}", image(&root, &requests)).contains("one explicitly changed goal"));
    assert_global_reference(&app, &root, &requests);
    assert_eq!(retained, image(&old, &requests));

    let project = app.projects.project_id_of("run-00").unwrap().to_owned();
    app.install_snapshot_watched_task(
        &project,
        "closure-task",
        Some(json!({
            "kind":"tracker_task", "task_id":"closure-task", "title":"new closure task",
            "anchor":CLOCK,
        })),
    );
    let (_, task) = work::measure(|| app.publish_task_snapshot_projection());
    assert!(output(&task).dirty.is_empty());
    assert_eq!(output(&task).active, ids(&["run-01", "run-02"]));
    let root = app.read_view.load();
    assert!(root.get_owned("board.list", "").unwrap()["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["task_id"] == "closure-task" && row["title"] == "new closure task"));
    assert_global_reference(&app, &root, &requests);
    let (_, periodic) = work::measure(|| {
        let context = app.begin_snapshot_ownership();
        let projection = app.capture_periodic_projection().unwrap();
        drop(context);
        app.publish_prepared_snapshot_projection(projection.assemble());
    });
    assert!(output(&periodic).dirty.is_empty());
    assert_eq!(output(&periodic).active, ids(&["run-01", "run-02"]));
    assert_global_reference(&app, &app.read_view.load(), &requests);
    [owner, task, periodic]
}

fn assert_one_live_discovery(size: usize, count: &work::Counts) {
    assert_eq!(count.discoveries, 1);
    assert_eq!(count.discovery_owners, size);
    assert_eq!(count.registry_tabs, 1);
    let expected = (0..size)
        .map(|number| (format!("run-{number:02}"), 1))
        .collect::<BTreeMap<_, _>>();
    assert_eq!(count.discovered_by_owner, expected);
}

#[test]
fn incremental_owner_closure_reuses_indexes_for_owner_task_and_periodic() {
    let measured = [32, 200].map(|size| (size, measure_owner_task_and_periodic(size)));
    // Run every producer and validate its wire results before asserting the
    // bounds so the baseline records all measured cohorts.
    for (size, counts) in measured {
        for (label, count) in ["owner", "task", "periodic"].into_iter().zip(counts) {
            eprintln!("{size} {label}: {count:?}");
            assert_one_live_discovery(size, &count);
            assert_eq!(
                count.index_builds, 0,
                "{size} {label}: rebuilt accepted index"
            );
            assert_eq!(
                count.index_owners, 0,
                "{size} {label}: reindexed unrelated owners"
            );
            assert!(count.indexed_by_owner.is_empty());
        }
    }
}

fn assert_rebuilt_owner_index(app: &AppState, expected_active: &[&str]) {
    let (_, rebuilt) = work::measure(|| app.publish_owner_snapshot_projection("run-00"));
    assert!(
        rebuilt.outputs.is_empty(),
        "owner shape must use full publication"
    );
    assert_eq!(rebuilt.index_builds, 1);
    assert_eq!(rebuilt.index_owners, app.runs.len());
    assert_eq!(active(&app.read_view.load()), &ids(expected_active));

    let warm = publish(app, "run-00");
    assert_eq!(output(&warm).active, ids(expected_active));
    assert_eq!(warm.index_builds, 0, "the fallback seeds the next index");
    assert_eq!(warm.index_owners, 0);
    assert_global_reference(app, &app.read_view.load(), &requests(app));
}

#[test]
fn owner_layout_indexes_follow_added_moved_aliased_and_removed_owners() {
    let (_tmp, mut app) = count_fixture(4);
    let owner = "run-added";
    let project = app.projects.project_id_of("run-02").unwrap().to_owned();
    let mut added = crate::orchestrator::ActiveRun::workspace_conversation(
        crate::run::RunId::new(owner),
        "owner sharing the working root".into(),
        app.runs["run-02"].worktree.path.clone(),
        Default::default(),
    );
    added.agents.add(owner, Default::default(), CLOCK);
    app.board.attention_mut().restore_entity_clocks(
        owner.into(),
        CLOCK.into(),
        CLOCK.into(),
        CLOCK.into(),
        crate::app::run_state_str(&added.run.state),
    );
    app.projects.bind_entity(owner.into(), project);
    app.runs.insert(owner.into(), added);
    assert_rebuilt_owner_index(&app, &["run-01", "run-02", owner]);

    let moved = app.runs["run-03"].worktree.path.clone();
    app.runs.get_mut(owner).unwrap().worktree.path = moved;
    assert_rebuilt_owner_index(&app, &["run-01", "run-02"]);

    let canonical = agent_id(&app, "run-02");
    app.runs
        .get_mut(owner)
        .unwrap()
        .agents
        .iter_mut()
        .next()
        .unwrap()
        .bind_conversation(&canonical);
    assert_rebuilt_owner_index(&app, &["run-01", "run-02", "run-03", owner]);

    app.runs.remove(owner).unwrap();
    assert_rebuilt_owner_index(&app, &["run-01", "run-02"]);
    assert!(app.read_view.load().facts.state_for_test(owner).is_none());
}

#[test]
fn incremental_owner_closure_keeps_prior_active_only_for_one_cleanup_publication() {
    let (_tmp, mut app) = fixture();
    set_working(&mut app, "run-01", true);
    // A queued resume keeps the clock without adding a tab registration to
    // the projection layout, so settling it can exercise incremental cleanup.
    let roster = app.resume_roster("previous");
    assert_eq!(
        app.resume_recorded_agents(&roster, "current"),
        [agent_id(&app, "run-01")]
    );
    app.publish_owner_snapshot_projection("run-01");
    let working = app.read_view.load();
    let requests = requests(&app);
    let retained = image(&working, &requests);
    assert_eq!(active(&working), &ids(&["run-01"]));
    let working_wire = working
        .facts
        .state_for_test("run-01")
        .unwrap()
        .materialize();
    assert_eq!(working_wire["working"], true);
    assert_eq!(working_wire["working_time"]["seconds"], 0);
    set_working(&mut app, "run-01", false);
    app.delivery_queue.clear_queued();
    let cleanup = publish(&app, "run-00");
    assert_eq!(output(&cleanup).dirty, ids(&["run-00", "run-01"]));
    assert_eq!(output(&cleanup).active, BTreeSet::new());
    assert_eq!(active(&app.read_view.load()), &BTreeSet::new());
    assert_eq!(
        app.read_view
            .load()
            .facts
            .state_for_test("run-01")
            .unwrap()
            .materialize()["working"],
        false
    );
    assert_global_reference(&app, &app.read_view.load(), &requests);
    let unrelated = publish(&app, "run-00");
    assert_eq!(output(&unrelated).dirty, ids(&["run-00"]));
    assert_eq!(output(&unrelated).active, BTreeSet::new());
    assert_global_reference(&app, &app.read_view.load(), &requests);
    assert_eq!(retained, image(&working, &requests));
    assert_eq!(active(&working), &ids(&["run-01"]));
}

#[test]
fn incremental_owner_closure_preserves_agent_id_alias_and_native_root_edges() {
    let (tmp, mut app) = fixture_with_count(7);
    #[cfg(unix)]
    let shared = {
        use std::os::unix::ffi::OsStringExt;
        tmp.path()
            .join(std::ffi::OsString::from_vec(b"shared-\xff".to_vec()))
    };
    #[cfg(not(unix))]
    let shared = tmp.path().join("shared-native-root");
    std::fs::create_dir_all(&shared).unwrap();
    for owner in ["run-00", "run-01", "run-06"] {
        app.runs.get_mut(owner).unwrap().worktree.path = shared.clone();
    }
    let other_root = tmp.path().join("other-project");
    std::fs::create_dir_all(&other_root).unwrap();
    let other = app.add_project(other_root, "main".into());
    app.projects.bind_entity("run-06".into(), other);
    // Canonical owner is itself rebound. Own agent-ID edges still matter.
    let zero = agent_id(&app, "run-00");
    let two = agent_id(&app, "run-02");
    let four = agent_id(&app, "run-04");
    for (owner, target) in [("run-00", &four), ("run-02", &zero), ("run-03", &two)] {
        app.runs
            .get_mut(owner)
            .unwrap()
            .agents
            .iter_mut()
            .next()
            .unwrap()
            .bind_conversation(target);
    }
    set_working(&mut app, "run-00", true);
    app.publish_all_snapshot_projection();
    app.publish_snapshot_projection();
    let requests = requests(&app);
    let old = app.read_view.load();
    let retained = image(&old, &requests);
    let expected = ids(&["run-00", "run-01", "run-02", "run-03", "run-04"]);
    assert_eq!(active(&old), &expected);
    // Refresh an unrelated owner while a canonical conversation changes.
    // Aliases of its thread and owners of the same checkout must enter the
    // closure even though their own roster and session have stayed put.
    app.runs
        .get_mut("run-04")
        .unwrap()
        .agents
        .sole_thread_mut()
        .post_agent("changed shared conversation", None, LATER_CLOCK);
    let (candidate, count) = prepare(&app, &ids(&["run-05", "unknown-owner"]));
    let mut dirty = expected.clone();
    dirty.extend(ids(&["run-05", "unknown-owner"]));
    assert_eq!(output(&count).dirty, dirty);
    assert_eq!(output(&count).active, expected);
    assert!(
        !output(&count).dirty.contains("run-06"),
        "same root in a foreign project is not an edge"
    );
    app.publish_prepared_snapshot_projection(candidate);
    let published = app.read_view.load();
    let alias = published
        .facts
        .state_for_test("run-00")
        .unwrap()
        .materialize();
    assert_eq!(alias["last_activity"], LATER_CLOCK);
    assert_global_reference(&app, &published, &requests);
    assert_eq!(retained, image(&old, &requests));
}

#[test]
fn incremental_owner_closure_discovers_clockless_and_retained_sessions() {
    let (_tmp, mut app) = fixture();
    register_retained(&mut app, "run-02");
    app.publish_all_snapshot_projection();
    app.publish_snapshot_projection();
    app.board.attention_mut().remove_entity_clocks("run-01");
    assert!(app.board.attention().clock("run-01").created_at.is_none());
    let (candidate, count) = prepare(&app, &ids(&["run-00"]));
    assert_eq!(output(&count).dirty, ids(&["run-00", "run-01"]));
    assert_eq!(output(&count).active, ids(&["run-01", "run-02"]));
    assert!(
        count.registry_tabs > 0,
        "retained nonlive registry source is observed"
    );
    app.publish_prepared_snapshot_projection(candidate);
    assert_eq!(active(&app.read_view.load()), &ids(&["run-01", "run-02"]));
    // Clockless attention renders use wall-clock fallback; compare closure
    // literally instead of pretending two sequential full renders are timeless.
    for owner in ["run-01", "run-02"] {
        assert!(app.read_view.load().facts.state_for_test(owner).is_some());
    }
}

#[test]
fn incremental_owner_closure_retains_state_stat_and_structural_fallback_rules() {
    let (_tmp, mut app) = fixture();
    app.runs
        .get_mut("run-01")
        .unwrap()
        .agents
        .iter_mut()
        .next()
        .unwrap()
        .state = crate::agent::AgentLifecycle::Ended;
    let publication = app.board.diff_mut().prepare_run_stat(
        "run-02".into(),
        json!({"files_changed":7,"insertions":11,"deletions":3}),
        std::time::Instant::now(),
    );
    // The insert installed an observed token without a separate publication.
    assert!(matches!(
        publication,
        crate::app::board_index::CachePublication::RunStatInserted { .. }
    ));
    let count = publish(&app, "run-00");
    assert_eq!(output(&count).dirty, ids(&["run-00", "run-01", "run-02"]));
    assert!(output(&count).active.is_empty());
    let requests = requests(&app);
    let root = app.read_view.load();
    assert_eq!(
        root.facts.state_for_test("run-02").unwrap().materialize()["stat"]["files_changed"],
        7
    );
    assert_global_reference(&app, &root, &requests);
    app.runs.get_mut("run-02").unwrap().run.state = crate::run::RunState::Merged;
    let (_, count) = work::measure(|| app.publish_owner_snapshot_projection("run-00"));
    assert!(
        count.outputs.is_empty(),
        "exact lifecycle shape must still choose full fallback"
    );
    assert_global_reference(&app, &app.read_view.load(), &requests);
}

fn assert_rejected_candidate_keeps_active_set(app: &mut AppState) {
    set_working(app, "run-01", true);
    let (rejected, count) = prepare(app, &ids(&["run-00"]));
    assert_eq!(output(&count).active, ids(&["run-01"]));
    assert!(
        active(&app.read_view.load()).is_empty(),
        "preparation must not mutate accepted active state"
    );
    set_working(app, "run-01", false);
    publish(app, "run-02");
    let accepted = app.read_view.load();
    assert!(active(&accepted).is_empty());
    app.publish_prepared_snapshot_projection(rejected);
    assert!(
        Arc::ptr_eq(&accepted, &app.read_view.load()),
        "older candidate must reject atomically"
    );
    let retry = publish(app, "run-00");
    assert_eq!(output(&retry).dirty, ids(&["run-00"]));
    assert!(output(&retry).active.is_empty());
}

fn assert_failed_finisher_restores_active_set(app: &mut AppState, requests: &[FactsRequest]) {
    let mut failed = app.take_run("run-01").unwrap();
    let committed_goal = failed.run.goal.clone();
    assert!(failed.agents.iter().next().unwrap().working_since.is_none());
    failed.agents.iter_mut().next().unwrap().working_since = Some("2999-01-01T00:00:00Z".into());
    failed.run.goal = "UNCOMMITTED ACTIVE CANDIDATE".into();
    let retained = app.read_view.load();
    app.store.as_ref().unwrap().fail_next_write();
    assert!(app.finish_run_mutation("run-01".into(), failed).is_err());
    let restored = &app.runs["run-01"];
    assert_eq!(restored.run.goal, committed_goal);
    assert!(restored
        .agents
        .iter()
        .next()
        .unwrap()
        .working_since
        .is_none());
    assert!(Arc::ptr_eq(&retained, &app.read_view.load()));
    assert!(active(&app.read_view.load()).is_empty());
    assert_eq!(
        image(&retained, requests),
        image(&app.read_view.load(), requests)
    );
    // Preparing the failed finisher marked run-01 pending. Its committed
    // restored row must be retried, while the failed candidate's active set
    // must never become accepted. Only that accepted retry clears the receipt.
    let retry = publish(app, "run-02");
    assert_eq!(output(&retry).dirty, ids(&["run-01", "run-02"]));
    assert!(output(&retry).active.is_empty());
    assert!(active(&app.read_view.load()).is_empty());
    let unrelated = publish(app, "run-02");
    assert_eq!(output(&unrelated).dirty, ids(&["run-02"]));
    assert!(output(&unrelated).active.is_empty());
}

#[test]
fn incremental_owner_closure_rejected_or_failed_candidate_cannot_replace_active_set() {
    let (_tmp, mut app) = fixture();
    let requests = requests(&app);
    let old = app.read_view.load();
    let before = image(&old, &requests);
    assert_rejected_candidate_keeps_active_set(&mut app);
    assert_failed_finisher_restores_active_set(&mut app, &requests);
    assert_global_reference(&app, &app.read_view.load(), &requests);
    assert_eq!(before, image(&old, &requests));
}
