use super::*;
use crate::git_fixture::{git_in, init_repo};
use crate::isolation::{record_branch_teardown, BranchTeardown};
use crate::reviews::model::{ReviewMembership, ReviewMembershipKind, ReviewOpeningRequest};
use crate::store::Store;
use crate::tracker::{Actor, Task};
use crate::workspace::{DirectoryStatus, WorkspaceDirectory, WorkspaceStatus};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

mod preflight;
mod push_routing;

struct Hooks {
    dispatches: AtomicUsize,
    fail_at: Option<OpeningStep>,
    panic_at: Option<OpeningStep>,
    fail_dispatch: bool,
    reserved: bool,
}

impl OpeningHooks for Hooks {
    fn check_workspace(&self, _: &Workspace) -> Result<(), String> {
        if self.reserved {
            Err(crate::reclaim::RESERVED.into())
        } else {
            Ok(())
        }
    }

    fn checkpoint(&self, step: OpeningStep) -> Result<(), String> {
        assert_ne!(self.panic_at, Some(step), "simulated process interruption");
        if self.fail_at == Some(step) {
            Err("injected interruption".into())
        } else {
            Ok(())
        }
    }

    fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
        Ok(())
    }

    fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
        self.dispatches.fetch_add(1, Ordering::SeqCst);
        if self.fail_dispatch {
            return Err("reviewer unavailable".into());
        }
        Ok(())
    }
}

fn hooks() -> Hooks {
    Hooks {
        dispatches: AtomicUsize::new(0),
        fail_at: None,
        panic_at: None,
        fail_dispatch: false,
        reserved: false,
    }
}

fn request(home: &Path, source: &Path) -> OpenReviewRequest {
    let root = home.join("workspace");
    std::fs::create_dir_all(&root).unwrap();
    let checkout = root.join("repo");
    git_in(
        source,
        &[
            "worktree",
            "add",
            "-b",
            "build/work",
            checkout.to_str().unwrap(),
        ],
    );
    record_branch_teardown(&checkout, BranchTeardown::DeletesBranch).unwrap();
    let workspace = Workspace {
        id: "workspace-1".into(),
        project_id: "project-1".into(),
        name: "Changes".into(),
        root,
        status: WorkspaceStatus::Ready,
        archived_at: None,
        isolation: Default::default(),
        managed: true,
        created_by_agent: false,
        waiting_for_name: false,
        locked: false,
        resumed_at_ms: None,
        auto_suspend_disabled: false,
        last_automatic_suspension: None,
        suspension: None,
        directories: vec![WorkspaceDirectory {
            id: "directory-1".into(),
            source_id: "source-1".into(),
            name: "Source".into(),
            path: checkout,
            source_path: source.into(),
            is_git: true,
            branch: Some("build/work".into()),
            base_branch: "main".into(),
            effective_isolation: Some(Default::default()),
            finished_head: None,
            added: None,
            status: DirectoryStatus::Ready,
            error: None,
        }],
    };
    crate::workspace::persist_review_workspace(&workspace).unwrap();
    OpenReviewRequest {
        project_path: source.to_str().unwrap().into(),
        request_id: "open-1".into(),
        receiver_root: home.join("receivers"),
        request: ReviewOpeningRequest {
            author: None,
            for_task_id: None,
            workspace_id: workspace.id.clone(),
            title: "Improve review flow".into(),
            description: "Review committed changes".into(),
            creator: Actor::User,
            reviewer: None,
            directories: vec![ReviewMembership {
                directory_id: "directory-1".into(),
                source_id: "source-1".into(),
                kind: ReviewMembershipKind::Git,
                reason: None,
            }],
            base_branches: BTreeMap::from([("directory-1".into(), "refs/heads/main".into())]),
        },
        workspace,
    }
}

#[test]
fn open_preserves_dirty_index_and_files_and_lost_reply_returns_same_task() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let checkout = &request.workspace.directories[0].path;
    std::fs::write(checkout.join("README.md"), "staged\n").unwrap();
    git_in(checkout, &["add", "README.md"]);
    std::fs::write(checkout.join("README.md"), "unstaged\n").unwrap();
    std::fs::write(checkout.join("new.txt"), "untracked\n").unwrap();
    let index_before = std::fs::read(
        crate::isolation::checkout_git_dir(checkout)
            .unwrap()
            .join("index"),
    )
    .unwrap();
    let first = open(&store, &request, &hooks()).unwrap();
    let second = open(&store, &request, &hooks()).unwrap();
    assert_eq!(first.review, second.review);
    assert_eq!(first.task.id, second.task.id);
    assert_eq!(first.review.snapshots.len(), 1);
    assert_eq!(
        first.review.snapshots[0].directories[0].uncommitted_files,
        Some(2)
    );
    assert_eq!(
        std::fs::read(checkout.join("README.md")).unwrap(),
        b"unstaged\n"
    );
    assert_eq!(
        std::fs::read(
            crate::isolation::checkout_git_dir(checkout)
                .unwrap()
                .join("index")
        )
        .unwrap(),
        index_before
    );
    let repo = git2::Repository::open(checkout).unwrap();
    assert!(repo.find_reference("refs/heads/build/work").is_ok());
    assert!(repo
        .head()
        .unwrap()
        .name()
        .unwrap()
        .starts_with("refs/heads/review/1-"));
    assert_eq!(
        crate::isolation::branch_teardown(checkout).unwrap(),
        BranchTeardown::KeepsBranch
    );
}

#[test]
fn simultaneous_open_returns_one_task_and_snapshot() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let start = std::sync::Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            start.wait();
            open(&store, &request, &hooks())
        });
        let second = scope.spawn(|| {
            start.wait();
            open(&store, &request, &hooks())
        });
        [
            first.join().unwrap().unwrap(),
            second.join().unwrap().unwrap(),
        ]
    });
    assert_eq!(results[0].task.id, results[1].task.id);
    assert_eq!(results[0].review.snapshots.len(), 1);
    assert_eq!(
        store
            .list_tracker_tasks(&request.project_path, Default::default())
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn reclaim_reservation_refuses_before_reserving_a_task_or_creating_refs() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.reserved = true;
    assert!(open(&store, &request, &checks)
        .unwrap_err()
        .contains(crate::reclaim::RESERVED));
    assert!(store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .is_none());
}

macro_rules! checkpoint_tests {
    ($module:ident, $check:ident; $($case:ident => $step:ident),+ $(,)?) => {
        mod $module {
            use super::{OpeningStep, $check};

            $(
                #[test]
                fn $case() {
                    $check(OpeningStep::$step);
                }
            )+
        }
    };
}

checkpoint_tests!(
    every_opening_checkpoint_recovers_after_store_reopen_without_an_orphan_task,
    assert_checkpoint_recovers_after_store_reopen;
    reserved => Reserved,
    planned => Planned,
    receiver_created => ReceiverCreated,
    branch_created => BranchCreated,
    remote_configured => RemoteConfigured,
    ref_received => RefReceived,
    snapshot_pinned => SnapshotPinned,
    workspace_recorded => WorkspaceRecorded,
    published => Published,
);

fn assert_checkpoint_recovers_after_store_reopen(step: OpeningStep) {
    let (home, source) = init_repo();
    let db = home.path().join("db");
    let store = Store::new(&db).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.panic_at = Some(step);
    assert!(
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| open(
            &store, &request, &checks
        )))
        .is_err(),
        "{step:?}"
    );
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    let published = step == OpeningStep::Published;
    assert_eq!(
        store.load_tracker_task(&opening.task.id).unwrap().is_some(),
        published,
        "{step:?}"
    );
    drop(store);
    let store = Store::new(&db).unwrap();
    interrupt_unfinished(&store).unwrap();
    let resumed =
        open(&store, &request, &hooks()).unwrap_or_else(|error| panic!("{step:?}: {error}"));
    assert_eq!(resumed.task.id, opening.task.id, "{step:?}");
    assert_eq!(resumed.review.snapshots.len(), 1);
    assert_eq!(
        store
            .list_tracker_tasks(&request.project_path, Default::default())
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn failed_reviewer_dispatch_is_visible_and_retries_without_reopening() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let mut request = request(home.path(), &source);
    request.request.reviewer = Some(crate::tracker::Assignee::ProjectAgent);
    let mut checks = hooks();
    checks.fail_dispatch = true;
    let saved = open(&store, &request, &checks).unwrap();
    assert!(matches!(
        saved.reviewer_dispatch,
        ReviewerDispatch::Failed { .. }
    ));
    assert_eq!(checks.dispatches.load(Ordering::SeqCst), 1);
    let replay = open(&store, &request, &checks).unwrap();
    assert_eq!(replay.task.id, saved.task.id);
    assert_eq!(checks.dispatches.load(Ordering::SeqCst), 1);
    let checks = hooks();
    let delivered = retry_reviewer_dispatch(&store, &request, &checks).unwrap();
    assert_eq!(delivered.reviewer_dispatch, ReviewerDispatch::Delivered);
    assert_eq!(delivered.task.id, saved.task.id);
    retry_reviewer_dispatch(&store, &request, &checks).unwrap();
    assert_eq!(checks.dispatches.load(Ordering::SeqCst), 1);
}

#[test]
fn cancel_restores_original_branch_and_teardown_and_keeps_other_remote_settings() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let checkout = &request.workspace.directories[0].path;
    git_in(
        checkout,
        &["remote", "add", "build-review", "/an/existing/remote"],
    );
    let mut checks = hooks();
    checks.fail_at = Some(OpeningStep::RefReceived);
    assert!(open(&store, &request, &checks).is_err());
    let planned = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    assert_ne!(planned.bindings[0].remote_name, "build-review");
    let cancelled = cancel(&store, &request, &hooks()).unwrap();
    assert_eq!(cancelled.state, ReviewOpeningState::Cancelled);
    let repo = git2::Repository::open(checkout).unwrap();
    assert_eq!(repo.head().unwrap().name(), Some("refs/heads/build/work"));
    assert!(repo
        .find_reference(&planned.bindings[0].dedicated_branch_ref)
        .is_err());
    assert_eq!(
        repo.find_remote("build-review").unwrap().url(),
        Some("/an/existing/remote")
    );
    assert_eq!(
        crate::isolation::branch_teardown(checkout).unwrap(),
        BranchTeardown::DeletesBranch
    );
    assert!(store
        .load_tracker_task(&cancelled.task.id)
        .unwrap()
        .is_none());
    let mut other = request;
    other.request_id = "open-2".into();
    assert!(open(&store, &other, &hooks()).is_ok());
}

#[test]
fn retry_and_cancel_refuse_a_replaced_workspace_directory() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let mut request = request(home.path(), &source);
    let original_path = request.workspace.directories[0].path.clone();
    let mut checks = hooks();
    checks.fail_at = Some(OpeningStep::RefReceived);
    assert!(open(&store, &request, &checks).is_err());
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    let replacement = request.workspace.root.join("replacement");
    git_in(
        &source,
        &[
            "worktree",
            "add",
            "-b",
            "build/replacement",
            replacement.to_str().unwrap(),
        ],
    );
    request.workspace.directories[0].path = replacement.clone();
    for error in [
        open(&store, &request, &hooks()).unwrap_err(),
        cancel(&store, &request, &hooks()).unwrap_err(),
    ] {
        assert!(error.contains("placement changed"), "{error}");
    }
    let original = git2::Repository::open(&original_path).unwrap();
    assert_eq!(
        original.head().unwrap().name(),
        Some(opening.bindings[0].dedicated_branch_ref.as_str())
    );
    assert!(original
        .find_remote(&opening.bindings[0].remote_name)
        .is_ok());
    let replacement = git2::Repository::open(replacement).unwrap();
    assert_eq!(
        replacement.head().unwrap().name(),
        Some("refs/heads/build/replacement")
    );
    assert!(store.load_tracker_task(&opening.task.id).unwrap().is_none());
    request.workspace.directories[0].path = original_path;
    assert_eq!(
        open(&store, &request, &hooks()).unwrap().task.id,
        opening.task.id
    );
}

#[test]
fn cancel_retains_an_externally_advanced_branch_and_the_recoverable_claim() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.fail_at = Some(OpeningStep::RefReceived);
    assert!(open(&store, &request, &checks).is_err());
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    let checkout = &opening.bindings[0].working_repository;
    std::fs::write(checkout.join("new.txt"), "new commit\n").unwrap();
    git_in(checkout, &["add", "new.txt"]);
    git_in(checkout, &["commit", "-m", "external work"]);
    let head = git2::Repository::open(checkout)
        .unwrap()
        .head()
        .unwrap()
        .target()
        .unwrap();
    assert!(cancel(&store, &request, &hooks()).is_err());
    let repo = git2::Repository::open(checkout).unwrap();
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert!(repo.find_remote(&opening.bindings[0].remote_name).is_ok());
    assert_eq!(
        store
            .load_review_opening(&request.project_path, &request.request_id)
            .unwrap()
            .unwrap()
            .state,
        ReviewOpeningState::Failed
    );
}

#[test]
fn shared_repository_directories_get_distinct_branches_and_remote_aliases() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let mut request = request(home.path(), &source);
    let checkout = request.workspace.root.join("second");
    git_in(
        &source,
        &[
            "worktree",
            "add",
            "-b",
            "build/second",
            checkout.to_str().unwrap(),
        ],
    );
    record_branch_teardown(&checkout, BranchTeardown::DeletesBranch).unwrap();
    let mut directory = request.workspace.directories[0].clone();
    directory.id = "directory-2".into();
    directory.source_id = "source-2".into();
    directory.path = checkout;
    directory.branch = Some("build/second".into());
    request.workspace.directories.push(directory);
    request.request.directories.push(ReviewMembership {
        directory_id: "directory-2".into(),
        source_id: "source-2".into(),
        kind: ReviewMembershipKind::Git,
        reason: None,
    });
    request
        .request
        .base_branches
        .insert("directory-2".into(), "refs/heads/main".into());
    crate::workspace::persist_review_workspace(&request.workspace).unwrap();
    let saved = open(&store, &request, &hooks()).unwrap();
    assert_eq!(saved.review.bindings.len(), 2);
    let first = &saved.review.bindings[0];
    let second = &saved.review.bindings[1];
    assert_ne!(first.dedicated_branch_ref, second.dedicated_branch_ref);
    assert_ne!(first.remote_name, second.remote_name);
    assert_eq!(first.receiving_repository, second.receiving_repository);
}

#[test]
fn separate_clone_publishes_to_the_same_source_receiver_and_survives_workspace_removal() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let mut request = request(home.path(), &source);
    let linked = request.workspace.directories[0].path.clone();
    git_in(&source, &["worktree", "remove", linked.to_str().unwrap()]);
    git_in(
        &source,
        &[
            "clone",
            "--no-local",
            source.to_str().unwrap(),
            linked.to_str().unwrap(),
        ],
    );
    crate::git_fixture::configure_repo(&linked);
    git_in(&linked, &["switch", "-c", "build/clone"]);
    crate::isolation::write_rift_marker(&linked, &source).unwrap();
    record_branch_teardown(&linked, BranchTeardown::DeletesBranch).unwrap();
    request.workspace.directories[0].branch = Some("build/clone".into());
    request.workspace.directories[0].effective_isolation = Some(crate::isolation::Isolation::Rift);
    crate::workspace::persist_review_workspace(&request.workspace).unwrap();
    let receiver = receivers::plan_receiver(&source, &request.receiver_root).unwrap();
    let saved = open(&store, &request, &hooks()).unwrap();
    assert_eq!(saved.review.bindings[0].receiving_repository, receiver.path);
    assert_ne!(
        saved.review.snapshots[0].directories[0].common_git_dir,
        Some(linked.join(".git"))
    );
    std::fs::remove_dir_all(&request.workspace.root).unwrap();
    let replay = open(&store, &request, &hooks()).unwrap();
    assert_eq!(replay.task.id, saved.task.id);
    let repository = git2::Repository::open_bare(&receiver.path).unwrap();
    let head = git2::Oid::from_str(
        saved.review.snapshots[0].directories[0]
            .head
            .as_ref()
            .unwrap(),
    )
    .unwrap();
    assert!(repository.find_commit(head).is_ok());
    assert!(!receiver.path.join("objects/info/alternates").exists());
}

#[test]
fn database_refusal_after_setup_leaves_no_published_task_and_retry_uses_the_reservation() {
    struct FailingPublication<'a>(&'a Store);
    impl OpeningHooks for FailingPublication<'_> {
        fn check_workspace(&self, _: &Workspace) -> Result<(), String> {
            Ok(())
        }
        fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
            Ok(())
        }
        fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
            panic!("dispatch before publish")
        }
        fn checkpoint(&self, step: OpeningStep) -> Result<(), String> {
            if step == OpeningStep::WorkspaceRecorded {
                self.0.fail_next_write();
            }
            Ok(())
        }
    }
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    assert!(open(&store, &request, &FailingPublication(&store)).is_err());
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    assert!(store.load_tracker_task(&opening.task.id).unwrap().is_none());
    assert!(store.load_review(&opening.task.id).unwrap().is_none());
    let saved = open(&store, &request, &hooks()).unwrap();
    assert_eq!(saved.task.id, opening.task.id);
}

checkpoint_tests!(
    every_unpublished_checkpoint_can_be_cancelled_and_releases_its_claim,
    assert_unpublished_checkpoint_can_be_cancelled;
    reserved => Reserved,
    planned => Planned,
    receiver_created => ReceiverCreated,
    branch_created => BranchCreated,
    remote_configured => RemoteConfigured,
    ref_received => RefReceived,
    snapshot_pinned => SnapshotPinned,
    workspace_recorded => WorkspaceRecorded,
);

fn assert_unpublished_checkpoint_can_be_cancelled(step: OpeningStep) {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.fail_at = Some(step);
    assert!(open(&store, &request, &checks).is_err(), "{step:?}");
    let cancelled =
        cancel(&store, &request, &hooks()).unwrap_or_else(|error| panic!("{step:?}: {error}"));
    assert_eq!(cancelled.state, ReviewOpeningState::Cancelled);
    assert!(store
        .load_tracker_task(&cancelled.task.id)
        .unwrap()
        .is_none());
    assert!(store
        .load_workspace_review_summary(&request.workspace.id)
        .unwrap()
        .is_none());
    store
        .reserve_review_opening(
            &request.project_path,
            "after-cancel",
            request.request.clone(),
        )
        .unwrap();
}

#[test]
fn durable_branch_reservation_adds_a_stable_collision_suffix_before_git_preparation() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.fail_at = Some(OpeningStep::Planned);
    assert!(open(&store, &request, &checks).is_err());
    let reserved = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    let binding = &reserved.bindings[0];
    assert!(!binding.receiving_repository.exists());
    assert_eq!(
        store
            .review_branch_owner(&binding.repository_id, &binding.dedicated_branch_ref)
            .unwrap(),
        Some(reserved.task.id)
    );
    let preview = preview_branches(&store, &request, 1, "another-task").unwrap();
    assert_ne!(
        preview[0].dedicated_branch_ref,
        binding.dedicated_branch_ref
    );
    assert!(preview[0]
        .dedicated_branch_ref
        .starts_with(&binding.dedicated_branch_ref));
    assert_eq!(
        preview_branches(&store, &request, 1, "another-task").unwrap(),
        preview
    );
    assert!(!binding.receiving_repository.exists());
}

#[test]
fn explicit_history_deletion_releases_receiver_head_base_and_target_pins() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let saved = open(&store, &request, &hooks()).unwrap();
    let repository =
        git2::Repository::open_bare(&saved.review.bindings[0].receiving_repository).unwrap();
    assert_eq!(
        repository
            .references_glob("refs/build/reviews/*")
            .unwrap()
            .count(),
        3
    );
    super::super::service::delete_project_history(&store, &request.project_path).unwrap();
    assert_eq!(
        repository
            .references_glob("refs/build/reviews/*")
            .unwrap()
            .count(),
        0
    );
    assert!(repository
        .find_reference(&saved.review.bindings[0].receiving_ref)
        .is_ok());
    assert!(store.load_review(&saved.task.id).unwrap().is_none());
}

#[test]
fn cancel_preserves_all_setup_and_claim_when_original_branch_has_another_holder() {
    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let request = request(home.path(), &source);
    let mut checks = hooks();
    checks.fail_at = Some(OpeningStep::SnapshotPinned);
    assert!(open(&store, &request, &checks).is_err());
    let opening = store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap();
    let binding = &opening.bindings[0];
    let holder = home.path().join("original-holder");
    git_in(
        &source,
        &["worktree", "add", holder.to_str().unwrap(), "build/work"],
    );
    let working = git2::Repository::open(&binding.working_repository).unwrap();
    let config = std::fs::read(working.commondir().join("config")).unwrap();
    let receiver = git2::Repository::open_bare(&binding.receiving_repository).unwrap();
    let saved_refs = || {
        receiver
            .references()
            .unwrap()
            .map(|reference| {
                let reference = reference.unwrap();
                (
                    reference.name().unwrap().to_owned(),
                    reference.target().unwrap(),
                )
            })
            .collect::<BTreeMap<_, _>>()
    };
    let refs = saved_refs();
    assert_eq!(
        refs.keys()
            .filter(|name| name.starts_with("refs/build/reviews/"))
            .count(),
        3
    );
    let error = cancel(&store, &request, &hooks()).unwrap_err();
    assert!(
        error.contains("original") && error.contains("build/work"),
        "{error}"
    );
    assert_eq!(
        working.head().unwrap().name(),
        Some(binding.dedicated_branch_ref.as_str())
    );
    assert!(working
        .find_reference(&binding.dedicated_branch_ref)
        .is_ok());
    assert_eq!(
        std::fs::read(working.commondir().join("config")).unwrap(),
        config
    );
    assert_eq!(saved_refs(), refs);
    assert_eq!(
        crate::isolation::branch_teardown(&binding.working_repository).unwrap(),
        BranchTeardown::KeepsBranch
    );
    assert!(store
        .load_review_opening(&request.project_path, &request.request_id)
        .unwrap()
        .unwrap()
        .state
        .is_claiming_workspace());
    assert!(store
        .reserve_review_opening(
            &request.project_path,
            "competing-request",
            request.request.clone()
        )
        .is_err());
    git_in(&source, &["worktree", "remove", holder.to_str().unwrap()]);
    let cancelled = cancel(&store, &request, &hooks()).unwrap();
    assert_eq!(cancelled.state, ReviewOpeningState::Cancelled);
    assert_eq!(
        working.head().unwrap().name(),
        Some("refs/heads/build/work")
    );
}

#[cfg(target_os = "linux")]
#[test]
fn opening_drop_unlocks_while_a_forked_child_retains_the_fd() {
    use crate::git_fixture::inherited_fd::{assert_cloexec, InheritedFdChild};
    let (home, source) = init_repo();
    let request = request(home.path(), &source);
    let held = journal::lock(&request).unwrap();
    assert_cloexec(&held);
    let _child = InheritedFdChild::hold();
    drop(held);
    let file = std::fs::File::open(request.receiver_root.join("operations/opening.lock")).unwrap();
    let replacement = file.try_lock();
    assert!(
        replacement.is_ok(),
        "completed opening lease survived in a forked child"
    );
    file.unlock().unwrap();
}

#[test]
fn workspace_checks_in_review_opening_run_outside_the_source_lock() {
    struct CheckSource;

    impl OpeningHooks for CheckSource {
        fn check_workspace(&self, workspace: &Workspace) -> Result<(), String> {
            let source = &workspace.directories[0].source_path;
            assert!(
                crate::source_sync::SyncLock::acquire(source, std::time::Duration::ZERO).is_some(),
                "the workspace callback may acquire the app mutex"
            );
            Ok(())
        }

        fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
            Ok(())
        }

        fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let asked = request(home.path(), &source);
    open(&store, &asked, &CheckSource).unwrap();
}

#[test]
fn opening_revalidates_a_source_edit_that_settled_before_git_admission() {
    check_opening_registry_change(true);
}

#[test]
fn opening_retries_after_an_unrelated_registry_write() {
    check_opening_registry_change(false);
}

fn check_opening_registry_change(repoint: bool) {
    use std::cell::Cell;
    use std::time::Duration;

    struct ChangeAfterCheck<'a> {
        store: &'a Store,
        repoint: bool,
        branch_created: Cell<bool>,
        changed: Cell<bool>,
        captured: Cell<i64>,
        checked_after_change: Cell<bool>,
        remote_configured: Cell<bool>,
    }

    impl OpeningHooks for ChangeAfterCheck<'_> {
        fn check_workspace(&self, workspace: &Workspace) -> Result<(), String> {
            if self.changed.get() {
                self.checked_after_change.set(true);
                if self.repoint {
                    return Err("conflict: review source placement changed".into());
                }
            }
            let generation = self.store.device_dirty_generation().unwrap();
            self.captured.set(generation);
            if self.branch_created.get() && !self.changed.replace(true) {
                let (lock, waited) = crate::source_sync::SyncLock::acquire(
                    &workspace.directories[0].source_path,
                    Duration::ZERO,
                )
                .expect("source lock is free after the opening's workspace check");
                assert!(!waited);
                let (kind, key) = if self.repoint {
                    ("registry", "lifecycle")
                } else {
                    ("project", "unrelated")
                };
                let writer = self.store.writer();
                assert!(writer.device_registry_generation().unwrap().is_none());
                let dirty = writer.mark_sync_dirty(kind, key, 1).unwrap();
                writer
                    .reconcile_sync_dirty(kind, key, dirty, None, 1)
                    .unwrap();
                assert!(writer.device_registry_generation().unwrap().is_none());
                drop(lock);
            }
            Ok(())
        }

        fn source_placement_current(&self) -> Result<bool, String> {
            Ok(self.store.device_dirty_generation().unwrap() == self.captured.get())
        }

        fn checkpoint(&self, step: OpeningStep) -> Result<(), String> {
            if step == OpeningStep::BranchCreated {
                self.branch_created.set(true);
            }
            if step == OpeningStep::RemoteConfigured {
                self.remote_configured.set(true);
                assert!(
                    self.checked_after_change.get(),
                    "configuration used a stale check"
                );
            }
            Ok(())
        }

        fn workspace_changed(&self, _: &Workspace) -> Result<(), String> {
            Ok(())
        }

        fn dispatch_reviewer(&self, _: &Task, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    let (home, source) = init_repo();
    let store = Store::new(home.path().join("db")).unwrap();
    let asked = request(home.path(), &source);
    let hooks = ChangeAfterCheck {
        store: &store,
        repoint,
        branch_created: Cell::new(false),
        changed: Cell::new(false),
        captured: Cell::new(0),
        checked_after_change: Cell::new(false),
        remote_configured: Cell::new(false),
    };
    let result = open(&store, &asked, &hooks);
    assert!(hooks.changed.get());
    if repoint {
        assert!(result.unwrap_err().contains("source placement changed"));
        assert!(!hooks.remote_configured.get());
    } else {
        result.unwrap();
        assert!(hooks.remote_configured.get());
    }
}
