//! The git linked-worktree backend: `git worktree add`, and the only place in
//! the bridge that speaks to git's worktree registry.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::{
    checkout_name, local_branch_ref, location_lock, teardown_in_git_dir, BranchTeardown, Isolation,
    IsolationBackend, WorktreeError,
};
use crate::git_process::{git_failure, run_git, run_git_with_deadline};
use crate::workspace::StorageRoots;

/// Materializes a checkout as a git linked worktree of the project repository.
/// The project repo already holds every ref, so publishing and base-syncing are
/// nothing at all.
#[derive(Clone, Debug, Default)]
pub struct WorktreeBackend {
    /// Where the bridge knows workspaces to be, for the check before a removal.
    storage_roots: Option<Arc<StorageRoots>>,
}

const REVIEW_TARGET_MARKER: &str = "build-review-temporary-target";
const REVIEW_PROCESS_MARKER: &str = "build-review-process";

pub fn mark_review_target_launch(path: &Path) -> Result<(), String> {
    let git_dir = super::checkout_git_dir(path).map_err(|error| error.to_string())?;
    std::fs::write(git_dir.join(REVIEW_PROCESS_MARKER), "launch-unverified\n")
        .map_err(|error| error.to_string())
}

pub fn record_review_target_process(path: &Path, pid: u32) -> Result<(), String> {
    let git_dir = super::checkout_git_dir(path).map_err(|error| error.to_string())?;
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map_err(|error| error.to_string())?;
    let started = process_start_time(pid).ok_or("cannot read merge child start time")?;
    std::fs::write(
        git_dir.join(REVIEW_PROCESS_MARKER),
        format!("{}\n{pid}\n{started}\n", boot.trim()),
    )
    .map_err(|error| error.to_string())
}

fn process_start_time(pid: u32) -> Option<String> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)
        .map(str::to_owned)
}

fn recorded_process_dead(git_dir: &Path) -> bool {
    let Ok(marker) = std::fs::read_to_string(git_dir.join(REVIEW_PROCESS_MARKER)) else {
        return false;
    };
    let mut lines = marker.lines();
    let (Some(boot), Some(pid), Some(started), None) =
        (lines.next(), lines.next(), lines.next(), lines.next())
    else {
        return false;
    };
    let Ok(pid) = pid.parse::<u32>() else {
        return false;
    };
    let Ok(current_boot) = std::fs::read_to_string("/proc/sys/kernel/random/boot_id") else {
        return false;
    };
    if boot != current_boot.trim() {
        return true;
    }
    if process_start_time(pid).as_deref() == Some(started) {
        return false;
    }
    unsafe {
        libc::kill(-(pid as i32), 0) == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
}

impl WorktreeBackend {
    pub(crate) fn with_storage_roots(roots: Arc<StorageRoots>) -> Self {
        Self {
            storage_roots: Some(roots),
        }
    }

    /// A durable cleanup plan retains the registry name even after its workspace
    /// manifest has disappeared. A reused name never authorizes another path.
    pub(crate) fn verify_recorded(
        &self,
        project: &Path,
        path: &Path,
        name: &str,
    ) -> Result<(), WorktreeError> {
        let repo = git2::Repository::open(project)?;
        match repo.find_worktree(name) {
            Ok(record)
                if crate::worktree::canonical_planned_path(record.path())
                    != crate::worktree::canonical_planned_path(path) =>
            {
                Err(WorktreeError::Refused(
                    "checkout registration now names another path".into(),
                ))
            }
            Ok(_) => Ok(()),
            Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
    pub(crate) fn remove_recorded(
        &self,
        project: &Path,
        path: &Path,
        name: &str,
    ) -> Result<(), WorktreeError> {
        self.verify_recorded(project, path, name)?;
        // The project repo is opened before the directory goes: a teardown that
        // cannot reach the registry would leave a record naming a directory it
        // can no longer prune, so it refuses while there is still nothing lost.
        let repo = git2::Repository::open(project)?;
        location_lock::verify_still_removable(self.storage_roots.as_deref(), project, path, name)?;
        if path.exists() {
            std::fs::remove_dir_all(path)?;
        }
        // find_worktree on pruned bookkeeping surfaces as NotFound — sometimes
        // via a baffling "could not find '.git/shallow' to stat" — and either
        // spelling means the same thing: nothing left to prune.
        match repo.find_worktree(name) {
            Ok(registered) => {
                location_lock::prune(&registered, path, true)?;
            }
            Err(error) if error.code() == git2::ErrorCode::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        Ok(())
    }
}

impl IsolationBackend for WorktreeBackend {
    fn kind(&self) -> Isolation {
        Isolation::Worktree
    }

    fn materialize(&self, project: &Path, branch: &str, path: &Path) -> Result<(), WorktreeError> {
        let name = registered_name(path)?;
        let repo = git2::Repository::open(project)?;
        let reference = repo.find_reference(&local_branch_ref(branch))?;
        let mut options = git2::WorktreeAddOptions::new();
        options.reference(Some(&reference));
        // libgit2 checks for the shared directory before creating it exclusively.
        // Two first worktrees can both see it missing, so initialize it here.
        let registry = repo.commondir().join("worktrees");
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o755).create(&registry)
        };
        #[cfg(not(unix))]
        let created = std::fs::create_dir(&registry);
        match created {
            Ok(()) => {}
            Err(error)
                if error.kind() == std::io::ErrorKind::AlreadyExists && registry.is_dir() => {}
            Err(error) => return Err(error.into()),
        }
        let registered = repo.worktree(&name, path, Some(&options))?;
        // Git's own rule for a drive that may be away: a locked registration
        // survives every prune, including the one `git gc` runs.
        if crate::workspace::in_workspace_location(path) {
            location_lock::lock(&registered)?;
        }
        Ok(())
    }

    fn verify(&self, project: &Path, path: &Path, _branch: &str) -> Result<(), WorktreeError> {
        let actual = std::fs::canonicalize(path)?;
        let name = registered_name(&actual)?;
        let primary = git2::Repository::open(project)?;
        let registered = primary.find_worktree(&name).map_err(|_| {
            WorktreeError::Refused(format!(
                "existing path is not the registered worktree {name:?}"
            ))
        })?;
        if std::fs::canonicalize(registered.path())? != actual {
            return Err(WorktreeError::Refused(
                "registered worktree path does not match the persisted path".to_string(),
            ));
        }
        let checkout = git2::Repository::open(&actual)?;
        if std::fs::canonicalize(checkout.commondir())?
            != std::fs::canonicalize(primary.commondir())?
        {
            return Err(WorktreeError::Refused(
                "existing path belongs to a different git common directory".to_string(),
            ));
        }
        Ok(())
    }

    fn publish(&self, _project: &Path, _path: &Path, _branch: &str) -> Result<(), WorktreeError> {
        Ok(())
    }

    fn sync_base(
        &self,
        _project: &Path,
        _path: &Path,
        _base_branch: &str,
    ) -> Result<(), WorktreeError> {
        Ok(())
    }

    fn remove(&self, project: &Path, path: &Path) -> Result<(), WorktreeError> {
        self.remove_recorded(project, path, &registered_name(path)?)
    }

    fn discover(
        &self,
        project: &Path,
        _worktrees_root: &Path,
    ) -> Result<Vec<PathBuf>, WorktreeError> {
        let listed = run_git(project, &["worktree", "list", "--porcelain"])?;
        let primary = std::fs::canonicalize(project)?;
        Ok(listed
            .split("\n\n")
            .filter_map(checkout_path_in)
            .filter(|path| *path != primary)
            .collect())
    }

    fn prune(&self, project: &Path) -> Result<(), WorktreeError> {
        run_git(project, &["worktree", "prune"])?;
        Ok(())
    }

    fn holds_record(&self, project: &Path, name: &str) -> Result<bool, WorktreeError> {
        Ok(git2::Repository::open(project)?.find_worktree(name).is_ok())
    }

    fn teardown_record(
        &self,
        project: &Path,
        name: &str,
    ) -> Result<Option<BranchTeardown>, WorktreeError> {
        // `Repository::path()` is the caller's own admin directory, which is a
        // linked worktree's when the project root is itself one, so the shared
        // `commondir` is what holds the `worktrees/<name>` entries.
        let repo = git2::Repository::open(project)?;
        let registry_entry = repo.commondir().join("worktrees").join(name);
        match repo.find_worktree(name) {
            Ok(_) => teardown_in_git_dir(&registry_entry).map(Some),
            Err(error) if error.code() == git2::ErrorCode::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}

/// Whether `path` is a checkout Git was told to keep while it is out of sight,
/// such as one on a disconnected drive.
pub(crate) fn is_away(project: &Path, path: &Path) -> bool {
    let away = |repo: &git2::Repository, name: &str| {
        repo.find_worktree(name).is_ok_and(|registered| {
            registered.path() == path
                && matches!(
                    registered.is_locked(),
                    Ok(git2::WorktreeLockStatus::Locked(_))
                )
        })
    };
    !path.exists()
        && git2::Repository::open(project).is_ok_and(|repo| {
            repo.worktrees()
                .is_ok_and(|names| names.iter().flatten().any(|name| away(&repo, name)))
        })
}

/// Create a short-lived review checkout on an existing branch. Its ownership
/// record keeps removal from deleting the branch that the user selected.
pub fn materialize_review_target(project: &Path, branch: &str, path: &Path) -> Result<(), String> {
    review_worktree_git(
        project,
        &[
            OsStr::new("worktree"),
            OsStr::new("add"),
            OsStr::new("--"),
            path.as_os_str(),
            OsStr::new(branch),
        ],
    )?;
    if let Err(error) = super::record_branch_teardown(path, BranchTeardown::KeepsBranch) {
        let cleanup = review_worktree_git(
            project,
            &[
                OsStr::new("worktree"),
                OsStr::new("remove"),
                OsStr::new("--"),
                path.as_os_str(),
            ],
        );
        return Err(match cleanup {
            Ok(()) => error.to_string(),
            Err(cleanup) => format!(
                "{error}; review checkout {} could not be removed: {cleanup}",
                path.display()
            ),
        });
    }
    let marker = super::checkout_git_dir(path)
        .map_err(|error| error.to_string())?
        .join(REVIEW_TARGET_MARKER);
    if let Err(error) = std::fs::write(marker, format!("review-target-v1\n{branch}\n")) {
        let cleanup = review_worktree_git(
            project,
            &[
                OsStr::new("worktree"),
                OsStr::new("remove"),
                OsStr::new("--"),
                path.as_os_str(),
            ],
        );
        return Err(match cleanup {
            Ok(()) => format!("review checkout {} marker failed: {error}", path.display()),
            Err(cleanup) => format!(
                "review checkout {} marker failed: {error}; cleanup failed: {cleanup}",
                path.display()
            ),
        });
    }
    Ok(())
}

pub fn is_owned_review_target(project: &Path, path: &Path) -> bool {
    review_target_branch(project, path).is_ok()
}

fn review_target_branch(project: &Path, path: &Path) -> Result<String, String> {
    let repo = git2::Repository::open(project).map_err(|error| error.to_string())?;
    let name = registered_name(path).map_err(|error| error.to_string())?;
    let registered = repo
        .find_worktree(&name)
        .map_err(|error| error.to_string())?;
    if registered.path() != path {
        return Err("review checkout registry path changed".into());
    }
    if path.exists() {
        WorktreeBackend::default()
            .verify(project, path, "")
            .map_err(|error| error.to_string())?;
    }
    let git_dir = repo.commondir().join("worktrees").join(name);
    let marker = std::fs::read_to_string(git_dir.join(REVIEW_TARGET_MARKER))
        .map_err(|error| error.to_string())?;
    let branch = marker
        .strip_prefix("review-target-v1\n")
        .and_then(|text| text.strip_suffix('\n'))
        .filter(|branch| !branch.is_empty() && !branch.contains('\n'))
        .ok_or("invalid review checkout marker")?;
    if teardown_in_git_dir(&git_dir).map_err(|error| error.to_string())?
        != BranchTeardown::KeepsBranch
    {
        return Err("review checkout does not keep its branch".into());
    }
    Ok(branch.into())
}

/// Boot-only cleanup for a registered temporary review checkout. The caller
/// first proves the path is under Build's temporary review root and belongs to
/// an interrupted source; this helper proves its Git ownership record.
pub fn recover_review_target(project: &Path, path: &Path) -> Result<(), String> {
    let branch = review_target_branch(project, path)?;
    let repo = git2::Repository::open(project).map_err(|error| error.to_string())?;
    let name = registered_name(path).map_err(|error| error.to_string())?;
    let git_dir = repo.commondir().join("worktrees").join(&name);
    if git_dir.join(REVIEW_PROCESS_MARKER).exists() && !recorded_process_dead(&git_dir) {
        return Err(format!(
            "review checkout {} still has a live merge child",
            path.display()
        ));
    }
    if path.exists() {
        let checkout = git2::Repository::open(path).map_err(|error| error.to_string())?;
        if checkout
            .head()
            .ok()
            .and_then(|head| head.name().map(str::to_owned))
            != Some(local_branch_ref(&branch))
        {
            return Err(format!(
                "review checkout {} changed branches",
                path.display()
            ));
        }
    }
    let lock = git_dir.join("index.lock");
    if lock.exists() {
        if !recorded_process_dead(&git_dir) {
            return Err(format!(
                "review checkout {} still has an index lock or live merge child",
                path.display()
            ));
        }
        std::fs::remove_file(&lock).map_err(|error| {
            format!(
                "stale review lock {} could not be removed: {error}",
                lock.display()
            )
        })?;
    }
    if !path.exists() {
        let worktree = repo
            .find_worktree(&name)
            .map_err(|error| error.to_string())?;
        let mut options = git2::WorktreePruneOptions::new();
        options.valid(true).working_tree(true);
        return worktree
            .prune(Some(&mut options))
            .map_err(|error| error.to_string());
    }
    review_worktree_git(
        project,
        &[
            OsStr::new("worktree"),
            OsStr::new("remove"),
            OsStr::new("--force"),
            OsStr::new("--"),
            path.as_os_str(),
        ],
    )
}

/// Remove only the temporary checkout recorded as Build-owned. Never remove
/// an existing user checkout or the target branch itself.
pub fn remove_review_target(project: &Path, branch: &str, path: &Path) -> Result<(), String> {
    WorktreeBackend::default()
        .verify(project, path, branch)
        .map_err(|error| error.to_string())?;
    if super::branch_teardown(path).map_err(|error| error.to_string())?
        != BranchTeardown::KeepsBranch
    {
        return Err(format!(
            "review checkout {} lacks its keep-branch record",
            path.display()
        ));
    }
    let repo = git2::Repository::open(path).map_err(|error| error.to_string())?;
    if repo.state() != git2::RepositoryState::Clean {
        return Err(format!(
            "review checkout {} has a Git operation in progress",
            path.display()
        ));
    }
    let expected = local_branch_ref(branch);
    if repo
        .head()
        .ok()
        .and_then(|head| head.name().map(str::to_owned))
        != Some(expected)
    {
        return Err(format!(
            "review checkout {} switched branches",
            path.display()
        ));
    }
    if !run_git(
        path,
        &[
            "status",
            "--porcelain",
            "--ignored",
            "--untracked-files=all",
        ],
    )
    .map_err(|error| error.to_string())?
    .is_empty()
    {
        return Err(format!(
            "review checkout {} has local changes",
            path.display()
        ));
    }
    review_worktree_git(
        project,
        &[
            OsStr::new("worktree"),
            OsStr::new("remove"),
            OsStr::new("--"),
            path.as_os_str(),
        ],
    )
}

fn review_worktree_git(project: &Path, args: &[&OsStr]) -> Result<(), String> {
    let output = run_git_with_deadline(project, args).map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(git_failure(args, &output).to_string())
    }
}

/// The name git's registry knows the checkout at `path` by, refused when the
/// path has no directory to be called by.
fn registered_name(path: &Path) -> Result<String, WorktreeError> {
    checkout_name(path).ok_or_else(|| {
        WorktreeError::Refused(format!(
            "checkout path has no directory name: {}",
            path.display()
        ))
    })
}

/// The canonical path in one `git worktree list --porcelain` block, or `None`
/// for a block that names no live checkout (bare, prunable, or gone from disk).
fn checkout_path_in(block: &str) -> Option<PathBuf> {
    let mut path = None;
    for line in block.trim().lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            path = Some(PathBuf::from(rest));
        } else if line == "bare" || line.starts_with("prunable") {
            return None;
        }
    }
    std::fs::canonicalize(path?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git_fixture::{git_in, init_repo};
    use crate::isolation::{record_branch_teardown, BranchTeardown};

    #[test]
    fn concurrent_first_worktrees_share_one_registration_parent_smoke() {
        // The barrier aligns the callers. How they reach libgit2's original
        // check and mkdir still depends on scheduling, so use fresh repos.
        let failures: Vec<_> = (0..64)
            .filter_map(|attempt| {
                create_first_worktrees_concurrently()
                    .err()
                    .map(|error| (attempt, error))
            })
            .collect();
        assert!(
            failures.is_empty(),
            "{} of 64 fresh repositories failed: {failures:?}",
            failures.len()
        );
    }

    fn create_first_worktrees_concurrently() -> Result<(), WorktreeError> {
        let (dir, project) = init_repo();
        let repo = git2::Repository::open(&project)?;
        let registry = repo.commondir().join("worktrees");
        let branches = ["first", "second"];
        let ready = std::sync::Barrier::new(branches.len());
        let commit = repo.head()?.peel_to_commit()?;
        for branch in branches {
            repo.branch(branch, &commit, false)?;
        }

        let results = std::thread::scope(|scope| {
            let workers = branches.map(|branch| {
                let checkout = dir.path().join(branch);
                let (project, registry, ready) = (&project, &registry, &ready);
                scope.spawn(move || {
                    let registry_was_absent = !registry.exists();
                    ready.wait();
                    assert!(registry_was_absent, "the registry starts empty");
                    WorktreeBackend::default().materialize(project, branch, &checkout)
                })
            });
            workers.map(|worker| worker.join().unwrap())
        });

        for (branch, result) in branches.into_iter().zip(results) {
            result?;
            assert!(registry.join(branch).is_dir());
            WorktreeBackend::default().verify(&project, &dir.path().join(branch), branch)?;
        }
        Ok(())
    }

    #[test]
    fn a_file_at_the_registration_parent_is_refused() {
        let (dir, project) = init_repo();
        let repo = git2::Repository::open(&project).unwrap();
        let commit = repo.head().unwrap().peel_to_commit().unwrap();
        repo.branch("first", &commit, false).unwrap();
        let registry = repo.commondir().join("worktrees");
        let checkout = dir.path().join("first");
        std::fs::write(&registry, b"keep this file").unwrap();

        let error = WorktreeBackend::default()
            .materialize(&project, "first", &checkout)
            .unwrap_err();

        assert!(
            matches!(&error, WorktreeError::Io(io) if io.kind() == std::io::ErrorKind::AlreadyExists),
            "expected the existing file error, got {error:?}"
        );
        assert_eq!(std::fs::read(&registry).unwrap(), b"keep this file");
        assert!(!checkout.exists());
    }

    /// A linked worktree's record outlives its working directory, because git
    /// keeps it in the project rather than in the checkout — so the one fact a
    /// vanished checkout cannot answer for itself is still there to read.
    #[test]
    fn a_vanished_worktree_still_answers_from_the_record_git_holds() {
        let (dir, project) = init_repo();
        let checkout = dir.path().join("borrowed");
        git_in(
            &project,
            &[
                "worktree",
                "add",
                checkout.to_str().unwrap(),
                "-b",
                "theirs",
            ],
        );
        record_branch_teardown(&checkout, BranchTeardown::KeepsBranch).unwrap();
        std::fs::remove_dir_all(&checkout).unwrap();

        assert_eq!(
            WorktreeBackend::default()
                .teardown_record(&project, "borrowed")
                .unwrap(),
            Some(BranchTeardown::KeepsBranch),
        );
    }

    /// A registered checkout with no marker is one Build did not create, and
    /// that reading is the record's, not an absence of one.
    #[test]
    fn an_unmarked_registration_is_still_a_record() {
        let (dir, project) = init_repo();
        let checkout = dir.path().join("by-hand");
        git_in(
            &project,
            &["worktree", "add", checkout.to_str().unwrap(), "-b", "side"],
        );
        std::fs::remove_dir_all(&checkout).unwrap();

        assert_eq!(
            WorktreeBackend::default()
                .teardown_record(&project, "by-hand")
                .unwrap(),
            Some(BranchTeardown::DeletesBranch),
        );
    }

    /// A checkout sitting directly under a worktrees root — the only shape
    /// there was before workspaces, and the shape every registry already on a
    /// user's machine was written with — is still registered, verified,
    /// discovered and torn down under its plain directory name. No migration:
    /// the workspace rule reaches only a mount whose parent holds the manifest.
    #[test]
    fn a_legacy_checkout_under_a_worktrees_root_keeps_its_directory_name() {
        let (dir, project) = init_repo();
        git_in(&project, &["branch", "csv-export"]);
        let root = dir.path().join("worktrees");
        std::fs::create_dir_all(&root).unwrap();
        let checkout = root.join("csv-export");

        WorktreeBackend::default()
            .materialize(&project, "csv-export", &checkout)
            .unwrap();

        assert!(
            project.join(".git/worktrees/csv-export").is_dir(),
            "git registered the checkout under its own directory name"
        );
        WorktreeBackend::default()
            .verify(&project, &checkout, "csv-export")
            .unwrap();
        assert!(WorktreeBackend::default()
            .holds_record(&project, "csv-export")
            .unwrap());
        record_branch_teardown(&checkout, BranchTeardown::KeepsBranch).unwrap();
        assert_eq!(
            WorktreeBackend::default()
                .teardown_record(&project, "csv-export")
                .unwrap(),
            Some(BranchTeardown::KeepsBranch),
        );
        assert_eq!(
            WorktreeBackend::default()
                .discover(&project, &root)
                .unwrap(),
            vec![std::fs::canonicalize(&checkout).unwrap()],
        );

        WorktreeBackend::default()
            .remove(&project, &checkout)
            .unwrap();

        assert!(!checkout.exists());
        assert!(!WorktreeBackend::default()
            .holds_record(&project, "csv-export")
            .unwrap());
    }

    /// No registration is no record: git holds nothing to read, so the branch
    /// is nobody's to vouch for.
    #[test]
    fn a_name_git_never_registered_holds_no_record() {
        let (_dir, project) = init_repo();

        assert_eq!(
            WorktreeBackend::default()
                .teardown_record(&project, "never-here")
                .unwrap(),
            None,
        );
    }
}
