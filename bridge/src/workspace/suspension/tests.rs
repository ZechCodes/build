use super::*;
use crate::git_fixture::{git_in, init_repo_named};
use crate::workspace::{Isolation, WorkspaceRegistry, WorkspaceSource};

struct Fixture {
    _temp: tempfile::TempDir,
    storage: PathBuf,
    root: PathBuf,
    row: Workspace,
}

impl Fixture {
    fn new() -> Self {
        let temporary = tempfile::tempdir().unwrap();
        let storage = temporary.path().join("workspaces");
        let source = init_repo_named(temporary.path(), "source");
        fs::write(source.join(".gitignore"), ".env\n__pycache__/\n").unwrap();
        git_in(&source, &["add", ".gitignore"]);
        git_in(&source, &["commit", "-m", "Local files"]);
        let mut registry = WorkspaceRegistry::empty(&storage);
        let sources = [WorkspaceSource {
            id: "source-1".into(),
            name: "Source".into(),
            mount: "source".into(),
            path: source.clone(),
            is_git: true,
            base_branch: "main".into(),
        }];
        let pending = registry
            .begin_with_isolation("proj-1", "crash", &sources, Isolation::Worktree)
            .unwrap();
        let row = registry
            .provision_unpublished(
                pending,
                &sources,
                Isolation::Worktree,
                |_, checkout, isolation| {
                    git_in(
                        &source,
                        &["worktree", "add", "-b", "crash", checkout.to_str().unwrap()],
                    );
                    Ok((Some("crash".into()), isolation))
                },
            )
            .unwrap();
        let root = row.root.clone();
        fs::write(root.join("source/.env"), "protected").unwrap();
        fs::create_dir(root.join("source/__pycache__")).unwrap();
        fs::write(root.join("source/__pycache__/compiled.pyc"), "generated").unwrap();
        Self {
            _temp: temporary,
            storage,
            root,
            row,
        }
    }

    fn boundary(&self) -> WorkspaceBoundary {
        let registry = WorkspaceRegistry::load(&self.storage).unwrap();
        boundary(&self.row, registry.storage_anchor_for(&self.root)).unwrap()
    }

    fn prepare(&self) -> Prepared {
        let mut blocked = Vec::new();
        let prepared = inspect(
            &self.row,
            &self.boundary(),
            &HashSet::new(),
            &self.root,
            &mut blocked,
            stop(),
        )
        .unwrap();
        assert!(blocked.is_empty(), "{blocked:?}");
        prepared
    }

    fn read_after_restart(&self) -> Workspace {
        WorkspaceRegistry::recover(&self.storage)
            .unwrap()
            .get(&self.row.id)
            .unwrap()
            .clone()
    }
}

fn stop() -> Arc<AtomicBool> {
    Arc::new(AtomicBool::new(false))
}

#[test]
fn suspension_recovers_before_and_after_discard_commit() {
    for committed in [false, true] {
        let fixture = Fixture::new();
        let path = fixture.root.join("source");
        let mut row = fixture.row.clone();
        let Prepared {
            mut record,
            inventories,
        } = fixture.prepare();
        let boundary = fixture.boundary();
        let guard = boundary.validate().unwrap();
        let budget = budget(stop());
        row.locked = true;
        row.status = WorkspaceStatus::RecoveryBlocked;
        row.suspension = Some(Box::new(record.clone()));
        publish(&guard, &row).unwrap();
        record.create_area(&guard).unwrap();
        row.suspension = Some(Box::new(record.clone()));
        publish(&guard, &row).unwrap();
        record.apply_suspend(&guard, &inventories, &budget).unwrap();
        assert!(!path.exists());
        if committed {
            set_phase(&mut row, Phase::Suspended);
            publish(&guard, &row).unwrap();
        }

        let recovered = fixture.read_after_restart();
        if committed {
            assert_eq!(
                recovered.suspension.as_ref().unwrap().phase,
                Phase::Suspended
            );
            assert!(!path.exists());
            assert!(!fixture
                .root
                .join(record.area().unwrap())
                .join("discard-0")
                .exists());
            resume(&recovered, &boundary, stop(), None).unwrap();
            assert!(!path.join("__pycache__").exists());
        } else {
            assert_eq!(recovered.status, WorkspaceStatus::Ready);
            assert!(path.join("__pycache__/compiled.pyc").exists());
        }
        assert_eq!(fs::read(path.join(".env")).unwrap(), b"protected");
    }
}

#[test]
fn suspension_recovers_resume_before_and_after_publishing_checkout() {
    for (commit, rolled_back) in [(false, false), (false, true), (true, false)] {
        let fixture = Fixture::new();
        let boundary = fixture.boundary();
        let guard = boundary.validate().unwrap();
        let mut row = fixture
            .prepare()
            .suspend(&fixture.row, &boundary, stop())
            .unwrap();
        let path = fixture.root.join("source");
        set_phase(&mut row, Phase::Resuming);
        publish(&guard, &row).unwrap();
        apply_resume(&guard, &mut row, &budget(stop())).unwrap();
        assert_eq!(fs::read(path.join(".env")).unwrap(), b"protected");
        if commit {
            set_phase(&mut row, Phase::Resumed);
            publish(&guard, &row).unwrap();
        } else if rolled_back {
            row.suspension
                .clone()
                .unwrap()
                .rollback_resume(&guard, &mut row, &budget(stop()))
                .unwrap();
            assert!(!path.exists());
        }

        let recovered = fixture.read_after_restart();
        if commit {
            assert_eq!(recovered.status, WorkspaceStatus::Ready);
        } else {
            assert_eq!(
                recovered.suspension.as_ref().unwrap().phase,
                Phase::Suspended
            );
            assert!(!path.exists());
            resume(&recovered, &boundary, stop(), None).unwrap();
        }
        assert_eq!(fs::read(path.join(".env")).unwrap(), b"protected");
        assert_eq!(fixture.read_after_restart().status, WorkspaceStatus::Ready);
    }
}

#[test]
fn suspension_restart_rolls_back_a_private_branch_create_and_fast_forward() {
    let fixture = Fixture::new();
    let source = &fixture.row.directories[0].source_path;
    let checkout = &fixture.row.directories[0].path;
    let source_git = git2::Repository::open(source).unwrap();
    let original = source_git.refname_to_id("refs/heads/crash").unwrap();
    git_in(source, &["worktree", "remove", checkout.to_str().unwrap()]);
    git_in(
        source,
        &[
            "clone",
            "--branch",
            "crash",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    git_in(
        checkout,
        &["commit", "--allow-empty", "-m", "Private commit"],
    );
    git_in(checkout, &["branch", "private-side"]);
    let new_tip = git2::Repository::open(checkout)
        .unwrap()
        .refname_to_id("refs/heads/crash")
        .unwrap();

    let Prepared {
        mut record,
        inventories,
    } = fixture.prepare();
    let boundary = fixture.boundary();
    let guard = boundary.validate().unwrap();
    let mut row = fixture.row.clone();
    row.locked = true;
    row.status = WorkspaceStatus::RecoveryBlocked;
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    record.create_area(&guard).unwrap();
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    record
        .apply_suspend(&guard, &inventories, &budget(stop()))
        .unwrap();
    for branch in ["crash", "private-side"] {
        assert!(git::branch_protected(source, branch));
        assert_eq!(
            source_git
                .refname_to_id(&format!("refs/heads/{branch}"))
                .unwrap(),
            new_tip
        );
    }

    assert_eq!(fixture.read_after_restart().status, WorkspaceStatus::Ready);
    assert_eq!(
        source_git.refname_to_id("refs/heads/crash").unwrap(),
        original
    );
    assert!(source_git.refname_to_id("refs/heads/private-side").is_err());
    let local_git = git2::Repository::open(checkout).unwrap();
    for branch in ["crash", "private-side"] {
        assert!(!git::branch_protected(source, branch));
        assert_eq!(
            local_git
                .refname_to_id(&format!("refs/heads/{branch}"))
                .unwrap(),
            new_tip
        );
    }
}

fn fixture_with_two_checkouts() -> (Fixture, PathBuf) {
    let mut fixture = Fixture::new();
    let source = init_repo_named(fixture._temp.path(), "second-source");
    let mut registry = WorkspaceRegistry::load(&fixture.storage).unwrap();
    let second = registry
        .begin_directory(
            &fixture.row.id,
            &WorkspaceSource {
                id: "source-2".into(),
                name: "Second source".into(),
                mount: "additional".into(),
                path: source.clone(),
                is_git: true,
                base_branch: "main".into(),
            },
        )
        .unwrap();
    fixture.row = registry
        .materialize_directory(&fixture.row.id, &second.id, |pending| {
            git_in(
                &source,
                &[
                    "worktree",
                    "add",
                    "-b",
                    "also-crash",
                    pending.path.to_str().unwrap(),
                ],
            );
            Ok(crate::workspace::MaterializedDirectory {
                branch: Some("also-crash".into()),
                isolation: Isolation::Worktree,
                source_path: None,
                base_branch: None,
            })
        })
        .unwrap();
    (fixture, second.path)
}

#[test]
fn suspension_recovers_when_restart_lands_between_two_directory_moves() {
    let (fixture, second) = fixture_with_two_checkouts();
    let Prepared { mut record, .. } = fixture.prepare();
    let boundary = fixture.boundary();
    let guard = boundary.validate().unwrap();
    let area = record.area().unwrap();
    let mut row = fixture.row.clone();
    row.status = WorkspaceStatus::RecoveryBlocked;
    row.locked = true;
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    record.create_area(&guard).unwrap();
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    let first = &record.checkouts[0];
    first.git.protect(&record.transaction).unwrap();
    first
        .git
        .lock(&fixture.root.join(&first.mount), &record.lock_reason())
        .unwrap();
    let discard = slot(&area, "discard", 0);
    guard.suspension_move(&first.mount, &discard).unwrap();
    let saved = slot(&area, "saved", 0);
    guard.suspension_mkdir(&saved).unwrap();
    guard
        .suspension_move(&discard.join(".env"), &saved.join(".env"))
        .unwrap();
    assert!(!fixture.root.join("source").exists());
    assert!(second.join("README.md").is_file());

    let recovered = fixture.read_after_restart();
    assert_eq!(recovered.status, WorkspaceStatus::Ready);
    assert_eq!(
        fs::read(fixture.root.join("source/.env")).unwrap(),
        b"protected"
    );
    assert!(second.join("README.md").is_file());
    assert!(!fixture.root.join(area).exists());
}

#[test]
fn suspension_recovers_when_resume_is_interrupted_between_destinations() {
    let (fixture, second) = fixture_with_two_checkouts();
    let first = fixture.root.join("source");
    let second_source = &fixture.row.directories[1].source_path;
    fs::write(second_source.join(".git/info/exclude"), ".local-state\n").unwrap();
    fs::write(second.join(".local-state"), "keep the second checkout").unwrap();
    let boundary = fixture.boundary();
    let guard = boundary.validate().unwrap();
    let mut row = fixture
        .prepare()
        .suspend(&fixture.row, &boundary, stop())
        .unwrap();
    set_phase(&mut row, Phase::Resuming);
    publish(&guard, &row).unwrap();
    apply_resume(&guard, &mut row, &budget(stop())).unwrap();

    // Recreate the durable state after only the first checkout was published.
    // The journal still identifies both staging directories by inode.
    let record = row.suspension.as_ref().unwrap();
    let area = record.area().unwrap();
    let second_mount = &record.checkouts[1].mount;
    let second_staging = slot(&area, "restore", 1);
    guard
        .suspension_move(second_mount, &second_staging)
        .unwrap();
    assert_eq!(fs::read(first.join(".env")).unwrap(), b"protected");
    assert!(!second.exists());
    assert_eq!(
        fs::read(fixture.root.join(&second_staging).join(".local-state")).unwrap(),
        b"keep the second checkout"
    );

    let recovered = fixture.read_after_restart();
    assert_eq!(
        recovered.suspension.as_ref().unwrap().phase,
        Phase::Suspended
    );
    assert!(!first.exists());
    assert!(!second.exists());
    assert!(!fixture.root.join(&second_staging).exists());
    for (index, file, contents) in [
        (0, ".env", b"protected".as_slice()),
        (1, ".local-state", b"keep the second checkout".as_slice()),
    ] {
        assert_eq!(
            fs::read(fixture.root.join(slot(&area, "saved", index)).join(file)).unwrap(),
            contents
        );
    }

    let ready = resume(&recovered, &boundary, stop(), None).unwrap();
    assert_eq!(ready.status, WorkspaceStatus::Ready);
    assert_eq!(fs::read(first.join(".env")).unwrap(), b"protected");
    assert_eq!(
        fs::read(second.join(".local-state")).unwrap(),
        b"keep the second checkout"
    );
    assert!(!fixture.root.join(area).exists());
}
