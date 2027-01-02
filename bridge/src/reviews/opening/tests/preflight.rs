use super::*;
use std::sync::mpsc::{Receiver, Sender};
use std::time::Duration;

struct PublicationGate {
    step: OpeningStep,
    arrived: Sender<()>,
    resume: Receiver<()>,
}

impl OpeningHooks for PublicationGate {
    fn check_workspace(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }

    fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }

    fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
        Ok(())
    }

    fn checkpoint(&self, step: OpeningStep) -> Result<(), String> {
        if step == self.step {
            self.arrived.send(()).map_err(|error| error.to_string())?;
            self.resume
                .recv_timeout(Duration::from_secs(20))
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }
}

#[test]
fn opening_refuses_base_move_while_waiting_for_the_writer() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let (repository, original, next) = next_base(&source);
    let error = during_publication(
        &store,
        &request,
        OpeningStep::BeforeMetadataWrite,
        |resume| {
            let writer = store.writer_for_test();
            resume.send(()).unwrap();
            repository
                .reference("refs/heads/main", next, true, "fixture base moved")
                .unwrap();
            drop(writer);
        },
    )
    .unwrap_err();
    assert!(error.contains("source base changed"), "{error}");
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    assert_eq!(opening.state, ReviewOpeningState::Failed);
    assert!(store.load_review(&opening.task.id).unwrap().is_none());
    let binding = &opening.bindings[0];
    let receiver = git2::Repository::open_bare(&binding.receiving_repository).unwrap();
    let actual = receiver.refname_to_id(&binding.receiving_ref).unwrap();
    assert_eq!(
        binding.last_received_head.as_deref(),
        Some(actual.to_string().as_str())
    );
    let snapshot_id = format!("opening-{}", opening.task.id);
    let prefix =
        crate::reviews::capture::pin_prefix(&opening.task.id, &snapshot_id, &binding.directory_id)
            .unwrap();
    assert!(matches!(
        receiver.find_reference(&format!("{prefix}/target")),
        Err(error) if error.code() == git2::ErrorCode::NotFound
    ));

    let retried = open(&store, &request, &hooks()).unwrap();
    assert_eq!(retried.task.id, opening.task.id);
    let saved = store.load_review(&retried.task.id).unwrap().unwrap();
    assert_snapshot_pins(&saved, original, original, next);
}

#[test]
fn opening_keeps_the_checked_snapshot_when_base_moves_after_the_writer_check() {
    let (home, source) = init_repo();
    let db = home.path().join("db");
    let store = Store::new(&db).unwrap();
    let request = request(home.path(), &source);
    let (repository, original, next) = next_base(&source);
    let opened = during_publication(
        &store,
        &request,
        OpeningStep::MetadataRefsChecked,
        |resume| {
            let connection = rusqlite::Connection::open(db.join(crate::store::DB_FILE)).unwrap();
            connection.busy_timeout(Duration::ZERO).unwrap();
            let competing_writer = connection.execute_batch("BEGIN IMMEDIATE");
            if competing_writer.is_ok() {
                connection.execute_batch("ROLLBACK").unwrap();
            }
            repository
                .reference("refs/heads/main", next, true, "fixture base moved")
                .unwrap();
            resume.send(()).unwrap();
            assert_eq!(
                competing_writer.unwrap_err().sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
        },
    )
    .unwrap();
    let saved = store.load_review(&opened.task.id).unwrap().unwrap();
    assert_snapshot_pins(&saved, original, original, original);
    assert_eq!(repository.refname_to_id("refs/heads/main").unwrap(), next);
}

fn assert_snapshot_pins(
    review: &Review,
    expected_head: git2::Oid,
    expected_base: git2::Oid,
    expected_target: git2::Oid,
) {
    let binding = &review.bindings[0];
    let snapshot = &review.snapshots[0];
    let receiver = git2::Repository::open_bare(&binding.receiving_repository).unwrap();
    let prefix =
        crate::reviews::capture::pin_prefix(&review.task_id, &snapshot.id, &binding.directory_id)
            .unwrap();
    let pin = |name| receiver.refname_to_id(&format!("{prefix}/{name}")).unwrap();
    let head = pin("head");
    let base = pin("base");
    assert_eq!(head, expected_head);
    assert_eq!(
        head,
        receiver.refname_to_id(&binding.receiving_ref).unwrap()
    );
    assert_eq!(
        binding.last_received_head.as_deref(),
        Some(head.to_string().as_str())
    );
    assert_eq!(base, expected_base);
    assert_eq!(pin("target"), expected_target);
    assert_eq!(
        snapshot.directories[0].head.as_deref(),
        Some(head.to_string().as_str())
    );
    assert_eq!(
        snapshot.directories[0].base.as_ref().unwrap().oid,
        base.to_string()
    );
}

fn next_base(source: &Path) -> (git2::Repository, git2::Oid, git2::Oid) {
    let repository = git2::Repository::open(source).unwrap();
    let original = repository.refname_to_id("refs/heads/main").unwrap();
    let next = {
        let prior = repository.find_commit(original).unwrap();
        let tree = prior.tree().unwrap();
        let signature = repository.signature().unwrap();
        repository
            .commit(
                None,
                &signature,
                &signature,
                "Next fixture base",
                &tree,
                &[&prior],
            )
            .unwrap()
    };
    (repository, original, next)
}

fn during_publication(
    store: &Store,
    request: &OpenReviewRequest,
    step: OpeningStep,
    at_gate: impl FnOnce(Sender<()>),
) -> Result<OpenedReview, String> {
    let (arrived, reached) = std::sync::mpsc::channel();
    let (resume, released) = std::sync::mpsc::channel();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            open(
                store,
                request,
                &PublicationGate {
                    step,
                    arrived,
                    resume: released,
                },
            )
        });
        reached.recv_timeout(Duration::from_secs(20)).unwrap();
        at_gate(resume);
        worker.join().unwrap()
    })
}

#[test]
fn initially_missing_base_leaves_the_checkout_intact_and_can_retry_after_restoration() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let mut request = request(home.path(), &source);
    request
        .request
        .base_branches
        .insert("directory-1".into(), "refs/heads/missing-base".into());
    let checkout = &request.workspace.directories[0].path;
    let repository = git2::Repository::open(checkout).unwrap();
    let original = repository.head().unwrap().target().unwrap();
    let error = open(&store, &request, &hooks()).unwrap_err();
    assert!(error.contains("base unavailable"), "{error}");
    let failed = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    assert_eq!(failed.state, ReviewOpeningState::Failed);
    assert!(failed.bindings.is_empty());
    assert!(store.load_tracker_task(&failed.task.id).unwrap().is_none());
    assert_eq!(
        repository.head().unwrap().name(),
        Some("refs/heads/build/work")
    );
    assert_eq!(repository.head().unwrap().target(), Some(original));
    assert_eq!(
        crate::isolation::branch_teardown(checkout).unwrap(),
        BranchTeardown::DeletesBranch
    );
    assert!(repository
        .references_glob("refs/heads/review/*")
        .unwrap()
        .next()
        .is_none());

    git_in(&source, &["branch", "missing-base", "main"]);
    let opened = open(&store, &request, &hooks()).unwrap();
    assert_eq!(opened.task.id, failed.task.id);
    assert_eq!(opened.review.snapshots.len(), 1);
}

#[test]
fn current_checkout_refuses_rebase_cherry_pick_and_revert_before_any_setup() {
    for operation in [
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
    ] {
        let (home, source) = init_repo();
        let store = Store::new(home.path().join("db")).unwrap();
        let request = request(home.path(), &source);
        let checkout = &request.workspace.directories[0].path;
        let repository = git2::Repository::open(checkout).unwrap();
        let original = repository.head().unwrap().target().unwrap();
        std::fs::write(checkout.join("README.md"), "staged\n").unwrap();
        git_in(checkout, &["add", "README.md"]);
        std::fs::write(checkout.join("README.md"), "unstaged\n").unwrap();
        let index_before = std::fs::read(repository.path().join("index")).unwrap();
        let marker = repository.path().join(operation);
        if operation.starts_with("rebase-") {
            std::fs::create_dir(&marker).unwrap();
            std::fs::write(marker.join("head-name"), "refs/heads/build/work\n").unwrap();
        } else {
            std::fs::write(&marker, format!("{original}\n")).unwrap();
        }

        let error = open(&store, &request, &hooks()).unwrap_err();
        assert!(
            error.contains("Git operation in progress"),
            "{operation}: {error}"
        );
        assert_eq!(
            repository.head().unwrap().name(),
            Some("refs/heads/build/work")
        );
        assert_eq!(
            std::fs::read(repository.path().join("index")).unwrap(),
            index_before
        );
        assert_eq!(
            std::fs::read(checkout.join("README.md")).unwrap(),
            b"unstaged\n"
        );
        assert!(marker.exists());
        assert!(repository
            .references_glob("refs/heads/review/*")
            .unwrap()
            .next()
            .is_none());
        let failed = store
            .load_review_opening(&request.project_path, &request.request_id)
            .unwrap()
            .unwrap();
        assert!(failed.bindings.is_empty());
        assert!(store.load_tracker_task(&failed.task.id).unwrap().is_none());
        assert_eq!(
            crate::isolation::branch_teardown(checkout).unwrap(),
            BranchTeardown::DeletesBranch
        );
    }
}
