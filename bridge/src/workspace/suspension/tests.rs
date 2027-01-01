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
        row.suspension = Some(record.clone());
        publish(&guard, &row).unwrap();
        record.create_area(&guard).unwrap();
        row.suspension = Some(record.clone());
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
    for commit in [false, true] {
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
fn suspension_recovers_when_restart_lands_between_two_directory_moves() {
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

    let Prepared { mut record, .. } = fixture.prepare();
    let boundary = fixture.boundary();
    let guard = boundary.validate().unwrap();
    let area = record.area().unwrap();
    let mut row = fixture.row.clone();
    row.status = WorkspaceStatus::RecoveryBlocked;
    row.locked = true;
    row.suspension = Some(record.clone());
    publish(&guard, &row).unwrap();
    record.create_area(&guard).unwrap();
    row.suspension = Some(record.clone());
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
    assert!(second.path.join("README.md").is_file());

    let recovered = fixture.read_after_restart();
    assert_eq!(recovered.status, WorkspaceStatus::Ready);
    assert_eq!(
        fs::read(fixture.root.join("source/.env")).unwrap(),
        b"protected"
    );
    assert!(second.path.join("README.md").is_file());
    assert!(!fixture.root.join(area).exists());
}
