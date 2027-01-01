use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use serde_json::Value;

use super::displaced::{Displaced, RefreshOutcome, StoredRefresh};
use crate::store::now_rfc3339;
use crate::worktree::ExternalWorktree;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(in crate::app) enum DiffCacheKey {
    RunStat(String),
    ExternalScan(String),
    WorkspaceSummary(String, Vec<std::path::PathBuf>),
}

pub(in crate::app) enum DiffCacheEntry {
    RunStat {
        run_id: String,
        stat: Value,
    },
    ExternalScan {
        project_id: String,
        worktrees: Vec<ExternalWorktree>,
    },
    ExternalScanUnreadable {
        project_id: String,
    },
    WorkspaceSummary {
        workspace_id: String,
        repositories: Vec<std::path::PathBuf>,
        summary: Value,
    },
}

pub(in crate::app) struct ExternalScanCache {
    pub scanned_at: Instant,
    pub changed_at: Instant,
    pub worktrees: Vec<ExternalWorktree>,
}

#[derive(Default)]
struct ProjectCache {
    external_scan: Option<ExternalScanCache>,
    external_scan_failed_at: Option<Instant>,
    external_scan_started_at: Option<Instant>,
}

pub(in crate::app) struct CachedValue<'a> {
    pub computed_at: Instant,
    pub value: &'a Value,
}

pub(in crate::app) struct ExternalScanRead<'a> {
    pub worktrees: &'a [ExternalWorktree],
    pub settled_at: Option<Instant>,
    pub started_at: Option<Instant>,
    pub has_readable_scan: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(in crate::app) enum CacheEffect {
    BoardChanged,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(in crate::app) enum ScanResult {
    Unchanged,
    AgeOnly,
    Material,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(in crate::app) enum RunStatFill {
    FirstFill,
    Refill,
}

impl RunStatFill {
    pub(in crate::app) fn label(self) -> &'static str {
        match self {
            Self::FirstFill => "first_fill",
            Self::Refill => "refill",
        }
    }
}

/// One set for the bridge lifetime, independent of project registration and
/// the threshold used to log a settlement. The app guard serializes updates.
#[derive(Clone, Copy, Default)]
pub(in crate::app) struct ScanTotals {
    pub unchanged: u64,
    pub age_only: u64,
    pub material: u64,
}

impl ScanResult {
    fn board_effects(self) -> Vec<CacheEffect> {
        if self == Self::Material {
            vec![CacheEffect::BoardChanged]
        } else {
            Vec::new()
        }
    }

    // Both callers discard the old row. Normalize only its sampled age so
    // derived equality still checks every other field, including future ones.
    fn replaced_row(old: &mut ExternalWorktree, new: &ExternalWorktree) -> Self {
        let same_age = old.head_age_seconds == new.head_age_seconds;
        old.head_age_seconds = new.head_age_seconds;
        if old != new {
            Self::Material
        } else if same_age {
            Self::Unchanged
        } else {
            Self::AgeOnly
        }
    }

    fn replaced_scan(old: &mut [ExternalWorktree], new: &[ExternalWorktree]) -> Self {
        if old.len() != new.len() {
            return Self::Material;
        }
        let mut result = Self::Unchanged;
        for (old, new) in old.iter_mut().zip(new) {
            match Self::replaced_row(old, new) {
                Self::Material => return Self::Material,
                Self::AgeOnly => result = Self::AgeOnly,
                Self::Unchanged => {}
            }
        }
        result
    }
}

pub(in crate::app) enum CachePublication {
    Settled {
        effects: Vec<CacheEffect>,
        scan_result: Option<ScanResult>,
    },
    RunStatInserted {
        run_id: String,
        fill: RunStatFill,
    },
    RunStatChanged(PendingRunStat),
}

impl CachePublication {
    pub(super) fn settled(effects: Vec<CacheEffect>) -> Self {
        Self::Settled {
            effects,
            scan_result: None,
        }
    }
}

#[cfg(test)]
impl CachePublication {
    pub(in crate::app) fn is_empty(&self) -> bool {
        matches!(self, Self::Settled { effects, .. } if effects.is_empty())
    }
}

#[cfg(test)]
impl PartialEq<Vec<CacheEffect>> for CachePublication {
    fn eq(&self, effects: &Vec<CacheEffect>) -> bool {
        match self {
            Self::Settled {
                effects: actual, ..
            } => actual == effects,
            Self::RunStatInserted { .. } => effects.as_slice() == [CacheEffect::BoardChanged],
            Self::RunStatChanged(_) => false,
        }
    }
}

#[cfg(test)]
impl std::fmt::Debug for CachePublication {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Settled {
                effects,
                scan_result,
            } => formatter
                .debug_struct("Settled")
                .field("effects", effects)
                .field("scan_result", scan_result)
                .finish(),
            Self::RunStatInserted { fill, .. } => formatter
                .debug_tuple("RunStatInserted")
                .field(fill)
                .finish(),
            Self::RunStatChanged(_) => formatter.write_str("RunStatChanged(..)"),
        }
    }
}

/// A changed run stat whose pre-insertion EntitySettled notification is still
/// owed by the adapter. Fields stay opaque so only DiffCache can commit it.
pub(in crate::app) struct PendingRunStat {
    run_id: String,
    stat: Value,
    now: Instant,
    files_changed_at: String,
}

impl PendingRunStat {
    pub(in crate::app) fn run_id(&self) -> &str {
        &self.run_id
    }
}

/// Opaque custody of one in-flight cache key. The runtime moves this token out
/// of the job before blocking work and passes it to existing apply/abandon paths.
pub(in crate::app) struct RefreshClaim {
    key: DiffCacheKey,
}

impl RefreshClaim {
    pub(in crate::app) fn is_external_scan(&self) -> bool {
        matches!(self.key, DiffCacheKey::ExternalScan(_))
    }
}

// A successful recheck extends the TTL even when no wire input changed.
// Keep these clocks distinct so a warm tick can reuse idle owner rows.
struct RunStat {
    computed_at: Instant,
    changed_at: Instant,
    value: Value,
}

#[derive(Default)]
pub(in crate::app) struct DiffCache {
    external_inputs: Arc<()>,
    observation_projects: crate::observation_changes::ChangeKeys,
    scan_totals: ScanTotals,
    run_stat_cache: HashMap<String, RunStat>,
    invalidated_run_stats: HashSet<String>,
    run_files_changed_at: HashMap<String, String>,
    project_cache: HashMap<String, ProjectCache>,
    workspace_summary_membership: HashMap<String, Vec<std::path::PathBuf>>,
    workspace_summary_started_at: HashMap<String, Instant>,
    workspace_summary_cache: HashMap<String, (Instant, Vec<std::path::PathBuf>, Value)>,
    workspace_summary_revisions: imbl::OrdMap<String, u64>,
    workspace_summary_sequence: u64,
    diff_refreshes_in_flight: HashSet<DiffCacheKey>,
    diff_refreshes_superseded: HashSet<DiffCacheKey>,
}

impl DiffCache {
    /// Exact inputs to board checkout rows, including age and scan settlement.
    pub(in crate::app) fn external_inputs(&self) -> &Arc<()> {
        &self.external_inputs
    }

    pub(in crate::app) fn scan_totals(&self) -> ScanTotals {
        self.scan_totals
    }

    pub(in crate::app) fn observation_changes(&self) -> &crate::observation_changes::ChangeKeys {
        &self.observation_projects
    }
    pub(in crate::app) fn register_project(&mut self, project_id: String) {
        self.observation_projects.mark(&project_id);
        self.project_cache.entry(project_id).or_default();
    }

    /// Removes only project-owned cache values. In-flight/superseded claims stay
    /// held until their existing computation settles.
    pub(in crate::app) fn remove_project(&mut self, project_id: &str) {
        self.observation_projects.mark(project_id);
        if self.project_cache.remove(project_id).is_some() {
            self.external_inputs = Arc::new(());
        }
    }

    pub(in crate::app) fn run_stat(&self, run_id: &str) -> Option<CachedValue<'_>> {
        self.run_stat_cache.get(run_id).map(|stat| CachedValue {
            computed_at: stat.computed_at,
            value: &stat.value,
        })
    }

    pub(in crate::app) fn run_stat_changed_at(&self, run_id: &str) -> Option<Instant> {
        self.run_stat_cache.get(run_id).map(|stat| stat.changed_at)
    }

    #[cfg(test)]
    pub(in crate::app) fn run_files_changed_at(&self, run_id: &str) -> Option<&str> {
        self.run_files_changed_at.get(run_id).map(String::as_str)
    }

    pub(in crate::app) fn workspace_summary(
        &self,
        workspace_id: &str,
        repositories: &[std::path::PathBuf],
    ) -> Option<CachedValue<'_>> {
        self.workspace_summary_cache
            .get(workspace_id)
            .filter(|(_, cached_repositories, _)| cached_repositories == repositories)
            .map(|(computed_at, _, value)| CachedValue {
                computed_at: *computed_at,
                value,
            })
    }

    pub(in crate::app) fn workspace_summary_started_at(
        &self,
        workspace_id: &str,
    ) -> Option<Instant> {
        self.workspace_summary_started_at.get(workspace_id).copied()
    }

    /// Accepted publications keep this persistent root. A later publication
    /// can find changed summaries without reading the values or walking the
    /// unchanged workspace rows. Refreshing an equal value preserves its stamp.
    pub(in crate::app) fn workspace_summary_revisions(&self) -> &imbl::OrdMap<String, u64> {
        &self.workspace_summary_revisions
    }

    pub(in crate::app) fn sync_workspace_summaries(
        &mut self,
        memberships: &[(String, Vec<std::path::PathBuf>)],
    ) {
        let current = memberships.iter().cloned().collect::<HashMap<_, _>>();
        self.workspace_summary_started_at.retain(|workspace_id, _| {
            current.get(workspace_id).is_some_and(|repositories| {
                self.workspace_summary_membership.get(workspace_id) == Some(repositories)
            })
        });
        let revisions = &mut self.workspace_summary_revisions;
        self.workspace_summary_cache
            .retain(|workspace_id, (_, repositories, _)| {
                let keep = current.get(workspace_id) == Some(repositories);
                if !keep {
                    revisions.remove(workspace_id);
                }
                keep
            });
        let obsolete = self
            .diff_refreshes_in_flight
            .iter()
            .filter(|key| match key {
                DiffCacheKey::WorkspaceSummary(workspace_id, repositories) => {
                    current.get(workspace_id) != Some(repositories)
                }
                _ => false,
            })
            .cloned()
            .collect::<Vec<_>>();
        for key in obsolete {
            self.supersede(&key);
        }
        self.workspace_summary_membership = current;
    }

    pub(in crate::app) fn external_scan(&self, project_id: &str) -> ExternalScanRead<'_> {
        let project = self.project_cache.get(project_id);
        let worktrees = project
            .and_then(|cache| cache.external_scan.as_ref())
            .map(|scan| scan.worktrees.as_slice())
            .unwrap_or_default();
        ExternalScanRead {
            worktrees,
            started_at: project.and_then(|cache| cache.external_scan_started_at),
            has_readable_scan: project
                .and_then(|cache| cache.external_scan.as_ref())
                .is_some(),
            settled_at: project.and_then(|cache| {
                cache
                    .external_scan
                    .as_ref()
                    .map(|scan| scan.scanned_at)
                    .max(cache.external_scan_failed_at)
            }),
        }
    }

    pub(in crate::app) fn external_scan_cache(
        &self,
        project_id: &str,
    ) -> Option<&ExternalScanCache> {
        self.project_cache
            .get(project_id)
            .and_then(|cache| cache.external_scan.as_ref())
    }

    pub(in crate::app) fn claim_refresh(&mut self, key: DiffCacheKey) -> Option<RefreshClaim> {
        if !self.diff_refreshes_in_flight.insert(key.clone()) {
            return None;
        }
        match &key {
            DiffCacheKey::ExternalScan(project) => {
                if let Some(cache) = self.project_cache.get_mut(project) {
                    cache.external_scan_started_at = Some(Instant::now());
                }
            }
            DiffCacheKey::WorkspaceSummary(workspace_id, repositories)
                if self.workspace_summary_membership.get(workspace_id) == Some(repositories) =>
            {
                self.workspace_summary_started_at
                    .insert(workspace_id.clone(), Instant::now());
            }
            _ => {}
        }
        Some(RefreshClaim { key })
    }

    pub(in crate::app) fn supersede(&mut self, key: &DiffCacheKey) {
        if self.diff_refreshes_in_flight.contains(key) {
            self.diff_refreshes_superseded.insert(key.clone());
        }
    }

    #[cfg(test)]
    pub(in crate::app) fn publish_refresh(
        &mut self,
        claim: RefreshClaim,
        entry: Option<DiffCacheEntry>,
        now: Instant,
    ) -> CachePublication {
        match self.settle_claim(claim) {
            Ok(()) => self.store_refreshed(entry, now).publication,
            Err(_) => CachePublication::settled(Vec::new()),
        }
    }

    /// Give a finished refresh's key back. Only a claim that was still in
    /// flight and not superseded may store what it computed.
    pub(in crate::app) fn settle_claim(
        &mut self,
        claim: RefreshClaim,
    ) -> Result<(), RefreshOutcome> {
        let key = claim.key;
        let claimed = self.diff_refreshes_in_flight.remove(&key);
        let superseded = self.diff_refreshes_superseded.remove(&key);
        if !claimed {
            Err(RefreshOutcome::MissingClaim)
        } else if superseded {
            Err(RefreshOutcome::Superseded)
        } else {
            Ok(())
        }
    }

    /// Store what a settled claim computed. The value it replaces, or an
    /// entry it does not keep, comes back for the caller to free later.
    pub(in crate::app) fn store_refreshed(
        &mut self,
        entry: Option<DiffCacheEntry>,
        now: Instant,
    ) -> StoredRefresh {
        match entry {
            Some(entry) => self.store_entry(entry, now),
            None => StoredRefresh::discarded(RefreshOutcome::NoEntry, None),
        }
    }

    /// Install before the adapter publishes snapshots and emits EntitySettled.
    /// The replaced stat comes back for the caller to free later.
    pub(in crate::app) fn commit_run_stat(&mut self, pending: PendingRunStat) -> Displaced {
        self.run_files_changed_at
            .insert(pending.run_id.clone(), pending.files_changed_at);
        let previous = self.run_stat_cache.insert(
            pending.run_id,
            RunStat {
                computed_at: pending.now,
                changed_at: pending.now,
                value: pending.stat,
            },
        );
        Displaced::stat(previous.map(|previous| previous.value))
    }

    pub(in crate::app) fn prepare_run_stat(
        &mut self,
        run_id: String,
        stat: Value,
        now: Instant,
    ) -> CachePublication {
        self.stage_run_stat(run_id, stat, now).publication
    }

    fn stage_run_stat(&mut self, run_id: String, stat: Value, now: Instant) -> StoredRefresh {
        let Some(previous) = self.run_stat_cache.get_mut(&run_id) else {
            let fill = if self.invalidated_run_stats.remove(&run_id) {
                RunStatFill::Refill
            } else {
                RunStatFill::FirstFill
            };
            self.run_stat_cache.insert(
                run_id.clone(),
                RunStat {
                    computed_at: now,
                    changed_at: now,
                    value: stat,
                },
            );
            return StoredRefresh::new(
                CachePublication::RunStatInserted { run_id, fill },
                Some(RefreshOutcome::Inserted),
                Displaced::default(),
            );
        };
        if previous.value == stat {
            previous.computed_at = now;
            return StoredRefresh::new(
                CachePublication::settled(Vec::new()),
                Some(RefreshOutcome::Unchanged),
                Displaced::stat(Some(stat)),
            );
        }
        let pending = PendingRunStat {
            run_id,
            stat,
            now,
            files_changed_at: now_rfc3339(),
        };
        StoredRefresh::new(
            CachePublication::RunStatChanged(pending),
            Some(RefreshOutcome::Replaced),
            Displaced::default(),
        )
    }

    pub(in crate::app) fn release_refresh(&mut self, claim: RefreshClaim) {
        self.diff_refreshes_in_flight.remove(&claim.key);
        self.diff_refreshes_superseded.remove(&claim.key);
    }

    #[cfg(test)]
    pub(in crate::app) fn refresh_is_running(&self, key: &DiffCacheKey) -> bool {
        self.diff_refreshes_in_flight.contains(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn refresh_is_superseded(&self, key: &DiffCacheKey) -> bool {
        self.diff_refreshes_superseded.contains(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn has_run_stat(&self, run_id: &str) -> bool {
        self.run_stat_cache.contains_key(run_id)
    }

    #[cfg(test)]
    pub(in crate::app) fn clear_run_stats(&mut self) {
        self.run_stat_cache.clear();
        self.invalidated_run_stats.clear();
    }

    #[cfg(test)]
    pub(in crate::app) fn clear_external_scan(&mut self, project_id: &str) {
        self.observation_projects.mark(project_id);
        self.project_cache
            .get_mut(project_id)
            .expect("registered project cache")
            .external_scan = None;
        self.external_inputs = Arc::new(());
    }

    #[cfg(test)]
    pub(in crate::app) fn age_workspace_summary(
        &mut self,
        workspace_id: &str,
        age: std::time::Duration,
    ) {
        if let Some((computed_at, _, _)) = self.workspace_summary_cache.get_mut(workspace_id) {
            *computed_at -= age;
        }
    }

    pub(in crate::app) fn store_entry_for_adapter(
        &mut self,
        entry: DiffCacheEntry,
        now: Instant,
    ) -> CachePublication {
        self.store_entry(entry, now).publication
    }

    fn store_entry(&mut self, entry: DiffCacheEntry, now: Instant) -> StoredRefresh {
        match entry {
            DiffCacheEntry::RunStat { run_id, stat } => self.stage_run_stat(run_id, stat, now),
            DiffCacheEntry::ExternalScan {
                project_id,
                worktrees,
            } => self.store_external_scan(&project_id, worktrees, now),
            DiffCacheEntry::ExternalScanUnreadable { project_id } => StoredRefresh::new(
                self.store_scan_failure(&project_id, now),
                None,
                Displaced::default(),
            ),
            DiffCacheEntry::WorkspaceSummary {
                workspace_id,
                repositories,
                summary,
            } => self.store_workspace_summary(workspace_id, repositories, summary, now),
        }
    }

    fn store_workspace_summary(
        &mut self,
        workspace_id: String,
        repositories: Vec<std::path::PathBuf>,
        summary: Value,
        now: Instant,
    ) -> StoredRefresh {
        if self.workspace_summary_membership.get(&workspace_id) != Some(&repositories) {
            let entry = DiffCacheEntry::WorkspaceSummary {
                workspace_id,
                repositories,
                summary,
            };
            return StoredRefresh::discarded(RefreshOutcome::MembershipMismatch, Some(entry));
        }
        let outcome = match self.workspace_summary_cache.get(&workspace_id) {
            None => RefreshOutcome::Inserted,
            Some((_, previous_repositories, previous))
                if previous_repositories == &repositories && previous == &summary =>
            {
                RefreshOutcome::Unchanged
            }
            Some(_) => RefreshOutcome::Replaced,
        };
        if outcome != RefreshOutcome::Unchanged {
            self.workspace_summary_sequence += 1;
            self.workspace_summary_revisions
                .insert(workspace_id.clone(), self.workspace_summary_sequence);
        }
        let previous = self
            .workspace_summary_cache
            .insert(workspace_id, (now, repositories, summary));
        let effects = if outcome == RefreshOutcome::Unchanged {
            Vec::new()
        } else {
            vec![CacheEffect::BoardChanged]
        };
        StoredRefresh::new(
            CachePublication::settled(effects),
            Some(outcome),
            Displaced::summary(previous.map(|(_, repositories, value)| (repositories, value))),
        )
    }

    fn finish_scan(&mut self, result: ScanResult) -> CachePublication {
        match result {
            ScanResult::Unchanged => self.scan_totals.unchanged += 1,
            ScanResult::AgeOnly => self.scan_totals.age_only += 1,
            ScanResult::Material => self.scan_totals.material += 1,
        }
        CachePublication::Settled {
            effects: result.board_effects(),
            scan_result: Some(result),
        }
    }

    fn store_external_scan(
        &mut self,
        project_id: &str,
        worktrees: Vec<ExternalWorktree>,
        now: Instant,
    ) -> StoredRefresh {
        self.observation_projects.mark(project_id);
        let Some(project) = self.project_cache.get_mut(project_id) else {
            return StoredRefresh::new(
                CachePublication::settled(Vec::new()),
                None,
                Displaced::worktrees(Some(worktrees)),
            );
        };
        // A failed scan retains the last readable rows. Recovery clears the
        // retry time, but only a change to those rows needs a board notice.
        project.external_scan_failed_at = None;
        let (result, changed_at) = match &mut project.external_scan {
            Some(previous) => {
                let result = ScanResult::replaced_scan(&mut previous.worktrees, &worktrees);
                let changed_at = if result == ScanResult::Material {
                    now
                } else {
                    previous.changed_at
                };
                (result, changed_at)
            }
            None => (ScanResult::Material, now),
        };
        let previous = project.external_scan.replace(ExternalScanCache {
            scanned_at: now,
            changed_at,
            worktrees,
        });
        if result != ScanResult::Unchanged {
            self.external_inputs = Arc::new(());
        }
        StoredRefresh::new(
            self.finish_scan(result),
            None,
            Displaced::worktrees(previous.map(|previous| previous.worktrees)),
        )
    }

    fn store_scan_failure(&mut self, project_id: &str, now: Instant) -> CachePublication {
        self.observation_projects.mark(project_id);
        let Some(project) = self.project_cache.get_mut(project_id) else {
            return CachePublication::settled(Vec::new());
        };
        let result = if project.external_scan_failed_at.replace(now).is_none() {
            ScanResult::Material
        } else {
            ScanResult::Unchanged
        };
        if result == ScanResult::Material {
            self.external_inputs = Arc::new(());
        }
        self.finish_scan(result)
    }

    pub(in crate::app) fn invalidate_run_stat(&mut self, run_id: &str) {
        if let Some((key, _)) = self.run_stat_cache.remove_entry(run_id) {
            self.invalidated_run_stats.insert(key);
        }
        self.supersede(&DiffCacheKey::RunStat(run_id.to_string()));
    }

    pub(in crate::app) fn forget_run_stat(&mut self, run_id: &str) {
        self.invalidate_run_stat(run_id);
        self.invalidated_run_stats.remove(run_id);
        self.run_files_changed_at.remove(run_id);
    }

    /// Exact-path upsert: remove only the first equal path, push, then apply the
    /// existing checkout sorter. No deduplication or canonicalization.
    pub(in crate::app) fn note_worktree_appeared(
        &mut self,
        project_id: &str,
        worktree: ExternalWorktree,
    ) -> Vec<CacheEffect> {
        self.observation_projects.mark(project_id);
        let Some(scan) = self
            .project_cache
            .get_mut(project_id)
            .and_then(|project| project.external_scan.as_mut())
        else {
            return Vec::new();
        };
        let result = scan
            .worktrees
            .iter()
            .position(|known| known.path == worktree.path)
            .map_or(ScanResult::Material, |index| {
                let mut old = scan.worktrees.remove(index);
                ScanResult::replaced_row(&mut old, &worktree)
            });
        scan.worktrees.push(worktree);
        crate::worktree::sort_checkouts(&mut scan.worktrees);
        // Moving an equal row can still change the first duplicate at a tie.
        self.external_inputs = Arc::new(());
        // Even a quiet age refresh can overtake a scan that saw a since-undone edit.
        if result != ScanResult::Unchanged {
            self.supersede(&DiffCacheKey::ExternalScan(project_id.to_string()));
        }
        result.board_effects()
    }

    /// The adapter supplies the already-canonical path. No filesystem work is
    /// performed by this component.
    pub(in crate::app) fn note_worktree_gone(
        &mut self,
        project_id: &str,
        canonical_path: &Path,
    ) -> Vec<CacheEffect> {
        self.observation_projects.mark(project_id);
        let Some(scan) = self
            .project_cache
            .get_mut(project_id)
            .and_then(|project| project.external_scan.as_mut())
        else {
            return Vec::new();
        };
        let before = scan.worktrees.len();
        scan.worktrees.retain(|known| known.path != canonical_path);
        if before == scan.worktrees.len() {
            return Vec::new();
        }
        self.external_inputs = Arc::new(());
        self.supersede(&DiffCacheKey::ExternalScan(project_id.to_string()));
        vec![CacheEffect::BoardChanged]
    }
}

impl DiffCache {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 6] {
        [
            ("diff_run_stats", self.run_stat_cache.len()),
            ("diff_run_stale_keys", self.invalidated_run_stats.len()),
            ("diff_run_timestamps", self.run_files_changed_at.len()),
            ("diff_projects", self.project_cache.len()),
            (
                "diff_workspace_summaries",
                self.workspace_summary_cache.len(),
            ),
            (
                "diff_refreshes_in_flight",
                self.diff_refreshes_in_flight.len(),
            ),
        ]
    }
}
