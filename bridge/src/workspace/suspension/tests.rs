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

// ---- review 2205 proofs: each asserts the SAFE behaviour ----
type Gap = Box<dyn FnOnce(&Path)>;
thread_local! { pub(super) static GAP: std::cell::RefCell<Option<Gap>> = const { std::cell::RefCell::new(None) }; }
thread_local! { pub(super) static RETAINED_MOVED: std::cell::RefCell<Option<Gap>> = const { std::cell::RefCell::new(None) }; }

fn try_suspend(fixture: &Fixture) -> Result<Workspace> {
    let mut blocked = Vec::new();
    let prepared = inspect(
        &fixture.row,
        &fixture.boundary(),
        &HashSet::new(),
        &fixture.root,
        &mut blocked,
        stop(),
    )?;
    if !blocked.is_empty() {
        return Err(format!("{blocked:?}"));
    }
    prepared.suspend(&fixture.row, &fixture.boundary(), stop())
}
fn back(fixture: &Fixture, row: &Workspace) -> Result<Workspace> {
    resume(row, &fixture.boundary(), stop(), None)
}

#[test]
fn suspension_space_excludes_shared_extents_and_counts_private_output() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let output = checkout.join("__pycache__");
    fs::create_dir(&output).unwrap();
    let shared = source.join("shared-output");
    fs::write(&shared, vec![42; 4 << 20]).unwrap();
    let clone = std::process::Command::new("cp")
        .arg("--reflink=always")
        .arg(&shared)
        .arg(output.join("shared"))
        .output()
        .unwrap();
    if !clone.status.success() {
        eprintln!("reflinks unavailable in the test directory");
        return;
    }
    fs::write(output.join("private"), vec![17; 1 << 20]).unwrap();
    let preview = f.prepare().space();
    assert!(
        (1 << 20..2 << 20).contains(&preview.freed_bytes),
        "{preview:?}"
    );
    let suspended = try_suspend(&f).unwrap();
    let actual = suspended.suspension.as_ref().unwrap().space;
    assert!(
        (1 << 20..2 << 20).contains(&actual.freed_bytes),
        "{actual:?}"
    );
    assert_eq!(
        actual.before_bytes,
        actual.retained_bytes + actual.freed_bytes
    );
    assert_eq!(fs::metadata(&shared).unwrap().len(), 4 << 20);
}

#[test]
fn suspension_space_excludes_source_hardlinks_in_preview_and_result() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let output = checkout.join("__pycache__");
    fs::create_dir(&output).unwrap();
    let shared = source.join("shared-output");
    fs::write(&shared, vec![42; 2 << 20]).unwrap();
    fs::hard_link(&shared, output.join("shared")).unwrap();
    fs::write(output.join("private"), vec![17; 1 << 20]).unwrap();

    let preview = f.prepare().space();
    let suspended = try_suspend(&f).unwrap();
    let actual = suspended.suspension.as_ref().unwrap().space;
    for space in [preview, actual] {
        assert!((1 << 20..2 << 20).contains(&space.freed_bytes), "{space:?}");
        assert_eq!(space.before_bytes, space.retained_bytes + space.freed_bytes);
    }
    assert_eq!(fs::metadata(shared).unwrap().len(), 2 << 20);
}

#[test]
fn suspension_space_counts_internal_output_hardlinks_once() {
    let f = Fixture::new();
    let (_, checkout) = private(&f);
    let output = checkout.join("__pycache__");
    fs::create_dir(&output).unwrap();
    let baseline = f.prepare().space();
    let data = output.join("data");
    fs::write(&data, vec![42; 2 << 20]).unwrap();
    fs::hard_link(&data, output.join("alias")).unwrap();

    let preview = f.prepare().space();
    let size = f
        .boundary()
        .validate()
        .unwrap()
        .size_on_disk(&budget(stop()))
        .unwrap();
    assert_eq!(size.bytes, preview.before_bytes);
    assert!((2 << 20..3 << 20).contains(&(preview.freed_bytes - baseline.freed_bytes)));
    let suspended = try_suspend(&f).unwrap();
    let actual = suspended.suspension.as_ref().unwrap().space;
    assert_eq!(preview.freed_bytes, actual.freed_bytes);
    assert_eq!(preview.before_bytes, actual.before_bytes);
    assert!(!output.exists());
}

#[test]
fn suspension_space_counts_a_hardlinked_file_as_kept_if_any_link_stays() {
    let f = Fixture::new();
    let (_, checkout) = private(&f);
    let output = checkout.join("__pycache__");
    fs::create_dir(&output).unwrap();
    let baseline = f.prepare().space();
    let local = checkout.join(".env");
    fs::write(&local, vec![42; 2 << 20]).unwrap();
    fs::hard_link(&local, output.join("alias")).unwrap();

    let preview = f.prepare().space();
    assert!((2 << 20..3 << 20).contains(&(preview.retained_bytes - baseline.retained_bytes)));
    assert!(preview.freed_bytes.abs_diff(baseline.freed_bytes) < 1 << 20);
    let suspended = try_suspend(&f).unwrap();
    let actual = suspended.suspension.as_ref().unwrap().space;
    assert_eq!(preview.freed_bytes, actual.freed_bytes);
    assert_eq!(preview.retained_bytes, actual.retained_bytes);
    back(&f, &suspended).unwrap();
    assert_eq!(fs::metadata(local).unwrap().len(), 2 << 20);
    assert!(!output.exists());
}

#[test]
fn suspension_refuses_a_hardlink_edit_after_its_retained_name_moves() {
    let f = Fixture::new();
    let (_, checkout) = private(&f);
    let output = checkout.join("__pycache__");
    fs::create_dir(&output).unwrap();
    let local = checkout.join(".env");
    fs::write(&local, b"original").unwrap();
    fs::hard_link(&local, output.join("alias")).unwrap();
    RETAINED_MOVED.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(|discard| {
            let alias = discard.join("__pycache__/alias");
            let last_modified = fs::metadata(&alias).unwrap().modified().unwrap();
            fs::write(&alias, b"new data").unwrap();
            fs::File::open(alias)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(last_modified))
                .unwrap();
        }));
    });
    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("changed after the final move"), "{error}");
    assert_eq!(fs::read(local).unwrap(), b"new data");
    assert_eq!(fs::read(output.join("alias")).unwrap(), b"new data");
    assert!(f.read_after_restart().suspension.is_none());
}

fn private(fixture: &Fixture) -> (PathBuf, PathBuf) {
    let source = fixture.row.directories[0].source_path.clone();
    let checkout = fixture.row.directories[0].path.clone();
    git_in(
        &source,
        &["worktree", "remove", "--force", checkout.to_str().unwrap()],
    );
    git_in(
        &source,
        &[
            "clone",
            "--branch",
            "crash",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    (source, checkout)
}
fn rev(path: &Path, what: &str) -> String {
    git2::Repository::open(path)
        .unwrap()
        .revparse_single(what)
        .unwrap()
        .id()
        .to_string()
}
fn has(path: &Path, oid: &str) -> bool {
    git2::Repository::open(path)
        .unwrap()
        .find_object(git2::Oid::from_str(oid).unwrap(), None)
        .is_ok()
}

#[test]
fn r2205_a1_untracked_file_written_after_status() {
    let f = Fixture::new();
    GAP.with(|g| {
        *g.borrow_mut() = Some(Box::new(|p| {
            fs::write(p.join("notes.txt"), "work").unwrap()
        }))
    });
    match try_suspend(&f) {
        Err(e) => println!("refused: {e}"),
        Ok(row) => {
            back(&f, &row).unwrap();
        }
    }
    assert!(
        f.root.join("source/notes.txt").exists(),
        "LOST untracked file"
    );
}
#[test]
fn r2205_a2_tracked_edit_after_status() {
    let f = Fixture::new();
    GAP.with(|g| {
        *g.borrow_mut() = Some(Box::new(|p| {
            fs::write(p.join(".gitignore"), ".env\n__pycache__/\nedited\n").unwrap()
        }))
    });
    match try_suspend(&f) {
        Err(e) => println!("refused: {e}"),
        Ok(row) => {
            back(&f, &row).unwrap();
        }
    }
    assert!(
        fs::read_to_string(f.root.join("source/.gitignore"))
            .unwrap()
            .contains("edited"),
        "LOST tracked edit"
    );
}
#[test]
fn r2205_a3_private_commit_after_refs_read() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    GAP.with(|g| {
        *g.borrow_mut() = Some(Box::new(|p| {
            git_in(p, &["commit", "--allow-empty", "-m", "late"]);
        }))
    });
    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("different branch or commit"), "{error}");
    assert_eq!(rev(&checkout, "HEAD^"), rev(&source, "main"));
    assert_eq!(rev(&source, "crash"), rev(&source, "main"));
    assert_eq!(f.read_after_restart().status, WorkspaceStatus::Ready);
}
#[test]
fn r2205_b_ignore_disagreement() {
    let mut lost = Vec::new();
    for (pattern, file) in [
        ("secret\\ file", "secret file"),
        ("[[:alpha:]]otes.txt", "notes.txt"),
        ("a**b.txt", "axxb.txt"),
        ("**/deep/**/x.txt", "deep/x.txt"),
        ("no[!a]es.txt", "notes.txt"),
        ("dir/*\n!dir/keep\n", "dir/other"),
        ("\\!bang", "!bang"),
        ("trail\\ ", "trail "),
        ("N*.txt", "notes.txt"),
        ("[a-\\]]z", "]z"),
        ("foo/**", "foo/a/b"),
        ("/*\n!/.gitignore\n!/README*\n", "top"),
        ("*.[oa]", "x.o"),
        ("a\\", "a\\"),
    ] {
        let f = Fixture::new();
        let path = f.root.join("source");
        fs::write(path.join(".gitignore"), format!("{pattern}\n")).unwrap();
        git_in(&path, &["commit", "-am", "ignore"]);
        let _ = fs::remove_file(path.join(".env"));
        let _ = fs::remove_dir_all(path.join("__pycache__"));
        fs::create_dir_all(path.join(file).parent().unwrap()).unwrap();
        fs::write(path.join(file), "work").unwrap();
        match try_suspend(&f) {
            Err(e) => println!("{pattern:?}: refused {e}"),
            Ok(row) => {
                back(&f, &row).unwrap();
                if !path.join(file).exists() {
                    lost.push(pattern);
                }
            }
        }
    }
    assert!(lost.is_empty(), "LOST under {lost:?}");
}
#[test]
fn r2205_b2_conditional_excludes_file() {
    let f = Fixture::new();
    let (source, path) = (
        f.row.directories[0].source_path.clone(),
        f.root.join("source"),
    );
    fs::write(source.join(".git/extra-ignore"), "local.db\n").unwrap();
    fs::write(
        source.join(".git/extra-config"),
        format!(
            "[core]\n\texcludesFile = {}\n",
            source.join(".git/extra-ignore").display()
        ),
    )
    .unwrap();
    git_in(
        &source,
        &["config", "remote.origin.url", "https://example.test/x"],
    );
    git_in(
        &source,
        &[
            "config",
            "includeIf.hasconfig:remote.*.url:https://example.test/**.path",
            "extra-config",
        ],
    );
    fs::write(path.join("local.db"), "work").unwrap();
    match try_suspend(&f) {
        Err(e) => println!("refused: {e}"),
        Ok(row) => {
            back(&f, &row).unwrap();
        }
    }
    assert!(
        path.join("local.db").exists(),
        "LOST file ignored by git only"
    );
}
#[test]
fn r2205_c_private_reflog_only_commit() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    git_in(&checkout, &["commit", "--allow-empty", "-m", "dropped"]);
    let oid = rev(&checkout, "HEAD");
    git_in(&checkout, &["reset", "--hard", "HEAD~1"]);
    // Exercise the reflog alone, independently of the ORIG_HEAD recovery pin.
    git_in(&checkout, &["update-ref", "-d", "ORIG_HEAD"]);
    let row = try_suspend(&f).expect("a recoverable reflog-only commit can be suspended");
    let transaction = &row.suspension.as_ref().unwrap().transaction;
    let pins = transaction_refs(&source, transaction);
    assert_eq!(pins.len(), 1);
    assert_eq!(
        rev(&source, &format!("{}^{{commit}}", pins[0])),
        rev(&source, &pins[0])
    );
    assert!(git2::Repository::open(&source)
        .unwrap()
        .find_commit(git2::Oid::from_str(&rev(&source, &pins[0])).unwrap())
        .unwrap()
        .parent_ids()
        .any(|parent| parent.to_string() == oid));
    let foreign = "refs/build/suspension/other-transaction/retained";
    git_in(&source, &["update-ref", foreign, "main"]);
    back(&f, &row).unwrap();
    assert!(
        has(&checkout, &oid),
        "LOST commit reachable from reflog only"
    );
    assert_eq!(rev(&checkout, "HEAD@{1}"), oid);
    assert!(transaction_refs(&source, transaction).is_empty());
    assert_eq!(rev(&source, foreign), rev(&source, "main"));
}
#[test]
fn r2205_d_source_branch_deleted_and_gced() {
    let f = Fixture::new();
    let source = f.row.directories[0].source_path.clone();
    git_in(&source, &["checkout", "-b", "topic"]);
    git_in(&source, &["commit", "--allow-empty", "-m", "topic"]);
    git_in(&source, &["checkout", "main"]);
    private(&f);
    let row = try_suspend(&f).unwrap();
    git_in(&source, &["branch", "-D", "topic"]);
    git_in(&source, &["reflog", "expire", "--expire=now", "--all"]);
    git_in(&source, &["gc", "--prune=now"]);
    back(&f, &row).expect("covered remote-tracking ref blocks resume forever");
}
#[test]
fn r2205_d2_plain_git_branch_delete_then_gc() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    git_in(&checkout, &["commit", "--allow-empty", "-m", "only here"]);
    let oid = rev(&checkout, "HEAD");
    let row = try_suspend(&f).unwrap();
    git_in(&source, &["branch", "-D", "crash"]);
    git_in(&source, &["reflog", "expire", "--expire=now", "--all"]);
    git_in(&source, &["gc", "--prune=now"]);
    let transaction = &row.suspension.as_ref().unwrap().transaction;
    let before = transaction_refs(&source, transaction);
    assert!(!before.is_empty());
    let error = back(&f, &row).unwrap_err();
    assert!(error.contains("crash is missing"), "{error}");
    assert_eq!(transaction_refs(&source, transaction), before);
    assert!(has(&source, &oid), "LOST commits of the suspended branch");
    git_in(&source, &["branch", "crash", "main"]);
    let error = back(&f, &row).unwrap_err();
    assert!(error.contains("crash moved"), "{error}");
    assert_eq!(transaction_refs(&source, transaction), before);
    git_in(&source, &["update-ref", "refs/heads/crash", &oid]);
    back(&f, &row).unwrap();
    assert_eq!(rev(&checkout, "HEAD"), oid);
    assert!(transaction_refs(&source, transaction).is_empty());
}
fn bump_devices(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if k == "device" {
                    *v = serde_json::json!(v.as_u64().unwrap() + 1);
                } else {
                    bump_devices(v)
                }
            }
        }
        serde_json::Value::Array(all) => all.iter_mut().for_each(bump_devices),
        _ => {}
    }
}
#[test]
fn r2205_e_device_number_changes_over_reboot() {
    let f = Fixture::new();
    try_suspend(&f).unwrap();
    let manifest = f.root.join(MANIFEST_FILE);
    let mut value: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    bump_devices(&mut value["suspension"]);
    fs::write(&manifest, serde_json::to_vec(&value).unwrap()).unwrap();
    let row = f.read_after_restart();
    back(&f, &row).expect("cannot resume after device renumbering");
}
#[test]
fn r2205_f_source_branch_moves_during_interrupted_suspend() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    git_in(
        &checkout,
        &["commit", "--allow-empty", "-m", "Private commit"],
    );
    let original = rev(&checkout, "HEAD");
    let Prepared {
        mut record,
        inventories,
    } = f.prepare();
    let boundary = f.boundary();
    let guard = boundary.validate().unwrap();
    let mut row = f.row.clone();
    row.locked = true;
    row.status = WorkspaceStatus::RecoveryBlocked;
    record.create_area(&guard).unwrap();
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    record
        .apply_suspend(&guard, &inventories, &budget(stop()))
        .unwrap();
    let tree = rev(&source, "crash^{tree}");
    let out = std::process::Command::new("git")
        .current_dir(&source)
        .args([
            "-c",
            "user.name=a",
            "-c",
            "user.email=a@b",
            "commit-tree",
            &tree,
            "-p",
            "crash",
            "-m",
            "moved",
        ])
        .output()
        .unwrap();
    git_in(
        &source,
        &[
            "update-ref",
            "refs/heads/crash",
            String::from_utf8(out.stdout).unwrap().trim(),
        ],
    );
    let moved = rev(&source, "crash");
    let foreign = "refs/build/suspension/other-transaction/retained";
    git_in(&source, &["update-ref", foreign, &moved]);
    let transaction = &record.transaction;
    assert!(!transaction_refs(&source, transaction).is_empty());
    let recovered = f.read_after_restart();
    assert_eq!(recovered.status, WorkspaceStatus::Ready);
    assert!(checkout.exists());
    assert_eq!(rev(&checkout, "HEAD"), original);
    assert_eq!(rev(&source, "crash"), moved);
    assert_eq!(rev(&source, foreign), moved);
    assert!(transaction_refs(&source, transaction).is_empty());
}
#[test]
fn r2205_g_tracked_file_mode_with_filemode_off() {
    let f = Fixture::new();
    use std::os::unix::fs::PermissionsExt;

    let checkout = f.root.join("source");
    fs::set_permissions(&checkout, fs::Permissions::from_mode(0o750)).unwrap();
    let before = fs::metadata(&checkout).unwrap().mode();
    let row = try_suspend(&f).unwrap();
    back(&f, &row).unwrap();
    assert_eq!(fs::metadata(&checkout).unwrap().mode(), before);
}
#[test]
fn r2205_h_checkout_slower_than_git_deadline() {
    let f = Fixture::new();
    let (source, path) = (
        f.row.directories[0].source_path.clone(),
        f.root.join("source"),
    );
    fs::write(path.join(".gitattributes"), "big filter=slow\n").unwrap();
    fs::write(path.join("big"), "content\n").unwrap();
    git_in(&path, &["add", "."]);
    git_in(&path, &["commit", "-m", "filtered"]);
    git_in(&source, &["config", "filter.slow.clean", "cat"]);
    git_in(&source, &["config", "filter.slow.smudge", "sleep 35; cat"]);
    let row = try_suspend(&f).expect("suspend accepted");
    for attempt in 0..2 {
        match back(&f, &row) {
            Ok(_) => return,
            Err(e) => println!("attempt {attempt}: {e}"),
        }
    }
    panic!("a checkout slower than 30 s can be suspended but never resumed");
}

fn transaction_refs(source: &Path, transaction: &str) -> Vec<String> {
    let repo = git2::Repository::open(source).unwrap();
    repo.references_glob(&format!("refs/build/suspension/{transaction}/*"))
        .unwrap()
        .map(|reference| reference.unwrap().name().unwrap().to_owned())
        .collect()
}

#[test]
fn suspension_rechecks_ref_names_even_if_the_oid_set_is_unchanged() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let head = rev(&checkout, "HEAD");
    GAP.with(|gap| {
        *gap.borrow_mut() = Some(Box::new(|path| {
            git_in(path, &["branch", "late-ref"]);
        }));
    });
    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("Git refs changed"), "{error}");
    assert_eq!(rev(&checkout, "late-ref"), head);
    assert_eq!(rev(&source, "crash"), rev(&source, "main"));
    assert_eq!(f.read_after_restart().status, WorkspaceStatus::Ready);
}

#[test]
fn suspension_cancels_slow_restore_and_can_retry_with_saved_data_and_pins() {
    use std::sync::atomic::Ordering;
    use std::time::Instant;

    let f = Fixture::new();
    let path = f.root.join("source");
    let source = &f.row.directories[0].source_path;
    fs::write(path.join(".gitattributes"), "big filter=slow\n").unwrap();
    fs::write(path.join("big"), "content\n").unwrap();
    git_in(&path, &["add", "."]);
    git_in(&path, &["commit", "-m", "filtered"]);
    git_in(source, &["config", "filter.slow.clean", "cat"]);
    let row = try_suspend(&f).unwrap();
    let transaction = &row.suspension.as_ref().unwrap().transaction;
    let before = transaction_refs(source, transaction);
    assert!(!before.is_empty());

    let started = f.root.join("filter-started");
    let late = f.root.join("filter-late");
    git_in(
        source,
        &[
            "config",
            "filter.slow.smudge",
            &format!(
                "touch '{}'; (sleep 2; touch '{}') & wait; cat",
                started.display(),
                late.display()
            ),
        ],
    );
    let signal = stop();
    let watcher = std::thread::spawn({
        let signal = signal.clone();
        move || {
            let limit = Instant::now() + Duration::from_secs(10);
            while !started.exists() && Instant::now() < limit {
                std::thread::sleep(Duration::from_millis(10));
            }
            signal.store(true, Ordering::Relaxed);
            started.exists()
        }
    });
    let error = resume(&row, &f.boundary(), signal, None).unwrap_err();
    assert!(watcher.join().unwrap(), "filter never started: {error}");
    assert!(error.contains("cancelled"), "{error}");
    assert!(!path.exists());
    assert_eq!(transaction_refs(source, transaction), before);
    assert_eq!(
        f.read_after_restart().suspension.unwrap().phase,
        Phase::Suspended
    );
    git_in(source, &["config", "filter.slow.smudge", "cat"]);
    back(&f, &row).unwrap();
    assert_eq!(fs::read_to_string(path.join(".env")).unwrap(), "protected");
    assert_eq!(fs::read_to_string(path.join("big")).unwrap(), "content\n");
    std::thread::sleep(Duration::from_millis(2100));
    assert!(!late.exists(), "cancelled filter left a writer running");
    assert!(transaction_refs(source, transaction).is_empty());
}

#[test]
fn suspension_keeps_committed_state_when_discard_cleanup_is_interrupted() {
    let f = Fixture::new();
    let Prepared {
        mut record,
        inventories,
    } = f.prepare();
    let boundary = f.boundary();
    let guard = boundary.validate().unwrap();
    record.create_area(&guard).unwrap();
    record
        .apply_suspend(&guard, &inventories, &budget(stop()))
        .unwrap();
    let discard = f.root.join(slot(&record.area().unwrap(), "discard", 0));
    let mut row = f.row.clone();
    row.locked = true;
    row.status = WorkspaceStatus::RecoveryBlocked;
    row.suspension = Some(Box::new(record));
    set_phase(&mut row, Phase::Suspended);
    publish(&guard, &row).unwrap();

    let stopped = budget(Arc::new(AtomicBool::new(true)));
    let suspended = finish_suspend(&guard, row, &stopped);
    assert!(discard.exists());
    assert_eq!(suspended.suspension.unwrap().phase, Phase::Suspended);
    let recovered = f.read_after_restart();
    assert_eq!(
        recovered.suspension.as_ref().unwrap().phase,
        Phase::Suspended
    );
    assert!(!discard.exists());
    back(&f, &recovered).unwrap();
    assert_eq!(
        fs::read_to_string(f.root.join("source/.env")).unwrap(),
        "protected"
    );
}

thread_local! {
    static FAIL_STAGING_SETUP: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

pub(super) fn check_staging_setup(publishing: bool) -> Result<()> {
    FAIL_STAGING_SETUP.with(|failure| {
        if failure.get() == Some(publishing) {
            failure.set(None);
            Err("injected staging setup failure".into())
        } else {
            Ok(())
        }
    })
}

#[test]
fn suspension_rolls_back_failures_creating_or_publishing_its_staging_area() {
    for publishing in [false, true] {
        let f = Fixture::new();
        let prepared = f.prepare();
        let area = f.root.join(prepared.record.area().unwrap());
        FAIL_STAGING_SETUP.with(|failure| failure.set(Some(publishing)));
        let error = prepared.suspend(&f.row, &f.boundary(), stop()).unwrap_err();
        assert_eq!(error, "injected staging setup failure");
        assert!(!area.exists());
        assert_eq!(
            fs::read_to_string(f.root.join("source/.env")).unwrap(),
            "protected"
        );
        let row: Workspace =
            serde_json::from_slice(&fs::read(f.root.join(MANIFEST_FILE)).unwrap()).unwrap();
        assert!(row.suspension.is_none());
        assert!(!row.locked);
        assert_eq!(row.status, WorkspaceStatus::Ready);
    }
}

// ---- re-review probes ----
fn sub(p: &Path) -> Vec<String> {
    fs::read_dir(p)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}
#[test]
fn rr_p1_build_output_with_empty_directory_is_reclaimed() {
    let f = Fixture::new();
    let c = f.row.directories[0].path.clone();
    fs::create_dir_all(c.join("__pycache__/debug/deps")).unwrap();
    fs::write(c.join("__pycache__/debug/deps/big"), vec![1u8; 4 << 20]).unwrap();
    // control: same layout without an empty directory
    let p = f.prepare();
    eprintln!(
        "P1 control retained={:?} space={:?}",
        p.record.checkouts[0]
            .retained
            .iter()
            .map(|r| r.path().unwrap())
            .collect::<Vec<_>>(),
        p.space()
    );
    assert!(!p.record.checkouts[0]
        .retained
        .iter()
        .any(|r| r.path().unwrap() == Path::new("__pycache__")));
    fs::create_dir_all(c.join("__pycache__/debug/examples")).unwrap();
    let p = f.prepare();
    eprintln!(
        "P1 empty-dir retained={:?} space={:?}",
        p.record.checkouts[0]
            .retained
            .iter()
            .map(|r| r.path().unwrap())
            .collect::<Vec<_>>(),
        p.space()
    );
    let row = p.suspend(&f.row, &f.boundary(), stop()).unwrap();
    eprintln!(
        "P1 after suspend {:?}",
        row.suspension.as_ref().unwrap().space
    );
    let record = row.suspension.as_ref().unwrap();
    assert!(record.space.freed_bytes >= 4 << 20, "{:?}", record.space);
    let area = f.root.join(record.area().unwrap());
    eprintln!(
        "P1 area={:?} saved={:?}",
        sub(&area),
        sub(&area.join("saved-0"))
    );
    assert!(
        !area.join("saved-0/__pycache__").exists(),
        "build output kept"
    );
    back(&f, &row).unwrap();
    assert!(!c.join("__pycache__").exists());
    assert_eq!(fs::read_to_string(c.join(".env")).unwrap(), "protected");
}
#[test]
fn rr_p2_unrelated_source_branch_moves_linked() {
    let f = Fixture::new();
    let source = f.row.directories[0].source_path.clone();
    let checkout = &f.row.directories[0].path;
    let head = rev(checkout, "HEAD");
    git_in(&source, &["branch", "someone-else"]);
    let s = source.clone();
    GAP.with(|g| {
        *g.borrow_mut() = Some(Box::new(move |_| {
            git_in(
                &s,
                &["commit", "--allow-empty", "-m", "other agent on main"],
            );
        }))
    });
    let r = try_suspend(&f);
    eprintln!("P2 {:?}", r.as_ref().map(|_| ()));
    let row = r.expect("another checkout's commit must not stop this suspension");
    back(&f, &row).unwrap();
    assert_eq!(rev(checkout, "HEAD"), head);
    assert_ne!(rev(&source, "main"), head);
}
#[test]
fn rr_p2b_linked_own_commit_after_inspection() {
    let f = Fixture::new();
    GAP.with(|g| {
        *g.borrow_mut() = Some(Box::new(move |c: &Path| {
            git_in(c, &["commit", "--allow-empty", "-m", "own"]);
        }))
    });
    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("different branch or commit"), "{error}");
    let directory = &f.row.directories[0];
    assert_eq!(
        rev(&directory.path, "HEAD"),
        rev(&directory.source_path, "crash")
    );
    assert_ne!(
        rev(&directory.path, "HEAD"),
        rev(&directory.source_path, "main")
    );
}
#[test]
fn rr_p3_many_reflog_entries_timing() {
    let n: usize = std::env::var("RR_N")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1000);
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    {
        let repo = git2::Repository::open(&checkout).unwrap();
        let sig = git2::Signature::now("t", "t@example.com").unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        for i in 0..n {
            let parent = repo.head().unwrap().peel_to_commit().unwrap();
            repo.commit(
                Some("HEAD"),
                &sig,
                &sig,
                &format!("c{i}"),
                &tree,
                &[&parent],
            )
            .unwrap();
        }
    }
    let t = std::time::Instant::now();
    let row = try_suspend(&f).unwrap();
    eprintln!(
        "P3 n={n} suspend {:?} pins={} manifest={}B",
        t.elapsed(),
        transaction_refs(&source, &row.suspension.as_ref().unwrap().transaction).len(),
        fs::metadata(f.root.join(MANIFEST_FILE)).unwrap().len()
    );
    let t = std::time::Instant::now();
    back(&f, &row).unwrap();
    eprintln!("P3 n={n} resume {:?}", t.elapsed());
}
#[test]
fn rr_p4_protocol_v0() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    git_in(&source, &["config", "protocol.version", "0"]);
    git_in(&checkout, &["commit", "--allow-empty", "-m", "dropped"]);
    let dropped = rev(&checkout, "HEAD");
    git_in(&checkout, &["reset", "--hard", "HEAD~1"]);
    // Exercise the reflog alone, independently of the ORIG_HEAD recovery pin.
    git_in(&checkout, &["update-ref", "-d", "ORIG_HEAD"]);
    assert!(!has(&source, &dropped));
    let row = try_suspend(&f).unwrap();
    assert!(has(&source, &dropped));
    let config = git2::Repository::open(&source).unwrap().config().unwrap();
    assert_eq!(config.get_i32("protocol.version").unwrap(), 0);
    back(&f, &row).unwrap();
    assert_eq!(rev(&checkout, "HEAD@{1}"), dropped);
}
#[test]
fn rr_p5_stash_in_source_blocks_linked() {
    let f = Fixture::new();
    let source = f.row.directories[0].source_path.clone();
    fs::write(source.join(".gitignore"), ".env\n__pycache__/\nx\n").unwrap();
    git_in(&source, &["stash"]);
    let stash = rev(&source, "refs/stash");
    let row = try_suspend(&f).unwrap();
    assert_eq!(rev(&source, "refs/stash"), stash);
    back(&f, &row).unwrap();
    assert_eq!(rev(&source, "refs/stash"), stash);
}
#[test]
fn rr_p6_swapped_checkout_is_refused() {
    let f = Fixture::new();
    let p = f.prepare();
    let c = f.row.directories[0].path.clone();
    let aside = f.root.parent().unwrap().join("aside");
    fs::rename(&c, &aside).unwrap();
    fs::create_dir(&c).unwrap();
    fs::write(c.join("precious"), "x").unwrap();
    let r = p.suspend(&f.row, &f.boundary(), stop());
    eprintln!("P6 {:?}", r.as_ref().map(|_| ()));
    assert!(r.is_err());
    assert_eq!(fs::read_to_string(c.join("precious")).unwrap(), "x");
    assert!(aside.join(".env").exists());
}
#[test]
fn rr_p7_many_source_refs_manifest() {
    let f = Fixture::new();
    let source = f.row.directories[0].source_path.clone();
    let oid = rev(&source, "main");
    let mut packed = String::from("# pack-refs with: peeled fully-peeled sorted \n");
    for i in 0..2000 {
        packed += &format!("{oid} refs/remotes/origin/task/{i:05}-some-branch-name-here\n");
    }
    fs::write(source.join(".git/packed-refs"), packed).unwrap();
    let t = std::time::Instant::now();
    try_suspend(&f).unwrap();
    let manifest = fs::read(f.root.join(MANIFEST_FILE)).unwrap();
    eprintln!("P7 suspend {:?} manifest={}B", t.elapsed(), manifest.len());
    assert!(manifest.len() < 16 * 1024, "{} bytes", manifest.len());
    let value: serde_json::Value = serde_json::from_slice(&manifest).unwrap();
    let git = &value["suspension"]["checkouts"][0]["git"];
    assert_eq!(git["head"], oid);
    assert!(git.get("refs").is_none());
    back(&f, &f.read_after_restart()).unwrap();
}

fn fetched_workspace(fixture: &Fixture) -> (PathBuf, PathBuf, String) {
    let (source, checkout) = private(fixture);
    let origin = fixture._temp.path().join("origin");
    git_in(
        &source,
        &["clone", source.to_str().unwrap(), origin.to_str().unwrap()],
    );
    let url = origin.to_str().unwrap();
    git_in(&source, &["remote", "add", "origin", url]);
    git_in(&source, &["fetch", "origin", "main"]);
    git_in(
        &source,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ],
    );
    git_in(&checkout, &["remote", "set-url", "origin", url]);
    fs::write(origin.join("upstream.txt"), "available on origin").unwrap();
    git_in(&origin, &["add", "upstream.txt"]);
    git_in(&origin, &["commit", "-m", "Advance origin"]);
    git_in(&origin, &["branch", "fetched-only"]);
    git_in(&checkout, &["fetch", "origin"]);
    let fetched = rev(&checkout, "origin/fetched-only");
    assert_ne!(rev(&source, "origin/main"), fetched);
    assert!(
        !has(&source, &fetched),
        "the source never fetched the new commit"
    );
    (source, checkout, fetched)
}

#[test]
fn suspension_reloads_remote_tracking_refs_from_source_without_pinning_fetched_work() {
    let f = Fixture::new();
    let (source, checkout, fetched) = fetched_workspace(&f);
    let head = rev(&checkout, "HEAD");
    let source_tip = rev(&source, "origin/main");
    git_in(
        &checkout,
        &["branch", "--set-upstream-to=origin/fetched-only"],
    );
    git_in(&checkout, &["pack-refs", "--all"]);
    assert!(fs::read_to_string(checkout.join(".git/packed-refs"))
        .unwrap()
        .contains("refs/remotes/origin/fetched-only"));
    git_in(
        &checkout,
        &["update-ref", "refs/remotes/origin/loose", &fetched],
    );

    let row = try_suspend(&f).unwrap();
    assert!(
        !has(&source, &fetched),
        "the cached tip must not be imported or pinned"
    );
    back(&f, &row).unwrap();
    assert_restored_tracking_cache(&checkout, &head, &source_tip);
    git_in(&checkout, &["fetch", "origin"]);
    assert_eq!(rev(&checkout, "crash@{upstream}"), fetched);
    assert_eq!(rev(&source, "origin/main"), source_tip);
    assert!(!has(&source, &fetched));
}

fn assert_restored_tracking_cache(checkout: &Path, head: &str, source_tip: &str) {
    let repo = git2::Repository::open(checkout).unwrap();
    assert_eq!(rev(checkout, "HEAD"), head);
    assert_eq!(rev(checkout, "origin/main"), source_tip);
    assert_eq!(
        repo.find_reference("refs/remotes/origin/HEAD")
            .unwrap()
            .symbolic_target(),
        Some("refs/remotes/origin/main")
    );
    assert!(repo
        .find_reference("refs/remotes/origin/fetched-only")
        .is_err());
    assert!(repo.find_reference("refs/remotes/origin/loose").is_err());
    assert!(!checkout.join(".git/FETCH_HEAD").exists());
    assert_eq!(
        repo.config()
            .unwrap()
            .get_string("branch.crash.merge")
            .unwrap(),
        "refs/heads/fetched-only"
    );
    assert!(!checkout
        .join(".git/logs/refs/remotes/origin/fetched-only")
        .exists());

    assert!(
        crate::git_process::run_git(checkout, &["status", "--porcelain"])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn suspension_saves_a_local_branch_whose_commit_was_only_in_the_fetched_cache() {
    let f = Fixture::new();
    let (source, checkout, fetched) = fetched_workspace(&f);
    git_in(&checkout, &["branch", "local-work", "origin/fetched-only"]);
    git_in(&checkout, &["pack-refs", "--all"]);

    let row = try_suspend(&f).unwrap();
    assert_eq!(rev(&source, "refs/heads/local-work"), fetched);
    let repo = git2::Repository::open(&source).unwrap();
    assert!(repo
        .find_reference("refs/remotes/origin/fetched-only")
        .is_err());
    back(&f, &row).unwrap();
    assert_eq!(rev(&checkout, "refs/heads/local-work"), fetched);
    assert!(git2::Repository::open(&checkout)
        .unwrap()
        .find_reference("refs/remotes/origin/fetched-only")
        .is_err());
}

#[test]
fn suspension_still_refuses_uncovered_tags_and_other_named_refs() {
    let f = Fixture::new();
    let (source, checkout, fetched) = fetched_workspace(&f);
    git_in(&checkout, &["tag", "local-tag", &fetched]);
    git_in(&checkout, &["update-ref", "refs/notes/local", &fetched]);
    let error = try_suspend(&f).unwrap_err();
    for name in ["refs/tags/local-tag", "refs/notes/local"] {
        assert!(error.contains(name), "{error}");
        assert_eq!(rev(&checkout, name), fetched);
    }
    assert!(!has(&source, &fetched));
}

#[test]
fn suspension_rolls_back_when_the_remote_tracking_snapshot_changes_during_staging() {
    let f = Fixture::new();
    let (source, checkout, before) = fetched_workspace(&f);
    let origin = f._temp.path().join("origin");
    git_in(
        &origin,
        &["commit", "--allow-empty", "-m", "Fetch races inspection"],
    );
    GAP.with(|gap| {
        *gap.borrow_mut() = Some(Box::new(|path| git_in(path, &["fetch", "origin"])));
    });

    let error = try_suspend(&f).unwrap_err();
    assert!(
        error.contains("Git refs changed during suspension"),
        "{error}"
    );
    let after = rev(&origin, "main");
    assert_ne!(after, before);
    assert_eq!(rev(&checkout, "origin/main"), after);
    assert!(!has(&source, &after));
    assert!(f.read_after_restart().suspension.is_none());
}

#[test]
fn suspension_preserves_a_commit_referenced_only_by_orig_head() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let recovery_tip = {
        let repo = git2::Repository::open(&checkout).unwrap();
        let original = repo.head().unwrap().peel_to_commit().unwrap();
        let tree = original.tree().unwrap();
        let author = git2::Signature::now("Fixture", "fixture@example.test").unwrap();
        repo.commit(
            None,
            &author,
            &author,
            "Local recovery",
            &tree,
            &[&original],
        )
        .unwrap()
        .to_string()
    };
    git_in(&checkout, &["update-ref", "ORIG_HEAD", &recovery_tip]);
    assert!(!has(&source, &recovery_tip));

    let row = try_suspend(&f).unwrap();
    assert!(has(&source, &recovery_tip));
    back(&f, &row).unwrap();
    assert_eq!(rev(&checkout, "ORIG_HEAD"), recovery_tip);
}

#[test]
fn suspension_resumes_a_private_clone_with_a_stale_packed_refs_lock() {
    let f = Fixture::new();
    let (source, checkout, _) = fetched_workspace(&f);
    let head = rev(&checkout, "HEAD");
    git_in(&checkout, &["pack-refs", "--all"]);
    let lock = checkout.join(".git/packed-refs.lock");
    fs::write(&lock, "stale fetch lock").unwrap();

    let row = try_suspend(&f).unwrap();
    let ready = back(&f, &row).unwrap();
    assert_eq!(ready.status, WorkspaceStatus::Ready);
    assert!(!lock.exists());
    assert_eq!(rev(&checkout, "HEAD"), head);
    assert_eq!(rev(&checkout, "origin/main"), rev(&source, "origin/main"));
}

#[test]
fn suspension_retries_committed_resume_with_a_stale_packed_refs_lock() {
    let f = Fixture::new();
    let (source, checkout, _) = fetched_workspace(&f);
    let head = rev(&checkout, "HEAD");
    git_in(&checkout, &["pack-refs", "--all"]);
    let mut row = try_suspend(&f).unwrap();

    let boundary = f.boundary();
    let guard = boundary.validate().unwrap();
    set_phase(&mut row, Phase::Resuming);
    publish(&guard, &row).unwrap();
    apply_resume(&guard, &mut row, &budget(stop())).unwrap();
    set_phase(&mut row, Phase::Resumed);
    publish(&guard, &row).unwrap();

    // Represent Git being interrupted while finalizing the committed resume.
    let lock = checkout.join(".git/packed-refs.lock");
    fs::write(&lock, "interrupted cache update").unwrap();

    let ready = back(&f, &row).unwrap();
    assert_eq!(ready.status, WorkspaceStatus::Ready);
    assert!(ready.suspension.is_none());
    assert!(!lock.exists());
    assert_eq!(rev(&checkout, "HEAD"), head);
    assert_eq!(rev(&checkout, "origin/main"), rev(&source, "origin/main"));
}

fn restarted_workspace(fixture: &Fixture) -> (PathBuf, PathBuf, String, String) {
    let (source, checkout, _) = fetched_workspace(fixture);
    let origin = fixture._temp.path().join("origin");
    let before = rev(&source, "crash");
    git_in(&origin, &["checkout", "-b", "dev", "HEAD~2"]);
    git_in(&origin, &["checkout", "main", "--", ".gitignore"]);
    git_in(&origin, &["commit", "-m", "Fresh dev branch"]);
    git_in(&checkout, &["fetch", "origin"]);
    git_in(&checkout, &["reset", "--hard", "origin/dev"]);
    let after = rev(&checkout, "HEAD");
    let repo = git2::Repository::open(&checkout).unwrap();
    assert!(!repo
        .graph_descendant_of(after.parse().unwrap(), before.parse().unwrap())
        .unwrap());
    assert!(!has(&source, &after));
    (source, checkout, before, after)
}

#[test]
fn suspension_saves_a_restarted_branch_with_a_covered_source_tip() {
    let f = Fixture::new();
    let (source, checkout, before, after) = restarted_workspace(&f);
    git_in(&source, &["config", "fetch.unpackLimit", "100"]);
    // Local clones hard-link loose objects. The fetched commit uses the same
    // tracked blob, which Git must not freshen in the source during staging.
    let blob = rev(&source, "main:.gitignore");
    let loose = source
        .join(".git/objects")
        .join(&blob[..2])
        .join(&blob[2..]);
    let old_time = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
    fs::File::open(&loose)
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(old_time))
        .unwrap();

    let row = try_suspend(&f).unwrap();
    assert_eq!(fs::metadata(loose).unwrap().modified().unwrap(), old_time);
    assert_eq!(
        git::open(&source)
            .unwrap()
            .config()
            .unwrap()
            .get_i64("fetch.unpackLimit")
            .unwrap(),
        100
    );
    assert_eq!(rev(&source, "refs/heads/crash"), after);
    assert_eq!(rev(&source, "refs/heads/main"), before);
    back(&f, &row).unwrap();
    assert_eq!(rev(&checkout, "HEAD"), after);
}

#[test]
fn suspension_refuses_to_replace_a_source_tip_with_its_own_unmerged_commit() {
    let f = Fixture::new();
    let (source, checkout, _, after) = restarted_workspace(&f);
    git_in(&source, &["checkout", "crash"]);
    git_in(
        &source,
        &["commit", "--allow-empty", "-m", "Unmerged source work"],
    );
    git_in(&source, &["checkout", "main"]);
    let unmerged = rev(&source, "crash");
    // Build's temporary pins are not independent recovery refs.
    git_in(
        &source,
        &["update-ref", "refs/build/suspension/fixture/pin", &unmerged],
    );

    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("diverged"), "{error}");
    assert_eq!(rev(&source, "crash"), unmerged);
    assert_eq!(rev(&checkout, "HEAD"), after);
    assert!(!has(&source, &after));
}

fn assert_refuses_with_only_temporary_cover(temporary_ref: &str) {
    let f = Fixture::new();
    let (source, checkout, _, after) = restarted_workspace(&f);
    git_in(&source, &["checkout", "crash"]);
    git_in(&source, &["commit", "--allow-empty", "-m", "Only on crash"]);
    let unmerged = rev(&source, "crash");
    if temporary_ref == "refs/stash" {
        fs::write(source.join("stash-me"), "local scratch").unwrap();
        git_in(&source, &["stash", "push", "--include-untracked"]);
        assert_eq!(rev(&source, "refs/stash^1"), unmerged);
    } else {
        git_in(&source, &["update-ref", temporary_ref, &unmerged]);
    }
    git_in(&source, &["checkout", "main"]);
    let cover = rev(&source, temporary_ref);

    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("its tip is not covered"), "{error}");
    assert_eq!(rev(&source, "crash"), unmerged);
    assert_eq!(rev(&source, temporary_ref), cover);
    assert_eq!(rev(&checkout, "HEAD"), after);
    assert!(!has(&source, &after));
    assert!(f.read_after_restart().suspension.is_none());
}

#[test]
fn suspension_refuses_when_only_a_stash_covers_the_source_tip() {
    assert_refuses_with_only_temporary_cover("refs/stash");
}

#[test]
fn suspension_refuses_when_only_review_refs_cover_the_source_tip() {
    for reference in ["refs/build/reviews/fixture", "refs/heads/review/fixture"] {
        assert_refuses_with_only_temporary_cover(reference);
    }
}

#[test]
fn suspension_refuses_a_restarted_branch_if_the_source_branch_moves_after_inspection() {
    let f = Fixture::new();
    let (source, checkout, _, after) = restarted_workspace(&f);
    let moved = rev(&source, "main~1");
    GAP.with(|gap| {
        let source = source.clone();
        let moved = moved.clone();
        *gap.borrow_mut() = Some(Box::new(move |_| {
            git_in(&source, &["update-ref", "refs/heads/crash", &moved]);
        }));
    });

    let error = try_suspend(&f).unwrap_err();
    assert!(error.contains("moved during suspension"), "{error}");
    assert_eq!(rev(&source, "crash"), moved);
    assert_eq!(rev(&checkout, "HEAD"), after);
    assert!(f.read_after_restart().suspension.is_none());
}

#[test]
fn suspension_restores_a_replaced_source_tip_after_a_later_failure() {
    let f = Fixture::new();
    let (source, checkout, before, after) = restarted_workspace(&f);
    let Prepared {
        mut record,
        inventories,
    } = f.prepare();
    let boundary = f.boundary();
    let guard = boundary.validate().unwrap();
    record.create_area(&guard).unwrap();
    let area = record.area().unwrap();
    guard.suspension_mkdir(&slot(&area, "saved", 0)).unwrap();

    // An occupied saved slot stops the operation after saving the branch.
    let mut row = f.row.clone();
    row.status = WorkspaceStatus::RecoveryBlocked;
    row.locked = true;
    row.suspension = Some(Box::new(record.clone()));
    publish(&guard, &row).unwrap();
    let error = record
        .apply_suspend(&guard, &inventories, &budget(stop()))
        .unwrap_err();
    assert_eq!(rev(&source, "crash"), after);

    let result = recover_failure(&guard, row, error.clone()).unwrap_err();
    assert_eq!(result, error);
    assert_eq!(rev(&source, "crash"), before);
    assert_eq!(rev(&checkout, "HEAD"), after);
    assert!(f.read_after_restart().suspension.is_none());
}

#[test]
fn suspension_refuses_to_replace_a_source_tip_when_its_covering_refs_move() {
    let f = Fixture::new();
    let (source, checkout, before, after) = restarted_workspace(&f);
    GAP.with(|gap| {
        let source = source.clone();
        *gap.borrow_mut() = Some(Box::new(move |_| {
            git_in(&source, &["update-ref", "refs/heads/main", "main~1"]);
            git_in(&source, &["update-ref", "refs/remotes/origin/main", "main"]);
        }));
    });

    assert!(try_suspend(&f).is_err());
    assert_eq!(rev(&source, "crash"), before);
    assert_eq!(rev(&checkout, "HEAD"), after);
    assert!(f.read_after_restart().suspension.is_none());
}

fn pack_tracking_fixture(path: &Path, first_ref: &str) {
    crate::git_fixture::configure_repo(path);
    let repo = git2::Repository::open(path).unwrap();
    let oid = repo.head().unwrap().target().unwrap();
    repo.reference(first_ref, oid, false, "fixture tracking cache")
        .unwrap();
    for index in 1..872 {
        let name = format!("refs/remotes/bulk/branch-{index:04}");
        repo.reference(&name, oid, false, "fixture tracking cache")
            .unwrap();
    }
    git_in(path, &["pack-refs", "--all"]);
}

#[test]
fn suspension_rebuilds_872_packed_tracking_refs_and_handles_a_changed_namespace() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let old_name = "refs/remotes/bulk/branch-0000/child";
    let new_name = "refs/remotes/bulk/branch-0000";
    pack_tracking_fixture(&checkout, old_name);
    pack_tracking_fixture(&source, new_name);
    let mut row = try_suspend(&f).unwrap();

    let boundary = f.boundary();
    let guard = boundary.validate().unwrap();
    set_phase(&mut row, Phase::Resuming);
    publish(&guard, &row).unwrap();
    apply_resume(&guard, &mut row, &budget(stop())).unwrap();
    set_phase(&mut row, Phase::Resumed);
    publish(&guard, &row).unwrap();

    let record = row.suspension.as_ref().unwrap();
    let resumed = &record.checkouts[0];
    let started = std::time::Instant::now();
    resumed
        .git
        .restore_remote_tracking(&guard, &resumed.mount, &budget(stop()))
        .unwrap();
    eprintln!(
        "Rebuilt 872 packed tracking refs in {:?}",
        started.elapsed()
    );

    // A retry after committed resume sees the new cache and is idempotent.
    let ready = back(&f, &row).unwrap();
    assert_eq!(ready.status, WorkspaceStatus::Ready);
    let repo = git2::Repository::open(&checkout).unwrap();
    assert_eq!(
        repo.references_glob("refs/remotes/bulk/*").unwrap().count(),
        872
    );
    assert!(repo.find_reference(old_name).is_err());
    assert_eq!(rev(&checkout, new_name), rev(&source, new_name));
}

#[test]
fn suspension_ignores_copied_transaction_refs_after_the_source_releases_them() {
    let first = Fixture::new();
    let (source, first_checkout) = private(&first);
    git_in(
        &first_checkout,
        &["commit", "--allow-empty", "-m", "Another workspace's work"],
    );
    let recovery_tip = rev(&first_checkout, "HEAD");
    git_in(&first_checkout, &["reset", "--hard", "HEAD~1"]);
    let suspended_first = try_suspend(&first).unwrap();
    let transaction = &suspended_first.suspension.as_ref().unwrap().transaction;
    let foreign = transaction_refs(&source, transaction).pop().unwrap();

    let (second, checkout) = clone_during_suspension(&source);
    // Fetch the source refs Rift would have copied with the Git directory.
    git_in(
        &checkout,
        &[
            "fetch",
            source.to_str().unwrap(),
            "+refs/build/suspension/*:refs/build/suspension/*",
        ],
    );
    git_in(&checkout, &["pack-refs", "--all"]);
    assert_eq!(rev(&checkout, &foreign), rev(&source, &foreign));
    back(&first, &suspended_first).unwrap();
    git_in(&source, &["gc", "--prune=now"]);
    assert!(transaction_refs(&source, transaction).is_empty());
    assert!(!has(&source, &recovery_tip));
    assert!(has(&checkout, &recovery_tip));

    let head = rev(&checkout, "HEAD");
    fs::write(checkout.join(".env"), "local secret").unwrap();
    let suspended_second = try_suspend(&second).unwrap();
    assert!(
        !serde_json::to_string(suspended_second.suspension.as_ref().unwrap())
            .unwrap()
            .contains(&recovery_tip)
    );
    back(&second, &suspended_second).unwrap();
    assert_eq!(rev(&checkout, "HEAD"), head);
    assert_eq!(
        fs::read_to_string(checkout.join(".env")).unwrap(),
        "local secret"
    );
    assert!(git2::Repository::open(&checkout)
        .unwrap()
        .find_reference(&foreign)
        .is_err());
}

fn clone_during_suspension(source: &Path) -> (Fixture, PathBuf) {
    let mut second = Fixture::new();
    let directory = &mut second.row.directories[0];
    let checkout = directory.path.clone();
    git_in(
        &directory.source_path,
        &["worktree", "remove", "--force", checkout.to_str().unwrap()],
    );
    git_in(source, &["branch", "second", "main"]);
    git_in(
        source,
        &[
            "clone",
            "--branch",
            "second",
            source.to_str().unwrap(),
            checkout.to_str().unwrap(),
        ],
    );
    directory.branch = Some("second".into());
    directory.source_path = source.to_path_buf();
    crate::workspace::persist_review_workspace(&second.row).unwrap();
    (second, checkout)
}

#[test]
fn suspension_compacts_a_thousand_distinct_branch_tips() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    let mut tips = Vec::new();
    {
        let source = git2::Repository::open(&source).unwrap();
        let checkout = git2::Repository::open(&checkout).unwrap();
        let parent = source.head().unwrap().peel_to_commit().unwrap();
        let signature = git2::Signature::now("Fixture", "fixture@example.test").unwrap();
        for index in 0..1000 {
            let name = format!("refs/heads/tip-{index}");
            let oid = source
                .commit(
                    Some(&name),
                    &signature,
                    &signature,
                    &name,
                    &parent.tree().unwrap(),
                    &[&parent],
                )
                .unwrap();
            let data = source.odb().unwrap();
            let data = data.read(oid).unwrap();
            assert_eq!(
                checkout
                    .odb()
                    .unwrap()
                    .write(git2::ObjectType::Commit, data.data())
                    .unwrap(),
                oid
            );
            checkout.reference(&name, oid, false, "fixture").unwrap();
            tips.push(oid);
        }
    }

    let row = try_suspend(&f).unwrap();
    let transaction = &row.suspension.as_ref().unwrap().transaction;
    let refs = transaction_refs(&source, transaction);
    assert_eq!(refs.len(), 1);
    let pinned = git2::Repository::open(&source).unwrap();
    let pinned = pinned
        .find_reference(&refs[0])
        .unwrap()
        .peel_to_commit()
        .unwrap();
    let parents: std::collections::HashSet<_> = pinned.parent_ids().collect();
    assert!(tips.iter().all(|oid| parents.contains(oid)));
    back(&f, &row).unwrap();
    assert!(transaction_refs(&source, transaction).is_empty());
    assert_eq!(rev(&checkout, "tip-999"), tips[999].to_string());
}

#[test]
fn suspension_resumes_legacy_per_object_pins() {
    let f = Fixture::new();
    let (source, checkout) = private(&f);
    git_in(
        &checkout,
        &["commit", "--allow-empty", "-m", "local object"],
    );
    let tip = rev(&checkout, "HEAD");
    let mut prepared = f.prepare();
    prepared.record.checkouts[0].git.compact_pins = None;
    let row = prepared.suspend(&f.row, &f.boundary(), stop()).unwrap();
    let saved = row.suspension.as_ref().unwrap();
    let pin = format!("refs/build/suspension/{}/{tip}", saved.transaction);
    assert_eq!(rev(&source, &pin), tip);
    let restored = f.read_after_restart();
    back(&f, &restored).unwrap();
    assert_eq!(rev(&checkout, "HEAD"), tip);
    assert!(transaction_refs(&source, &saved.transaction).is_empty());
}

#[test]
fn suspension_completed_space_flag_depends_only_on_removed_entries() {
    let mut measurement = Space {
        before_bytes: 24_576,
        retained_bytes: 4096,
        freed_bytes: 0,
        upper_limit: true,
    };
    measurement.completed();
    assert_eq!(measurement.before_bytes, measurement.retained_bytes);
    assert!(!measurement.upper_limit);
    measurement.account_removed(DiskSpace {
        bytes: 16_384,
        upper_limit: false,
    });
    assert_eq!(measurement.freed_bytes, 16_384);
    assert!(!measurement.upper_limit);
    measurement.account_removed(DiskSpace {
        bytes: 4096,
        upper_limit: true,
    });
    assert_eq!(measurement.freed_bytes, 20_480);
    assert!(measurement.upper_limit);
}
