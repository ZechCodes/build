//! What a timeout does to the timer (#268): nothing that needs a person. The
//! service retries it on the next pass and backs off if it keeps happening,
//! and a cut that ran out of time leaves the source's status as it was.

use super::*;
use crate::app::AppMutex;
use crate::git_fixture::{git_command, git_in, init_repo_named};
use crate::source_sync::SyncLock;

const MINUTE_MS: i64 = 60_000;
const START_MS: i64 = 1_000_000_000;

thread_local! {
    static SERVICE_COUNTER_WRITES: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

pub(super) fn record_service_counter_writes(sources: usize, refreshes: usize) {
    SERVICE_COUNTER_WRITES.with(|writes| {
        let (prior_sources, prior_refreshes) = writes.get();
        writes.set((prior_sources + sources, prior_refreshes + refreshes));
    });
}

struct Fixture {
    _dir: tempfile::TempDir,
    state: AppState,
    project_id: String,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let repo = init_repo_named(dir.path(), "code");
    let mut state = AppState::new_unrooted(
        dir.path().join("worktrees"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.add_project(repo, "main".into());
    Fixture {
        _dir: dir,
        state,
        project_id,
    }
}

fn timed_out() -> SyncReport {
    SyncReport {
        outcome: SyncOutcome::Failed(Failure {
            reason: "origin did not answer within 30 s.".into(),
            needs_you: false,
            timed_out: true,
        }),
        ahead: 0,
        behind: 0,
        fetched: false,
    }
}

fn up_to_date() -> SyncReport {
    SyncReport {
        outcome: SyncOutcome::UpToDate,
        ahead: 0,
        behind: 0,
        fetched: true,
    }
}

impl Fixture {
    fn source(&self) -> &crate::app::projects::ProjectSource {
        &self.state.projects.get(&self.project_id).unwrap().sources[0]
    }

    fn status(&self) -> Option<SyncStatus> {
        self.source().sync_status.clone()
    }

    fn subject(&self, origin: SyncOrigin) -> SyncSubject {
        subject(
            &self.state,
            &self.project_id,
            self.source(),
            Fetch::Within(SERVICE_FETCH_DEADLINE),
            origin,
        )
    }

    fn settle(&mut self, origin: SyncOrigin, report: SyncReport, now_ms: i64) {
        let subject = self.subject(origin);
        self.state.settle_source_syncs(
            vec![Synced {
                subject,
                report,
                git_observation: None,
                start: None,
                environments: None,
                moves: Vec::new(),
                _filesystem: None,
            }],
            now_ms,
        );
    }

    fn timer_takes_it(&mut self, now_ms: i64) -> bool {
        self.state
            .source_sync_subjects(SyncPass::Due, now_ms)
            .iter()
            .any(|subject| subject.project_id == self.project_id)
    }
}

#[test]
fn global_fences_cut_waits_only_for_its_source_owner() {
    use crate::app::scopes::{OwnerChain, ScopeLevel, ScopeSet};
    use std::sync::mpsc;

    let mut f = fixture();
    let first = f.subject(SyncOrigin::Cut);
    let other = init_repo_named(f._dir.path(), "other");
    let other_project = f.state.add_project(other, "main".into());
    let other_subjects = f.state.cut_sync_subjects(&other_project);
    assert_eq!(other_subjects.len(), 1);
    let state = Arc::new(AppMutex::new(f.state));
    let edit = state
        .scopes()
        .reserve(
            "test.source_edit",
            ScopeSet::builder()
                .exclusive(&OwnerChain::project(&f.project_id), ScopeLevel::Project)
                .build(),
            None,
        )
        .unwrap();
    let weak = Arc::downgrade(&state);
    let (sent, same) = mpsc::channel();
    let cut = std::thread::spawn(move || sent.send(sync_before_cut(&[first], Some(&weak))));
    let weak = Arc::downgrade(&state);
    let (sent, other) = mpsc::channel();
    let other_cut =
        std::thread::spawn(move || sent.send(sync_before_cut(&other_subjects, Some(&weak))));
    let unrelated = other.recv_timeout(Duration::from_secs(5));
    let early = same.recv_timeout(Duration::from_millis(250));
    drop(edit);
    assert!(unrelated.unwrap().is_ok());
    assert!(matches!(early, Err(mpsc::RecvTimeoutError::Timeout)));
    assert!(same.recv_timeout(Duration::from_secs(5)).unwrap().is_ok());
    cut.join().unwrap().unwrap();
    other_cut.join().unwrap().unwrap();
}

#[test]
fn periodic_source_sync_logs_settlement_phases_on_the_hold_line() {
    let (fixture, checkouts) = periodic_fixture();
    for (checkout, upstream) in &checkouts {
        git_in(
            upstream,
            &["commit", "--allow-empty", "-qm", "advance upstream"],
        );
        assert_ne!(head_of(checkout, "main"), head_of(upstream, "main"));
    }

    let state = fixture.state.shared();
    let fields = service_hold(&state, SyncPass::Due, START_MS);
    assert_eq!(fields["source_sync_pass"], "due");
    for field in [
        "install_ms",
        "install_reconcile_publish_ms",
        "checkout_handoff_ms",
        "status_update_ms",
        "status_persist_ms",
        "status_reconcile_publish_ms",
    ] {
        assert_hold_duration(&fields[field]);
    }
    assert_eq!(fields["sources_changed"], "2");
    assert_eq!(fields["refreshes_installed"], "2");
    assert_eq!(fields["install_board_calls"], "0");
    assert_eq!(fields["status_board_calls"], "1");
    assert_eq!(fields["status_snapshot_runs"], "1");
    assert_eq!(fields["status_registry_runs"], "0");
    assert_board_hold_durations(&fields, "install");
    assert_board_hold_durations(&fields, "status");
    assert_eq!(fields["status_registry_marker_ms"], "0.000");
    for (checkout, upstream) in checkouts {
        assert_eq!(head_of(&checkout, "main"), head_of(&upstream, "main"));
    }
    assert_published_sync_status(&state, START_MS);
}

#[test]
fn unchanged_source_sync_only_updates_status_rows() {
    let (fixture, _) = periodic_fixture();
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);

    let later = START_MS + 5 * MINUTE_MS;
    let fields = service_hold(&state, SyncPass::Due, later);
    for field in [
        "sources_changed",
        "refreshes_installed",
        "install_board_calls",
        "status_board_calls",
        "install_snapshot_runs",
        "status_snapshot_runs",
    ] {
        assert_eq!(fields[field], "0", "{field}");
    }
    assert_published_sync_status(&state, later);
    {
        let app = state.lock().unwrap();
        let previous = app.read_view.load();
        let delta = crate::app::read_view::SnapshotDelta::new(app.read_view.next_version());
        assert!(
            app.prepare_incremental_owner_snapshot(delta, &previous, &Default::default())
                .is_some(),
            "a sync timestamp must not require rebuilding the next owner projection"
        );
    }
    let before = state.lock().unwrap().read_view.load();
    service_hold(&state, SyncPass::Due, later);
    let after = state.lock().unwrap().read_view.load();
    assert!(Arc::ptr_eq(&before, &after), "same status republished");
}

#[test]
fn a_tracking_ref_advance_counts_even_when_the_local_base_stays_put() {
    let (fixture, checkouts) = periodic_fixture();
    let (checkout, upstream) = &checkouts[0];
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    let tracking_before = head_of(checkout, "origin/main");
    git_in(
        checkout,
        &["commit", "--allow-empty", "-qm", "local commit"],
    );
    git_in(
        upstream,
        &["fetch", "-q", checkout.to_str().unwrap(), "main"],
    );
    git_in(upstream, &["reset", "--hard", "FETCH_HEAD"]);
    let local = head_of(checkout, "main");
    assert_ne!(local, tracking_before);

    let fields = service_hold(&state, SyncPass::Due, START_MS + 5 * MINUTE_MS);

    assert_eq!(head_of(checkout, "main"), local);
    assert_eq!(head_of(checkout, "origin/main"), local);
    assert_eq!(fields["sources_changed"], "1");
    assert_eq!(fields["refreshes_installed"], "1");
    assert_eq!(fields["status_board_calls"], "1");
}

#[test]
fn a_configured_fetch_mapping_can_change_without_moving_the_base_or_tracking_ref() {
    let (fixture, checkouts) = periodic_fixture();
    let (checkout, _) = &checkouts[0];
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    let main = head_of(checkout, "main");
    git_in(
        checkout,
        &[
            "config",
            "remote.origin.fetch",
            "refs/heads/main:refs/remotes/mirror/main",
        ],
    );

    let fields = service_hold(&state, SyncPass::Due, START_MS + 5 * MINUTE_MS);

    assert_eq!(head_of(checkout, "main"), main);
    assert_eq!(head_of(checkout, "origin/main"), main);
    assert_eq!(head_of(checkout, "mirror/main"), main);
    assert_eq!(fields["sources_changed"], "1");
    assert_eq!(fields["status_board_calls"], "1");
}

#[test]
fn changed_repository_observation_publishes_even_when_refs_stay_put() {
    let (fixture, checkouts) = periodic_fixture();
    let (checkout, upstream) = &checkouts[0];
    let replacement = fixture._dir.path().join("new-origin");
    git_in(
        fixture._dir.path(),
        &["clone", "-q", upstream.to_str().unwrap(), "new-origin"],
    );
    let state = fixture.state.shared();
    AppState::sync_sources(&state, SyncPass::Due, START_MS);
    let tracking = head_of(checkout, "origin/main");
    git_in(
        checkout,
        &["remote", "set-url", "origin", replacement.to_str().unwrap()],
    );

    let fields = service_hold(&state, SyncPass::Due, START_MS + 5 * MINUTE_MS);

    assert_eq!(head_of(checkout, "origin/main"), tracking);
    assert_eq!(fields["sources_changed"], "1");
    assert_eq!(fields["status_board_calls"], "1");
    let view = state.lock().unwrap().read_view.load();
    let projects = view.get_owned("project.list", "").unwrap();
    let first = projects["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["project_id"] == fixture.project_id)
        .unwrap();
    assert_eq!(first["sources"][0]["remote"], replacement.to_str().unwrap());
}

#[test]
fn service_settlement_does_not_install_observations_for_a_moved_source() {
    let (mut fixture, checkouts) = periodic_fixture();
    let (checkout, upstream) = &checkouts[0];
    git_in(
        upstream,
        &["commit", "--allow-empty", "-qm", "advance upstream"],
    );
    let source = fixture.source().id.clone();
    fixture
        .state
        .request_source_sync(fixture.project_id.clone(), source);
    let (gate, control) = crate::app::OffLockGate::new();
    fixture.state.off_lock_repository_publication_gate = Some(gate);
    let replacement = init_repo_named(fixture._dir.path(), "replacement");
    let state = fixture.state.shared();

    let fields = std::thread::scope(|scope| {
        let worker = scope.spawn(|| service_hold(&state, SyncPass::Requested, START_MS));
        control.wait_for_arrival();
        {
            let mut app = state.lock().unwrap();
            let mut sources = app.sources_for(&fixture.project_id).unwrap();
            sources[0].path = replacement.clone();
            assert!(app.projects.set_sources(&fixture.project_id, sources));
            app.warm_snapshot_observations_for_test();
        }
        control.release();
        worker.join().unwrap()
    });

    assert_eq!(head_of(checkout, "main"), head_of(upstream, "main"));
    let app = state.lock().unwrap();
    let current = &app.projects.get(&fixture.project_id).unwrap().sources[0];
    assert_eq!(current.path, replacement);
    assert_eq!(current.sync_status, None);
    assert_eq!(fields["refreshes_installed"], "0");
}

fn periodic_fixture() -> (Fixture, [(PathBuf, PathBuf); 2]) {
    let mut fixture = fixture();
    fixture.state.store =
        Some(crate::store::Store::new(fixture._dir.path().join("store")).unwrap());
    let first = fixture.source().path.clone();
    let second = init_repo_named(fixture._dir.path(), "second");
    fixture.state.add_project(second.clone(), "main".into());
    let checkouts = [(first, "upstream-one"), (second, "upstream-two")].map(|(path, name)| {
        let upstream = fixture._dir.path().join(name);
        git_in(
            fixture._dir.path(),
            &["clone", "-q", path.to_str().unwrap(), name],
        );
        git_in(
            &path,
            &["remote", "add", "origin", upstream.to_str().unwrap()],
        );
        (path, upstream)
    });
    (fixture, checkouts)
}

fn service_hold(state: &Arc<AppMutex>, pass: SyncPass, now_ms: i64) -> HashMap<String, String> {
    let lines = crate::timing::capture_raw_holds_for_test(|| {
        AppState::sync_sources(state, pass, now_ms);
    });
    let holds: Vec<_> = lines
        .iter()
        .filter(|line| line.starts_with("app_lock_hold=project.source_sync.settle/"))
        .collect();
    assert_eq!(holds.len(), 1, "{lines:?}");
    holds[0]
        .split_whitespace()
        .filter_map(|field| field.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

fn assert_published_sync_status(state: &Arc<AppMutex>, now_ms: i64) {
    let app = state.lock().unwrap();
    let view = app.read_view.load();
    let persisted = app
        .store
        .as_ref()
        .unwrap()
        .load_source_syncs::<SyncStatus>()
        .unwrap();
    let pushes = crate::app::facts::entity_facts(
        &app.facts_handle,
        &[crate::changes::FactsRequest {
            entity_id: crate::changes::BOARD_ITEM_ID.into(),
            lists: BoardLists::PROJECTS,
            ..Default::default()
        }],
    );
    let pushed = pushes[0].state.as_ref().unwrap();
    for (method, field, id) in [
        ("project.list", "projects", "project_id"),
        ("environment.list", "environments", "environment_id"),
    ] {
        let value = view.get_owned(method, "").unwrap();
        assert_eq!(pushed[field], value[field]);
        let rows = value[field].as_array().unwrap();
        assert_eq!(rows.len(), 2, "{value}");
        for row in rows {
            let source = &row["sources"][0];
            assert_eq!(source["sync"]["last_attempt_ms"], now_ms, "{row}");
            assert_eq!(source["sync"]["last_fetched_ms"], now_ms, "{row}");
            let key = status_key(row[id].as_str().unwrap(), source["id"].as_str().unwrap());
            assert_eq!(persisted[&key].last_attempt_ms, now_ms);
            assert_eq!(persisted[&key].last_fetched_ms, Some(now_ms));
        }
    }
}

fn assert_hold_duration(value: &str) {
    let parsed = value.parse::<f64>().unwrap();
    assert!(parsed.is_finite() && parsed >= 0., "{value}");
}

fn assert_board_hold_durations(fields: &HashMap<String, String>, prefix: &str) {
    for phase in [
        "registry_marker",
        "registry_reconcile",
        "snapshot_prepare",
        "snapshot_commit",
        "read_metadata",
        "notice_watchers",
    ] {
        assert_hold_duration(&fields[&format!("{prefix}_{phase}_ms")]);
        let cpu = &fields[&format!("{prefix}_{phase}_cpu_ms")];
        if cpu != "unavailable" {
            assert_hold_duration(cpu);
        }
    }
}

#[test]
fn cut_settlement_does_not_collect_service_sync_counters() {
    let mut fixture = fixture();
    let subject = fixture.subject(SyncOrigin::Cut);
    let refresh = fixture.state.capture_repository_refresh();
    refresh.observe(std::slice::from_ref(&subject.path));

    fixture.state.settle_source_syncs(
        vec![Synced {
            subject,
            report: up_to_date(),
            git_observation: None,
            start: None,
            environments: Some(refresh),
            moves: Vec::new(),
            _filesystem: None,
        }],
        START_MS,
    );

    assert_eq!(SERVICE_COUNTER_WRITES.with(|writes| writes.get()), (0, 0));
    assert_eq!(fixture.status().unwrap().last_fetched_ms, Some(START_MS));
}

#[test]
fn cut_settlement_returns_the_existing_phase_timings() {
    let timing: SourceSyncSettlementTiming =
        fixture().state.settle_source_syncs(Vec::new(), START_MS);
    assert_eq!(timing.install_reconcile_publish, Duration::ZERO);
    assert_eq!(timing.status_reconcile_publish, Duration::ZERO);
}

#[test]
fn ordinary_board_note_reconciles_without_invoking_the_registry_observer() {
    use crate::app::device_lifecycle::REGISTRY_OBSERVER_CALLS;

    let mut fixture = fixture();
    fixture.state.store =
        Some(crate::store::Store::new(fixture._dir.path().join("store")).unwrap());
    fixture.state.mark_device_lifecycle_dirty().unwrap();
    assert!(fixture.state.device_lifecycle_dirty.get());
    let before = fixture.state.device_lifecycle_revision.get();
    REGISTRY_OBSERVER_CALLS.with(|calls| calls.set(0));

    fixture.state.note_board_lists_changed(BoardLists::PROJECTS);

    assert!(!fixture.state.device_lifecycle_dirty.get());
    assert_eq!(fixture.state.device_lifecycle_revision.get(), before + 1);
    assert_eq!(REGISTRY_OBSERVER_CALLS.with(|calls| calls.get()), 0);
}

#[test]
fn git_lock_released_before_app_admission_for_source_sync() {
    let fixture = fixture();
    let subject = fixture.subject(SyncOrigin::Service);
    let path = subject.path.clone();
    let origin = init_repo_named(fixture._dir.path(), "upstream");
    git_in(
        &path,
        &["remote", "add", "origin", origin.to_str().unwrap()],
    );
    let state = fixture.state.shared();
    let inputs = state.lock().unwrap().capture_git_registrations();
    let registrations = inputs.observe();

    let synced = crate::app::git::deferred::assert_git_free_at_app_wait(
        &state,
        &path,
        || {
            let repo = git2::Repository::open(&path).unwrap();
            assert!(repo.find_reference("refs/remotes/origin/main").is_err());
        },
        || {
            sync_for_the_service(
                subject,
                &state,
                false,
                SERVICE_FETCH_DEADLINE,
                &registrations,
            )
        },
    );
    assert!(synced.unwrap().report.fetched);
}

#[test]
fn manual_sync_survives_git_lock_timeout() {
    manual_sync_after_git_lock_timeout(false);
}

#[test]
fn manual_sync_git_lock_timeout_preserves_newer_request() {
    manual_sync_after_git_lock_timeout(true);
}

fn manual_sync_after_git_lock_timeout(newer_request: bool) {
    let mut fixture = fixture();
    let source = fixture.source().id.clone();
    let project = fixture.project_id.clone();
    let key = (project.clone(), source.clone());
    fixture
        .state
        .projects
        .source_mut(&project, &source)
        .unwrap()
        .sync_base = Some(false);
    fixture
        .state
        .request_source_sync(project.clone(), source.clone());
    let subject = fixture
        .state
        .source_sync_subjects(SyncPass::Requested, START_MS)
        .pop()
        .unwrap();
    if newer_request {
        fixture.state.request_source_sync(project.clone(), source);
        fixture
            .state
            .source_sync_requested
            .get_mut(&key)
            .unwrap()
            .fetch = Fetch::Skip;
    }
    let state = fixture.state.shared();
    let inputs = state.lock().unwrap().capture_git_registrations();
    let registrations = inputs.observe();
    let (held, _) = SyncLock::acquire_elsewhere(&subject.path, Duration::ZERO).unwrap();
    let synced = std::thread::scope(|scope| {
        scope
            .spawn(|| sync_for_the_service(subject, &state, false, Duration::ZERO, &registrations))
            .join()
            .unwrap()
    });
    assert!(synced.is_none());
    drop(held);

    {
        let app = state.lock().unwrap();
        let queued = app
            .source_sync_requested
            .get(&key)
            .expect("a manual request must remain queued after timeout");
        assert_eq!(matches!(queued.fetch, Fetch::Skip), newer_request);
    }

    AppState::sync_sources(&state, SyncPass::Requested, START_MS);
    let app = state.lock().unwrap();
    assert!(app.source_sync_requested.is_empty());
    let source = &app.projects.get(&project).unwrap().sources[0];
    assert!(!source.syncs_base());
    assert_eq!(
        source.sync_status.as_ref().unwrap().last_attempt_ms,
        START_MS
    );
}

#[test]
fn a_cut_fetch_uses_only_the_budget_left_after_waiting() {
    let fixture = fixture();
    // A listening loopback endpoint that never answers the Git protocol.
    // No real remote, helper, or serving bridge participates in this test.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("git://{}/project", listener.local_addr().unwrap());
    git_in(&fixture.source().path, &["remote", "add", "origin", &url]);
    let mut subject = fixture.subject(SyncOrigin::Cut);
    subject.fetch = Fetch::Within(Duration::from_secs(2));
    let local_base = git2::Repository::open(&subject.path)
        .unwrap()
        .revparse_single("main")
        .unwrap()
        .id()
        .to_string();
    let (held, _) = SyncLock::acquire_elsewhere(&subject.path, Duration::ZERO).unwrap();
    let path = subject.path.clone();
    let (ready, waiting) = std::sync::mpsc::channel();
    let waiter = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_millis(300);
        ready.send(()).unwrap();
        let (_held, waited) = SyncLock::acquire(&path, Duration::from_millis(300)).unwrap();
        assert!(waited);
        let started = Instant::now();
        let synced = sync_for_a_cut(subject, deadline).unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(matches!(
            synced.report.outcome,
            SyncOutcome::Failed(Failure {
                timed_out: true,
                ..
            })
        ));
        assert_eq!(synced.start.as_deref(), Some(local_base.as_str()));
    });
    waiting.recv().unwrap();
    std::thread::sleep(Duration::from_millis(200));
    drop(held);
    waiter.join().unwrap();
}

#[test]
fn a_service_fetch_that_timed_out_is_retried_on_the_next_pass() {
    let mut fixture = fixture();

    fixture.settle(SyncOrigin::Service, timed_out(), START_MS);

    let status = fixture.status().unwrap();
    assert_eq!(status.state, SyncState::Failed);
    assert!(!status.needs_you, "{status:?}");
    assert!(fixture.timer_takes_it(START_MS + 5 * MINUTE_MS));
}

#[test]
fn a_fetch_that_keeps_timing_out_is_tried_less_often() {
    let mut fixture = fixture();
    fixture.settle(SyncOrigin::Service, timed_out(), START_MS);
    let second = START_MS + 5 * MINUTE_MS;
    fixture.settle(SyncOrigin::Service, timed_out(), second);

    assert!(!fixture.timer_takes_it(second + 5 * MINUTE_MS));
    assert!(fixture.timer_takes_it(second + 10 * MINUTE_MS));

    let third = second + 10 * MINUTE_MS;
    fixture.settle(SyncOrigin::Service, timed_out(), third);
    assert!(!fixture.timer_takes_it(third + 10 * MINUTE_MS));
    assert!(fixture.timer_takes_it(third + 20 * MINUTE_MS));

    let mut last = third;
    for _ in 0..6 {
        last += 60 * MINUTE_MS;
        fixture.settle(SyncOrigin::Service, timed_out(), last);
    }
    assert!(
        fixture.timer_takes_it(last + 60 * MINUTE_MS),
        "the wait is capped at an hour"
    );
}

#[test]
fn a_sync_that_answers_ends_the_backoff() {
    let mut fixture = fixture();
    fixture.settle(SyncOrigin::Service, timed_out(), START_MS);
    fixture.settle(SyncOrigin::Service, timed_out(), START_MS + 5 * MINUTE_MS);

    fixture.settle(SyncOrigin::Cut, up_to_date(), START_MS + 6 * MINUTE_MS);

    assert!(fixture.timer_takes_it(START_MS + 11 * MINUTE_MS));
}

#[test]
fn sync_now_is_not_held_back_by_the_backoff() {
    let mut fixture = fixture();
    fixture.settle(SyncOrigin::Service, timed_out(), START_MS);
    fixture.settle(SyncOrigin::Service, timed_out(), START_MS + 5 * MINUTE_MS);
    let project_id = fixture.project_id.clone();
    let source_id = fixture.source().id.clone();
    fixture.state.request_source_sync(project_id, source_id);

    let asked = fixture
        .state
        .source_sync_subjects(SyncPass::Requested, START_MS + 6 * MINUTE_MS);

    assert_eq!(asked.len(), 1);
}

/// A cut gives its fetch ten seconds, a third of the service's. Running out
/// of them says nothing about the remote the timer should act on.
#[test]
fn a_cut_that_ran_out_of_time_leaves_the_status_as_it_was() {
    let mut fixture = fixture();
    fixture.settle(SyncOrigin::Service, up_to_date(), START_MS);
    let before = fixture.status();

    fixture.settle(SyncOrigin::Cut, timed_out(), START_MS + MINUTE_MS);

    assert_eq!(fixture.status(), before);
    assert!(fixture.timer_takes_it(START_MS + 5 * MINUTE_MS));
}

#[test]
fn a_remote_that_wanted_a_person_holds_the_timer() {
    let mut fixture = fixture();
    let wanted = SyncReport {
        outcome: SyncOutcome::Failed(Failure {
            reason: "Confirm user presence for key".into(),
            needs_you: true,
            timed_out: true,
        }),
        ..timed_out()
    };

    fixture.settle(SyncOrigin::Service, wanted, START_MS);

    assert!(fixture.status().unwrap().needs_you);
    assert!(!fixture.timer_takes_it(START_MS + 24 * 60 * MINUTE_MS));
}

/// A source cloned from `upstream`, whose next upstream commit adds a file
/// behind a smudge filter that records when it runs and needs the test to
/// release it before it can complete the checkout.
fn checkout_filter_fixture() -> (Fixture, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let upstream = init_repo_named(dir.path(), "upstream");
    let base = dir.path().join("base");
    git_in(
        dir.path(),
        &["clone", "-q", upstream.to_str().unwrap(), "base"],
    );
    git_in(
        &base,
        &[
            "config",
            "filter.slow.smudge",
            "touch .git/test-smudge-started && test -f .git/test-smudge-release && cat",
        ],
    );
    git_in(&base, &["config", "filter.slow.clean", "cat"]);
    git_in(&base, &["config", "filter.slow.required", "true"]);
    std::fs::write(upstream.join(".gitattributes"), "*.bin filter=slow\n").unwrap();
    std::fs::write(upstream.join("a.bin"), "payload\n").unwrap();
    git_in(&upstream, &["add", "."]);
    git_in(&upstream, &["commit", "-q", "-m", "slow"]);
    let mut state = AppState::new_unrooted(
        dir.path().join("worktrees"),
        "main",
        true,
        "/tmp/test-mcp.sock",
    );
    let project_id = state.add_project(base.clone(), "main".into());
    (
        Fixture {
            _dir: dir,
            state,
            project_id,
        },
        base,
    )
}

fn head_of(repo: &std::path::Path, name: &str) -> String {
    let output = git_command(repo, &["rev-parse", name]).output().unwrap();
    assert!(output.status.success(), "rev-parse {name}");
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// A cut waits on the network for ten seconds and no longer, and never on
/// the base's own checkout: a slow one is left to the service, which the cut
/// asks to run (review #268), and the cut branches from the fetched commit
/// with nothing to warn about (#271).
#[test]
fn a_cut_leaves_a_slow_checkout_to_the_service() {
    let (fixture, base) = checkout_filter_fixture();
    let smudge_started = base.join(".git/test-smudge-started");
    let project_id = fixture.project_id.clone();
    let before = head_of(&base, "main");
    let state = Arc::new(AppMutex::new(fixture.state));

    let started = std::time::Instant::now();
    let subjects = state.lock().unwrap().cut_sync_subjects(&project_id);
    let synced = sync_before_cut(&subjects, None).unwrap();
    let took = started.elapsed();

    assert!(took < CUT_FETCH_DEADLINE, "the cut waited {took:?}");
    assert!(!smudge_started.exists(), "the cut started the checkout");
    assert_eq!(head_of(&base, "main"), before);
    assert_eq!(cut_warnings(&synced), Vec::<String>::new());
    assert_eq!(
        synced[0].report.outcome,
        SyncOutcome::CheckoutLeft {
            cut_from: head_of(&base, "origin/main")
        }
    );
    state.lock().unwrap().settle_source_syncs(synced, START_MS);

    std::fs::write(base.join(".git/test-smudge-release"), []).unwrap();
    AppState::sync_sources(&state, SyncPass::Requested, START_MS + MINUTE_MS);

    assert!(
        smudge_started.is_file(),
        "the service ran the checkout filter"
    );
    assert_eq!(head_of(&base, "main"), head_of(&base, "origin/main"));
    assert_ne!(head_of(&base, "main"), before);
    assert_eq!(
        std::fs::read_to_string(base.join("a.bin")).unwrap(),
        "payload\n"
    );
    let app = state.lock().unwrap();
    let status = app.projects.get(&project_id).unwrap().sources[0]
        .sync_status
        .clone()
        .unwrap();
    assert_eq!(status.state, SyncState::Synced, "{status:?}");
}

#[test]
fn cut_oid_is_pinned_before_materialization_even_with_sync_off() {
    let mut fixture = fixture();
    let source = fixture
        .state
        .projects
        .source_mut(&fixture.project_id, "source-1")
        .unwrap();
    source.sync_base = Some(false);
    let path = source.path.clone();
    let expected = head_of(&path, "main");
    let subjects = fixture.state.cut_sync_subjects(&fixture.project_id);
    let prepared = sync_before_cut(&subjects, None).unwrap();
    std::fs::write(path.join("later.txt"), "later\n").unwrap();
    git_in(&path, &["add", "."]);
    git_in(&path, &["commit", "-q", "-m", "later"]);
    let source = crate::workspace::WorkspaceSource {
        id: "source-1".into(),
        name: "code".into(),
        mount: "code".into(),
        path,
        is_git: true,
        base_branch: "main".into(),
    };
    assert_eq!(cut_start(&prepared, &source), Some(expected));
}

#[test]
fn cut_aliases_of_a_common_git_directory_do_not_reenter_the_lock() {
    let fixture = fixture();
    let mut alias = fixture.subject(SyncOrigin::Cut);
    alias.source_id = "alias".into();
    let prepared = sync_before_cut(&[fixture.subject(SyncOrigin::Cut), alias], None).unwrap();
    assert_eq!(prepared.len(), 2);
    assert_eq!(prepared[0].start, prepared[1].start);
}

#[test]
fn cut_settlement_does_not_request_sync_for_a_moved_source() {
    let mut fixture = fixture();
    let subject = fixture.subject(SyncOrigin::Cut);
    let cut_from = head_of(&subject.path, "main");
    let replacement = init_repo_named(fixture._dir.path(), "replacement");
    fixture
        .state
        .projects
        .source_mut(&fixture.project_id, "source-1")
        .unwrap()
        .path = replacement;
    fixture.state.settle_source_syncs(
        vec![Synced {
            subject,
            report: SyncReport {
                outcome: SyncOutcome::CheckoutLeft { cut_from },
                ahead: 0,
                behind: 1,
                fetched: true,
            },
            git_observation: None,
            start: None,
            environments: None,
            moves: Vec::new(),
            _filesystem: None,
        }],
        START_MS,
    );
    assert!(
        fixture
            .state
            .source_sync_subjects(SyncPass::Requested, START_MS)
            .is_empty(),
        "settling a saved input queued a sync of the replacement repository"
    );
}

mod publication;
