//! The workspace reclaim service, and `workspace.reclaim` (#135).
//!
//! The service is always-on logic, so it stands apart from the RPC and event
//! layer. It is a loop on its own task. Each sweep captures workspace and
//! session inputs under the app mutex, builds and measures the subjects with
//! the mutex released, and writes the verdict under it. What it writes reaches
//! clients the way every other change
//! does: the workspace rows carry the verdict as `lifecycle`, and the list is
//! noted changed.
//!
//! The bridge never removes a workspace by itself. Quiet workspaces are
//! listed to the project agent in one digest per project a day
//! (`reclaim/digest.rs`, #958), and each is recorded once per quiet period on
//! its linked tasks' timelines. The agent merges it, deletes it or surfaces
//! it. `workspace.reclaim` is the explicit removal the agent or the user calls
//! (`reclaim/explicit.rs`).
//!
//! Dropping a quiet workspace's build output (tier 1) is off unless the
//! device's `workspace_prune` setting or `BRIDGE_WORKSPACE_PRUNE` turns it on;
//! the idle threshold is `workspace_idle_secs` or `BRIDGE_WORKSPACE_IDLE_SECS`,
//! the variable winning where it is set (#167). Each sweep reads them afresh. When it runs, the workspace is reserved
//! first: under the mutex, with every hold read fresh. While it is reserved no
//! agent turn is delivered in it, no terminal opens in it and nothing else
//! removes it, and no Git verb, file write or directory change starts in it.
//! Then its Git state and activity are measured again and its build output is
//! inspected, with the mutex released. A killable child reads the final Git
//! state and one fresh index per repository, validating candidates in a batch.
//! Under the mutex once more, holds, index metadata and candidate paths are
//! checked cheaply before build output moves into the workspace's trash. The
//! same final deadline bounds the child, checks and moves. The reservation
//! ends before trash is emptied off the mutex.

mod automatic;
#[cfg(test)]
pub(in crate::app) use automatic::before_auto_suspend_inspection;
use automatic::AutomaticOutcomes;
mod capture;
mod digest;
mod explicit;
#[cfg(test)]
mod legacy_deletion_tests;
mod notice;
mod scopes;

use super::lifecycle_claims::{paths_overlap, ReclaimLease};
pub(super) use explicit::Reclaiming;

use crate::app::{off_the_workers, AppMutex, AppState, DeliveryRunner};
use crate::reclaim::artifacts::{self, Artifact};
use crate::reclaim::containment::{Trashed, WorkspaceBoundary};
use crate::reclaim::{
    Budget, IndexSnapshot, LifecycleRecord, LinkedTask, ReclaimPolicy, Subject, HOLD_LOCKED,
};
use crate::store::Store;
use crate::timing::LoggedAppLock;
use crate::tracker::{Actor, Task, TaskEvent, TaskEventKind, TaskState};
use crate::workspace::{Workspace, WorkspaceStatus};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a nudge waits before sweeping, so a burst of task moves is one
/// sweep.
const NUDGE_SETTLE: Duration = Duration::from_secs(5);

/// Where the service's own deliveries are charged on the frame clock.
const SWEEP_METHOD: &str = "workspace.reclaim_sweep";

#[cfg(test)]
thread_local! {
    static BEFORE_IDLE_DIGEST: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(in crate::app) fn before_idle_digest_for_test(hook: impl FnOnce() + 'static) {
    BEFORE_IDLE_DIGEST.with_borrow_mut(|slot| assert!(slot.replace(Box::new(hook)).is_none()));
}

/// Every task that links a workspace, by workspace id, or why the tasks
/// could not be read.
type LinkedTasks = Result<HashMap<String, Vec<LinkedTask>>, String>;

fn workspace_paths(workspace: &Workspace) -> impl Iterator<Item = &Path> {
    std::iter::once(workspace.root.as_path()).chain(
        workspace
            .directories
            .iter()
            .map(|directory| directory.path.as_path()),
    )
}

fn git_source_paths(workspace: &Workspace) -> impl Iterator<Item = &Path> {
    workspace
        .directories
        .iter()
        .filter(|directory| directory.is_git)
        .map(|directory| directory.source_path.as_path())
}

fn revalidate_prune_snapshot(
    snapshot: Option<Vec<IndexSnapshot>>,
    record: &mut LifecycleRecord,
    current: impl FnOnce() -> bool,
) -> Option<Vec<IndexSnapshot>> {
    snapshot.filter(|_| {
        let verified = current();
        if !verified {
            record.unmeasured();
        }
        verified
    })
}

/// Where a prune stands, for a test racing it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::app) enum PrunePhase {
    /// Reserved, before Git and activity are measured again.
    Reserved,
    /// Measured again and the build output inspected, before the last look
    /// and the move.
    Inspected,
    /// The final child has validated candidates, before the locked move.
    Validated,
    /// Moved into the trash, before the last look decides whether it stays
    /// there.
    Moved,
}

/// A workspace the project agent is about to hear about.
struct Quiet {
    subject: Subject,
    record: LifecycleRecord,
    /// No digest has listed it since it went quiet.
    first: bool,
    suspended: Option<ReportedSuspension>,
    opted_out: bool,
}

struct ReportedSuspension {
    space: crate::workspace::suspension::Space,
    since_resumed: bool,
}

fn now_ms() -> i64 {
    i64::try_from(crate::agent::now_ms()).unwrap_or(i64::MAX)
}

#[cfg(test)]
struct StopCheckProbe {
    before: tokio::sync::oneshot::Sender<()>,
    proceed: tokio::sync::oneshot::Receiver<()>,
    after: tokio::sync::oneshot::Sender<()>,
}

#[cfg(test)]
fn stop_check_probes() -> &'static Mutex<HashMap<tokio::runtime::Id, StopCheckProbe>> {
    static PROBES: std::sync::OnceLock<Mutex<HashMap<tokio::runtime::Id, StopCheckProbe>>> =
        std::sync::OnceLock::new();
    PROBES.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Pause the first sweep immediately before the loop checks its stop flag.
#[cfg(test)]
pub(in crate::app) fn probe_reclaim_stop_for_test() -> (
    tokio::sync::oneshot::Receiver<()>,
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
) {
    let (before, reached) = tokio::sync::oneshot::channel();
    let (proceed, allowed) = tokio::sync::oneshot::channel();
    let (after, checked) = tokio::sync::oneshot::channel();
    let runtime = tokio::runtime::Handle::current().id();
    assert!(
        stop_check_probes()
            .lock()
            .unwrap()
            .insert(
                runtime,
                StopCheckProbe {
                    before,
                    proceed: allowed,
                    after
                }
            )
            .is_none(),
        "only one reclaim stop probe per test runtime"
    );
    (reached, proceed, checked)
}

impl AppState {
    /// Owned reservation facts for bootstrap and keyed observational deltas.
    pub(in crate::app) fn read_reclaim_reservation_rows(
        &self,
    ) -> Vec<(String, (PathBuf, Instant))> {
        self.workspace_claims.reclaim_observations()
    }

    pub(in crate::app) fn read_reclaim_reservation(&self, id: &str) -> Option<(PathBuf, Instant)> {
        self.workspace_claims.reclaim_observation(id)
    }
    /// Run the service for the life of the daemon: the first sweep a little
    /// after startup, then one every `sweep_every`, one at the daily digest's
    /// time, and one soon after a nudge.
    ///
    /// No runtime worker waits on the app mutex here (#131): the policy is
    /// set and the handles read on the blocking pool, each sweep runs there,
    /// and the loop checks the stop handle it already holds.
    pub async fn spawn_workspace_reclaim(
        state: Arc<AppMutex>,
        policy: ReclaimPolicy,
    ) -> Arc<AtomicBool> {
        #[cfg(test)]
        let mut stop_probe = stop_check_probes()
            .lock()
            .unwrap()
            .remove(&tokio::runtime::Handle::current().id());
        let (nudge, stop) = {
            let state = Arc::clone(&state);
            let policy = policy.clone();
            off_the_workers(move || {
                let mut app = state.lock().unwrap();
                app.reclaim_policy = policy;
                (app.reclaim_nudge.clone(), app.reclaim_stop.clone())
            })
            .await
        };
        let stopped = Arc::clone(&stop);
        tokio::spawn(async move {
            tokio::time::sleep(policy.first_sweep_after).await;
            loop {
                let swept = Arc::clone(&state);
                let sweep = tokio::task::spawn_blocking(move || {
                    // The device's settings as they stand now: a change in
                    // Settings takes effect on the next sweep.
                    let policy_now = swept.lock().unwrap().reclaim_policy_now();
                    AppState::sweep_workspaces(&swept, &policy_now, now_ms());
                    // The digests the sweep queued.
                    AppState::deliver_after_sweep(&swept);
                    policy_now.digest.until_next(now_ms())
                });
                // The next sweep comes no later than the digest's time, so
                // the digest goes out on time whatever the sweep interval.
                let next_sweep = match sweep.await {
                    Ok(until_digest) => policy.sweep_every.min(until_digest),
                    Err(joined) => {
                        eprintln!("workspace reclaim: sweep failed: {joined}");
                        policy.sweep_every
                    }
                };
                #[cfg(test)]
                let after_check = if let Some(probe) = stop_probe.take() {
                    let _ = probe.before.send(());
                    let _ = probe.proceed.await;
                    Some(probe.after)
                } else {
                    None
                };
                let should_stop = stopped.load(Ordering::Relaxed);
                #[cfg(test)]
                if let Some(after) = after_check {
                    let _ = after.send(());
                }
                if should_stop {
                    return;
                }
                tokio::select! {
                    _ = tokio::time::sleep(next_sweep) => {}
                    _ = nudge.notified() => tokio::time::sleep(NUDGE_SETTLE).await,
                }
            }
        });
        stop
    }

    /// Stop the service: a sweep still walking stops at its next entry, and
    /// no other starts.
    pub fn stop_workspace_reclaim(state: &Arc<AppMutex>) {
        let (stop, sizes) = {
            let app = state.lock().unwrap();
            (app.reclaim_stop.clone(), Arc::clone(&app.size_requests))
        };
        stop.store(true, Ordering::Relaxed);
        sizes.wake();
    }

    /// One sweep: read every workspace, measure each with the mutex released,
    /// then write what was found.
    pub fn sweep_workspaces(state: &Arc<AppMutex>, policy: &ReclaimPolicy, now_ms: i64) {
        Self::sweep_workspaces_racing(state, policy, now_ms, &|_| {});
    }

    /// [`Self::sweep_workspaces`], with `racer` run at each [`PrunePhase`] of
    /// a prune: where a test starts an agent, reopens a task or edits a
    /// file.
    pub(in crate::app) fn sweep_workspaces_racing(
        state: &Arc<AppMutex>,
        policy: &ReclaimPolicy,
        now_ms: i64,
        racer: &dyn Fn(PrunePhase),
    ) {
        let (capture, stop) = {
            let app = LoggedAppLock::lock_device_read(state, "workspace.reclaim.capture");
            (
                app.capture_reclaim_subjects(),
                Arc::clone(&app.reclaim_stop),
            )
        };
        let mut measured = Vec::new();
        for subject in capture.subjects() {
            let budget = policy.budget(Arc::clone(&stop));
            if budget.stopped() {
                break;
            }
            // Whatever an interrupted sweep released but did not delete. Only
            // ever what Build moved there and a last look let go.
            if let Some(guard) = subject
                .boundary
                .as_ref()
                .and_then(|boundary| boundary.validate().ok())
            {
                guard.empty_trash(&budget);
            }
            let mut record = subject.measure(now_ms, policy, &budget);
            if policy.prune && record.idle && record.reclaimable {
                record = Self::prune_workspace(state, &subject, record, now_ms, policy, racer);
            }
            subject.count_held_trash(&mut record, &policy.budget(Arc::clone(&stop)));
            measured.push((subject, record));
        }
        LoggedAppLock::lock_planned(state, "workspace.reclaim.settle", |app| {
            app.sweep_settlement_claims(&measured, now_ms)
        })
        .settle_measured(measured, now_ms, policy);
        Self::sweep_idle_digests(state, now_ms, policy);
    }

    pub(in crate::app) fn sweep_idle_digests(
        state: &Arc<AppMutex>,
        now_ms: i64,
        policy: &ReclaimPolicy,
    ) {
        let outcomes = Self::auto_suspend_quiet(state, now_ms, policy);
        #[cfg(test)]
        if let Some(hook) = BEFORE_IDLE_DIGEST.with(std::cell::RefCell::take) {
            hook();
        }
        LoggedAppLock::lock_planned(state, "workspace.reclaim.digest", |app| {
            app.idle_digest_claims(now_ms, policy, &outcomes)
        })
        .publish_idle_digests(now_ms, policy, &outcomes);
    }

    /// Drop a quiet workspace's build output, under a reservation, and answer
    /// the verdict as it stands afterwards.
    fn prune_workspace(
        state: &Arc<AppMutex>,
        subject: &Subject,
        record: LifecycleRecord,
        now_ms: i64,
        policy: &ReclaimPolicy,
        racer: &dyn Fn(PrunePhase),
    ) -> LifecycleRecord {
        let Some(root) = subject.canonical_root() else {
            let mut record = record;
            record.unmeasured();
            return record;
        };
        let (stop, tasks, aliases, lease) = {
            let mut app =
                Self::lock_prune(state, "workspace.reclaim.reserve", &subject.workspace_id);
            match app.prune_holds(&subject.workspace_id, false) {
                Some((holds, tasks)) if holds.is_empty() => {
                    let lease = app.reserve_workspace(&subject.workspace_id);
                    let aliases = super::removal_aliases::RemovalAliases::capture(
                        &app,
                        &subject.workspace_id,
                        &root,
                    );
                    (Arc::clone(&app.reclaim_stop), tasks, aliases, lease)
                }
                _ => return record,
            }
        };
        // The holds and tasks as the reservation read them.
        let subject = Subject {
            holds: Vec::new(),
            tasks,
            ..subject.clone()
        };
        racer(PrunePhase::Reserved);
        // Measured again now that nothing Build starts can touch it: an edit,
        // a commit or a push since the first measurement counts.
        let budget = policy.budget(Arc::clone(&stop));
        let mut fresh = subject.measure(now_ms, policy, &budget);
        let artifacts = if fresh.idle && fresh.reclaimable {
            match subject.build_output(&budget) {
                Ok(artifacts) => artifacts,
                Err(_) => {
                    fresh.unmeasured();
                    Vec::new()
                }
            }
        } else {
            Vec::new()
        };
        racer(PrunePhase::Inspected);
        // The reservation stays live while the killable child validates the
        // final Git state and all candidates; RPCs can still take the mutex.
        let last_look = policy.final_check_budget(Arc::clone(&stop));
        let snapshots = if artifacts.is_empty() {
            if subject.canonical_root().is_none() {
                fresh.unmeasured();
            }
            None
        } else {
            subject.confirm_build_output(&mut fresh, &artifacts, policy, &last_look)
        };
        if snapshots.is_some() {
            racer(PrunePhase::Validated);
        }
        let snapshots =
            revalidate_prune_snapshot(snapshots, &mut fresh, || aliases.physically_current());
        let moved = {
            let mut app = Self::lock_prune(state, "workspace.reclaim.move", &subject.workspace_id);
            let snapshots = revalidate_prune_snapshot(snapshots, &mut fresh, || {
                lease.live() && aliases.registry_current(&app)
            });
            let moved = if app.spoken_to_since(&subject, &mut fresh) {
                Vec::new()
            } else if let Some(snapshots) = &snapshots {
                app.move_build_output(&subject, &artifacts, &mut fresh, snapshots, &last_look)
            } else {
                Vec::new()
            };
            if moved.is_empty() {
                app.release_reservation(&subject.workspace_id, &lease);
            }
            moved
        };
        let moved = if moved.is_empty() {
            moved
        } else {
            racer(PrunePhase::Moved);
            Self::keep_if_unchanged(state, &subject, moved, &mut fresh, policy, &stop, &lease)
        };
        Self::deliver_after_sweep(state);
        if moved.is_empty() {
            return fresh;
        }
        fresh.pruned_bytes += Self::delete_build_output(&subject, &moved, policy, &stop);
        fresh.pruned_at_ms = Some(now_ms);
        if !subject.resize(&mut fresh, &policy.budget(stop), now_ms) {
            fresh.unmeasured();
        }
        fresh
    }

    /// Build output moved aside stays in the trash only if the last look,
    /// taken after the move, finds the work as it was measured and nothing
    /// holding it: no check before the move can see an edit, a link or a
    /// message that lands just before it. Otherwise it goes back. The
    /// reservation is held until this has decided.
    fn keep_if_unchanged(
        state: &Arc<AppMutex>,
        subject: &Subject,
        moved: Vec<Trashed>,
        record: &mut LifecycleRecord,
        policy: &ReclaimPolicy,
        stop: &Arc<AtomicBool>,
        lease: &ReclaimLease,
    ) -> Vec<Trashed> {
        let budget = policy.final_check_budget(Arc::clone(stop));
        if subject.unchanged_since_measured(record, policy, &budget)
            && Self::release_if_unheld(state, subject, record, lease)
        {
            return moved;
        }
        if !Self::restore_build_output(subject, &moved) {
            record.unmeasured();
        }
        Self::lock_prune(state, "workspace.reclaim.restored", &subject.workspace_id)
            .release_reservation(&subject.workspace_id, lease);
        Vec::new()
    }

    /// The holds and the conversation read again with the reservation still
    /// held. When nothing holds the workspace the reservation ends under the
    /// same lock, so nothing lands between the read and the release.
    fn release_if_unheld(
        state: &Arc<AppMutex>,
        subject: &Subject,
        record: &mut LifecycleRecord,
        lease: &ReclaimLease,
    ) -> bool {
        let mut app = Self::lock_prune(state, "workspace.reclaim.verified", &subject.workspace_id);
        let unheld = lease.live()
            && app.nothing_holds(subject, record)
            && !app.spoken_to_since(subject, record);
        if unheld {
            app.release_reservation(&subject.workspace_id, lease);
        }
        unheld
    }

    /// Only output whose last look passed is released to be deleted.
    fn delete_build_output(
        subject: &Subject,
        moved: &[Trashed],
        policy: &ReclaimPolicy,
        stop: &Arc<AtomicBool>,
    ) -> u64 {
        subject
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok())
            .map_or(0, |guard| {
                let released = guard.release_for_deletion(moved);
                guard.empty_trash(&policy.budget(Arc::clone(stop)));
                released
            })
    }

    fn restore_build_output(subject: &Subject, moved: &[Trashed]) -> bool {
        subject
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok())
            .is_some_and(|guard| guard.restore_from_trash(moved))
    }

    /// Only cheap checks remain under the mutex. The same deadline that
    /// bounded the child is checked inside each loop and each rename.
    fn move_build_output(
        &self,
        subject: &Subject,
        artifacts: &[Artifact],
        record: &mut LifecycleRecord,
        snapshots: &[IndexSnapshot],
        last_look: &Budget,
    ) -> Vec<Trashed> {
        if last_look.check().is_err() {
            record.unmeasured();
            return Vec::new();
        }
        if !self.nothing_holds(subject, record) {
            return Vec::new();
        }
        for snapshot in snapshots {
            if last_look.check().is_err() || !snapshot.unchanged() {
                record.unmeasured();
                return Vec::new();
            }
        }
        for artifact in artifacts {
            if last_look.check().is_err() || !artifacts::still_candidate(artifact) {
                record.unmeasured();
                return Vec::new();
            }
        }
        let Some(guard) = subject
            .boundary
            .as_ref()
            .and_then(|boundary| boundary.validate().ok())
        else {
            record.unmeasured();
            return Vec::new();
        };
        let moved = guard.move_to_trash(artifacts, last_look);
        if last_look.check().is_err() {
            record.unmeasured();
        }
        moved
    }

    /// Whether nothing holds the workspace its reservation holder is pruning,
    /// with the linked tasks of every workspace sharing its root read again.
    /// `record` says what holds it.
    fn nothing_holds(&self, subject: &Subject, record: &mut LifecycleRecord) -> bool {
        match self.prune_holds(&subject.workspace_id, true) {
            Some((holds, _)) if holds.is_empty() => true,
            Some((holds, _)) => {
                record.hold(&holds);
                false
            }
            None => false,
        }
    }

    /// Whether somebody wrote to the workspace's conversation since `subject`
    /// was read. The turn it queued waits for the reservation, but the
    /// workspace is not quiet any more, and `record` says so.
    fn spoken_to_since(&self, subject: &Subject, record: &mut LifecycleRecord) -> bool {
        let Some(workspace) = self.workspaces.get(&subject.workspace_id) else {
            return true;
        };
        let latest = self.conversation_activity_of(workspace);
        if latest <= subject.conversation_activity_ms {
            return false;
        }
        record.last_activity_ms = record.last_activity_ms.max(latest);
        record.idle = false;
        true
    }

    /// Hand out the turns a reservation held and the notices a sweep queued.
    /// Only with a runtime to deliver on: the synchronous tests read the queue
    /// themselves.
    fn deliver_after_sweep(state: &Arc<AppMutex>) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let clock = Arc::clone(&state.lock().unwrap().frame_clock);
        DeliveryRunner::drain(state, &clock.frame(SWEEP_METHOD));
    }

    /// What a sweep runs under now: the service's policy, with the device's
    /// idle threshold and prune switch over it wherever the environment did
    /// not set them (#167).
    pub(in crate::app) fn reclaim_policy_now(&self) -> ReclaimPolicy {
        self.reclaim_policy.with_settings(&self.reclaim_settings)
    }

    /// Ask for a sweep soon: a task linked to a workspace just finished, so
    /// that workspace may have become reclaimable.
    pub(in crate::app) fn nudge_workspace_reclaim(&self) {
        self.reclaim_nudge.notify_one();
    }

    /// Bring back what the service last concluded, so a restart does not
    /// announce every quiet workspace again.
    pub(in crate::app) fn restore_workspace_lifecycle(&mut self) -> Result<(), String> {
        if let Some(store) = self.store.as_ref() {
            self.workspace_lifecycle = store
                .load_workspace_lifecycle()
                .map_err(|error| format!("workspace lifecycle restore: {error}"))?;
        }
        self.restore_idle_digests_sent()
    }

    // ------------------------------------------------------- reservation ---

    /// Whether `root` is inside a reserved workspace: a turn for an agent
    /// there waits, and a terminal does not open there.
    pub(in crate::app) fn reclaim_reserved_at(&self, root: &Path) -> bool {
        self.workspace_claims.reclaim_contains(root)
            || self.checkout_removal_blocks_writers(root)
            || self.workspace_claims.creation_contains(root)
    }

    /// Whether this workspace is reserved.
    pub(in crate::app) fn workspace_reserved(&self, workspace_id: &str) -> bool {
        self.workspace_claims.is_creating(workspace_id)
            || self.workspace_reclaim_reserved(workspace_id)
    }

    pub(in crate::app) fn workspace_reclaim_reserved(&self, workspace_id: &str) -> bool {
        self.workspace_claims.has_live_reclaim()
            && (self
                .workspace_claims
                .reclaim_lease(workspace_id)
                .is_some_and(|lease| lease.live())
                || self.workspaces.get(workspace_id).is_some_and(|workspace| {
                    self.workspace_reclaim_overlaps(
                        &self.filesystem_paths(workspace_paths(workspace)),
                    )
                }))
    }

    /// Keep the refs checked by an in-flight reclaim or prune stable while a
    /// source service pass is deciding whether to fetch.
    pub(in crate::app) fn reclaim_blocks_source_sync(
        &self,
        sync: &super::filesystem_claims::GitSourceFootprint,
    ) -> bool {
        if !self.workspace_claims.has_live_reclaim() {
            return false;
        }
        let paths = self.filesystem_paths([sync.path()]);
        self.workspace_claims.reclaim_blocks_source(&paths, sync)
    }

    pub(super) fn workspace_removal_busy(&self, workspace_id: &str) -> bool {
        if self.workspace_filesystem_busy(workspace_id) {
            return true;
        }
        self.workspaces.get(workspace_id).is_some_and(|workspace| {
            git_source_paths(workspace).any(|source| self.git_registration_filesystem_busy(source))
                || self.project_deletion_overlaps_workspace(workspace)
        })
    }

    fn project_deletion_overlaps_workspace(&self, workspace: &Workspace) -> bool {
        if self.project_deletion_fences.is_empty() {
            return false;
        }
        let paths = self.filesystem_paths(workspace_paths(workspace));
        self.project_deletion_fences
            .iter()
            .any(|deletion| paths_overlap(&paths, &deletion.roots))
    }

    pub(in crate::app) fn workspace_reclaim_overlaps(&self, paths: &[PathBuf]) -> bool {
        self.workspace_claims.reclaim_overlaps(paths)
    }

    /// Refuse to start something that writes inside a reserved workspace: a
    /// terminal, a Git verb that changes the tree or its refs, a file write.
    /// `path` is resolved through its links first, like the reserved root,
    /// including a folder the write would make.
    pub(in crate::app) fn refuse_writers_while_reserved(&self, path: &Path) -> Result<(), String> {
        let path = crate::worktree::canonical_planned_path(path);
        if self.suspended_workspace_at(&path).is_some() && !self.reclaim_reserved_at(&path) {
            return Err(
                "Workspace is suspended. Resume it before writing files or starting a terminal."
                    .into(),
            );
        }
        if self.reclaim_reserved_at(&path) {
            return Err(crate::reclaim::RESERVED.to_string());
        }
        Ok(())
    }

    /// Refuse to act on a source's refs while a checkout of it anywhere in
    /// the project can still move them: one being created, removed, reclaimed,
    /// suspended or resumed, or left partway by an interrupted suspension. A
    /// checkout that has finished suspending moves nothing, so it does not
    /// hold up the others.
    pub(in crate::app) fn refuse_while_source_checkouts_change(
        &self,
        project_id: &str,
        source_id: &str,
    ) -> Result<(), String> {
        for workspace in self.workspaces.list(Some(project_id)) {
            for checkout in &workspace.directories {
                if checkout.source_id == source_id {
                    self.refuse_while_checkout_changes(workspace, &checkout.path)?;
                }
            }
        }
        Ok(())
    }

    fn refuse_while_checkout_changes(
        &self,
        workspace: &Workspace,
        checkout: &Path,
    ) -> Result<(), String> {
        if self.reclaim_reserved_at(&crate::worktree::canonical_planned_path(checkout)) {
            return Err(crate::reclaim::RESERVED.to_string());
        }
        let partway = workspace
            .suspension
            .as_ref()
            .is_some_and(|suspension| !suspension.at_rest());
        if partway {
            return Err(format!(
                "Workspace {} uses the same source and is partway through suspending or resuming. Resume it, then try again.",
                workspace.name
            ));
        }
        Ok(())
    }

    /// Reserve a workspace that is still here. Callers have read its holds
    /// under the same guard.
    fn reserve_workspace(&mut self, workspace_id: &str) -> ReclaimLease {
        self.reserve_checkout_lifecycle(workspace_id, false)
    }

    pub(super) fn reserve_checkout_lifecycle(
        &mut self,
        workspace_id: &str,
        suspension: bool,
    ) -> ReclaimLease {
        let workspace = self
            .workspaces
            .get(workspace_id)
            .expect("reclaim validated the workspace");
        let root = Self::canonical_root(&workspace.root);
        let mut paths = self.filesystem_paths(workspace_paths(workspace));
        if !paths.contains(&root) {
            paths.push(root.clone());
        }
        let sources = self.filesystem_paths(git_source_paths(workspace));
        self.writer_revisions.reserve_paths(&paths);
        let lease =
            self.workspace_claims
                .reserve_reclaim(workspace_id, root, paths, sources, suspension);
        self.mark_observation_reservation_changed(workspace_id);
        self.publish_snapshot_projection();
        lease
    }

    #[cfg(test)]
    pub(in crate::app) fn reserve_workspace_for_test(&mut self, workspace_id: &str) {
        self.reserve_workspace(workspace_id);
    }

    #[cfg(test)]
    pub(in crate::app) fn release_workspace_reservation_for_test(&mut self, workspace_id: &str) {
        if let Some(lease) = self.workspace_claims.reclaim_lease(workspace_id) {
            self.release_reservation(workspace_id, &lease);
        }
    }

    pub(super) fn release_reservation(&mut self, workspace_id: &str, lease: &ReclaimLease) {
        if self.workspace_claims.release_reclaim(workspace_id, lease) {
            self.mark_observation_reservation_changed(workspace_id);
            self.publish_snapshot_projection();
        }
    }

    /// What keeps the service from dropping this workspace's build output right
    /// now, every hold read under the mutex and the linked tasks read again.
    /// `None` when it is not the service's to touch at all: gone, not Build's,
    /// reserved by somebody else, or other files are being moved. `reserved`
    /// says the caller holds the reservation.
    fn prune_holds(
        &self,
        workspace_id: &str,
        reserved: bool,
    ) -> Option<(Vec<&'static str>, Vec<LinkedTask>)> {
        let workspace = self.workspaces.get(workspace_id)?;
        let busy = self.refuse_archived_project(&workspace.project_id).is_err()
            || self.workspace_removal_busy(workspace_id)
            || self.workspace_has_moving_source(workspace)
            || self.workspace_contains_pending_shell(workspace_id)
            || self.upload_open_within(&Self::canonical_root(&workspace.root))
            || (!reserved && self.workspace_reserved(workspace_id));
        if busy {
            return None;
        }
        let boundary = self.refuse_removing_what_is_not_builds(workspace).ok()?;
        let tasks = self.tasks_of_reclaim_root(workspace_id, boundary.expected_root());
        let holds = self.live_holds(workspace, &tasks);
        Some((holds, tasks.unwrap_or_default()))
    }

    // ------------------------------------------------------------- sweep ---

    /// The workspaces the service measures, of one project or of all:
    /// Build's own, not yet finished.
    pub(in crate::app) fn measured_workspaces(
        &self,
        project_id: Option<&str>,
    ) -> impl Iterator<Item = &Workspace> {
        self.workspaces
            .list(project_id)
            .into_iter()
            .filter(|workspace| workspace.managed && workspace.status != WorkspaceStatus::Finished)
    }

    /// The managed-storage boundary a walk of this workspace holds to.
    pub(in crate::app) fn workspace_boundary(
        &self,
        workspace: &Workspace,
    ) -> Option<WorkspaceBoundary> {
        WorkspaceBoundary::new(
            self.workspaces.storage_anchor_for(&workspace.root),
            &workspace.root,
            workspace
                .directories
                .iter()
                .map(|directory| directory.path.clone())
                .collect(),
        )
    }

    /// The newest message in the workspace's conversation.
    pub(super) fn conversation_activity_of(&self, workspace: &Workspace) -> Option<i64> {
        self.workspace_conversation_owner(workspace)
            .and_then(|owner| self.session_summary(&owner).last_activity_ms)
    }

    /// What holds a workspace that only the app state knows: it is not ready,
    /// an agent is working or a terminal is open anywhere inside it, it holds
    /// a plain directory, its tasks are still being worked toward or could
    /// not be read, or durable review publication is unsettled or unreadable.
    fn live_holds(
        &self,
        workspace: &Workspace,
        tasks: &Result<Vec<LinkedTask>, String>,
    ) -> Vec<&'static str> {
        let root = Self::canonical_root(&workspace.root);
        let mut holds = workspace_holds(
            workspace,
            tasks,
            self.agent_working_within(&root),
            self.terminal_open_within(&root),
        );
        holds.extend(review_publication_hold(self.store.as_ref(), &workspace.id));
        holds
    }

    /// An agent working anywhere in the workspace: at its root, or in one of
    /// its checkouts.
    pub(super) fn agent_working_within(&self, root: &Path) -> bool {
        self.delivery_queue.has_execution_within(root)
            || self.session_registry.pending_agent_within(root)
            || self.session_registry.agent_working_roots().into_iter().any(
                |(candidate, working)| {
                    working && Self::canonical_root(&candidate).starts_with(root)
                },
            )
    }

    /// One of the user's terminals open anywhere in the workspace. A shell's
    /// tab lasts exactly as long as its process.
    pub(super) fn terminal_open_within(&self, root: &Path) -> bool {
        self.session_registry.pending_shell_within(root)
            || self
                .session_registry
                .tab_keys()
                .into_iter()
                .any(|key| !key.is_agent() && key.root.starts_with(root))
    }

    /// Every task of every project, filed under each workspace it links. One
    /// store read per project. One project's tasks failing to read fails the
    /// whole answer: nobody can say which workspaces those tasks link.
    fn tasks_linking_workspaces(&self) -> LinkedTasks {
        link_workspace_tasks(
            self.projects
                .iter()
                .map(|project| self.every_task_of(&project.id)),
        )
    }

    /// A destructive reclaim or prune checks the links of every workspace
    /// that shares a path with the root, not only the fully contained aliases
    /// deletion can retire: an open task on a workspace rooted elsewhere that
    /// shares the checkout still needs its build output.
    fn tasks_of_reclaim_root(
        &self,
        workspace_id: &str,
        root: &Path,
    ) -> Result<Vec<LinkedTask>, String> {
        let linked = self.tasks_linking_workspaces()?;
        let aliases = self
            .workspaces_sharing(workspace_id, root)
            .map(|alias| alias.id.as_str());
        let mut seen = HashSet::new();
        Ok(std::iter::once(workspace_id)
            .chain(aliases)
            .filter_map(|id| linked.get(id))
            .flatten()
            .filter(|&task| seen.insert(task.task_id.as_str()))
            .cloned()
            .collect())
    }

    fn every_task_of(&self, project_id: &str) -> Result<Vec<Task>, String> {
        // A bridge with no store has no tasks at all.
        let Some(store) = self.store.as_ref() else {
            return Ok(Vec::new());
        };
        let project_path = self.tracker_project_path(project_id)?;
        read_workspace_tasks(store, project_id, &project_path)
    }

    /// Keep what was measured, record on the linked tasks what they should
    /// hear, and send each project agent its daily digest once it is due. A
    /// workspace a stopped sweep never reached keeps its last verdict.
    #[cfg(test)]
    pub(in crate::app) fn settle_workspace_sweep(
        &mut self,
        measured: Vec<(Subject, LifecycleRecord)>,
        now_ms: i64,
        policy: &ReclaimPolicy,
    ) {
        self.settle_measured(measured, now_ms, policy);
        self.publish_idle_digests(now_ms, policy, &AutomaticOutcomes::new());
    }

    /// Keep what was measured and record each prune on its linked tasks.
    fn settle_measured(
        &mut self,
        measured: Vec<(Subject, LifecycleRecord)>,
        now_ms: i64,
        policy: &ReclaimPolicy,
    ) {
        let workspaces = &self.workspaces;
        self.workspace_lifecycle
            .retain(|workspace_id, _| workspaces.get(workspace_id).is_some());
        for (subject, mut record) in measured {
            // Removed while it was being measured: nothing left to say.
            let Some(workspace) = self.workspaces.get(&subject.workspace_id) else {
                continue;
            };
            // Archive may have won after the off-lock measurement was captured.
            if self.refuse_archived_project(&workspace.project_id).is_err() {
                continue;
            }
            // The user can change the lock while measurement runs off the mutex.
            record.holds.retain(|hold| hold != HOLD_LOCKED);
            record.hold(if workspace.locked {
                &[HOLD_LOCKED]
            } else {
                &[]
            });
            record.keep_newer_size(self.workspace_lifecycle.get(&subject.workspace_id));
            if record.pruned_at_ms == Some(now_ms) {
                self.note_on_linked_tasks(
                    &subject,
                    TaskEventKind::WorkspacePruned,
                    &record,
                    policy,
                );
            }
            self.workspace_lifecycle
                .insert(subject.workspace_id, record);
        }
        self.persist_workspace_lifecycle();
        self.publish_workspace_lifecycle();
    }

    /// Clients' workspace list carries the lifecycle. The device registry
    /// holds no lifecycle row, so the notice skips its reconcile, which needs
    /// exclusive Device and these sections may hold only their scopes.
    fn publish_workspace_lifecycle(&self) {
        self.note_board_lists_while_reconciling(crate::changes::BoardLists::WORKSPACES);
    }

    /// Send each project agent its daily digest once it is due, keeping when
    /// each listed workspace was noticed.
    fn publish_idle_digests(
        &mut self,
        now_ms: i64,
        policy: &ReclaimPolicy,
        outcomes: &AutomaticOutcomes,
    ) {
        if self.send_idle_digests(now_ms, policy, outcomes) {
            self.persist_workspace_lifecycle();
            self.publish_workspace_lifecycle();
        }
    }

    /// A timeline entry by Build on every task linking the workspace. Written
    /// without waking the tasks' watchers: the project agent gets one digest
    /// for the whole project instead.
    fn note_on_linked_tasks(
        &mut self,
        subject: &Subject,
        kind: TaskEventKind,
        record: &LifecycleRecord,
        policy: &ReclaimPolicy,
    ) {
        self.note_workspace_events(&Self::workspace_task_events(subject, kind, record, policy));
    }

    fn workspace_task_events(
        subject: &Subject,
        kind: TaskEventKind,
        record: &LifecycleRecord,
        policy: &ReclaimPolicy,
    ) -> Vec<TaskEvent> {
        if subject.tasks.is_empty() {
            return Vec::new();
        }
        let payload = json!({
            "workspace_id": subject.workspace_id,
            // What "quiet" meant when this was written: Settings can move it.
            "idle_after_secs": policy.idle_after.as_secs(),
            "workspace_name": subject.name,
            "last_activity_ms": record.last_activity_ms,
            "reclaimable": record.reclaimable,
            "holds": record.holds,
            "size_bytes": record.size_bytes,
            "pruned_bytes": record.pruned_bytes,
        });
        let now = crate::store::now_rfc3339();
        subject
            .tasks
            .iter()
            .map(|task| TaskEvent::new(&task.task_id, Actor::Build, kind, payload.clone(), &now))
            .collect()
    }

    fn note_workspace_events(&mut self, events: &[TaskEvent]) {
        if events.is_empty() || self.record_quiet_events(events).is_ok() {
            return;
        }
        // A rejected batch must not prevent the other tasks hearing about
        // their workspaces. Retry each append with its original event ID.
        for event in events {
            if let Err(error) = self.record_quiet_events(std::slice::from_ref(event)) {
                eprintln!(
                    "workspace reclaim: note {} on {}: {error}",
                    event.kind.as_str(),
                    event.task_id
                );
            }
        }
    }

    pub(in crate::app) fn persist_workspace_lifecycle(&self) {
        if let Some(store) = self.store.as_ref() {
            if let Err(error) = store.save_workspace_lifecycle(&self.workspace_lifecycle) {
                eprintln!("workspace reclaim: persist: {error}");
            }
        }
    }
}

fn subject_from_workspace(
    workspace: &Workspace,
    tasks: Result<Vec<LinkedTask>, String>,
    holds: Vec<&'static str>,
    boundary: Option<WorkspaceBoundary>,
    conversation_activity_ms: Option<i64>,
    previous: Option<LifecycleRecord>,
) -> Subject {
    Subject {
        workspace_id: workspace.id.clone(),
        project_id: workspace.project_id.clone(),
        name: workspace.name.clone(),
        root: workspace.root.clone(),
        boundary,
        repositories: workspace
            .directories
            .iter()
            .filter(|directory| directory.is_git)
            .map(|directory| (directory.path.clone(), directory.branch.clone()))
            .collect(),
        holds,
        conversation_activity_ms: conversation_activity_ms.max(workspace.resumed_at_ms()),
        previous,
        tasks: tasks.unwrap_or_default(),
    }
}

fn workspace_holds(
    workspace: &Workspace,
    tasks: &Result<Vec<LinkedTask>, String>,
    agent_working: bool,
    terminal_open: bool,
) -> Vec<&'static str> {
    let checks = [
        (workspace.locked, crate::reclaim::HOLD_LOCKED),
        (
            workspace.status != WorkspaceStatus::Ready,
            crate::reclaim::HOLD_NOT_READY,
        ),
        (
            agent_working,
            crate::workspace::FINISH_BLOCKER_AGENT_WORKING,
        ),
        (terminal_open, crate::reclaim::HOLD_TERMINAL_OPEN),
        (
            workspace
                .directories
                .iter()
                .any(|directory| !directory.is_git),
            crate::workspace::FINISH_BLOCKER_PLAIN_DIRECTORY,
        ),
        (
            tasks
                .as_ref()
                .is_ok_and(|tasks| tasks.iter().any(|task| !task.finished())),
            crate::reclaim::HOLD_TASK_OPEN,
        ),
        (tasks.is_err(), crate::reclaim::HOLD_TASKS_UNREAD),
    ];
    checks
        .into_iter()
        .filter_map(|(holds, hold)| holds.then_some(hold))
        .collect()
}

/// Durable publication survives PR completion and bridge restart. This
/// check is shared by initial measurement and the final locked checks;
/// unreadable state preserves the workspace and its build output.
fn review_publication_hold(store: Option<&Store>, workspace_id: &str) -> Option<&'static str> {
    match store.map(|store| store.workspace_review_publication_pending(workspace_id)) {
        None | Some(Ok(false)) => None,
        Some(Ok(true)) => Some(crate::reclaim::HOLD_REVIEW_PUBLICATION_PENDING),
        Some(Err(_)) => Some(crate::reclaim::HOLD_REVIEW_PUBLICATION_UNREAD),
    }
}

fn read_workspace_tasks(
    store: &Store,
    project_id: &str,
    project_key: &str,
) -> Result<Vec<Task>, String> {
    store
        .list_tracker_tasks(project_key, crate::store::TaskFilter::default())
        .map_err(|error| format!("read the tasks of {project_id}: {error}"))
}

fn link_workspace_tasks(projects: impl Iterator<Item = Result<Vec<Task>, String>>) -> LinkedTasks {
    let mut linked: HashMap<String, Vec<LinkedTask>> = HashMap::new();
    for project_tasks in projects {
        for task in project_tasks? {
            for workspace_id in &task.links.workspace_ids {
                linked
                    .entry(workspace_id.clone())
                    .or_default()
                    .push(linked_task(&task));
            }
        }
    }
    Ok(linked)
}

/// One workspace's tasks out of every project's, or the reason none could be
/// read.
fn tasks_of(linked: &LinkedTasks, workspace_id: &str) -> Result<Vec<LinkedTask>, String> {
    match linked {
        Ok(linked) => Ok(linked.get(workspace_id).cloned().unwrap_or_default()),
        Err(error) => Err(error.clone()),
    }
}

fn linked_task(task: &Task) -> LinkedTask {
    LinkedTask {
        task_id: task.id.clone(),
        number: task.number,
        title: task.title.clone(),
        status: task.status.clone(),
        state: match task.state {
            TaskState::Open => "open",
            TaskState::Closed => "closed",
        }
        .to_string(),
    }
}
