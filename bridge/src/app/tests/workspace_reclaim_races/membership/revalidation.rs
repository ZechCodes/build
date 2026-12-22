//! Refuse destruction when the final probe no longer describes the checkout.

use super::*;
use crate::app::tests::{req, tracker_scoped::scoped_tracker_handler, SessionSender};
use std::path::{Path, PathBuf};

const RECLAIM: &str = "workspace.reclaim";
const EDIT: &str = "unsaved external edit\n";

fn start_routed_reclaim(fixture: &Fixture, params: &Value) -> Receiver<Value> {
    let handler = scoped_tracker_handler(&fixture.state);
    let frame = req(RECLAIM, params.clone());
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(handler.call(SessionSender::detached("reclaim-safety"), frame));
    });
    receive
}

fn reserve_sibling(fixture: &Fixture) -> crate::app::scopes::Reservation {
    let owner = OwnerChain {
        workspaces: vec![fixture.independent.clone()],
        ..OwnerChain::project(&fixture.project)
    };
    fixture
        .state
        .scopes()
        .reserve(
            "test.reclaim_sibling",
            ScopeSet::builder()
                .exclusive(&owner, ScopeLevel::Workspace)
                .build(),
            None,
        )
        .unwrap()
}

fn edit_checkout(checkout: &Path) -> PathBuf {
    let file = checkout.join("README.md");
    assert!(file.is_file());
    std::fs::write(&file, EDIT).unwrap();
    assert!(git2::Repository::open(checkout)
        .unwrap()
        .status_file(Path::new("README.md"))
        .unwrap()
        .contains(git2::Status::WT_MODIFIED));
    file
}

pub(super) fn reclaim_events(fixture: &Fixture) -> usize {
    fixture.store.load_tracker_timeline(&fixture.first_task).unwrap()
        .iter().filter(|entry| matches!(
            entry, TimelineEntry::Event(event) if event.kind == TaskEventKind::WorkspaceReclaimed
        )).count()
}

pub(super) fn link_task(fixture: &Fixture, workspace: &str) {
    let linked = fixture
        .start_link(&fixture.first_task, workspace)
        .recv_timeout(ANSWER_TIMEOUT)
        .unwrap();
    assert_eq!(linked["ok"], true, "{linked}");
    assert_eq!(fixture.links(&fixture.first_task), [workspace]);
}

fn checked_probes(
    fixture: &Fixture,
    params: &Value,
) -> crate::app::runtime::deferred::DeferredDone {
    let (reply, measuring) = fixture
        .state
        .lock()
        .unwrap()
        .dispatch_deferring(RECLAIM, params);
    assert!(reply.is_ok(), "{reply:?}");
    next_reclaim_work(&fixture.state, params, measuring.unwrap()).run()
}

fn settle_reclaim(
    fixture: &Fixture,
    params: &Value,
    mut done: crate::app::runtime::deferred::DeferredDone,
) -> Result<Value, String> {
    loop {
        let next = fixture
            .state
            .lock()
            .unwrap()
            .apply_deferred_stage(RECLAIM, params, done);
        match next {
            DeferredNext::Again(job) => done = job.run(),
            DeferredNext::Answered(result) => return result,
        }
    }
}

#[test]
fn reclaim_keeps_an_edit_while_its_removal_runs_beside_a_sibling() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let (gate, probe) = OffLockGate::new();
    let (removal_gate, removal) = OffLockGate::new();
    {
        let mut app = fixture.state.lock().unwrap();
        app.reclaim_probe_gate = Some(gate);
        app.off_lock_gate = Some(removal_gate);
    }
    let reclaiming = start_routed_reclaim(&fixture, &params);
    probe.wait_for_arrival();
    probe.release();
    probe.wait_for_arrival();
    // Admission already ran; the unrelated sibling does not hold final settlement.
    let sibling = reserve_sibling(&fixture);
    probe.release();
    removal.wait_for_arrival();
    let edited = edit_checkout(&checkout);
    removal.release();
    drop(sibling);

    let refusal = reclaiming.recv_timeout(ANSWER_TIMEOUT).unwrap();
    assert_eq!(refusal["ok"], false, "{refusal}");
    assert!(refusal["error"]
        .as_str()
        .unwrap()
        .contains("uncommitted changes"));
    assert_eq!(std::fs::read_to_string(edited).unwrap(), EDIT);
}

#[test]
fn reclaim_keeps_an_edit_after_removal_handoff() {
    let fixture = Fixture::new();
    link_task(&fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let lifecycle = crate::reclaim::LifecycleRecord {
        size_bytes: Some(1024),
        ..Default::default()
    };
    fixture
        .state
        .lock()
        .unwrap()
        .workspace_lifecycle
        .insert(fixture.root.clone(), lifecycle.clone());

    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let removing = fixture
        .state
        .lock()
        .unwrap()
        .apply_deferred_stage(RECLAIM, &params, measured);
    let DeferredNext::Again(removing) = removing else {
        panic!("expected the removal worker");
    };
    assert!(fixture
        .state
        .lock()
        .unwrap()
        .checkout_removal_blocks_writers(&checkout));
    let edited = edit_checkout(&checkout);

    let answer = settle_reclaim(&fixture, &params, removing.run());
    assert!(answer.unwrap_err().contains("uncommitted changes"));
    assert_eq!(std::fs::read_to_string(edited).unwrap(), EDIT);
    let app = fixture.state.lock().unwrap();
    assert_eq!(app.workspaces.get(&fixture.root).unwrap().root, root);
    assert_eq!(app.workspace_lifecycle.get(&fixture.root), Some(&lifecycle));
    assert!(!app.checkout_removal_blocks_writers(&checkout));
    assert_eq!(reclaim_events(&fixture), 0);
}

fn checkout_with_reclaim_history(
    fixture: &Fixture,
) -> (PathBuf, PathBuf, crate::reclaim::LifecycleRecord) {
    link_task(fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let lifecycle = crate::reclaim::LifecycleRecord {
        size_bytes: Some(1024),
        ..Default::default()
    };
    fixture
        .state
        .lock()
        .unwrap()
        .workspace_lifecycle
        .insert(fixture.root.clone(), lifecycle.clone());
    (root, checkout, lifecycle)
}

fn assert_reclaim_preserved(
    fixture: &Fixture,
    root: &Path,
    checkout: &Path,
    lifecycle: &crate::reclaim::LifecycleRecord,
) {
    let app = fixture.state.lock().unwrap();
    assert_eq!(app.workspaces.get(&fixture.root).unwrap().root, root);
    assert_eq!(app.workspace_lifecycle.get(&fixture.root), Some(lifecycle));
    assert!(!app.checkout_removal_blocks_writers(checkout));
    assert_eq!(reclaim_events(fixture), 0);
}

#[test]
fn reclaim_removes_the_file_after_a_write_through_a_preopened_descriptor() {
    use std::io::Write;

    let fixture = Fixture::new();
    let (root, checkout, _) = checkout_with_reclaim_history(&fixture);
    let file = checkout.join("README.md");
    let mut writer = std::fs::OpenOptions::new()
        .append(true)
        .open(&file)
        .unwrap();
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let original_file = file.clone();
    crate::app::workspaces::before_reclaim_cleanup_for_test(move |probed_root| {
        assert!(!original_file.exists());
        assert!(probed_root.is_dir());
        writer.write_all(EDIT.as_bytes()).unwrap();
        writer.sync_all().unwrap();
    });

    let answer = settle_reclaim(&fixture, &params, measured).unwrap();
    assert_eq!(answer["deleted"], true);
    assert!(!root.exists());
    assert_reclaim_completed(&fixture, &checkout);
}

fn assert_reclaim_completed(fixture: &Fixture, checkout: &Path) {
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_none());
    assert!(!app.workspace_lifecycle.contains_key(&fixture.root));
    assert!(!app.checkout_removal_blocks_writers(checkout));
    assert_eq!(reclaim_events(fixture), 1);
}

#[test]
fn reclaim_keeps_a_path_based_save_between_the_worker_probe_and_cleanup() {
    let collision = path_save_collision();
    assert_collision_trees(&collision);
    let storage = collision.root.parent().unwrap().parent().unwrap();
    let mut reopened = crate::workspace::WorkspaceRegistry::load(storage).unwrap();
    let blocked = reopened
        .get(&collision.fixture.root)
        .expect("the staged workspace remains discoverable after reload");
    assert_eq!(blocked.id, collision.fixture.root);
    assert_eq!(
        blocked.status,
        crate::workspace::WorkspaceStatus::RecoveryBlocked
    );
    assert_eq!(blocked.root, collision.staged);
    assert_eq!(
        blocked.directories[0].path,
        collision.staged.join(&collision.relative)
    );
    let manifest = collision.staged.join(crate::workspace::MANIFEST_FILE);
    let manifest_before = std::fs::read(&manifest).unwrap();
    let retry = reopened.claim_retry(&collision.fixture.root);
    assert!(
        retry.is_err(),
        "staged recovery row admitted retry: {retry:?}"
    );
    let rename = reopened.rename(&collision.fixture.root, "rewritten recovery");
    assert!(
        rename.is_err(),
        "staged recovery row admitted rename: {rename:?}"
    );
    let lock = reopened.set_locked(&collision.fixture.root, true);
    assert!(lock.is_err(), "staged recovery row admitted lock: {lock:?}");
    assert_eq!(std::fs::read(&manifest).unwrap(), manifest_before);
    let reloaded = crate::workspace::WorkspaceRegistry::load(storage).unwrap();
    let blocked_again = reloaded
        .get(&collision.fixture.root)
        .expect("the staged workspace remains discoverable after refused mutations");
    assert_eq!(blocked_again.id, collision.fixture.root);
    assert_eq!(
        blocked_again.status,
        crate::workspace::WorkspaceStatus::RecoveryBlocked
    );
    assert_eq!(blocked_again.root, collision.staged);
    assert_collision_trees(&collision);
    assert_reclaim_preserved(
        &collision.fixture,
        &collision.root,
        &collision.checkout,
        &collision.lifecycle,
    );
}

struct PathSaveCollision {
    fixture: Fixture,
    root: PathBuf,
    checkout: PathBuf,
    lifecycle: crate::reclaim::LifecycleRecord,
    staged: PathBuf,
    relative: PathBuf,
    original: Vec<u8>,
    manifest: Vec<u8>,
}

fn path_save_collision() -> PathSaveCollision {
    let fixture = Fixture::new();
    let (root, checkout, lifecycle) = checkout_with_reclaim_history(&fixture);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let save_at = checkout.clone();
    let relative = checkout.strip_prefix(&root).unwrap().to_path_buf();
    let original = std::fs::read(checkout.join("README.md")).unwrap();
    crate::app::workspaces::before_reclaim_cleanup_for_test(move |_| {
        save_at_original_path(&save_at);
    });
    let refusal = settle_reclaim(&fixture, &params, measured).unwrap_err();
    let (_, staged) = refusal.split_once("Staged workspace: ").unwrap();
    let staged = PathBuf::from(staged);
    let manifest = std::fs::read(staged.join(crate::workspace::MANIFEST_FILE)).unwrap();
    PathSaveCollision {
        fixture,
        root,
        checkout,
        lifecycle,
        staged,
        relative,
        original,
        manifest,
    }
}

fn assert_collision_trees(collision: &PathSaveCollision) {
    assert_eq!(
        std::fs::read(collision.staged.join(&collision.relative).join("README.md")).unwrap(),
        collision.original
    );
    assert_eq!(
        std::fs::read_to_string(collision.checkout.join("README.md")).unwrap(),
        EDIT,
        "the recreated original tree changed"
    );
    assert_eq!(
        std::fs::read(collision.staged.join(crate::workspace::MANIFEST_FILE)).unwrap(),
        collision.manifest,
        "the staged manifest changed"
    );
}

fn remove_collision_directory(collision: &PathSaveCollision) -> Value {
    let directory_id = collision
        .fixture
        .state
        .lock()
        .unwrap()
        .workspaces
        .get(&collision.fixture.root)
        .unwrap()
        .directories[0]
        .id
        .clone();
    super::super::call(
        &collision.fixture.state,
        "workspace.remove_directory",
        json!({
            "workspace_id": collision.fixture.root,
            "directory_id": directory_id,
        }),
    )
}

#[test]
fn reclaim_collision_blocks_directory_removal_before_registry_reload() {
    let collision = path_save_collision();

    let refused = remove_collision_directory(&collision);

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_collision_trees(&collision);
}

#[test]
fn reclaim_collision_blocks_directory_removal_after_registry_reload() {
    let collision = path_save_collision();
    let storage = collision.root.parent().unwrap().parent().unwrap();
    collision.fixture.state.lock().unwrap().workspaces =
        crate::workspace::WorkspaceRegistry::load(storage).unwrap();

    let refused = remove_collision_directory(&collision);

    assert_eq!(refused["ok"], false, "{refused:?}");
    assert_collision_trees(&collision);
}

fn save_at_original_path(checkout: &Path) {
    std::fs::create_dir_all(checkout).unwrap();
    std::fs::write(checkout.join("README.md"), EDIT).unwrap();
}

#[test]
fn reclaim_keeps_a_save_after_the_last_destination_check() {
    let fixture = Fixture::new();
    let (_, checkout, _) = checkout_with_reclaim_history(&fixture);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let save_at = checkout.clone();
    crate::app::workspaces::before_reclaim_unlink_for_test(move || {
        save_at_original_path(&save_at);
    });

    let answer = settle_reclaim(&fixture, &params, measured).unwrap();
    assert_eq!(answer["deleted"], true);
    assert_eq!(
        std::fs::read_to_string(checkout.join("README.md")).unwrap(),
        EDIT
    );
    assert_reclaim_completed(&fixture, &checkout);
}

#[test]
fn reclaim_keeps_a_replacement_between_the_worker_probe_and_cleanup() {
    use std::os::unix::fs::MetadataExt;

    let fixture = Fixture::new();
    let (root, checkout, lifecycle) = checkout_with_reclaim_history(&fixture);
    let root_inode = std::fs::metadata(&root).unwrap().ino();
    let relative = checkout.strip_prefix(&root).unwrap().to_path_buf();
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let parked = fixture._home.path().join("previous-checkout");
    let previous = parked.clone();
    crate::app::workspaces::before_reclaim_cleanup_for_test(move |probed_root| {
        let probed_checkout = probed_root.join(relative);
        std::fs::rename(&probed_checkout, &previous).unwrap();
        std::fs::create_dir(&probed_checkout).unwrap();
        std::fs::write(probed_checkout.join("replacement.txt"), EDIT).unwrap();
    });

    let answer = settle_reclaim(&fixture, &params, measured);
    assert!(
        answer.is_err(),
        "reclaim accepted a replacement after the worker probe: {answer:?}"
    );
    assert_eq!(std::fs::metadata(&root).unwrap().ino(), root_inode);
    assert!(parked.join("README.md").is_file());
    assert_eq!(
        std::fs::read_to_string(checkout.join("replacement.txt")).unwrap(),
        EDIT
    );
    assert_reclaim_preserved(&fixture, &root, &checkout, &lifecycle);
}

#[test]
fn reclaim_refuses_a_checkout_redirected_after_handoff_without_staging() {
    use std::os::unix::fs::{symlink, MetadataExt};

    let fixture = Fixture::new();
    let (root, checkout, lifecycle) = checkout_with_reclaim_history(&fixture);
    {
        // Keep the linked alias on the root, so the worker must check the
        // target checkout itself to see the redirection.
        let mut app = fixture.state.lock().unwrap();
        let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
        alias.directories.clear();
        app.workspaces.install_shared_workspace(Arc::new(alias));
    }
    let root_inode = std::fs::metadata(&root).unwrap().ino();
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let DeferredNext::Again(removing) = fixture
        .state
        .lock()
        .unwrap()
        .apply_deferred_stage(RECLAIM, &params, measured)
    else {
        panic!("expected the removal worker");
    };
    let parked = fixture._home.path().join("parked-checkout");
    std::fs::rename(&checkout, &parked).unwrap();
    let outside = fixture._home.path().join("other-checkout");
    save_at_original_path(&outside);
    symlink(&outside, &checkout).unwrap();

    let refusal = settle_reclaim(&fixture, &params, removing.run()).unwrap_err();
    assert!(refusal.contains("cleanup refused"), "{refusal}");
    assert_eq!(std::fs::metadata(&root).unwrap().ino(), root_inode);
    assert_eq!(std::fs::read_link(&checkout).unwrap(), outside);
    assert_eq!(
        std::fs::read_to_string(outside.join("README.md")).unwrap(),
        EDIT
    );
    assert!(parked.join("README.md").is_file());
    assert_reclaim_preserved(&fixture, &root, &checkout, &lifecycle);
    assert!(!fixture
        .state
        .lock()
        .unwrap()
        .workspaces
        .storage_anchor_for(&root)
        .checkout_cleanup_started(&root)
        .unwrap());
}

#[test]
fn reclaim_keeps_a_late_link_to_a_distinct_root_sharing_the_checkout() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    {
        let mut app = fixture.state.lock().unwrap();
        let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
        alias.root = fixture._home.path().join("distinct-workspace-root");
        std::fs::create_dir(&alias.root).unwrap();
        app.record_snapshot_root_observation(&alias.root, &alias.root);
        assert_eq!(alias.directories[0].path, checkout);
        app.workspaces.install_shared_workspace(Arc::new(alias));
        app.publish_read_metadata();
    }

    assert_late_link_preserved(&fixture, &fixture.alias, &checkout);
}

fn assert_late_link_preserved(fixture: &Fixture, alias: &str, checkout: &Path) {
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(fixture, &params);
    link_task(fixture, alias);
    let answer = settle_reclaim(fixture, &params, measured);
    assert!(answer.is_err(), "{answer:?}");
    assert!(checkout.join("README.md").is_file());
    assert_eq!(fixture.links(&fixture.first_task), [alias]);
    let app = fixture.state.lock().unwrap();
    assert!(app.workspaces.get(&fixture.root).is_some());
    assert!(app.workspaces.get(alias).is_some());
    assert!(!app.checkout_removal_blocks_writers(checkout));
    assert_eq!(reclaim_events(fixture), 0);
}

fn assert_symlink_link_preserved(observed: bool) {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (_, outside_checkout) = root_and_checkout(&fixture.state, &fixture.independent);
    std::fs::rename(
        &outside_checkout,
        fixture._home.path().join("parked-checkout"),
    )
    .unwrap();
    std::os::unix::fs::symlink(&checkout, &outside_checkout).unwrap();
    {
        let mut app = fixture.state.lock().unwrap();
        if observed {
            app.record_snapshot_root_observation(
                &outside_checkout,
                &outside_checkout.canonicalize().unwrap(),
            );
            app.publish_read_metadata();
            assert_eq!(app.cached_snapshot_root(&outside_checkout), checkout);
        } else {
            assert_eq!(
                app.cached_snapshot_root(&outside_checkout),
                outside_checkout
            );
        }
    }
    assert_late_link_preserved(&fixture, &fixture.independent, &outside_checkout);
}

#[test]
fn reclaim_keeps_a_late_link_through_an_observed_checkout_symlink() {
    assert_symlink_link_preserved(true);
}

#[test]
fn reclaim_keeps_a_late_link_through_an_unobserved_checkout_symlink() {
    assert_symlink_link_preserved(false);
}

#[test]
fn reclaim_removes_an_unchanged_checkout_and_records_success_once() {
    let fixture = Fixture::new();
    link_task(&fixture, &fixture.alias);
    super::super::finish(&fixture.state, &fixture.first_task);
    let (root, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);
    let answer = settle_reclaim(&fixture, &params, measured).unwrap();
    assert_eq!(answer["deleted"], true);
    assert!(!root.exists() && !checkout.exists());
    assert_eq!(reclaim_events(&fixture), 1);
}

#[test]
fn reclaim_keeps_a_contained_root_with_a_checkout_outside_the_boundary() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let (_, outside) = root_and_checkout(&fixture.state, &fixture.independent);
    {
        let mut app = fixture.state.lock().unwrap();
        let mut alias = app.workspaces.get(&fixture.alias).unwrap().clone();
        let mut external = alias.directories[0].clone();
        external.id = "external-checkout".into();
        external.path = outside.clone();
        alias.directories.push(external);
        app.workspaces.install_shared_workspace(Arc::new(alias));
        app.publish_read_metadata();
    }
    assert_late_link_preserved(&fixture, &fixture.alias, &checkout);
    assert!(outside.join(".git").exists());
}

#[test]
fn reclaim_keeps_an_unpushed_commit_after_the_final_read() {
    let fixture = Fixture::new();
    let (_, checkout) = root_and_checkout(&fixture.state, &fixture.root);
    let params = json!({"workspace_id": fixture.root});
    let measured = checked_probes(&fixture, &params);

    std::fs::write(checkout.join("late.txt"), "late\n").unwrap();
    super::super::git_in(&checkout, &["add", "late.txt"]);
    super::super::git_in(&checkout, &["commit", "-m", "late work"]);

    let answer = settle_reclaim(&fixture, &params, measured);
    assert!(answer.unwrap_err().contains("commits no remote has"));
    assert_eq!(
        std::fs::read_to_string(checkout.join("late.txt")).unwrap(),
        "late\n"
    );
}
