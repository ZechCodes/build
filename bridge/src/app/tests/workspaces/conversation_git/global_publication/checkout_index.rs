use super::*;
use crate::app::facts::checkout_work;
use crate::app::read_view::ReadView;
use crate::harness::{AgentStatus, SessionStatusSnapshot};

const CLOCK: &str = "2026-01-01T00:00:00Z";

fn warm(app: &mut AppState) {
    let projects = app
        .capture_project_snapshot_observations()
        .into_iter()
        .map(|row| (row.project_id.clone(), row.render()))
        .collect();
    app.install_project_snapshot_observations(projects);
    app.warm_snapshot_observations_for_test();
    app.publish_all_snapshot_projection();
}

fn install_scan(
    app: &mut AppState,
    index: usize,
    worktrees: Vec<crate::worktree::ExternalWorktree>,
) {
    let project = app.projects.at(index).id.clone();
    app.projects.at_mut(index).is_git = true;
    app.board.diff_mut().register_project(project.clone());
    app.board.diff_mut().store_entry_for_adapter(
        crate::app::board_index::DiffCacheEntry::ExternalScan {
            project_id: project,
            worktrees,
        },
        std::time::Instant::now(),
    );
}

fn checkout_row(view: &ReadView, id: &str) -> Value {
    let board = view.get_owned("board.list", "").unwrap();
    let row = board["external_worktrees"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["worktree_id"] == id)
        .unwrap();
    assert_eq!(view.facts.state_for_test(id).unwrap().leaf(), Some(row));
    row.clone()
}

fn measure_publication(app: &AppState) -> (work_counts::Counts, checkout_work::Counts) {
    let ((published, publication), checkout) =
        checkout_work::measure(|| work_counts::measure(|| app.publish_task_snapshot_projection()));
    assert!(published);
    (publication, checkout)
}

fn assert_reference(
    app: &AppState,
    candidate: &ReadView,
    checkouts: &[crate::worktree::ExternalWorktree],
) {
    app.publish_snapshot_projection();
    let full = app.read_view.load();
    assert_eq!(
        candidate.get_owned("board.list", "").unwrap()["external_worktrees"],
        full.get_owned("board.list", "").unwrap()["external_worktrees"]
    );
    for checkout in checkouts {
        assert_eq!(
            checkout_row(candidate, &checkout.id),
            checkout_row(&full, &checkout.id)
        );
        assert_eq!(
            candidate.facts.checkout_scope_for_test(&checkout.id),
            full.facts.checkout_scope_for_test(&checkout.id)
        );
    }
}

fn stable_checkout_work(size: usize) -> (work_counts::Counts, checkout_work::Counts) {
    let (tmp, mut app, _) = ownership_fixture(0, false);
    let rows = (0..size)
        .map(|index| checkout(tmp.path().join(format!("checkout-{index}")), index))
        .collect::<Vec<_>>();
    let changing = &rows[0];
    let (sender, status) =
        tokio::sync::watch::channel(SessionStatusSnapshot::new(AgentStatus::Waiting));
    app.session_registry.test_insert_tab(
        crate::app::TabKey::agent(&changing.path, "external-agent"),
        dictated_agent_tab(
            &changing.path,
            "external-owner",
            "external-agent",
            DictatedSession::reporting(AgentStatus::Waiting).watching_status(status),
        ),
    );
    install_scan(&mut app, 0, rows.clone());
    warm(&mut app);
    let old = app.read_view.load();
    let old_row = checkout_row(&old, &changing.id);
    assert_eq!(old_row["agent_working"], false);
    assert_eq!(old_row["can_finish"], true);

    sender.send_replace(SessionStatusSnapshot::new(AgentStatus::Working));
    app.board.attention_mut().restore_entity_clocks(
        changing.id.clone(),
        CLOCK.into(),
        CLOCK.into(),
        CLOCK.into(),
        "review".into(),
    );
    app.board.attention_mut().replace_entry(
        &changing.id,
        crate::attention::Attention {
            last_interaction_at: Some(CLOCK.into()),
            resume_at: Some(CLOCK.into()),
            ..Default::default()
        },
    );
    let counts = measure_publication(&app);
    let accepted = app.read_view.load();
    let row = checkout_row(&accepted, &changing.id);
    assert_eq!(row["agent_working"], true);
    assert_eq!(row["can_finish"], false);
    assert_eq!(row["attention"]["resume_at"], CLOCK);
    assert_eq!(row["attention"]["interacted"], true);
    assert_eq!(checkout_row(&old, &changing.id), old_row);
    assert_reference(&app, &accepted, &rows);
    counts
}

#[test]
fn checkout_publication_reuses_rows_and_subjects_with_fresh_working_and_attention() {
    let counts = [4, 64].map(stable_checkout_work);
    for (publication, checkout) in counts {
        eprintln!("checkout publication work: {publication:?}, {checkout:?}");
        assert_eq!(publication.external_candidates, 0);
        assert_eq!(checkout.rows, 1, "only the live working row changed");
        assert_eq!(
            checkout.subjects, 0,
            "stable checkout scopes need no new subjects"
        );
    }
}

#[test]
fn checkout_publication_preserves_duplicate_winners_when_the_first_scan_changes() {
    let (tmp, mut app, _) = ownership_fixture(0, false);
    let shared = checkout(tmp.path().join("shared"), 0);
    let other = tmp.path().join("second");
    std::fs::create_dir(&other).unwrap();
    app.add_project(other, "other-base".into());
    let mut late = shared.clone();
    late.head_subject = "second occurrence".into();
    install_scan(&mut app, 0, vec![shared.clone()]);
    install_scan(&mut app, 1, vec![late.clone()]);
    warm(&mut app);

    let accepted = app.read_view.load();
    assert_eq!(
        checkout_row(&accepted, &shared.id)["head_subject"],
        shared.head_subject
    );
    let external = accepted.get_owned("board.list", "").unwrap()["external_worktrees"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(external, vec![checkout_row(&accepted, &shared.id); 2]);
    assert_eq!(
        accepted.facts.checkout_scope_for_test(&shared.id),
        Some((shared.path.clone(), Some("other-base".into())))
    );

    install_scan(&mut app, 0, Vec::new());
    let (publication, _) = measure_publication(&app);
    assert!(
        publication.external_candidates > 0,
        "modified source must rebuild its index"
    );
    let next = app.read_view.load();
    assert_eq!(
        checkout_row(&next, &shared.id)["head_subject"],
        late.head_subject
    );
    assert_reference(&app, &next, &[late]);
}

#[test]
fn checkout_index_refreshes_age_and_removals_without_a_new_scan_generation() {
    let (tmp, mut app, _) = ownership_fixture(0, false);
    let observed = checkout(tmp.path().join("checkout-aging"), 0);
    install_scan(&mut app, 0, vec![observed.clone()]);
    warm(&mut app);
    let project = app.projects.at(0).id.clone();
    let generation = app
        .board
        .diff()
        .external_scan_cache(&project)
        .unwrap()
        .changed_at;

    let mut aged = observed.clone();
    aged.head_age_seconds += 60;
    assert!(app
        .board
        .diff_mut()
        .note_worktree_appeared(&project, aged.clone())
        .is_empty());
    assert_eq!(
        app.board
            .diff()
            .external_scan_cache(&project)
            .unwrap()
            .changed_at,
        generation
    );
    assert!(measure_publication(&app).0.external_candidates > 0);
    let accepted = app.read_view.load();
    assert_eq!(
        checkout_row(&accepted, &observed.id)["head_age_seconds"],
        aged.head_age_seconds
    );
    assert_reference(&app, &accepted, &[aged]);

    assert!(!app
        .board
        .diff_mut()
        .note_worktree_gone(&project, &observed.path)
        .is_empty());
    assert_eq!(
        app.board
            .diff()
            .external_scan_cache(&project)
            .unwrap()
            .changed_at,
        generation
    );
    measure_publication(&app);
    let removed = app.read_view.load();
    assert!(
        removed.get_owned("board.list", "").unwrap()["external_worktrees"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(removed.facts.state_for_test(&observed.id).is_none());
    assert!(removed
        .facts
        .checkout_scope_for_test(&observed.id)
        .is_none());
    assert_reference(&app, &removed, &[]);
}
