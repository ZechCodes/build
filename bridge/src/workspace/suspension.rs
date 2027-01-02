//! Transaction record for putting a managed workspace's checkouts away.
//! The workspace root and manifest keep their identities throughout.
mod git;
mod inventory;
#[cfg(test)]
mod tests;
#[cfg(test)]
pub(crate) use git::protect_branch_for_test;
pub(crate) use git::{branch_protected, refuse_protected_merge};

#[cfg(test)]
pub(crate) fn after_retained_move_for_test(hook: impl FnOnce(&Path) + 'static) {
    tests::RETAINED_MOVED.with_borrow_mut(|slot| assert!(slot.replace(Box::new(hook)).is_none()));
}

use self::inventory::Inventory;
use super::{atomic_write, DirectoryStatus, Workspace, WorkspaceStatus, MANIFEST_FILE};
use crate::reclaim::containment::{DiskSpace, ValidatedBoundary, WorkspaceBoundary};
use crate::reclaim::Budget;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::{atomic::AtomicBool, Arc};
use std::time::Duration;

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Suspension {
    transaction: String,
    phase: Phase,
    area_identity: Option<DiskId>,
    checkouts: Vec<Checkout>,
    #[serde(default)]
    pub(crate) user_locked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) automatic_day: Option<String>,
    pub(crate) space: Space,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AutomaticReport {
    pub(crate) day: String,
    pub(crate) space: Space,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Suspending,
    Suspended,
    Resuming,
    Resumed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Space {
    pub(crate) before_bytes: u64,
    pub(crate) retained_bytes: u64,
    pub(crate) freed_bytes: u64,
    #[serde(default = "legacy_space_upper_limit")]
    pub(crate) upper_limit: bool,
}

/// Rift can copy another workspace's temporary source refs with its Git
/// directory. Strip the reserved refs before publishing the fresh checkout.
pub(crate) fn remove_inherited_pins(repo: &git2::Repository, path: &Path) -> Result<()> {
    git::remove_inherited(repo, path, &budget(Arc::new(AtomicBool::new(false))))
}

fn legacy_space_upper_limit() -> bool {
    true
}

impl Space {
    fn completed(&mut self) {
        // Preview may be uncertain about files that will be kept, or about
        // the original directory allocation. Only removal measurements
        // qualify the completed freed total.
        self.upper_limit = false;
        self.before_bytes = self.retained_bytes;
    }

    fn account_removed(&mut self, removed: DiskSpace) {
        self.freed_bytes = self.freed_bytes.saturating_add(removed.bytes);
        self.before_bytes = self.retained_bytes.saturating_add(self.freed_bytes);
        self.upper_limit |= removed.upper_limit;
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Checkout {
    mount: PathBuf,
    original: DiskId,
    #[serde(default)]
    mode: Option<u32>,
    restore: Option<DiskId>,
    git: git::Checkout,
    rift: Option<crate::isolation::SuspendedCheckout>,
    retained: Vec<RelativePath>,
    restore_bytes: u64,
}

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq, Serialize, Deserialize)]
struct DiskId {
    device: u64,
    inode: u64,
}

impl DiskId {
    fn of(info: &fs::Metadata) -> Self {
        Self {
            device: info.dev(),
            inode: info.ino(),
        }
    }

    // Journal paths are anchored by the validated workspace or Git
    // registration. st_dev is only usable for live containment checks.
    fn matches_journal(self, expected: Self) -> bool {
        self.inode == expected.inode
    }

    fn read(path: &Path) -> Result<Self> {
        path.symlink_metadata()
            .map(|info| Self::of(&info))
            .map_err(display)
    }

    fn directory(path: &Path) -> Result<Option<Self>> {
        match path.symlink_metadata() {
            Ok(info) if info.is_dir() => Ok(Some(Self::of(&info))),
            Ok(_) => Err(format!(
                "{} already exists and is not a directory.",
                path.display()
            )),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(display(error)),
        }
    }
}

/// Git and Unix file names are byte strings. No lossy path can name a move.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct RelativePath(Vec<u8>);

impl RelativePath {
    fn new(path: &Path) -> Result<Self> {
        validate_relative(path)?;
        Ok(Self(path.as_os_str().as_bytes().to_vec()))
    }

    fn path(&self) -> Result<PathBuf> {
        let path = PathBuf::from(std::ffi::OsString::from_vec(self.0.clone()));
        validate_relative(&path)?;
        Ok(path)
    }
}

#[derive(Debug, Serialize)]
pub(crate) struct Blocker {
    directory: Option<String>,
    reason: String,
}

impl Blocker {
    pub(crate) fn workspace(reason: impl Into<String>) -> Self {
        Self {
            directory: None,
            reason: reason.into(),
        }
    }

    fn directory(directory: &str, reason: impl Into<String>) -> Self {
        Self {
            directory: Some(directory.to_owned()),
            reason: reason.into(),
        }
    }
}

pub(crate) fn refusal(workspace: &Workspace, blockers: &[Blocker]) -> String {
    let description = blockers
        .iter()
        .map(|blocker| match &blocker.directory {
            Some(directory) => format!("{directory}: {}", blocker.reason),
            None => blocker.reason.clone(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    crate::api::v1::reviews::errors::encode(
        "conflict",
        format!("Cannot suspend {}.\n{description}", workspace.name),
        serde_json::json!({ "blockers": blockers }),
    )
}

pub(crate) struct Prepared {
    record: Suspension,
    inventories: Vec<Inventory>,
}

struct Probe<'a> {
    workspace: &'a Workspace,
    root: &'a Path,
    budget: &'a Budget,
    rift_root: &'a Path,
    shared: &'a HashSet<String>,
    blockers: &'a mut Vec<Blocker>,
}

impl Suspension {
    pub(crate) fn wire_status(&self) -> &'static str {
        match self.phase {
            Phase::Suspending => "suspending",
            Phase::Suspended => "suspended",
            Phase::Resuming | Phase::Resumed => "resuming",
        }
    }

    /// Whether suspending has finished and nothing has begun to resume it.
    pub(crate) fn at_rest(&self) -> bool {
        self.phase == Phase::Suspended
    }

    /// Leave the journal where a crash partway through `status` would.
    #[cfg(test)]
    pub(crate) fn interrupt_for_test(&mut self, status: &str) {
        self.phase = match status {
            "suspending" => Phase::Suspending,
            "resuming" => Phase::Resuming,
            other => panic!("{other} is not an interrupted suspension"),
        };
    }

    fn area(&self) -> Result<PathBuf> {
        let id = uuid::Uuid::parse_str(&self.transaction).map_err(display)?;
        Ok(PathBuf::from(format!(".build-suspension-{id}")))
    }

    fn create_area(&mut self, guard: &ValidatedBoundary) -> Result<()> {
        let area = self.area()?;
        guard.suspension_mkdir(&area).map_err(display)?;
        self.area_identity = Some(DiskId::read(&guard.expected_root().join(area))?);
        Ok(())
    }

    fn check_area(&self, guard: &ValidatedBoundary) -> Result<PathBuf> {
        let area = self.area()?;
        let expected = self
            .area_identity
            .ok_or("Suspension storage identity was never published.")?;
        require_id(&guard.expected_root().join(&area), expected)?;
        Ok(area)
    }

    fn remove_area(&self, guard: &ValidatedBoundary, budget: &Budget) -> Result<()> {
        let area = self.area()?;
        if !exists(&guard.expected_root().join(&area))? {
            return Ok(());
        }
        if let Some(expected) = self.area_identity {
            let current = require_id(&guard.expected_root().join(&area), expected)?;
            guard
                .suspension_remove_pinned(&area, budget, current.device, current.inode)
                .map_err(display)?;
        } else {
            // A process can stop after mkdir, before recording the inode.
            // In that window no checkout or saved file can have moved here.
            guard.suspension_rmdir(&area).map_err(display)?;
        }
        Ok(())
    }

    fn lock_reason(&self) -> String {
        format!("Build workspace suspension {}", self.transaction)
    }

    fn validate(&self, workspace: &Workspace) -> Result<()> {
        self.area()?;
        let mut mounts = BTreeSet::new();
        for checkout in &self.checkouts {
            validate_relative(&checkout.mount)?;
            if checkout.mount.components().count() != 1
                || !mounts.insert(&checkout.mount)
                || !workspace
                    .directories
                    .iter()
                    .any(|directory| directory.path == workspace.root.join(&checkout.mount))
            {
                return Err("Suspension record has an invalid checkout mount. Restore the original manifest.".into());
            }
            for retained in &checkout.retained {
                retained.path()?;
            }
        }
        Ok(())
    }
}

pub(crate) fn boundary(
    workspace: &Workspace,
    anchor: crate::reclaim::containment::StorageAnchor,
) -> Result<WorkspaceBoundary> {
    WorkspaceBoundary::new(anchor, &workspace.root, Vec::new()).ok_or_else(|| {
        "Managed workspace root cannot be verified. Restore its storage location.".into()
    })
}

pub(crate) fn inspect(
    workspace: &Workspace,
    boundary: &WorkspaceBoundary,
    shared: &HashSet<String>,
    rift_root: &Path,
    blockers: &mut Vec<Blocker>,
    stop: Arc<AtomicBool>,
) -> Result<Prepared> {
    let guard = boundary.validate().map_err(display)?;
    let budget = Budget::new(2_000_000, Duration::from_secs(120), stop);
    let mut probe = Probe {
        workspace,
        root: guard.expected_root(),
        budget: &budget,
        shared,
        rift_root,
        blockers,
    };
    let (checkouts, inventories): (Vec<_>, Vec<_>) = workspace
        .directories
        .iter()
        .filter_map(|directory| probe.directory(directory))
        .unzip();
    let space = measure_space(&guard, &budget, &checkouts)?;
    Ok(Prepared {
        record: Suspension {
            transaction: uuid::Uuid::new_v4().to_string(),
            phase: Phase::Suspending,
            area_identity: None,
            checkouts,
            user_locked: workspace.locked,
            automatic_day: None,
            space,
        },
        inventories,
    })
}

fn measure_space(
    guard: &ValidatedBoundary,
    budget: &Budget,
    checkouts: &[Checkout],
) -> Result<Space> {
    let mut retained = BTreeSet::new();
    for checkout in checkouts {
        for path in &checkout.retained {
            retained.insert(checkout.mount.join(path.path()?));
        }
    }
    let [kept, discarded] = guard
        .split_disk_space(budget, |path| {
            checkouts
                .iter()
                .any(|checkout| path.starts_with(&checkout.mount))
                && !path.ancestors().any(|ancestor| retained.contains(ancestor))
        })
        .map_err(|_| "Workspace size could not be measured. Restore storage access and retry.")?;
    Ok(Space {
        before_bytes: kept.bytes.saturating_add(discarded.bytes),
        retained_bytes: kept.bytes,
        freed_bytes: 0,
        upper_limit: kept.upper_limit || discarded.upper_limit,
    })
}

impl Probe<'_> {
    fn directory(
        &mut self,
        directory: &super::WorkspaceDirectory,
    ) -> Option<(Checkout, Inventory)> {
        let added = directory.added.unwrap_or_else(|| {
            directory
                .path
                .file_name()
                .and_then(|mount| mount.to_str())
                .is_some_and(|mount| directory.source_id == format!("dir-{mount}"))
        });
        if added
            && (self.shared.contains(&directory.id)
                || !directory.is_git
                || directory.source_path == directory.path)
        {
            return None;
        }
        if self.shared.contains(&directory.id) {
            self.blockers.push(Blocker::directory(
                &directory.name,
                "This checkout is shared. Detach the other workspace or project before suspending.",
            ));
            return None;
        }
        let mut reasons = Vec::new();
        let result = self.git_directory(directory, &mut reasons);
        if let Err(error) = &result {
            reasons.push(error.clone());
        }
        if added && !reasons.is_empty() {
            return None;
        }
        self.blockers.extend(
            reasons
                .into_iter()
                .map(|reason| Blocker::directory(&directory.name, reason)),
        );
        result.ok()
    }

    fn git_directory(
        &self,
        directory: &super::WorkspaceDirectory,
        reasons: &mut Vec<String>,
    ) -> Result<(Checkout, Inventory)> {
        if directory.status != DirectoryStatus::Ready || !directory.is_git {
            return Err("This inherited directory has no recoverable Git checkout. Finish provisioning or initialize Git and commit its contents.".into());
        }
        let mount = directory
            .path
            .strip_prefix(&self.workspace.root)
            .map_err(display)?
            .to_path_buf();
        validate_relative(&mount)?;
        if mount.components().count() != 1 {
            return Err(
                "Checkout is outside its managed mount. Restore the recorded workspace layout."
                    .into(),
            );
        }
        let path = self.root.join(&mount);
        let info = path
            .symlink_metadata()
            .map_err(|_| "Checkout is missing or unreadable. Restore it before suspending.")?;
        if !info.is_dir() {
            return Err("Checkout is not a directory. Restore it before suspending.".into());
        }
        let original = DiskId::of(&info);
        if path.canonicalize().map_err(display)? != path
            || original.device != DiskId::read(self.root)?.device
        {
            return Err("Checkout is on another volume or reached through a link. Restore its same-volume managed path.".into());
        }
        let local = git::open(&path)?;
        let rift = crate::isolation::rift_marker_names(&path, &directory.source_path);
        let git = git::checkout(&path, &directory.source_path, &local, reasons, self.budget);
        #[cfg(test)]
        tests::GAP.with(|gap| {
            if let Some(run) = gap.borrow_mut().take() {
                run(&path)
            }
        });
        let inventory = Inventory::read(&path, self.budget, true);
        let (git, inventory) = match (git, inventory) {
            (Ok(git), Ok(inventory)) => (git, inventory),
            (Err(git), Err(inventory)) => {
                reasons.push(git);
                return Err(inventory);
            }
            (Err(error), _) | (_, Err(error)) => return Err(error),
        };
        let mut retained =
            inventory.retained(&local, &path, self.budget, rift.then(|| Path::new(".rift")))?;
        if git.private() {
            retained.extend(inventory.private_metadata(rift)?);
        }
        let restore_bytes = inventory.restore_bytes(&local, git.private())?;
        let rift = rift
            .then(|| {
                crate::isolation::SuspendedCheckout::capture(self.rift_root, &git.source, &path)
            })
            .transpose()
            .map_err(display)?;
        Ok((
            Checkout {
                mount,
                original,
                mode: Some(info.mode() & 0o7777),
                restore: None,
                git,
                rift,
                retained,
                restore_bytes,
            },
            inventory,
        ))
    }
}

impl Prepared {
    pub(crate) fn mark_automatic(&mut self, day: String) {
        self.record.automatic_day = Some(day);
    }

    pub(crate) fn space(&self) -> Space {
        let mut space = self.record.space;
        space.freed_bytes = space.before_bytes.saturating_sub(space.retained_bytes);
        space
    }

    pub(crate) fn suspend(
        self,
        workspace: &Workspace,
        boundary: &WorkspaceBoundary,
        stop: Arc<AtomicBool>,
    ) -> Result<Workspace> {
        let guard = boundary.validate().map_err(display)?;
        let mut row = workspace.clone();
        let mut record = Box::new(self.record);
        // The older manifest reader knows this state and lock. It can still
        // load its siblings and refuses destructive operations on this row.
        row.locked = true;
        row.status = WorkspaceStatus::RecoveryBlocked;
        for checkout in &record.checkouts {
            if let Some(directory) = row
                .directories
                .iter_mut()
                .find(|directory| directory.path == row.root.join(&checkout.mount))
            {
                directory.branch = Some(checkout.git.branch.clone());
            }
        }
        if exists(&guard.expected_root().join(record.area()?))? {
            return Err(
                "Suspension storage already exists. Retry to use a new transaction.".into(),
            );
        }
        row.suspension = Some(record.clone());
        publish(&guard, &row)?;
        let budget = budget(stop);
        let result = (|| {
            #[cfg(test)]
            tests::check_staging_setup(false)?;
            record.create_area(&guard)?;
            row.suspension = Some(record.clone());
            #[cfg(test)]
            tests::check_staging_setup(true)?;
            publish(&guard, &row)?;
            record.apply_suspend(&guard, &self.inventories, &budget)
        })();
        if let Err(error) = result {
            return recover_failure(&guard, row, error);
        }
        row.suspension
            .as_mut()
            .expect("staged suspension")
            .space
            .completed();
        set_phase(&mut row, Phase::Suspended);
        // A sync error can arrive after rename published this commit. In
        // that case the next opener reads the actual phase and settles it.
        publish(&guard, &row)?;
        Ok(finish_suspend(&guard, row, &budget))
    }
}

impl Suspension {
    fn apply_suspend(
        &self,
        guard: &ValidatedBoundary,
        inventories: &[Inventory],
        budget: &Budget,
    ) -> Result<()> {
        let area = self.check_area(guard)?;
        for (index, (checkout, observed)) in self.checkouts.iter().zip(inventories).enumerate() {
            let original_path = guard.expected_root().join(&checkout.mount);
            require_id(&original_path, checkout.original)?;
            checkout.git.protect(&self.transaction)?;
            checkout.git.lock(&original_path, &self.lock_reason())?;
            let discard = slot(&area, "discard", index);
            guard
                .suspension_move(&checkout.mount, &discard)
                .map_err(display)?;
            checkout.validate_staged(&guard.expected_root().join(&discard), observed, budget)?;
        }
        // Validate every intact checkout before changing source refs or
        // separating the Git metadata from a private checkout.
        let mut moved_links = Vec::new();
        for (index, (checkout, observed)) in self.checkouts.iter().zip(inventories).enumerate() {
            let discard = slot(&area, "discard", index);
            let discard_path = guard.expected_root().join(&discard);
            checkout
                .git
                .save_branches(&discard_path, &self.transaction, budget)?;
            if checkout.git.private() {
                checkout.validate_staged(&discard_path, observed, budget)?;
            }
            moved_links.push(observed.capture_moved_links(
                &checkout.retained,
                &|path| guard.suspension_open_file(&discard.join(path)),
                budget,
            )?);
            let saved = slot(&area, "saved", index);
            guard.suspension_mkdir(&saved).map_err(display)?;
            for retained in &checkout.retained {
                let path = retained.path()?;
                let destination = saved.join(&path);
                guard.suspension_parents(&destination).map_err(display)?;
                guard
                    .suspension_move(&discard.join(path), &destination)
                    .map_err(display)?;
            }
            #[cfg(test)]
            tests::RETAINED_MOVED.with(|hook| {
                if let Some(run) = hook.borrow_mut().take() {
                    run(&discard_path);
                }
            });
        }
        for (index, ((checkout, observed), moved)) in self
            .checkouts
            .iter()
            .zip(inventories)
            .zip(&moved_links)
            .enumerate()
        {
            let relative = slot(&area, "discard", index);
            let discard = guard.expected_root().join(&relative);
            observed.verify_discard(
                &Inventory::read(&discard, budget, true)?,
                &checkout.retained,
                moved,
                &|path| guard.suspension_open_file(&relative.join(path)),
                budget,
            )?;
            checkout.git.verify_saved_tip(&self.transaction)?;
            if !checkout.git.private() {
                checkout
                    .git
                    .verify_linked_discard(&discard, &self.lock_reason(), budget)?;
            }
        }
        Ok(())
    }

    fn cleanup_discard(&self, guard: &ValidatedBoundary, budget: &Budget) -> Result<DiskSpace> {
        let area = self.check_area(guard)?;
        let mut freed = DiskSpace::default();
        for (index, checkout) in self.checkouts.iter().enumerate() {
            let discard = slot(&area, "discard", index);
            let Some(id) = DiskId::directory(&guard.expected_root().join(&discard))? else {
                continue;
            };
            if !id.matches_journal(checkout.original) {
                return Err(format!("{} changed while removing staged files. Restore the staged directory before retrying.", discard.display()));
            }
            freed.add(
                guard
                    .suspension_remove_pinned(&discard, budget, id.device, id.inode)
                    .map_err(display)?,
            );
        }
        Ok(freed)
    }

    fn rollback_suspend(&self, guard: &ValidatedBoundary, budget: &Budget) -> Result<()> {
        let area = self.area()?;
        if self.area_identity.is_none() || !exists(&guard.expected_root().join(&area))? {
            for checkout in &self.checkouts {
                require_id(
                    &guard.expected_root().join(&checkout.mount),
                    checkout.original,
                )?;
            }
            return self.remove_area(guard, budget);
        }
        self.check_area(guard)?;
        for (index, checkout) in self.checkouts.iter().enumerate().rev() {
            let discard = slot(&area, "discard", index);
            let saved = slot(&area, "saved", index);
            if let Some(id) = DiskId::directory(&guard.expected_root().join(&discard))? {
                if !id.matches_journal(checkout.original) {
                    return Err(
                        "Staged checkout identity changed. Restore the staged directory.".into(),
                    );
                }
                relocate_retained(guard, &checkout.retained, &saved, &discard)?;
                guard
                    .suspension_move(&discard, &checkout.mount)
                    .map_err(display)?;
            }
            require_id(
                &guard.expected_root().join(&checkout.mount),
                checkout.original,
            )?;
            checkout.git.unlock(&self.lock_reason())?;
            checkout.git.rollback_branches(&self.transaction, budget)?;
            checkout.git.release_pins(&self.transaction, budget)?;
            checkout.git.unprotect(&self.transaction)?;
        }
        self.remove_area(guard, budget)
    }
}

pub(crate) fn resume(
    workspace: &Workspace,
    boundary: &WorkspaceBoundary,
    stop: Arc<AtomicBool>,
    #[cfg(test)] simulated_available: Option<u64>,
) -> Result<Workspace> {
    let guard = boundary.validate().map_err(display)?;
    let budget = budget(stop);
    let mut row = recover(&guard, workspace.clone(), &budget)?;
    let Some(record) = row.suspension.clone() else {
        return Ok(row);
    };
    record.check_resume(&guard)?;
    let needed = record
        .checkouts
        .iter()
        .map(|checkout| checkout.restore_bytes)
        .fold(0, u64::saturating_add);
    let available = guard.suspension_available().map_err(display)?;
    #[cfg(test)]
    let available = available.min(simulated_available.unwrap_or(u64::MAX));
    require_space(available, needed)?;
    set_phase(&mut row, Phase::Resuming);
    publish(&guard, &row)?;
    if let Err(error) = apply_resume(&guard, &mut row, &budget) {
        return recover_failure(&guard, row, error);
    }
    set_phase(&mut row, Phase::Resumed);
    publish(&guard, &row)?;
    finish_resume(&guard, row, &budget)
}

impl Suspension {
    fn check_resume(&self, guard: &ValidatedBoundary) -> Result<()> {
        let mut blockers = Vec::new();
        for checkout in &self.checkouts {
            let path = guard.expected_root().join(&checkout.mount);
            if exists(&path)? {
                blockers.push(format!(
                    "{} already exists. Move it out of the way.",
                    path.display()
                ));
            }
            if let Err(error) = checkout.check_resume(&path, &self.lock_reason(), &self.transaction)
            {
                blockers.push(format!("{}: {error}", checkout.mount.display()));
            }
        }
        if blockers.is_empty() {
            Ok(())
        } else {
            Err(blockers.join("\n"))
        }
    }

    fn rollback_resume(
        &self,
        guard: &ValidatedBoundary,
        row: &mut Workspace,
        budget: &Budget,
    ) -> Result<()> {
        let area = self.check_area(guard)?;
        for (index, checkout) in self.checkouts.iter().enumerate().rev() {
            let scratch = slot(&area, "restore", index);
            let saved = slot(&area, "saved", index);
            if let Some(expected) = checkout.restore {
                if DiskId::directory(&guard.expected_root().join(&checkout.mount))?
                    .is_some_and(|id| id.matches_journal(expected))
                {
                    guard
                        .suspension_move(&checkout.mount, &scratch)
                        .map_err(display)?;
                }
                require_id(&guard.expected_root().join(&scratch), expected)?;
                relocate_retained(guard, &checkout.retained, &scratch, &saved)?;
                row.suspension
                    .as_mut()
                    .expect("resume has a record")
                    .checkouts[index]
                    .restore = None;
                publish(guard, row)?;
            }
            guard.suspension_remove(&scratch, budget).map_err(display)?;
        }
        Ok(())
    }
}

fn apply_resume(guard: &ValidatedBoundary, row: &mut Workspace, budget: &Budget) -> Result<()> {
    let record = row.suspension.clone().expect("resume has a record");
    let area = record.check_area(guard)?;
    for (index, checkout) in record.checkouts.iter().enumerate() {
        budget
            .check()
            .map_err(|_| "Restoring checkouts exceeded its time budget. Retry resume.")?;
        let scratch = slot(&area, "restore", index);
        guard.suspension_mkdir(&scratch).map_err(display)?;
        let scratch_path = guard.expected_root().join(&scratch);
        checkout.git.prepare_restore(&scratch_path, budget)?;
        row.suspension
            .as_mut()
            .expect("resume has a record")
            .checkouts[index]
            .restore = Some(DiskId::read(&scratch_path)?);
        publish(guard, row)?;
        let saved = slot(&area, "saved", index);
        relocate_retained(guard, &checkout.retained, &saved, &scratch)?;
        checkout.git.recreate(&scratch_path, budget)?;
    }
    budget
        .check()
        .map_err(|_| "Restoring checkouts exceeded its time budget. Retry resume.")?;
    record.check_resume(guard)?;
    for (index, checkout) in record.checkouts.iter().enumerate() {
        guard
            .suspension_move(&slot(&area, "restore", index), &checkout.mount)
            .map_err(display)?;
    }
    Ok(())
}

fn relocate_retained(
    guard: &ValidatedBoundary,
    retained: &[RelativePath],
    from: &Path,
    to: &Path,
) -> Result<()> {
    for entry in retained {
        let path = entry.path()?;
        let source = from.join(&path);
        let destination = to.join(&path);
        match (
            exists(&guard.expected_root().join(&source))?,
            exists(&guard.expected_root().join(&destination))?,
        ) {
            (true, false) => {
                guard.suspension_parents(&destination).map_err(display)?;
                guard
                    .suspension_move(&source, &destination)
                    .map_err(display)?;
            }
            (false, true) => {}
            (true, true) => {
                return Err(format!(
                    "{} already exists. Move the conflicting path before retrying.",
                    destination.display()
                ))
            }
            (false, false) => {
                return Err(format!(
                    "Saved path {} is missing at both locations. Restore it before retrying.",
                    entry.path()?.display()
                ))
            }
        }
    }
    Ok(())
}

pub(crate) fn recover_at_boot(
    workspace: Workspace,
    boundary: &WorkspaceBoundary,
) -> Result<Workspace> {
    let guard = boundary.validate().map_err(display)?;
    recover(&guard, workspace, &budget(Arc::new(AtomicBool::new(false))))
}

fn recover(guard: &ValidatedBoundary, mut row: Workspace, budget: &Budget) -> Result<Workspace> {
    let Some(record) = row.suspension.clone() else {
        return Ok(row);
    };
    record.validate(&row)?;
    match record.phase {
        Phase::Suspending => {
            record.rollback_suspend(guard, budget)?;
            row = settled_ready(row);
        }
        Phase::Suspended => {
            let removed = record.cleanup_discard(guard, budget)?;
            if removed.bytes == 0 {
                return Ok(row);
            }
            row.suspension
                .as_mut()
                .expect("suspended")
                .space
                .account_removed(removed);
        }
        Phase::Resuming => {
            record.rollback_resume(guard, &mut row, budget)?;
            set_phase(&mut row, Phase::Suspended);
        }
        Phase::Resumed => return finish_resume(guard, row, budget),
    }
    publish(guard, &row)?;
    Ok(row)
}

fn finish_suspend(guard: &ValidatedBoundary, mut row: Workspace, budget: &Budget) -> Workspace {
    // The commit is durable. A blocked discard remains journaled for the
    // next startup or resume, even if cleanup ran out of time or was cancelled.
    let record = row
        .suspension
        .as_mut()
        .expect("suspended workspace has a record");
    match record.cleanup_discard(guard, budget) {
        Ok(freed) => {
            record.space.account_removed(freed);
            if let Err(error) = publish(guard, &row) {
                eprintln!(
                    "{}: suspension space accounting could not be published: {error}",
                    row.id
                );
            }
        }
        Err(error) => eprintln!("{}: suspension discard cleanup will retry: {error}", row.id),
    }
    row
}

fn finish_resume(guard: &ValidatedBoundary, row: Workspace, budget: &Budget) -> Result<Workspace> {
    let record = row
        .suspension
        .as_ref()
        .expect("resumed workspace has a record");
    for checkout in &record.checkouts {
        budget
            .check()
            .map_err(|_| "Restored checkouts still need finalization. Retry resume.")?;
        let expected = checkout
            .restore
            .ok_or("Resumed checkout identity is missing from the journal.")?;
        let path = guard.expected_root().join(&checkout.mount);
        require_id(&path, expected)?;
        // The restore is committed. Leave the saved Git metadata intact
        // through staging so an interrupted resume can still roll it back.
        checkout
            .git
            .restore_remote_tracking(guard, &checkout.mount, budget)?;
        if let Some(rift) = &checkout.rift {
            rift.restore(&checkout.git.source, &path).map_err(display)?;
        }
        if let Some(mode) = checkout.mode {
            guard
                .suspension_set_mode(&checkout.mount, expected.inode, mode)
                .map_err(display)?;
        }
        checkout.git.unlock(&record.lock_reason())?;
        checkout.git.release_pins(&record.transaction, budget)?;
        checkout.git.unprotect(&record.transaction)?;
    }
    record.remove_area(guard, budget)?;
    let report = record.automatic_day.clone().map(|day| AutomaticReport {
        day,
        space: record.space,
    });
    let mut ready = settled_ready(row);
    let quiet = ready.quiet_state.get_or_insert_with(Default::default);
    if report.is_some() {
        quiet.last_automatic_suspension = report;
    }
    quiet.resumed_at_ms = i64::try_from(crate::agent::now_ms()).ok();
    publish(guard, &ready)?;
    Ok(ready)
}

fn recover_failure(guard: &ValidatedBoundary, row: Workspace, error: String) -> Result<Workspace> {
    let budget = budget(Arc::new(AtomicBool::new(false)));
    if let Err(recovery) = recover(guard, row, &budget) {
        return Err(format!("{error}\nRecovery needs attention: {recovery}"));
    }
    Err(error)
}

fn settled_ready(mut row: Workspace) -> Workspace {
    row.locked = row.suspension.take().is_some_and(|saved| saved.user_locked);
    row.status = WorkspaceStatus::Ready;
    row
}

fn set_phase(row: &mut Workspace, phase: Phase) {
    row.suspension
        .as_mut()
        .expect("suspension phase needs a record")
        .phase = phase;
}

fn publish(guard: &ValidatedBoundary, row: &Workspace) -> Result<()> {
    guard.suspension_current().map_err(display)?;
    let bytes = serde_json::to_vec_pretty(row).map_err(display)?;
    atomic_write(&guard.expected_root().join(MANIFEST_FILE), &bytes).map_err(display)?;
    guard.suspension_sync().map_err(display)
}

fn slot(area: &Path, kind: &str, index: usize) -> PathBuf {
    area.join(format!("{kind}-{index}"))
}

fn validate_relative(path: &Path) -> Result<()> {
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(
            "Invalid path in suspension record. Restore the recorded workspace layout.".into(),
        );
    }
    Ok(())
}

fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(display(error)),
    }
}

fn require_id(path: &Path, expected: DiskId) -> Result<DiskId> {
    DiskId::directory(path)?
        .filter(|id| id.matches_journal(expected))
        .ok_or_else(|| {
            format!(
                "{} no longer holds the recorded checkout. Restore it before retrying.",
                path.display()
            )
        })
}

fn require_space(available: u64, needed: u64) -> Result<()> {
    const JOURNAL_RESERVE: u64 = 8 * 1024 * 1024;
    let required = needed.saturating_add(JOURNAL_RESERVE);
    if available < required {
        return Err(format!("Not enough disk space to resume this workspace. Free at least {} more bytes and retry.", required - available));
    }
    Ok(())
}

fn budget(stop: Arc<AtomicBool>) -> Budget {
    Budget::new(2_000_000, git::LONG_GIT * 2, stop)
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl Checkout {
    fn validate_staged(&self, path: &Path, observed: &Inventory, budget: &Budget) -> Result<()> {
        require_id(path, self.original)?;
        let repo = self
            .git
            .validate_staged(path, self.rift.is_some(), budget)?;
        let current = Inventory::read(path, budget, true)?;
        if &current != observed
            || self.mode.is_some_and(|mode| {
                fs::metadata(path).map_or(true, |info| info.mode() & 0o7777 != mode)
            })
        {
            return Err(format!(
                "{} changed while it was staged. Wait for writers to finish and retry.",
                self.mount.display()
            ));
        }
        let mut retained = current.retained(
            &repo,
            path,
            budget,
            self.rift.as_ref().map(|_| Path::new(".rift")),
        )?;
        if self.git.private() {
            retained.extend(current.private_metadata(self.rift.is_some())?);
        }
        if retained != self.retained {
            return Err(
                "Git ignore rules changed during suspension. Wait for writers to finish and retry."
                    .into(),
            );
        }
        Ok(())
    }

    fn check_resume(&self, path: &Path, lock_reason: &str, transaction: &str) -> Result<()> {
        self.git.check_resume(path, lock_reason, transaction)?;
        if let Some(rift) = &self.rift {
            rift.check(&self.git.source, path).map_err(display)?;
        }
        Ok(())
    }
}
