use super::*;
use crate::git_fixture::git_in;
use crate::reviews::sync::reconcile::tests::Fixture;
use crate::tracker::Actor;

#[test]
fn interrupted_capture_keeps_terminal_receiver_until_recovery_finishes() {
    use crate::reviews::sync::reconcile::recovery::CaptureJournal;
    let fixture = Fixture::new();
    let review = fixture.review();
    let receiver = review.bindings[0].receiving_repository.clone();
    let mut capture = CaptureJournal::acquire(fixture.task_id(), &review.bindings).unwrap();
    capture
        .begin(&fixture.store, &uuid::Uuid::new_v4().to_string())
        .unwrap();
    drop(capture);
    fixture
        .store
        .finish_review(fixture.task_id(), review.version, &Actor::User, "Closed")
        .unwrap();
    std::fs::remove_dir_all(&fixture.request.workspace.root).unwrap();
    let mut worker = Worker::new(fixture.store.clone(), fixture.request.receiver_root.clone());
    worker.turn_after_grace().unwrap();
    assert!(receiver.exists(), "durable recovery must keep its receiver");

    let recovery = CaptureJournal::acquire(fixture.task_id(), &review.bindings).unwrap();
    recovery.recover(&fixture.store, &review.bindings).unwrap();
    drop(recovery);
    worker.turn_after_grace().unwrap();
    assert!(!receiver.exists());
}

#[test]
fn pushed_review_survives_source_gc_then_closes_and_reclaims_its_receiver() {
    let fixture = Fixture::new();
    let head = fixture.commit("workflow.txt");
    fixture.push();
    fixture.sync();
    let review = fixture.review();
    let receiver = review.bindings[0].receiving_repository.clone();

    std::fs::remove_dir_all(&fixture.request.workspace.root).unwrap();
    git_in(&fixture.source, &["worktree", "prune", "--expire", "now"]);
    let source = git2::Repository::open(&fixture.source).unwrap();
    let oid = git2::Oid::from_str(&head).unwrap();
    // Native pushes also advance remote-tracking refs in the shared source DB.
    // Remove every source ref to the disposable review tip before collecting it.
    let mut refs: Vec<_> = source
        .references()
        .unwrap()
        .map(Result::unwrap)
        .filter(|reference| reference.target() == Some(oid))
        .collect();
    for reference in &mut refs {
        reference.delete().unwrap();
    }
    drop(refs);
    drop(source);
    git_in(
        &fixture.source,
        &["reflog", "expire", "--expire=now", "--all"],
    );
    git_in(&fixture.source, &["gc", "--prune=now"]);
    assert!(git2::Repository::open(&fixture.source)
        .unwrap()
        .find_commit(oid)
        .is_err());

    let receiving = git2::Repository::open_bare(&receiver).unwrap();
    let tree = receiving.find_commit(oid).unwrap().tree().unwrap();
    let object = tree
        .get_name("workflow.txt")
        .unwrap()
        .to_object(&receiving)
        .unwrap();
    assert_eq!(object.as_blob().unwrap().content(), b"workflow.txt\n");
    git_in(&receiver, &["fsck", "--full"]);

    fixture
        .store
        .finish_review(fixture.task_id(), review.version, &Actor::User, "Abandoned")
        .unwrap();
    let mut worker = Worker::new(fixture.store.clone(), fixture.request.receiver_root.clone());
    worker.turn_after_grace().unwrap();
    assert!(!receiver.exists());
}

#[test]
fn a_closed_review_keeps_its_commits_while_its_drive_is_away() {
    let fixture = Fixture::new();
    let head = git2::Oid::from_str(&fixture.commit("workflow.txt")).unwrap();
    fixture.push();
    fixture.sync();
    let review = fixture.review();
    let binding = &review.bindings[0];
    let receiver = binding.receiving_repository.clone();
    let retained = || {
        git2::Repository::open_bare(&receiver).is_ok_and(|store| store.find_commit(head).is_ok())
    };
    fixture
        .store
        .finish_review(fixture.task_id(), review.version, &Actor::User, "Closed")
        .unwrap();
    // Checkouts in a workspace location are locked when they are made.
    let checkout = binding.working_repository.to_str().unwrap();
    git_in(&binding.source_repository, &["worktree", "lock", checkout]);
    let root = &fixture.request.workspace.root;
    let away = root.with_extension("away");
    std::fs::rename(root, &away).unwrap();
    let mut worker = Worker::new(fixture.store.clone(), fixture.request.receiver_root.clone());
    worker.turn_after_grace().unwrap();
    assert!(retained(), "the drive is away, not deleted");

    std::fs::rename(&away, root).unwrap();
    worker.turn_after_grace().unwrap();
    assert!(retained(), "the drive came back");

    std::fs::remove_dir_all(root).unwrap();
    git_in(
        &binding.source_repository,
        &["worktree", "unlock", checkout],
    );
    worker.turn_after_grace().unwrap();
    assert!(!receiver.exists(), "a deleted workspace releases it");
}
