//! Workspace reclaim (#135): the measuring half of the workspace lifecycle.
//!
//! Workspaces outlive the conversations that made them, and each one carries
//! gigabytes of build output. The bridge does not decide what becomes of one
//! (Zech, 24 Sep 2026): once a workspace has gone a day without activity, the
//! project agent's daily digest lists it (#958), and the agent merges it,
//! deletes it, or puts it in front of the user. The bridge measures every
//! workspace without asking anybody. When `BRIDGE_WORKSPACE_PRUNE` is on and
//! nothing holds a quiet workspace, it also drops that workspace's build
//! output and keeps the source (tier 1). That is off unless the switch is
//! set. Removing a workspace (tier 2) is only ever the explicit
//! `workspace.reclaim`.
//!
//! This module has no app state. It holds what counts as activity, what counts
//! as build output, and when the daily digest is due (`digest.rs`). The
//! service that runs it and writes its verdict is
//! `app/workspaces/reclaim.rs`.

pub mod artifacts;
mod budget;
pub mod containment;
pub mod digest;
mod git_probe;
mod held;
mod measure;
mod sizes;

pub use budget::{Budget, Unfinished};
pub use digest::{DigestSchedule, DigestTime, DEFAULT_DIGEST_AT};
pub use git_probe::{reading_line as git_reading_line, GitProbe, IndexSnapshot};
pub use held::HeldTrash;
pub use measure::{
    measure_repositories, measure_repositories_with_candidates, newest_change_ms, RepositoryMeasure,
};
#[cfg(unix)]
pub use measure::{measure_repositories_pinned, measure_repositories_pinned_with_candidates};
use sizes::SizeRetry;
pub use sizes::{size_is_fresh, SizeRequests, SIZE_REUSE_WINDOW};

use artifacts::Artifact;
use containment::{DiskSpace, WorkspaceBoundary};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

/// How long a workspace goes without an agent turn, a commit or a file change
/// before the project agent hears about it. A user only looking at it is not
/// activity (Zech, #135).
pub const DEFAULT_IDLE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// The project-level idle thresholds for marking a task stalled.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct TaskStallThresholds {
    pub in_progress_secs: u64,
    pub in_review_secs: u64,
}

impl Default for TaskStallThresholds {
    fn default() -> Self {
        Self {
            in_progress_secs: 2 * 60 * 60,
            in_review_secs: DEFAULT_IDLE_AFTER.as_secs(),
        }
    }
}

impl TaskStallThresholds {
    pub(crate) fn is_supported_seconds(value: u64) -> bool {
        // Keep the seconds exact on clients that use JavaScript numbers.
        (1..=(1 << 53) - 1).contains(&value)
    }
}

/// A quiet workspace's size is walked again when the last walk is this old,
/// so each daily digest reads a size no older than a day.
const SIZE_FOR_DIGEST_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
/// How often the service measures every workspace.
pub const DEFAULT_SWEEP_EVERY: Duration = Duration::from_secs(60 * 60);
/// How long after startup the first sweep waits, so it does not compete with
/// resuming the agents a restart cut off.
pub const DEFAULT_FIRST_SWEEP_AFTER: Duration = Duration::from_secs(120);
/// How many directory entries measuring one workspace may visit, every walk
/// together. A large monorepo checkout with its build output is well under a
/// million.
pub const DEFAULT_MEASURE_ENTRIES: u64 = 2_000_000;
/// How long measuring one workspace may take.
pub const DEFAULT_MEASURE_TIME: Duration = Duration::from_secs(120);
/// How long the last look at a workspace's Git state may take, just before
/// its build output is moved. Git and candidate indexes are read off the app
/// mutex; the same deadline bounds the cheap locked checks and final moves.
pub const DEFAULT_FINAL_CHECK_TIME: Duration = Duration::from_secs(5);

/// How every refusal of `workspace.reclaim` begins.
pub const REFUSAL: &str = "Build cannot reclaim ";
/// What a removal is told while other files are being moved.
pub const BUSY: &str = "another filesystem operation is still running";
/// What anything that would write inside a reserved workspace is told.
pub const RESERVED: &str = "Build is measuring this workspace. Try again in a moment.";

/// A linked task that is neither Done nor closed.
pub const HOLD_TASK_OPEN: &str = "task_open";
/// The linked tasks could not be read, so none of them can be called Done.
pub const HOLD_TASKS_UNREAD: &str = "tasks_unread";
/// The user locked the workspace against cleanup.
pub const HOLD_LOCKED: &str = "locked";
/// The workspace is still provisioning, or failed to.
pub const HOLD_NOT_READY: &str = "not_ready";
/// One of the user's terminals is open somewhere in the workspace.
pub const HOLD_TERMINAL_OPEN: &str = "terminal_open";
/// A durable merge is running or its requested external push is unsettled.
pub const HOLD_REVIEW_PUBLICATION_PENDING: &str = "review_publication_pending";
/// Review merge publication state could not be read safely.
pub const HOLD_REVIEW_PUBLICATION_UNREAD: &str = "review_publication_unread";
/// Measuring ran out of budget, so what it would have found is not known.
pub const HOLD_UNMEASURED: &str = "unmeasured";

/// When the service runs, what it calls idle, how much one measurement may
/// cost, how Git is read, and whether it may drop build output.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReclaimPolicy {
    pub idle_after: Duration,
    pub sweep_every: Duration,
    pub first_sweep_after: Duration,
    pub measure_entries: u64,
    pub measure_time: Duration,
    pub final_check_time: Duration,
    /// How each repository's Git state is read, bounded by the budget.
    pub git: GitProbe,
    /// Tier 1: drop a quiet, unheld workspace's build output. Off unless
    /// the device's settings or `BRIDGE_WORKSPACE_PRUNE` turn it on.
    pub prune: bool,
    /// Suspend quiet workspaces at the daily check.
    pub auto_suspend: bool,
    /// What the environment set, which the device's settings do not move.
    pub pinned_by_env: PinnedByEnv,
    /// When each project agent hears about its quiet workspaces (#958).
    pub digest: DigestSchedule,
}

/// Which of the device's lifecycle settings an environment variable set, and
/// so holds where it is whatever the settings say.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PinnedByEnv {
    /// `BRIDGE_WORKSPACE_IDLE_SECS`.
    pub idle_after: bool,
    /// `BRIDGE_WORKSPACE_PRUNE`.
    pub prune: bool,
    /// `BRIDGE_WORKSPACE_AUTO_SUSPEND`.
    pub auto_suspend: bool,
    /// `BRIDGE_WORKSPACE_IDLE_DIGEST_AT`.
    pub idle_digest_at: bool,
}

/// The lifecycle settings a device holds in its config (#167). `None` is a
/// device that has not chosen, and leaves the policy as it stands.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReclaimSettings {
    /// `workspace_idle_secs`: how long a workspace goes without activity
    /// before the project agent hears about it.
    pub idle_after_secs: Option<u64>,
    /// `workspace_prune`: whether a quiet, unheld workspace loses its build
    /// output.
    pub prune: Option<bool>,
    /// `workspace_auto_suspend`: suspend quiet workspaces at the daily check.
    pub auto_suspend: Option<bool>,
    /// `workspace_idle_digest_at`: the time of day the project agents hear
    /// about their quiet workspaces (#958).
    pub idle_digest_at: Option<DigestTime>,
}

impl Default for ReclaimPolicy {
    fn default() -> Self {
        Self {
            idle_after: DEFAULT_IDLE_AFTER,
            sweep_every: DEFAULT_SWEEP_EVERY,
            first_sweep_after: DEFAULT_FIRST_SWEEP_AFTER,
            measure_entries: DEFAULT_MEASURE_ENTRIES,
            measure_time: DEFAULT_MEASURE_TIME,
            final_check_time: DEFAULT_FINAL_CHECK_TIME,
            git: GitProbe::bridge(),
            prune: false,
            auto_suspend: true,
            pinned_by_env: PinnedByEnv::default(),
            digest: DigestSchedule::default(),
        }
    }
}

impl ReclaimPolicy {
    /// The defaults with the machine’s workspace lifecycle overrides.
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    pub(crate) fn from_vars(var: impl Fn(&str) -> Option<String>) -> Self {
        let seconds = |name: &str| {
            var(name)
                .and_then(|raw| raw.trim().parse::<u64>().ok())
                .map(Duration::from_secs)
        };
        let idle_after = seconds("BRIDGE_WORKSPACE_IDLE_SECS");
        let prune = var("BRIDGE_WORKSPACE_PRUNE");
        let auto_suspend = var("BRIDGE_WORKSPACE_AUTO_SUSPEND");
        let idle_digest_at = var("BRIDGE_WORKSPACE_IDLE_DIGEST_AT")
            .as_deref()
            .and_then(DigestTime::parse);
        let defaults = Self::default();
        Self {
            idle_after: idle_after.unwrap_or(defaults.idle_after),
            sweep_every: seconds("BRIDGE_WORKSPACE_SWEEP_SECS").unwrap_or(defaults.sweep_every),
            prune: prune.as_deref().is_some_and(switched_on),
            auto_suspend: auto_suspend
                .as_deref()
                .map_or(defaults.auto_suspend, switched_on),
            digest: DigestSchedule {
                at: idle_digest_at.unwrap_or(defaults.digest.at),
                ..defaults.digest
            },
            pinned_by_env: PinnedByEnv {
                idle_after: idle_after.is_some(),
                prune: prune.is_some(),
                auto_suspend: auto_suspend.is_some(),
                idle_digest_at: idle_digest_at.is_some(),
            },
            ..defaults
        }
    }

    /// This policy with the device's settings over it, except where the
    /// environment set the value: the variable stays the override it was.
    pub fn with_settings(&self, settings: &ReclaimSettings) -> Self {
        let mut policy = self.clone();
        if let (false, Some(secs)) = (self.pinned_by_env.idle_after, settings.idle_after_secs) {
            policy.idle_after = Duration::from_secs(secs);
        }
        if let (false, Some(prune)) = (self.pinned_by_env.prune, settings.prune) {
            policy.prune = prune;
        }
        if let (false, Some(auto_suspend)) =
            (self.pinned_by_env.auto_suspend, settings.auto_suspend)
        {
            policy.auto_suspend = auto_suspend;
        }
        if let (false, Some(at)) = (self.pinned_by_env.idle_digest_at, settings.idle_digest_at) {
            policy.digest.at = at;
        }
        policy
    }

    /// The settings an environment variable pins, by their wire names.
    pub fn pinned(&self) -> Vec<&'static str> {
        [
            (self.pinned_by_env.idle_after, "workspace_idle_secs"),
            (self.pinned_by_env.prune, "workspace_prune"),
            (self.pinned_by_env.auto_suspend, "workspace_auto_suspend"),
            (
                self.pinned_by_env.idle_digest_at,
                "workspace_idle_digest_at",
            ),
        ]
        .into_iter()
        .filter_map(|(pinned, name)| pinned.then_some(name))
        .collect()
    }

    pub(crate) fn idle_after_ms(&self) -> i64 {
        i64::try_from(self.idle_after.as_millis()).unwrap_or(i64::MAX)
    }

    /// A fresh budget for measuring one workspace.
    pub fn budget(&self, stop: Arc<AtomicBool>) -> Budget {
        Budget::new(self.measure_entries, self.measure_time, stop)
    }

    /// A fresh budget for the last look before build output is moved.
    pub fn final_check_budget(&self, stop: Arc<AtomicBool>) -> Budget {
        Budget::new(self.measure_entries, self.final_check_time, stop)
    }
}

fn switched_on(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

/// One task that links a workspace, as the verdict names it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedTask {
    pub task_id: String,
    pub number: u64,
    pub title: String,
    pub status: String,
    /// `open` or `closed`.
    pub state: String,
}

impl LinkedTask {
    /// Done or closed: nobody is still working toward it.
    pub fn finished(&self) -> bool {
        self.status == crate::tracker::DONE_STATUS || self.state == "closed"
    }
}

/// What the service last concluded about one workspace. It is kept between
/// sweeps and across restarts, and each workspace row carries it as
/// `lifecycle`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LifecycleRecord {
    pub measured_at_ms: i64,
    /// The newest of: a message in the workspace's conversation, a commit on
    /// one of its branches, a file changed in its tree, the workspace being
    /// made. `None` when none of them could be read.
    pub last_activity_ms: Option<i64>,
    /// No activity for the idle threshold.
    pub idle: bool,
    /// `workspace.reclaim` would take it: nothing in `holds`.
    pub reclaimable: bool,
    /// What keeps it from being reclaimed, in reading order.
    pub holds: Vec<String>,
    pub tasks: Vec<LinkedTask>,
    pub dirty_files: u64,
    pub unpushed_commits: u64,
    pub behind_commits: u64,
    /// Unshared allocated bytes under the root. Measured when a quiet workspace is
    /// first seen, announced or pruned, and when the Workspaces tab asks
    /// (`workspace.measure_sizes`, #273).
    pub size_bytes: Option<u64>,
    /// Whether some file allocations could only be counted as upper limits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_upper_limit: Option<bool>,
    /// When `size_bytes` was measured. A sweep that did not size the
    /// workspace keeps it, like the size.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_measured_at_ms: Option<i64>,
    /// Process-local retry state for automatic measurements.
    #[serde(skip)]
    pub(crate) size_retry: Option<SizeRetry>,
    /// Build output dropped since the workspace last went idle.
    pub pruned_bytes: u64,
    pub pruned_at_ms: Option<i64>,
    /// When the project agent was last told about this workspace.
    pub noticed_at_ms: Option<i64>,
    /// Build output a prune moved aside and kept for manual recovery (#112).
    /// Absent when nothing is held.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_trash: Option<HeldTrash>,
}

impl LifecycleRecord {
    pub(crate) fn record_size(&mut self, size: DiskSpace, now_ms: i64) {
        self.size_bytes = Some(size.bytes);
        self.size_upper_limit = Some(size.upper_limit);
        self.size_measured_at_ms = Some(now_ms);
        self.size_retry = None;
    }

    /// Whether a digest has already listed this workspace since it last went
    /// quiet. The first digest that lists it is recorded on its tasks;
    /// activity after that starts a new quiet stretch.
    pub fn listed_since_quiet(&self) -> bool {
        self.noticed_at_ms
            .is_some_and(|noticed| self.last_activity_ms.is_some_and(|at| at <= noticed))
    }

    /// Whether the size on disk is worth walking for again: never measured,
    /// or measured before the last day's digest could have read it.
    fn size_is_stale(&self, now_ms: i64) -> bool {
        self.size_bytes.is_none()
            || self
                .size_measured_at_ms
                .is_none_or(|at| now_ms.saturating_sub(at) >= SIZE_FOR_DIGEST_MAX_AGE_MS)
    }
}

impl LifecycleRecord {
    /// Take `current`'s size where it was measured after this record's: a
    /// size walk the Workspaces tab asked for can land while a sweep is
    /// measuring, and the sweep's older reading must not replace it.
    pub fn keep_newer_size(&mut self, current: Option<&LifecycleRecord>) {
        if let Some(current) = current.filter(|current| {
            current.size_bytes.is_some() && current.size_measured_at_ms > self.size_measured_at_ms
        }) {
            self.size_bytes = current.size_bytes;
            self.size_upper_limit = current.size_upper_limit;
            self.size_measured_at_ms = current.size_measured_at_ms;
            self.size_retry = current.size_retry;
        }
    }

    /// What the budget did not cover is not known: held as `unmeasured`,
    /// and neither idle nor reclaimable.
    pub fn unmeasured(&mut self) {
        self.idle = false;
        self.hold(&[HOLD_UNMEASURED]);
    }

    /// Add holds found after the measurement, which makes the workspace not
    /// reclaimable.
    pub fn hold(&mut self, more: &[&str]) {
        for hold in more {
            if !self.holds.iter().any(|held| held == hold) {
                self.holds.push((*hold).to_string());
            }
        }
        self.holds.sort_by_key(|hold| hold_order(hold));
        self.reclaimable = self.holds.is_empty();
    }
}

/// What the service reads of one workspace under the app mutex, so the slow
/// part can run without it.
#[derive(Clone, Debug)]
pub struct Subject {
    pub workspace_id: String,
    pub project_id: String,
    pub name: String,
    pub root: PathBuf,
    /// The registry's fixed managed-storage boundary and every manifest
    /// checkout, including directories that are not Git repositories.
    pub boundary: Option<WorkspaceBoundary>,
    /// `(path, branch)` of each Git directory.
    pub repositories: Vec<(PathBuf, Option<String>)>,
    /// Holds read under the mutex: an agent working, a linked task still
    /// open, the workspace not ready or not Build's.
    pub holds: Vec<&'static str>,
    pub tasks: Vec<LinkedTask>,
    /// The newest message in the workspace's conversation.
    pub conversation_activity_ms: Option<i64>,
    pub previous: Option<LifecycleRecord>,
}

impl Subject {
    /// Measure everything the mutex was not needed for. Nothing is removed
    /// here: dropping build output is [`Subject::build_output`] and the
    /// service's reservation around it.
    ///
    /// Any part the budget did not cover (a repository's Git state, the
    /// activity walk, the size walk) or a budget found spent at the end
    /// holds the workspace as `unmeasured`: not idle, not reclaimable.
    pub fn measure(&self, now_ms: i64, policy: &ReclaimPolicy, budget: &Budget) -> LifecycleRecord {
        let guard = self
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok());
        if guard.is_none() {
            let mut record = LifecycleRecord {
                measured_at_ms: now_ms,
                noticed_at_ms: self
                    .previous
                    .as_ref()
                    .and_then(|record| record.noticed_at_ms),
                ..LifecycleRecord::default()
            };
            record.unmeasured();
            return record;
        }
        let Some(repositories) = self.pinned_repositories(guard.as_ref().unwrap()) else {
            let mut record = LifecycleRecord {
                measured_at_ms: now_ms,
                noticed_at_ms: self
                    .previous
                    .as_ref()
                    .and_then(|record| record.noticed_at_ms),
                ..LifecycleRecord::default()
            };
            record.unmeasured();
            return record;
        };
        let git = measure_repositories_pinned(&repositories, budget, &policy.git);
        let changed = guard.as_ref().unwrap().newest_change_ms(budget);
        let created = guard.as_ref().unwrap().manifest_created_ms();
        let last_activity_ms = [
            self.conversation_activity_ms,
            git.newest_commit_ms,
            changed.unwrap_or(None),
            created.ok(),
        ]
        .into_iter()
        .flatten()
        .max();
        let mut record = LifecycleRecord {
            measured_at_ms: now_ms,
            last_activity_ms,
            idle: last_activity_ms
                .is_some_and(|at| now_ms.saturating_sub(at) >= policy.idle_after_ms()),
            holds: self.holds_with(&git.holds),
            tasks: self.tasks.clone(),
            dirty_files: git.dirty_files,
            unpushed_commits: git.unpushed_commits,
            behind_commits: git.behind_commits,
            ..self.carried_forward(last_activity_ms)
        };
        record.reclaimable = record.holds.is_empty();
        // Sizing walks the whole tree, build output included, so it runs when
        // the number is about to be read rather than every sweep.
        let wants_size = record.idle && record.size_is_stale(now_ms);
        let sized = !wants_size || self.resize_for_sweep(&mut record, budget, now_ms);
        if git.unfinished
            || changed.is_err()
            || created.is_err()
            || !sized
            || budget.check().is_err()
            || self
                .boundary
                .as_ref()
                .is_none_or(|boundary| boundary.validate().is_err())
        {
            record.unmeasured();
        }
        record
    }

    fn resize_for_sweep(&self, record: &mut LifecycleRecord, budget: &Budget, now_ms: i64) -> bool {
        let activity = record.last_activity_ms;
        let retry = record
            .size_retry
            .filter(|retry| retry.activity_ms == activity);
        if retry.is_some_and(|retry| now_ms < retry.at_ms) || budget.check().is_err() {
            return false;
        }
        let measured = self.resize(record, budget, now_ms);
        if !measured && !budget.stopped() && budget.check().is_err() {
            record.size_retry = Some(SizeRetry::after_exhaustion(retry, activity, now_ms));
        }
        measured
    }

    /// Measure the size on disk again. `false` when the budget ran out or the
    /// daemon stopped first; the last size is kept.
    pub fn resize(&self, record: &mut LifecycleRecord, budget: &Budget, now_ms: i64) -> bool {
        let Some(size) = self
            .boundary
            .as_ref()
            .and_then(|boundary| size_within(boundary, budget))
        else {
            return false;
        };
        record.record_size(size, now_ms);
        true
    }

    /// Read Git and all candidate indexes off the app mutex, in the killable
    /// child. The returned index metadata is cheap to recheck under the mutex.
    pub fn confirm_build_output(
        &self,
        record: &mut LifecycleRecord,
        artifacts: &[Artifact],
        policy: &ReclaimPolicy,
        budget: &Budget,
    ) -> Option<Vec<IndexSnapshot>> {
        if budget.check().is_err() {
            record.unmeasured();
            return None;
        }
        let guard = self
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok());
        let Some(repositories) = guard
            .as_ref()
            .and_then(|guard| self.pinned_repositories(guard))
        else {
            record.unmeasured();
            return None;
        };
        let git = measure_repositories_pinned_with_candidates(
            &repositories,
            artifacts,
            budget,
            &policy.git,
        );
        if git.unfinished {
            record.unmeasured();
            return None;
        }
        record.dirty_files = git.dirty_files;
        record.unpushed_commits = git.unpushed_commits;
        record.hold(&git.holds);
        if !git.holds.is_empty() || !git.candidates_valid {
            return None;
        }
        Some(git.index_snapshots)
    }

    /// Read the Git state once more, as the last look before build output is
    /// moved, and fold what it finds into `record`. Answers whether it still
    /// finds nothing at stake: every tree clean, every commit pushed, and all
    /// of it read within the budget.
    pub fn confirm_git(
        &self,
        record: &mut LifecycleRecord,
        policy: &ReclaimPolicy,
        budget: &Budget,
    ) -> bool {
        let guard = self
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok());
        if guard.is_none() {
            record.unmeasured();
            return false;
        }
        let Some(repositories) = self.pinned_repositories(guard.as_ref().unwrap()) else {
            record.unmeasured();
            return false;
        };
        let git = measure_repositories_pinned(&repositories, budget, &policy.git);
        if git.unfinished {
            record.unmeasured();
            return false;
        }
        if git.holds.is_empty() {
            return true;
        }
        record.dirty_files = git.dirty_files;
        record.unpushed_commits = git.unpushed_commits;
        record.hold(&git.holds);
        false
    }

    /// The last look, after build output was moved aside: Git still clean and
    /// pushed, as `confirm_git` reads it, and no file of the work changed
    /// after the activity `record` measured. As in `measure`, build output,
    /// Build's own files and `.git` are not the work. An edit made at any time
    /// before the move shows here.
    pub fn unchanged_since_measured(
        &self,
        record: &mut LifecycleRecord,
        policy: &ReclaimPolicy,
        budget: &Budget,
    ) -> bool {
        if !self.confirm_git(record, policy, budget) {
            return false;
        }
        let changed = self
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok())
            .map(|guard| guard.newest_change_ms(budget));
        match changed {
            Some(Ok(newest)) if newest <= record.last_activity_ms => true,
            Some(Ok(newest)) => {
                record.last_activity_ms = newest;
                record.idle = false;
                false
            }
            _ => {
                record.unmeasured();
                false
            }
        }
    }

    /// The build output this workspace could lose, each directory inspected.
    ///
    /// Only what is inside the workspace counts: the root and every checkout
    /// are resolved through their links first, and a checkout that resolves
    /// anywhere but strictly inside the root makes the whole workspace
    /// somebody else's. `Err` when the budget ran out first, and then nothing
    /// is removed.
    pub fn build_output(&self, budget: &Budget) -> Result<Vec<Artifact>, Unfinished> {
        let Some(boundary) = self.boundary.as_ref() else {
            return Ok(Vec::new());
        };
        let Ok(guard) = boundary.validate() else {
            return Ok(Vec::new());
        };
        let root = guard.expected_root().to_path_buf();
        let mut repositories = Vec::new();
        for path in self.repository_paths() {
            match std::fs::canonicalize(&path) {
                Ok(resolved) if resolved.starts_with(&root) && resolved != root => {
                    repositories.push(resolved)
                }
                _ => {
                    eprintln!(
                        "workspace reclaim: {} resolves outside {}; its build output stays",
                        path.display(),
                        root.display()
                    );
                    return Ok(Vec::new());
                }
            }
        }
        let mut found = Vec::new();
        for repository in repositories {
            for candidate in artifacts::find(&repository, budget)? {
                if let Some(artifact) = artifacts::inspect(&repository, &candidate, budget)? {
                    found.push(artifact);
                }
            }
        }
        if boundary.validate().is_err() {
            return Ok(Vec::new());
        }
        Ok(found)
    }

    /// The root with its links resolved: where the trash goes, and what every
    /// checkout has to be inside.
    pub fn canonical_root(&self) -> Option<PathBuf> {
        self.boundary
            .as_ref()?
            .validate()
            .ok()
            .map(|guard| guard.expected_root().to_path_buf())
    }

    fn repository_paths(&self) -> Vec<PathBuf> {
        self.repositories
            .iter()
            .map(|(path, _)| path.clone())
            .collect()
    }

    #[cfg(unix)]
    pub fn pinned_repositories(
        &self,
        guard: &containment::ValidatedBoundary,
    ) -> Option<Vec<(PathBuf, std::os::fd::OwnedFd)>> {
        self.repository_paths()
            .into_iter()
            .map(|path| {
                let relative = path.strip_prefix(&self.root).ok()?;
                let canonical = guard.expected_root().join(relative);
                Some((canonical.clone(), guard.open_checkout(&canonical).ok()?))
            })
            .collect()
    }

    /// The previous record's notice and pruning, for as long as they belong to
    /// the same quiet stretch. Activity since either one starts a new stretch.
    fn carried_forward(&self, last_activity_ms: Option<i64>) -> LifecycleRecord {
        let Some(previous) = &self.previous else {
            return LifecycleRecord::default();
        };
        let still_quiet =
            |at: Option<i64>| at.is_some_and(|at| last_activity_ms.is_some_and(|last| last <= at));
        let pruned = still_quiet(previous.pruned_at_ms);
        LifecycleRecord {
            noticed_at_ms: previous.noticed_at_ms,
            pruned_bytes: if pruned { previous.pruned_bytes } else { 0 },
            pruned_at_ms: if pruned { previous.pruned_at_ms } else { None },
            size_bytes: previous.size_bytes,
            size_upper_limit: previous.size_upper_limit,
            size_measured_at_ms: previous.size_measured_at_ms,
            size_retry: previous.size_retry,
            ..LifecycleRecord::default()
        }
    }

    fn holds_with(&self, measured: &[&'static str]) -> Vec<String> {
        let mut holds: Vec<&'static str> = self.holds.clone();
        for hold in measured {
            if !holds.contains(hold) {
                holds.push(hold);
            }
        }
        holds.sort_by_key(|hold| hold_order(hold));
        holds.into_iter().map(str::to_string).collect()
    }
}

/// Unshared allocated bytes under a workspace's root, walked only while its boundary
/// holds before and after. `None` when it does not, or the budget ran out or
/// the daemon stopped first.
pub fn size_within(boundary: &WorkspaceBoundary, budget: &Budget) -> Option<DiskSpace> {
    let size = boundary.validate().ok()?.size_on_disk(budget).ok()?;
    boundary.validate().ok()?;
    Some(size)
}

/// The trash a subject's build output is moved into, below its canonical root.
pub fn trash_of(root: &Path) -> Option<PathBuf> {
    artifacts::trash_of(root)
}

/// One order for every hold, whoever assembled the list: what is live, then
/// what only this workspace has, then the tasks, then not knowing.
pub fn hold_order(hold: &str) -> usize {
    use crate::workspace::{
        FINISH_BLOCKER_AGENT_WORKING, FINISH_BLOCKER_DIRTY, FINISH_BLOCKER_PLAIN_DIRECTORY,
        FINISH_BLOCKER_UNKNOWN, FINISH_BLOCKER_UNPUSHED,
    };
    const ORDER: [&str; 13] = [
        HOLD_LOCKED,
        HOLD_NOT_READY,
        FINISH_BLOCKER_AGENT_WORKING,
        HOLD_TERMINAL_OPEN,
        HOLD_REVIEW_PUBLICATION_PENDING,
        FINISH_BLOCKER_DIRTY,
        FINISH_BLOCKER_UNPUSHED,
        FINISH_BLOCKER_PLAIN_DIRECTORY,
        HOLD_TASK_OPEN,
        HOLD_TASKS_UNREAD,
        HOLD_REVIEW_PUBLICATION_UNREAD,
        FINISH_BLOCKER_UNKNOWN,
        HOLD_UNMEASURED,
    ];
    ORDER
        .iter()
        .position(|known| *known == hold)
        .unwrap_or(ORDER.len())
}

/// How a hold reads in a sentence: the refusal `workspace.reclaim` gives and
/// the notice the project agent reads.
pub fn hold_sentence(hold: &str) -> &'static str {
    match hold {
        HOLD_TASK_OPEN => "a task linked to it is not Done",
        HOLD_TASKS_UNREAD => "Build could not read the tasks linked to it",
        HOLD_LOCKED => "the workspace is locked",
        HOLD_NOT_READY => "it is not ready",
        HOLD_TERMINAL_OPEN => "a terminal is open in it",
        HOLD_REVIEW_PUBLICATION_PENDING => "review merge publication is still pending",
        HOLD_REVIEW_PUBLICATION_UNREAD => "Build could not read the review merge publication state",
        HOLD_UNMEASURED => "Build could not finish measuring it",
        other => crate::workspace::blocker_sentence(other),
    }
}

/// A byte count as a person reads it: `17.2 GB`, `640 MB`, `12 KB`.
pub fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1000.0 && unit < UNITS.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    if unit == 0 || value >= 100.0 {
        format!("{value:.0} {}", UNITS[unit])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests;
