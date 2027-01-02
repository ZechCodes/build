mod pins;
pub(crate) use pins::remove_inherited;
mod remote_tracking;

use super::DiskId;
use crate::git_process::{
    git_failure, run_git_cancellable, run_git_cancellable_with_input, run_git_with_deadline,
};
use crate::reclaim::{containment::ValidatedBoundary, Budget};
use git2::{ErrorCode, Oid, Repository};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Checkout {
    pub(super) source: PathBuf,
    source_id: DiskId,
    objects: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    refs: RefSnapshot,
    #[serde(default)]
    pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) compact_pins: Option<String>,
    pub(super) branch: String,
    head: String,
    kind: Kind,
    pub(super) saves: Vec<BranchSave>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Kind {
    Linked {
        admin: PathBuf,
        admin_id: DiskId,
        previous_lock: Option<String>,
    },
    Private,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct BranchSave {
    pub(super) branch: String,
    previous: Option<String>,
    tip: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_anchor: Option<SourceRefAnchor>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct SourceRefAnchor {
    name: String,
    target: String,
}

impl SourceRefAnchor {
    fn for_previous_tip(repo: &Repository, branch: &str, previous: Oid) -> Result<Option<Self>> {
        let branch_ref = format!("refs/heads/{branch}");
        for reference in repo.references().map_err(display)? {
            let reference = reference.map_err(display)?;
            let (Some(name), Some(target)) = (reference.name(), reference.target()) else {
                continue;
            };
            // Review cleanup can delete receiving branches in the source.
            let durable = (name.starts_with("refs/heads/")
                && !name.starts_with("refs/heads/review/"))
                || name.starts_with("refs/tags/")
                || remote_tracking::is_remote_tracking(name.as_bytes());
            if name == branch_ref || !durable {
                continue;
            }
            let Ok(commit) = reference.peel_to_commit() else {
                continue;
            };
            if commit.id() == previous
                || repo
                    .graph_descendant_of(commit.id(), previous)
                    .unwrap_or(false)
            {
                return Ok(Some(Self {
                    name: name.to_owned(),
                    target: target.to_string(),
                }));
            }
        }
        Ok(None)
    }

    fn lock<'repo>(
        &self,
        repo: &'repo Repository,
        branch: &str,
    ) -> Result<git2::Transaction<'repo>> {
        let mut lock = repo.transaction().map_err(display)?;
        lock.lock_ref(&self.name).map_err(display)?;
        let expected = Oid::from_str(&self.target).map_err(display)?;
        // Hold the independent ref through the guarded branch update. Checking
        // only its resolved OID could accept a new symbolic alias of the branch.
        if repo
            .find_reference(&self.name)
            .ok()
            .and_then(|reference| reference.target())
            != Some(expected)
        {
            return Err(format!(
                "Source ref {} no longer protects the previous tip of {branch}. Retry suspension.",
                self.name
            ));
        }
        Ok(lock)
    }
}

pub(super) fn open(path: &Path) -> Result<Repository> {
    let repo = Repository::open_ext(path, git2::RepositoryOpenFlags::NO_SEARCH, &[] as &[&Path])
        .map_err(display)?;
    if repo
        .workdir()
        .and_then(|root| root.canonicalize().ok())
        .as_deref()
        != Some(path)
    {
        return Err("Git's working directory differs from the managed checkout. Restore its original Git configuration.".into());
    }
    Ok(repo)
}

pub(super) fn checkout(
    local_path: &Path,
    source_path: &Path,
    local: &Repository,
    blockers: &mut Vec<String>,
    budget: &Budget,
) -> Result<Checkout> {
    inspect_changes(
        &WorkTree::new(local_path, local.path()),
        local,
        crate::isolation::rift_marker_names(local_path, source_path),
        blockers,
        Some(budget),
    );
    let (branch, head) = branch_tip(local)?;
    let source = source_path
        .canonicalize()
        .map_err(|_| "Source is missing. Restore its registered path before suspending.")?;
    if source.starts_with(local_path) {
        return Err("The source is inside this checkout. Move it to a registered folder outside the workspace.".into());
    }
    let source_repo = open(&source).map_err(|error| {
        format!("Cannot read the source repository. Restore it before suspending. {error}")
    })?;
    let source_admin = source_repo.commondir().canonicalize().map_err(display)?;
    let source_id = DiskId::read(&source_admin)?;
    let (kind, saves) = if local.is_worktree() {
        let (admin, previous_lock) = linked_admin(local_path, local, &source_admin)?;
        if tip(&source_repo, &branch)? != Some(head) {
            return Err("The source branch does not name this commit. Restore the branch tip before suspending.".into());
        }
        let admin_id = DiskId::read(&admin)?;
        (
            Kind::Linked {
                admin,
                admin_id,
                previous_lock,
            },
            Vec::new(),
        )
    } else {
        independent(local_path, local)?;
        let saves = private_saves(local, &source, &source_repo, &branch, head, blockers)?;
        (Kind::Private, saves)
    };
    let (refs, objects) = if matches!(kind, Kind::Private) {
        (named_refs(local)?, pins::object_tips(local, head, budget)?)
    } else {
        (Vec::new(), vec![head.to_string()])
    };
    Ok(Checkout {
        source,
        source_id,
        objects,
        refs,
        pinned: true,
        compact_pins: matches!(kind, Kind::Private).then(|| uuid::Uuid::new_v4().to_string()),
        branch,
        head: head.to_string(),
        kind,
        saves,
    })
}

fn independent(path: &Path, local: &Repository) -> Result<()> {
    if !path
        .join(".git")
        .symlink_metadata()
        .is_ok_and(|info| info.is_dir())
        || local.path().canonicalize().map_err(display)? != path.join(".git")
        || local.commondir().canonicalize().map_err(display)? != path.join(".git")
        || path
            .join(".git/objects/info/alternates")
            .symlink_metadata()
            .is_ok()
    {
        return Err("Git storage is shared or outside the checkout. Restore an independent Git directory first.".into());
    }
    remote_tracking::validate_layout(local.path())?;
    let registrations = path.join(".git/worktrees");
    if registrations.symlink_metadata().is_ok()
        && (!registrations
            .symlink_metadata()
            .is_ok_and(|info| info.is_dir())
            || fs::read_dir(registrations)
                .map_err(display)?
                .next()
                .is_some())
    {
        return Err("This private repository owns other Git worktrees. Move or safely remove those worktrees first.".into());
    }
    Ok(())
}

fn linked_admin(
    path: &Path,
    local: &Repository,
    source: &Path,
) -> Result<(PathBuf, Option<String>)> {
    let admin = local.path().canonicalize().map_err(display)?;
    if local.commondir().canonicalize().map_err(display)? != source
        || admin.parent() != Some(source.join("worktrees").as_path())
        || !path
            .join(".git")
            .symlink_metadata()
            .is_ok_and(|info| info.is_file())
    {
        return Err("Linked worktree does not belong to its recorded source. Repair its Git registration first.".into());
    }
    let back = fs::read_to_string(admin.join("gitdir")).map_err(display)?;
    if Path::new(back.trim()) != path.join(".git") {
        return Err(
            "The source worktree registration points elsewhere. Repair it before suspending."
                .into(),
        );
    }
    let previous_lock = match read_lock(&admin)? {
        Some(reason)
            if crate::workspace::in_workspace_location(path)
                && crate::isolation::location_lock::is_builds(&reason) =>
        {
            Some(reason)
        }
        Some(_) => return Err("Git worktree is locked. Unlock it before suspending.".into()),
        None => None,
    };
    Ok((admin, previous_lock))
}

struct WorkTree<'a> {
    root: &'a Path,
    git_dir: &'a Path,
}

impl<'a> WorkTree<'a> {
    fn new(root: &'a Path, git_dir: &'a Path) -> Self {
        Self { root, git_dir }
    }

    fn run(&self, args: &[&str], budget: Option<&Budget>, limit: Duration) -> Result<Vec<u8>> {
        let mut explicit = vec![
            OsStr::new("--git-dir"),
            self.git_dir.as_os_str(),
            OsStr::new("--work-tree"),
            self.root.as_os_str(),
        ];
        explicit.extend(args.iter().map(OsStr::new));
        run(self.root, &explicit, budget, limit)
    }
}

const SHORT_GIT: Duration = Duration::from_secs(30);
pub(super) const LONG_GIT: Duration = Duration::from_secs(300);

fn inspect_changes(
    tree: &WorkTree<'_>,
    local: &Repository,
    rift: bool,
    blockers: &mut Vec<String>,
    budget: Option<&Budget>,
) {
    if local.state() != git2::RepositoryState::Clean
        || local.path().join("index.lock").symlink_metadata().is_ok()
    {
        blockers.push(
            "A Git operation is in progress. Finish or abort it and release the index lock.".into(),
        );
    }
    inspect_private_stash(local, blockers);
    match tree.run(&["ls-files", "-v", "-z"], budget, SHORT_GIT) {
        Ok(output) if output.split(|byte| *byte == 0).any(|record| {
            record.first().is_some_and(|tag| tag.is_ascii_lowercase() || *tag == b'S')
        }) => blockers.push("The index uses assume-unchanged or skip-worktree. Clear these flags, expand sparse checkout, then verify and commit changes.".into()),
        Ok(_) => {}
        Err(error) => blockers.push(format!("Git index flags could not be read. Repair the index. {error}")),
    }
    match tree.run(
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=normal",
            "--ignore-submodules=none",
        ],
        budget,
        SHORT_GIT,
    ) {
        Ok(output) => report_status(&output, rift, blockers),
        Err(error) => blockers.push(format!(
            "Git status could not be read. Repair the checkout. {error}"
        )),
    }
}

fn inspect_private_stash(local: &Repository, blockers: &mut Vec<String>) {
    // A linked checkout leaves the shared stash and its objects in place.
    if local.is_worktree() {
        return;
    }
    match local.find_reference("refs/stash") {
        Ok(_) => blockers.push("A stash would be lost or unavailable. Apply it and commit the work, or move it to another repository and drop it here.".into()),
        Err(error) if error.code() == ErrorCode::NotFound => {}
        Err(error) => blockers.push(format!("The stash ref could not be read. Repair the checkout. {error}")),
    }
}

/// Use Git's own exclude interpretation as well as libgit2's. The two Git
/// lists give us ignored files and wholly ignored directories respectively.
pub(super) fn ignored_paths(
    root: &Path,
    git_dir: &Path,
    budget: &Budget,
) -> Result<BTreeSet<PathBuf>> {
    let tree = WorkTree::new(root, git_dir);
    let mut args = vec![
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "-z",
    ];
    let mut ignored = BTreeSet::new();
    for directories in [false, true] {
        if directories {
            args.push("--directory");
        }
        let listing = tree.run(&args, Some(budget), SHORT_GIT)?;
        for name in listing
            .split(|byte| *byte == 0)
            .filter(|name| !name.is_empty())
        {
            let name = name.strip_suffix(b"/").unwrap_or(name);
            ignored.insert(PathBuf::from(OsStr::from_bytes(name)));
        }
    }
    Ok(ignored)
}

fn report_status(output: &[u8], rift: bool, blockers: &mut Vec<String>) {
    let mut records = output
        .split(|byte| *byte == 0)
        .filter(|record| record.len() >= 3);
    let mut staged = false;
    let mut unstaged = false;
    let mut untracked = false;
    while let Some(record) = records.next() {
        if record.starts_with(b"?? ") {
            untracked |= !(rift && record == b"?? .rift");
            continue;
        }
        staged |= record[0] != b' ';
        unstaged |= record[1] != b' ';
        if matches!(record[0], b'R' | b'C') || matches!(record[1], b'R' | b'C') {
            records.next();
        }
    }
    for (blocked, reason) in [
        (staged, "There are staged changes. Commit them."),
        (
            unstaged,
            "There are unstaged changes. Commit them or restore the tracked files.",
        ),
        (
            untracked,
            "There are untracked files. Commit them, ignore them, or move them elsewhere.",
        ),
    ] {
        if blocked {
            blockers.push(reason.to_owned());
        }
    }
}

fn branch_tip(repo: &Repository) -> Result<(String, Oid)> {
    let head = repo
        .head()
        .map_err(|_| "HEAD is unborn or missing. Commit the initial work on a named branch.")?;
    let branch = head
        .name()
        .and_then(|name| name.strip_prefix("refs/heads/"))
        .ok_or(
            "HEAD is detached or its branch name cannot be read. Switch to a named local branch.",
        )?;
    let oid = head.peel_to_commit().map_err(display)?.id();
    Ok((branch.to_owned(), oid))
}

fn tip(repo: &Repository, branch: &str) -> Result<Option<Oid>> {
    match repo.find_reference(&format!("refs/heads/{branch}")) {
        Ok(reference) if reference.symbolic_target_bytes().is_none() => reference
            .peel_to_commit()
            .map(|commit| Some(commit.id()))
            .map_err(display),
        Ok(_) => Err(format!(
            "Source branch {branch} is symbolic. Choose a regular branch."
        )),
        Err(error) if error.code() == ErrorCode::NotFound => Ok(None),
        Err(error) => Err(display(error)),
    }
}

fn private_saves(
    local: &Repository,
    source: &Path,
    source_repo: &Repository,
    branch: &str,
    head: Oid,
    blockers: &mut Vec<String>,
) -> Result<Vec<BranchSave>> {
    let mut saves = Vec::new();
    let roots = SourceRefs::read(source_repo)?;
    let current_ref = format!("refs/heads/{branch}");
    for reference in local.references().map_err(display)? {
        let reference = reference.map_err(display)?;
        if remote_tracking::is_remote_tracking(reference.name_bytes())
            || pins::inherited(&reference)
        {
            continue;
        }
        let Some(name) = reference.name() else {
            blockers.push(
                "A Git ref has a non-UTF-8 name. Preserve or rename it before suspending.".into(),
            );
            continue;
        };
        let Some(oid) = reference.target() else {
            check_symbolic_local_ref(&reference, name, blockers);
            continue;
        };
        if name == "refs/stash" || name == current_ref {
            continue;
        }
        if roots.covers(source_repo, &reference, oid)? {
            continue;
        }
        let Some(other) = name.strip_prefix("refs/heads/") else {
            blockers.push(format!("{name} holds objects the source cannot recover. Preserve this ref in the source or remove it from the clone."));
            continue;
        };
        record_save(local, source, source_repo, other, oid, &mut saves, blockers);
    }
    if let Err(error) = require_unoccupied(source, branch, None) {
        blockers.push(error);
    } else {
        record_save(
            local,
            source,
            source_repo,
            branch,
            head,
            &mut saves,
            blockers,
        );
    }
    Ok(saves)
}

fn check_symbolic_local_ref(
    reference: &git2::Reference<'_>,
    name: &str,
    blockers: &mut Vec<String>,
) {
    if reference.symbolic_target_bytes().is_some_and(|target| {
        remote_tracking::is_remote_tracking(target) || target.starts_with(b"refs/build/suspension/")
    }) {
        blockers.push(format!("{name} points at a remote-tracking ref or Build suspension ref. Preserve its commit on a regular local ref before suspending."));
    }
}

type RefSnapshot = Vec<(Vec<u8>, Vec<u8>)>;

fn named_refs(repo: &Repository) -> Result<RefSnapshot> {
    let mut refs = BTreeMap::new();
    for reference in repo.references().map_err(display)? {
        let reference = reference.map_err(display)?;
        if pins::inherited(&reference) {
            continue;
        }
        let target = match reference.symbolic_target_bytes() {
            Some(target) => target.to_vec(),
            None => reference
                .target()
                .ok_or("Git ref has no target.")?
                .to_string()
                .into_bytes(),
        };
        refs.insert(reference.name_bytes().to_vec(), target);
    }
    Ok(refs.into_iter().collect())
}

struct SourceRefs {
    objects: std::collections::HashSet<Oid>,
    commits: std::collections::BTreeSet<Oid>,
}

impl SourceRefs {
    fn read(repo: &Repository) -> Result<Self> {
        let mut objects = std::collections::HashSet::new();
        let mut commits = std::collections::BTreeSet::new();
        for reference in repo.references().map_err(display)? {
            let reference = reference.map_err(display)?;
            if pins::inherited(&reference) {
                continue;
            }
            objects.extend(reference.target());
            if let Ok(commit) = reference.peel_to_commit() {
                commits.insert(commit.id());
            }
        }
        Ok(Self { objects, commits })
    }

    fn covers(
        &self,
        source: &Repository,
        reference: &git2::Reference<'_>,
        oid: Oid,
    ) -> Result<bool> {
        if self.objects.contains(&oid) {
            return Ok(true);
        }
        let Ok(commit) = reference.peel_to_commit() else {
            return Ok(false);
        };
        if oid != commit.id() || source.find_commit(oid).is_err() {
            return Ok(false);
        }
        for root in &self.commits {
            if *root == oid || source.graph_descendant_of(*root, oid).map_err(display)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

fn record_save(
    local: &Repository,
    source: &Path,
    repo: &Repository,
    branch: &str,
    head: Oid,
    saves: &mut Vec<BranchSave>,
    blockers: &mut Vec<String>,
) {
    match prepare_save(local, source, repo, branch, head) {
        Ok(Some(save)) => saves.push(save),
        Ok(None) => {}
        Err(error) => blockers.push(error),
    }
}

fn prepare_save(
    local: &Repository,
    source: &Path,
    repo: &Repository,
    branch: &str,
    head: Oid,
) -> Result<Option<BranchSave>> {
    let previous = tip(repo, branch)?;
    if previous == Some(head) {
        return Ok(None);
    }
    let previous_anchor = match previous {
        Some(old) if !local.graph_descendant_of(head, old).unwrap_or(false) => Some(
            SourceRefAnchor::for_previous_tip(repo, branch, old)?.ok_or_else(|| format!(
                "Source branch {branch} has diverged or moved and its tip is not covered by another source ref. Reconcile it without discarding work, or rename the clone branch."
            ))?,
        ),
        _ => None,
    };
    require_unoccupied(source, branch, None)?;
    Ok(Some(BranchSave {
        branch: branch.to_owned(),
        previous: previous.map(|oid| oid.to_string()),
        tip: head.to_string(),
        previous_anchor,
    }))
}

fn require_unoccupied(source: &Path, branch: &str, own: Option<&Path>) -> Result<()> {
    if let Some(reason) = crate::app::workspaces::suspension_branch_hold(source, branch, own) {
        return Err(format!("Cannot use source branch {branch}: {reason}. Switch that checkout to another branch first."));
    }
    Ok(())
}

impl Checkout {
    fn source_repo(&self) -> Result<Repository> {
        let current = self
            .source
            .canonicalize()
            .map_err(|_| "Source is missing. Restore its registered path.")?;
        let repo = open(&current)?;
        if current != self.source
            || !DiskId::read(&repo.commondir().canonicalize().map_err(display)?)?
                .matches_journal(self.source_id)
        {
            return Err(
                "The registered source changed. Restore the original source repository.".into(),
            );
        }
        Ok(repo)
    }

    pub(super) fn private(&self) -> bool {
        matches!(self.kind, Kind::Private)
    }

    pub(super) fn check_resume(&self, path: &Path, reason: &str, transaction: &str) -> Result<()> {
        let source = self.source_repo()?;
        let branch = &self.branch;
        let head = tip(&source, branch)?;
        if head.is_none() {
            return Err(format!(
                "Source branch {branch} is missing. Restore it at {}.",
                self.head
            ));
        }
        if head.map(|oid| oid.to_string()).as_ref() != Some(&self.head) {
            return Err(format!("Source branch {branch} moved. Restore it at {} or preserve its new tip on another branch first.", self.head));
        }
        self.verify_source_objects(&source, transaction)?;
        match &self.kind {
            Kind::Linked {
                admin, admin_id, ..
            } => {
                if !DiskId::read(admin)?.matches_journal(*admin_id)
                    || !matches_lock_reason(read_lock(admin)?.as_deref(), reason)
                {
                    return Err(
                        "The linked worktree registration was changed. Restore it before resuming."
                            .into(),
                    );
                }
                require_unoccupied(&self.source, branch, Some(path))
            }
            Kind::Private => require_unoccupied(&self.source, branch, None),
        }
    }

    pub(super) fn save_branches(
        &self,
        local: &Path,
        transaction: &str,
        budget: &crate::reclaim::Budget,
    ) -> Result<()> {
        let repo = self.source_repo()?;
        self.pins(&repo, transaction).install(local, budget)?;
        for save in &self.saves {
            budget.check().map_err(|_| "Saving source branches exceeded its time budget. Retry with fewer unsaved branches.")?;
            save.apply(&repo, &self.source, transaction, budget)?;
        }
        Ok(())
    }

    pub(super) fn rollback_branches(
        &self,
        transaction: &str,
        budget: &crate::reclaim::Budget,
    ) -> Result<()> {
        if self.saves.is_empty() {
            return Ok(());
        }
        let repo = self.source_repo()?;
        for save in self.saves.iter().rev() {
            budget.check().map_err(|_| {
                "Rolling back source branch saves exceeded its time budget. Retry recovery."
            })?;
            save.rollback(&repo, &self.source, transaction)?;
        }
        Ok(())
    }

    pub(super) fn lock(&self, original: &Path, reason: &str) -> Result<()> {
        let Kind::Linked {
            admin,
            admin_id,
            previous_lock,
        } = &self.kind
        else {
            return Ok(());
        };
        if !DiskId::read(admin)?.matches_journal(*admin_id) || &read_lock(admin)? != previous_lock {
            return Err("Git worktree lock changed. Restore its original lock and retry.".into());
        }
        if previous_lock.is_some() {
            super::atomic_write(&admin.join("locked"), reason.as_bytes()).map_err(display)?;
        } else {
            command_os(
                &self.source,
                &[
                    "worktree".as_ref(),
                    "lock".as_ref(),
                    "--reason".as_ref(),
                    reason.as_ref(),
                    "--".as_ref(),
                    original.as_os_str(),
                ],
            )?;
            fs::File::open(admin.join("locked"))
                .and_then(|file| file.sync_all())
                .map_err(display)?;
        }
        sync_directory(admin)
    }

    pub(super) fn unlock(&self, reason: &str) -> Result<()> {
        let Kind::Linked {
            admin,
            admin_id,
            previous_lock,
        } = &self.kind
        else {
            return Ok(());
        };
        if !DiskId::read(admin)?.matches_journal(*admin_id) {
            return Err("Git worktree registration changed. Restore it before retrying.".into());
        }
        let lock = read_lock(admin)?;
        if &lock == previous_lock {
            return Ok(());
        }
        if !matches_lock_reason(lock.as_deref(), reason) {
            return Err("Git worktree lock changed. Restore Build's lock before retrying.".into());
        }
        let path = admin.join("locked");
        if let Some(previous) = previous_lock {
            super::atomic_write(&path, previous.as_bytes()).map_err(display)?;
        } else {
            fs::remove_file(path).map_err(display)?;
        }
        sync_directory(admin)
    }

    pub(super) fn prepare_restore(&self, scratch: &Path, budget: &Budget) -> Result<()> {
        if let Kind::Linked { admin, .. } = &self.kind {
            use std::os::unix::ffi::OsStrExt;
            let mut marker = b"gitdir: ".to_vec();
            marker.extend_from_slice(admin.as_os_str().as_bytes());
            marker.push(b'\n');
            return fs::write(scratch.join(".git"), marker).map_err(display);
        }
        let repo = self.source_repo()?;
        let objects = DiskId::read(&repo.commondir().join("objects"))?;
        let mut args = vec![
            "clone".as_ref(),
            "--local".as_ref(),
            "--no-checkout".as_ref(),
        ];
        if objects.device != DiskId::read(scratch)?.device {
            args.push("--no-hardlinks".as_ref());
        }
        args.extend(["--".as_ref(), self.source.as_os_str(), ".".as_ref()]);
        run(scratch, &args, Some(budget), LONG_GIT)?;
        // Keep only the recovered object store. The workspace owns its
        // original config, HEAD, branch refs, index and reflogs.
        for entry in fs::read_dir(scratch.join(".git")).map_err(display)? {
            let entry = entry.map_err(display)?;
            if entry.file_name() != "objects" {
                if entry.file_type().map_err(display)?.is_dir() {
                    fs::remove_dir_all(entry.path()).map_err(display)?;
                } else {
                    fs::remove_file(entry.path()).map_err(display)?;
                }
            }
        }
        Ok(())
    }

    fn staged_repo(&self, scratch: &Path) -> Result<Repository> {
        let repo = Repository::open_ext(
            scratch,
            git2::RepositoryOpenFlags::NO_SEARCH,
            &[] as &[&Path],
        )
        .map_err(display)?;
        let git_dir = repo.path().canonicalize().map_err(display)?;
        let owns_git_dir = match &self.kind {
            Kind::Linked {
                admin, admin_id, ..
            } => &git_dir == admin && DiskId::read(admin)?.matches_journal(*admin_id),
            Kind::Private => git_dir == scratch.join(".git"),
        };
        if !owns_git_dir {
            return Err("The staged checkout has different Git metadata. Restore its original registration before retrying.".into());
        }
        Ok(repo)
    }

    pub(super) fn validate_staged(
        &self,
        path: &Path,
        rift: bool,
        budget: &Budget,
    ) -> Result<Repository> {
        let repo = self.staged_repo(path)?;
        repo.set_workdir(path, false).map_err(display)?;
        self.verify_head(&repo)?;
        if self.private() {
            independent(path, &repo)?;
            if named_refs(&repo)? != self.refs {
                return Err(
                    "Git refs changed during suspension. Wait for writers to finish and retry."
                        .into(),
                );
            }
            if pins::object_tips(&repo, Oid::from_str(&self.head).map_err(display)?, budget)?
                != self.objects
            {
                return Err("Private Git reflogs changed during suspension. Wait for writers to finish and retry.".into());
            }
        }
        let mut blockers = Vec::new();
        inspect_changes(
            &WorkTree::new(path, repo.path()),
            &repo,
            rift,
            &mut blockers,
            Some(budget),
        );
        if !blockers.is_empty() {
            return Err(blockers.join("\n"));
        }
        Ok(repo)
    }

    pub(super) fn verify_linked_discard(
        &self,
        path: &Path,
        reason: &str,
        budget: &Budget,
    ) -> Result<()> {
        let repo = self.staged_repo(path)?;
        self.verify_head(&repo)?;
        if !matches_lock_reason(read_lock(repo.path())?.as_deref(), reason) {
            return Err(
                "Git worktree lock changed while staging. Restore Build's lock and retry.".into(),
            );
        }
        let mut blockers = Vec::new();
        inspect_changes(
            &WorkTree::new(path, repo.path()),
            &repo,
            false,
            &mut blockers,
            Some(budget),
        );
        if blockers.is_empty() {
            Ok(())
        } else {
            Err(blockers.join("\n"))
        }
    }

    fn verify_head(&self, repo: &Repository) -> Result<()> {
        let (branch, head) = branch_tip(repo)?;
        if branch != self.branch || head.to_string() != self.head {
            return Err(
                "Git opened a different branch or commit. Restore the recorded checkout and retry."
                    .into(),
            );
        }
        Ok(())
    }

    pub(super) fn recreate(&self, scratch: &Path, budget: &Budget) -> Result<()> {
        let repo = self.staged_repo(scratch)?;
        self.verify_head(&repo)?;
        self.verify_objects(&repo)?;
        WorkTree::new(scratch, repo.path()).run(
            &["checkout-index", "--all"],
            Some(budget),
            LONG_GIT,
        )?;
        Ok(())
    }

    pub(super) fn restore_remote_tracking(
        &self,
        guard: &ValidatedBoundary,
        mount: &Path,
        budget: &Budget,
    ) -> Result<()> {
        if !self.private() {
            return Ok(());
        }
        let path = guard.expected_root().join(mount);
        let checkout = self.staged_repo(&path)?;
        let git_dir = mount.join(".git");
        // The workspace is still locked. An interrupted fetch or an earlier
        // finalization can leave a packed-refs lock behind, so discard it
        // before updating refs. FETCH_HEAD only describes the old fetch.
        for transient in ["packed-refs.lock", "FETCH_HEAD"] {
            let entry = git_dir.join(transient);
            if fs::symlink_metadata(guard.expected_root().join(&entry))
                .is_ok_and(|info| info.is_file())
            {
                guard.suspension_remove(&entry, budget).map_err(display)?;
            }
        }
        pins::remove_inherited(&checkout, &path, budget)?;
        // refs/remotes itself can be a user ref. Leave that ref and its log
        // alone if it occupies the name normally used for the cache.
        if checkout
            .find_reference(remote_tracking::REF_DIRECTORY)
            .is_ok()
        {
            return Ok(());
        }
        let caches = [
            git_dir.join(remote_tracking::REF_DIRECTORY),
            git_dir.join("logs").join(remote_tracking::REF_DIRECTORY),
        ];
        if caches.iter().any(|cache| {
            fs::symlink_metadata(guard.expected_root().join(cache)).is_ok_and(|info| !info.is_dir())
        }) {
            return Ok(());
        }
        for cache in caches {
            guard.suspension_remove(&cache, budget).map_err(display)?;
        }
        remote_tracking::restore(&self.source_repo()?, &checkout, &path, budget)
    }

    fn verify_objects(&self, repo: &Repository) -> Result<()> {
        for expected in &self.objects {
            let oid = Oid::from_str(expected).map_err(display)?;
            if repo.find_object(oid, None).is_err() {
                return Err(format!("Git object {expected} is missing. Restore the source refs and objects before resuming."));
            }
        }
        Ok(())
    }

    pub(super) fn protect(&self, transaction: &str) -> Result<()> {
        let repo = self.source_repo()?;
        for branch in self.protected_branches() {
            let marker = guard_path(&repo, branch);
            match fs::create_dir(&marker) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if !marker.symlink_metadata().is_ok_and(|info| info.is_dir()) {
                        return Err("Source suspension guard is not a directory. Restore its original path.".into());
                    }
                }
                Err(error) => return Err(display(error)),
            }
            let owner = marker.join(transaction);
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(owner)
                .map_err(display)?;
            file.sync_all().map_err(display)?;
            fs::File::open(marker)
                .and_then(|dir| dir.sync_all())
                .map_err(display)?;
        }
        fs::File::open(repo.commondir())
            .and_then(|dir| dir.sync_all())
            .map_err(display)
    }

    pub(super) fn unprotect(&self, transaction: &str) -> Result<()> {
        let repo = self.source_repo()?;
        for branch in self.protected_branches() {
            let marker = guard_path(&repo, branch);
            if !marker.symlink_metadata().is_ok_and(|info| info.is_dir()) {
                continue;
            }
            match fs::remove_file(marker.join(transaction)) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(display(error)),
            }
            match fs::remove_dir(&marker) {
                Ok(()) => (),
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::NotFound
                    ) => {}
                Err(error) => return Err(display(error)),
            }
        }
        Ok(())
    }

    fn protected_branches(&self) -> std::collections::BTreeSet<&str> {
        std::iter::once(self.branch.as_str())
            .chain(self.saves.iter().map(|save| save.branch.as_str()))
            .collect()
    }

    fn pins<'a>(&'a self, repo: &'a Repository, transaction: &'a str) -> pins::Pins<'a> {
        pins::Pins {
            repo,
            source: &self.source,
            transaction,
            objects: &self.objects,
            compact: self.compact_pins.as_deref(),
        }
    }

    pub(super) fn release_pins(&self, transaction: &str, budget: &Budget) -> Result<()> {
        if self.pinned {
            self.pins(&self.source_repo()?, transaction)
                .release(budget)?;
        }
        Ok(())
    }

    fn verify_source_objects(&self, repo: &Repository, transaction: &str) -> Result<()> {
        if self.pinned {
            self.pins(repo, transaction).verify()
        } else {
            self.verify_objects(repo)
        }
    }

    pub(super) fn verify_saved_tip(&self, transaction: &str) -> Result<()> {
        let repo = self.source_repo()?;
        self.verify_source_objects(&repo, transaction)?;
        for (branch, expected) in std::iter::once((&self.branch, &self.head))
            .chain(self.saves.iter().map(|save| (&save.branch, &save.tip)))
        {
            if tip(&repo, branch)?.map(|oid| oid.to_string()).as_ref() != Some(expected) {
                return Err(format!(
                    "Source branch {branch} changed during suspension. Restore it and retry."
                ));
            }
        }
        Ok(())
    }
}

impl BranchSave {
    fn apply(
        &self,
        repo: &Repository,
        source: &Path,
        transaction: &str,
        budget: &Budget,
    ) -> Result<()> {
        let branch = &self.branch;
        let refname = format!("refs/heads/{branch}");
        if tip(repo, branch)?.map(|oid| oid.to_string()) != self.previous {
            return Err(format!(
                "Source branch {branch} moved during suspension. Resolve the move and retry."
            ));
        }
        require_unoccupied(source, branch, None)?;
        let _anchor_lock = self
            .previous_anchor
            .as_ref()
            .map(|anchor| anchor.lock(repo, branch))
            .transpose()?;
        let message = format!("Build workspace suspension {transaction}");
        let args = [
            "update-ref",
            "--no-deref",
            "--create-reflog",
            "-m",
            &message,
            &refname,
            &self.tip,
            self.previous.as_deref().unwrap_or(pins::ZERO),
        ]
        .map(OsStr::new);
        run(source, &args, Some(budget), SHORT_GIT)?;
        require_unoccupied(source, branch, None)
    }

    fn rollback(&self, repo: &Repository, source: &Path, transaction: &str) -> Result<()> {
        let branch = &self.branch;
        let refname = format!("refs/heads/{branch}");
        if !self.owns_tip(repo, &refname, transaction)?
            || crate::app::workspaces::suspension_branch_hold(source, branch, None).is_some()
        {
            // An external change takes ownership of the branch. The private
            // checkout is whole again, so rollback can leave that tip alone.
            return Ok(());
        }
        let result = if let Some(previous) = &self.previous {
            command(
                source,
                &["update-ref", "--no-deref", &refname, previous, &self.tip],
            )
        } else {
            command(
                source,
                &["update-ref", "--no-deref", "-d", &refname, &self.tip],
            )
        };
        if result.is_err() && self.owns_tip(repo, &refname, transaction)? {
            result?;
        }
        Ok(())
    }

    fn owns_tip(&self, repo: &Repository, refname: &str, transaction: &str) -> Result<bool> {
        let reference = match repo.find_reference(refname) {
            Ok(reference) => reference,
            Err(error) if error.code() == ErrorCode::NotFound => return Ok(false),
            Err(error) => return Err(display(error)),
        };
        let oid = Oid::from_str(&self.tip).map_err(display)?;
        if reference.target() != Some(oid) {
            return Ok(false);
        }
        let previous =
            Oid::from_str(self.previous.as_deref().unwrap_or(pins::ZERO)).map_err(display)?;
        let journal = format!("Build workspace suspension {transaction}");
        let log = repo.reflog(refname).map_err(display)?;
        Ok(log.get(0).is_some_and(|entry| {
            entry.id_old() == previous
                && entry.id_new() == oid
                && entry
                    .message()
                    .is_some_and(|message| message.trim() == journal)
        }))
    }
}

fn read_lock(admin: &Path) -> Result<Option<String>> {
    let lock = admin.join("locked");
    match lock.symlink_metadata() {
        Ok(kind) if kind.is_file() => fs::read_to_string(lock).map(Some).map_err(display),
        Ok(_) => Err(
            "Git worktree lock is not a regular file. Restore the registration before retrying."
                .into(),
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(display(error)),
    }
}

fn matches_lock_reason(lock: Option<&str>, reason: &str) -> bool {
    // Git appends a newline. Our atomic replacement of a Build lock does not.
    lock.is_some_and(|lock| lock.strip_suffix('\n').unwrap_or(lock) == reason)
}

fn sync_directory(path: &Path) -> Result<()> {
    fs::File::open(path)
        .and_then(|directory| directory.sync_all())
        .map_err(display)
}

fn guard_path(repo: &Repository, branch: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    repo.commondir()
        .join(format!("build-suspended-{:x}", Sha256::digest(branch)))
}

pub(crate) fn branch_protected(source: &Path, branch: &str) -> bool {
    Repository::open(source)
        .ok()
        .is_some_and(|repo| guard_path(&repo, branch).symlink_metadata().is_ok())
}

/// Mark `branch` as a suspended workspace's, as suspending one does.
#[cfg(test)]
pub(crate) fn protect_branch_for_test(source: &Path, branch: &str) {
    let repo = Repository::open(source).unwrap();
    std::fs::create_dir(guard_path(&repo, branch)).unwrap();
}

/// A suspended workspace resumes only at the tip it recorded, so a merge may
/// not move a branch it needs.
pub(crate) fn refuse_protected_merge(source: &Path, branch: &str) -> Result<()> {
    if branch_protected(source, branch) {
        return Err(format!(
            "A suspended workspace needs branch {branch}. Resume the workspace before merging into the branch."
        ));
    }
    Ok(())
}

fn command(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    command_os(dir, &args.iter().map(OsStr::new).collect::<Vec<_>>())
}

fn command_os(dir: &Path, args: &[&OsStr]) -> Result<Vec<u8>> {
    run(dir, args, None, SHORT_GIT)
}

fn run(dir: &Path, args: &[&OsStr], budget: Option<&Budget>, limit: Duration) -> Result<Vec<u8>> {
    let safe = safe_git_args(args);
    let output = match budget {
        Some(budget) => {
            run_git_cancellable(dir, &safe, step_time(budget, limit)?, &|| budget.stopped())
        }
        None => run_git_with_deadline(dir, &safe),
    }
    .map_err(display)?;
    git_output(args, output)
}

fn run_with_input(
    dir: &Path,
    args: &[&OsStr],
    budget: &Budget,
    limit: Duration,
    input: &[u8],
) -> Result<Vec<u8>> {
    let safe = safe_git_args(args);
    let output = run_git_cancellable_with_input(
        dir,
        &safe,
        step_time(budget, limit)?,
        &|| budget.stopped(),
        input,
    )
    .map_err(display)?;
    git_output(args, output)
}

fn step_time(budget: &Budget, limit: Duration) -> Result<Duration> {
    budget.step_time(limit).map_err(|_| {
        "Git operation cancelled or out of time. Retry when the bridge is ready.".into()
    })
}

fn safe_git_args<'a>(args: &[&'a OsStr]) -> Vec<&'a OsStr> {
    let mut safe = vec![
        OsStr::new("-c"),
        OsStr::new("core.hooksPath=/dev/null"),
        OsStr::new("-c"),
        OsStr::new("core.fsmonitor=false"),
        OsStr::new("-c"),
        OsStr::new("core.untrackedCache=false"),
        OsStr::new("-c"),
        OsStr::new("maintenance.auto=false"),
        OsStr::new("-c"),
        OsStr::new("core.fsync=all"),
        OsStr::new("-c"),
        OsStr::new("core.fsyncMethod=fsync"),
        OsStr::new("-c"),
        OsStr::new("protocol.allow=never"),
        OsStr::new("-c"),
        OsStr::new("protocol.file.allow=always"),
    ];
    safe.extend_from_slice(args);
    safe
}

fn git_output(args: &[&OsStr], output: std::process::Output) -> Result<Vec<u8>> {
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(git_failure(args, &output).to_string())
    }
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}
