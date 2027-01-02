//! Producer-owned observations and immutable wire projections. Expensive probes
//! are captured by lifecycle work; publication consumes only owned observations.

mod configuration;
mod file_publication;
mod source_claims;
mod source_publication;
mod startup_retry;
use source_publication::publish_source_observation;
mod repository_refresh;
use super::read_view::{ReadView, SnapshotDelta};
use super::runtime::deferred::{BoardNoticePhase, BoardNoticeTiming};
use super::workspaces::ProjectionOwnership;
use super::{AppState, BoardWarmupTimings, ProjectListRow};
pub(in crate::app) use repository_refresh::affected_repository_roots;
pub(in crate::app) use repository_refresh::{RepositoryRefresh, SourceSyncRepositoryChanges};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub(in crate::app) use workspace_reviews::{WorkspaceReviewObservation, WorkspaceReviewReader};

type StartupProjectionRecorder<'a> = &'a mut dyn FnMut(&str, Option<BoardWarmupTimings>);

#[derive(Default)]
pub(in crate::app) struct SnapshotObservations {
    #[cfg(feature = "testing")]
    maintenance_interval: Option<std::time::Duration>,
    ready: bool,
    startup_retry: Arc<Mutex<()>>,
    physical_versions: observations::PhysicalVersions,
    plan_docs: BTreeMap<String, plan_docs::PlanDocObservation>,
    pub(in crate::app) observation_owners: crate::observation_changes::ChangeKeys,
    pub(in crate::app) observation_reservations: crate::observation_changes::ChangeKeys,
    pub(in crate::app) pending_owners: crate::observation_changes::ChangeKeys,
    pub(in crate::app) maintenance_install_revision: u64,
    deferred_attention_notices: crate::observation_changes::ChangeKeys,
    ownership: ownership::RenderScopes,
    paths: imbl::OrdMap<PathBuf, PathBuf>,
    existing_paths: BTreeSet<PathBuf>,
    branches: BTreeMap<String, String>,
    project_tasks: Mutex<BTreeMap<String, task_observations::ProjectTaskRows>>,
    projects: Mutex<BTreeMap<String, ProjectObservation>>,
    environments: Mutex<BTreeMap<String, ProjectObservation>>,
    device_isolation: device_isolation::DeviceIsolation,
    workspace_reviews: BTreeMap<String, WorkspaceReviewObservation>,
    pending_review_publications: BTreeMap<(String, String), std::sync::Weak<()>>,
    pub(in crate::app) review_publication_retry: crate::reviews::sync::PublicationRetries,
}

#[derive(Clone, Default)]
pub(in crate::app) struct ProjectObservation {
    version: u64,
    value: Value,
    source_versions: BTreeMap<(String, String, bool), u64>,
}

pub(in crate::app) struct ProjectSnapshotRefresh {
    version: u64,
    pub(in crate::app) rows: Vec<ProjectListRow>,
    pub(in crate::app) environments: Vec<environments::EnvironmentSnapshotRow>,
    claims: Vec<crate::app::projects::ProjectSource>,
}

#[derive(Clone)]
pub(in crate::app) struct RenderedProjectSnapshotRefresh {
    version: u64,
    rows: Vec<(ProjectListRow, Value)>,
    environments: Vec<(environments::EnvironmentSnapshotRow, Value)>,
    claims: Vec<(crate::app::projects::ProjectSource, Result<Value, String>)>,
}

impl ProjectSnapshotRefresh {
    /// Stamp the read, after any repository-lock wait, rather than the input
    /// capture. Settlement can still prefer facts observed after this point.
    pub(in crate::app) fn observe(
        mut self,
        clock: &super::read_view::ReadViewSlot,
    ) -> RenderedProjectSnapshotRefresh {
        self.version = clock.next_version();
        self.render()
    }

    pub(in crate::app) fn render(self) -> RenderedProjectSnapshotRefresh {
        RenderedProjectSnapshotRefresh {
            version: self.version,
            claims: self
                .claims
                .into_iter()
                .map(|source| {
                    let value = if source.is_git {
                        crate::worktree::git_origin_url_observed(&source.path)
                            .map(|remote| source.wire_observed(json!(remote)))
                            .map_err(|error| {
                                format!(
                                    "cannot observe source origin at {}: {error}",
                                    source.path.display()
                                )
                            })
                    } else {
                        Ok(source.wire_observed(Value::Null))
                    };
                    (source, value)
                })
                .collect(),
            environments: self
                .environments
                .into_iter()
                .map(|row| {
                    let value = row.render();
                    (row, value)
                })
                .collect(),
            rows: self
                .rows
                .into_iter()
                .map(|row| {
                    let value = row.render();
                    (row, value)
                })
                .collect(),
        }
    }
}

impl AppState {
    pub(in crate::app) fn snapshot_projection_initialized(&self) -> bool {
        self.snapshot_observations.ready
    }

    /// Warm before the shared app starts accepting clients. A first immutable
    /// board is built from the restored owners, never a placeholder empty board.
    #[cfg(test)]
    pub(in crate::app) fn initialize_snapshot_projection(&mut self) {
        self.initialize_snapshot_projection_with_phases(None);
    }

    pub(super) fn initialize_snapshot_projection_with_phases(
        &mut self,
        mut startup: Option<StartupProjectionRecorder<'_>>,
    ) {
        if self.snapshot_observations.ready {
            return;
        }
        let batch_warmup = startup.is_some();
        let mut record_phase = |name: &str, warmup| {
            if let Some(recorder) = startup.as_mut() {
                recorder(name, warmup);
            }
        };
        let lifecycle = self.initialize_device_lifecycle();
        record_phase("snapshot.device_lifecycle", None);
        if let Err(error) = lifecycle {
            eprintln!("device sync startup: {error}");
            return;
        }
        self.cli_readings.warm();
        record_phase("snapshot.cli_readings", None);
        self.revive_parked_projects();
        self.warm_environment_snapshot_observations();
        self.observe_device_isolation();
        record_phase("snapshot.project_and_environment_warmup", None);
        let warmup = self.warm_snapshot_board_observations(batch_warmup);
        record_phase("snapshot.board_warmup_before_workspace_refresh", warmup);
        self.refresh_workspace_snapshot_observations();
        record_phase("snapshot.workspace_observations", None);
        let warmup = self.warm_snapshot_board_observations(batch_warmup);
        record_phase("snapshot.board_warmup_after_workspace_refresh", warmup);
        self.board_list();
        let rows = self.capture_project_snapshot_observations();
        let observed = rows
            .iter()
            .map(|row| (row.project_id.clone(), row.render()))
            .collect();
        self.install_project_snapshot_observations(observed);
        record_phase("snapshot.board_and_project_observations", None);
        let reviews = self.refresh_snapshot_observations().load();
        self.install_workspace_review_refresh(reviews);
        record_phase("snapshot.review_observations", None);
        self.finish_snapshot_startup(record_phase);
    }

    fn finish_snapshot_startup(
        &mut self,
        mut record_phase: impl FnMut(&str, Option<BoardWarmupTimings>),
    ) {
        self.refresh_snapshot_task_observations().expect(
            "initial watched-task observations must be authoritative before snapshot admission",
        );
        record_phase("snapshot.task_observations", None);
        self.initialize_native_snapshots();
        self.initialize_stream_snapshots();
        record_phase("snapshot.native_and_stream_snapshots", None);
        let histories = self
            .prepare_snapshot_histories(SnapshotDelta::new(self.read_view.next_version()), None);
        self.read_view.publish_delta(histories);
        record_phase("snapshot.histories", None);
        self.snapshot_observations.ready = true;
        self.publish_all_snapshot_projection();
        record_phase("snapshot.publish", None);
    }

    fn snapshot_owner_ids(&self) -> Vec<String> {
        self.plans.keys().chain(self.runs.keys()).cloned().collect()
    }

    pub(in crate::app) fn publish_snapshot_projection(&self) {
        if let Some((delta, _base)) = self.prepare_snapshot_projection() {
            self.publish_prepared_snapshot_projection(delta);
        }
    }

    pub(in crate::app) fn publish_snapshot_projection_observed(
        &self,
        timing: &mut BoardNoticeTiming,
        refill: Option<&str>,
    ) -> bool {
        let incremental = refill.and_then(|run_id| {
            timing.measure(BoardNoticePhase::SnapshotPrepare, || {
                self.prepare_run_stat_refill_snapshot(run_id)
            })
        });
        if let Some((delta, base)) = incremental {
            if self.commit_snapshot_projection_timed(timing, delta, base) {
                return true;
            }
        }
        let prepared = timing.measure(BoardNoticePhase::SnapshotPrepare, || {
            self.prepare_snapshot_projection()
        });
        let Some((delta, base)) = prepared else {
            return false;
        };
        timing.full_snapshot_runs += 1;
        self.commit_snapshot_projection_timed(timing, delta, base)
    }

    fn commit_snapshot_projection_timed(
        &self,
        timing: &mut BoardNoticeTiming,
        delta: SnapshotDelta,
        base: Arc<ReadView>,
    ) -> bool {
        timing.snapshot_runs += 1;
        timing.measure(BoardNoticePhase::SnapshotCommit, || {
            let accepted = self.publish_projection_observed(&delta, |_| {});
            drop(delta);
            // Keep the capture's root through the commit.
            drop(base);
            accepted
        })
    }

    fn prepare_snapshot_projection(&self) -> Option<(SnapshotDelta, Arc<ReadView>)> {
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let receipts = self.snapshot_observations.pending_owners.snapshot();
        let ownership = self.begin_snapshot_ownership();
        let base = self.read_view.load();
        let delta =
            self.prepare_global_snapshot(SnapshotDelta::new(self.read_view.next_version()), &base);
        let delta = self.prepare_workspace_snapshot_details(delta, &base, None);
        let owners = receipts.iter().map(|(key, _)| key.clone()).collect();
        let delta = self.prepare_snapshot_owner_rows(delta, &base, &owners, false);
        drop(ownership);
        Some((delta.with_owner_receipts(receipts), base))
    }

    #[cfg(test)]
    pub(in crate::app) fn full_snapshot_reference_for_test(&self) -> ReadView {
        let (delta, base) = self.prepare_snapshot_projection().expect("full reference");
        base.applied_for_test(&delta)
    }

    /// A committed task observation changes the watched-task rows. Keep the
    /// usual publication barrier and fall back when other owners are pending.
    pub(in crate::app) fn publish_task_snapshot_projection(&self) -> bool {
        if !self.can_publish_snapshot_projection() {
            return false;
        }
        let receipts = self.snapshot_observations.pending_owners.snapshot();
        let _ownership = self.begin_snapshot_ownership();
        let previous = self.read_view.load();
        let delta = if !receipts.is_empty() {
            None
        } else {
            self.prepare_incremental_task_snapshot(
                SnapshotDelta::new(self.read_view.next_version()),
                &previous,
            )
        }
        .unwrap_or_else(|| self.prepare_fallback_snapshot_projection(&previous));
        self.publish_projection_observed(&delta.with_owner_receipts(receipts), |_| {})
    }

    pub(in crate::app) fn publish_all_snapshot_projection(&self) {
        if let Some(delta) = self.prepare_all_snapshot_projection() {
            self.publish_prepared_snapshot_projection(delta);
        }
    }

    pub(in crate::app) fn prepare_all_snapshot_projection(&self) -> Option<SnapshotDelta> {
        if !self.snapshot_observations.ready {
            return None;
        }
        let pending = &self.snapshot_observations.pending_owners;
        let (pending_histories, receipts) = pending.mark_and_snapshot(self.snapshot_owner_ids());
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let _ownership = self.begin_snapshot_ownership();
        let previous = self.read_view.load();
        let delta = self
            .prepare_global_snapshot(SnapshotDelta::new(self.read_view.next_version()), &previous);
        let delta = self.prepare_workspace_snapshot_details(delta, &previous, None);
        let owners = receipts.iter().map(|(key, _)| key.clone()).collect();
        let mut delta = self.prepare_snapshot_agent_rows(delta, &previous, &owners);
        for owner in pending_histories {
            delta = self.prepare_snapshot_histories(delta, Some(&owner));
        }
        Some(delta.with_owner_receipts(receipts))
    }

    pub(in crate::app) fn flush_pending_snapshot_projection(&self) {
        if self.snapshot_observations.pending_owners.is_empty() {
            return;
        }
        self.publish_snapshot_projection();
    }

    /// Include this owner's agent rows in the next atomic metadata publication.
    pub(in crate::app) fn mark_snapshot_owner_pending(&self, owner: &str) {
        if self.snapshot_observations.ready {
            self.snapshot_observations.pending_owners.mark(owner);
        }
    }

    /// Keep every named alias pending before a deferred human attention stamp
    /// can unwind or be folded into a later ordinary owner publication.
    pub(in crate::app) fn mark_post_attention_snapshot_owner_pending(&self, owner: &str) {
        if !self.snapshot_projection_initialized() {
            return;
        }
        self.mark_observation_owner_changed(owner);
        self.snapshot_observations
            .pending_owners
            .mark_many(self.snapshot_affected_owner_ids(owner));
    }

    /// Flush all RPC post-stamp dependencies in one ordinary owner delta.
    /// The normal publisher still enforces borrowed-owner and stale barriers.
    pub(in crate::app) fn publish_post_attention_snapshot_projection(
        &self,
        owners: &BTreeSet<String>,
    ) {
        let Some(first) = owners.iter().next() else {
            return;
        };
        for owner in owners {
            self.mark_post_attention_snapshot_owner_pending(owner);
        }
        self.publish_owner_snapshot_projection(first);
    }

    pub(in crate::app) fn publish_owner_snapshot_projection(&self, owner: &str) {
        if let Some(delta) = self.prepare_owner_snapshot_projection(owner) {
            self.publish_prepared_snapshot_projection(delta);
        }
    }

    /// Detached saves leave their previous roster visible throughout SQL.
    /// Project only once the new roster is installed, against the latest
    /// committed peers and the current observation receipts.
    pub(in crate::app) fn prepare_committed_agent_projection(
        &self,
        owner: &str,
    ) -> Option<SnapshotDelta> {
        let _publication = self
            .frame_clock
            .publication_phase(crate::timing::PublicationPhase::Prepare);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("finisher.snapshot");
        self.prepare_owner_snapshot_projection(owner)
    }

    pub(in crate::app) fn prepare_owner_snapshot_projection(
        &self,
        owner: &str,
    ) -> Option<SnapshotDelta> {
        let _publication = self
            .frame_clock
            .publication_phase(crate::timing::PublicationPhase::OwnerPrepare);
        if !self.snapshot_observations.ready {
            return None;
        }
        self.mark_observation_owner_changed(owner);
        let pending = &self.snapshot_observations.pending_owners;
        pending.mark_many(self.snapshot_affected_owner_ids(owner));
        let receipts = pending.snapshot();
        if !self.can_publish_snapshot_projection() {
            return None;
        }
        let _ownership = self.begin_snapshot_ownership();
        let previous = self.read_view.load();
        let owners = receipts.iter().map(|(key, _)| key.clone()).collect();
        Some(
            match self.prepare_incremental_owner_snapshot(
                SnapshotDelta::new(self.read_view.next_version()),
                &previous,
                &owners,
            ) {
                Some(delta) => self.prepare_snapshot_owner_rows(delta, &previous, &owners, false),
                None => self.prepare_fallback_snapshot_projection(&previous),
            }
            .with_owner_receipts(receipts),
        )
    }

    fn prepare_fallback_snapshot_projection(&self, previous: &ReadView) -> SnapshotDelta {
        // A changed layout can affect a different owner from the trigger,
        // including one whose session or workspace has just disappeared.
        let owners = self
            .snapshot_owner_ids()
            .into_iter()
            .chain(
                previous
                    .keys()
                    .filter(|key| key.method == "agent.list")
                    .map(|key| key.owner.clone()),
            )
            .collect();
        let delta = self
            .prepare_global_snapshot(SnapshotDelta::new(self.read_view.next_version()), previous);
        let delta = self.prepare_workspace_snapshot_details(delta, previous, None);
        let delta = self.prepare_snapshot_agent_rows(delta, previous, &owners);
        self.prepare_snapshot_histories(delta, None)
    }

    pub(in crate::app) fn publish_prepared_snapshot_projection(&self, delta: SnapshotDelta) {
        self.publish_projection_observed(&delta, |_| {});
    }

    pub(super) fn publish_projection_observed(
        &self,
        delta: &SnapshotDelta,
        finished: impl FnMut(super::read_view::DeltaStep),
    ) -> bool {
        #[cfg(test)]
        super::transactions::save_probe::at_snapshot_install();
        let publication_clock = std::sync::Arc::clone(&self.frame_clock);
        let _publication =
            publication_clock.publication_phase(crate::timing::PublicationPhase::Install);
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.install");
        let accepted = self.read_view.publish_delta_observed(delta, finished);
        if accepted {
            if let Some(receipts) = &delta.observation_receipts {
                receipts.acknowledge(self);
            }
            self.snapshot_observations
                .pending_owners
                .acknowledge(&delta.owner_receipts);
            self.publish_scope_observations();
            self.publish_attention_notice_receipts(&delta.attention_notice_receipts);
            self.publish_maintenance_notice(delta.maintenance_notice);
        }
        accepted
    }

    pub(in crate::app) fn can_publish_snapshot_projection(&self) -> bool {
        self.snapshot_observations.ready
            && !self.installing_maintenance
            && !self.committed_entities.has_borrowed(self)
    }

    fn prepare_snapshot_owner_rows(
        &self,
        mut delta: SnapshotDelta,
        previous: &ReadView,
        owners: &BTreeSet<String>,
        workspace_details: bool,
    ) -> SnapshotDelta {
        delta = self.prepare_snapshot_agent_rows(delta, previous, owners);
        for owner in owners {
            if workspace_details {
                delta = self.prepare_workspace_snapshot_details(delta, previous, Some(owner));
            }
            delta = self.prepare_snapshot_histories(delta, Some(owner));
        }
        delta
    }

    fn prepare_snapshot_agent_rows(
        &self,
        mut delta: SnapshotDelta,
        previous: &ReadView,
        owners: &BTreeSet<String>,
    ) -> SnapshotDelta {
        for owner in owners {
            delta = match self.agent_list(&json!({
                "entity_id": owner, "include_project_workers": true, "include_surfaces": true
            })) {
                Ok(value) => put_changed(delta, previous, "agent.list", owner, value),
                Err(_) => delta.remove("agent.list", owner),
            };
        }
        self.prepare_native_owner_snapshots(delta, previous, owners)
    }

    pub(in crate::app) fn prepare_global_snapshot(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
    ) -> SnapshotDelta {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.global");
        self.prepare_full_global_snapshot(delta, previous)
    }
}

#[cfg(test)]
fn snapshot_push_workspace_rows(workspaces: &Value, summaries: &Value) -> Value {
    let mut by_workspace = HashMap::new();
    for summary in summaries.as_array().into_iter().flatten() {
        #[cfg(test)]
        summary_counts::join_visit();
        // The old search selected the first equal id, including missing/null
        // and legacy non-string ids. Keep Value equality for every input.
        by_workspace
            .entry(&summary["workspace_id"])
            .or_insert(summary);
    }
    let rows = workspaces
        .as_array()
        .into_iter()
        .flatten()
        .map(|workspace| {
            let mut workspace = workspace.clone();
            if let Some(summary) = by_workspace.get(&workspace["workspace_id"]) {
                for key in ["work_summary", "can_finish", "finish_blockers"] {
                    workspace[key] = summary[key].clone();
                }
            }
            workspace
        })
        .collect::<Vec<_>>();
    Value::Array(rows)
}

fn put_changed(
    delta: SnapshotDelta,
    previous: &ReadView,
    method: &'static str,
    owner: &str,
    value: Value,
) -> SnapshotDelta {
    if previous
        .get_shared(method, owner)
        .is_some_and(|previous| previous.equals_value(&value))
    {
        delta
    } else {
        delta.put(method, owner, value)
    }
}

mod attention_notices;
mod device_isolation;
mod environments;
mod history;
pub(in crate::app) mod incremental;
mod maintenance;
#[cfg(test)]
pub(in crate::app) use maintenance::PeriodicMaintenance;
mod native_reads;
mod observations;
mod ownership;
mod plan_docs;
mod projects;
mod task_observations;
mod workspace_reviews;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(in crate::app) mod work_counts;

#[cfg(test)]
pub(in crate::app) mod summary_counts;

fn source_observation_inputs_match(
    first: &[crate::app::projects::ProjectSource],
    second: &[crate::app::projects::ProjectSource],
) -> bool {
    first.len() == second.len()
        && first
            .iter()
            .zip(second)
            .all(|(a, b)| a.id == b.id && a.path == b.path && a.is_git == b.is_git)
}
