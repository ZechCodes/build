//! Accepted-root fragments. Candidate preparation never mutates the old cache.
use super::*;
use crate::app::read_view::{shared_json::WorkingTimePatch, SharedJson};

mod assembly;
use assembly::{FullProjection, ListInputs};
mod cache;
mod item_order;
mod layout;
mod owner_inputs;
mod periodic;
pub(in crate::app) use periodic::PeriodicProjection;
mod refresh;
mod rows;
mod source_sync;
mod summaries;
#[cfg(test)]
pub(in crate::app) mod verify;
mod workspaces;

pub(in crate::app) use cache::GlobalProjection;

impl AppState {
    /// A stat refill changes the global run and its dependents. It does not
    /// admit a new named agent list or conversation history.
    pub(super) fn prepare_run_stat_refill_snapshot(
        &self,
        run_id: &str,
    ) -> Option<(SnapshotDelta, Arc<ReadView>)> {
        if !self.can_publish_snapshot_projection()
            || !self.snapshot_observations.pending_owners.is_empty()
            || self.maintenance_notice.get().is_some()
        {
            return None;
        }
        let previous = self.read_view.load();
        if !previous
            .global
            .as_ref()?
            .runs
            .iter()
            .any(|row| row.id == run_id)
        {
            return None;
        }
        let delta = self.prepare_incremental_owner_snapshot(
            SnapshotDelta::new(self.read_view.next_version()),
            &previous,
            &BTreeSet::from([run_id.to_owned()]),
        )?;
        Some((delta, previous))
    }

    pub(in crate::app) fn prepare_incremental_owner_snapshot(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
        requested: &BTreeSet<String>,
    ) -> Option<SnapshotDelta> {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.global");
        let (mut cache, changes) = previous.global.as_ref()?.refresh(self, requested)?;
        #[cfg(test)]
        verify::reused_owner_rows(self, previous, &cache, &changes.dirty);
        let mut elapsed = WorkingTimePatch::new(self.snapshot_elapsed_now());
        cache.patch_working_times(&changes.elapsed, &mut elapsed);
        let inputs = ListInputs::capture(self, cache.layout.as_deref());
        let mut delta = cache.publish(inputs, delta, previous);
        delta = self.prepare_native_project_snapshots(delta, previous);
        // Refresh requested and incidental clock/alias/root dependencies in
        // one pass. The owner publisher only adds named agent rows and history.
        delta = self.prepare_workspace_snapshot_details_for_owners(delta, previous, &changes.dirty);
        delta =
            Self::patch_workspace_working_times(delta, previous, &changes.elapsed, &mut elapsed);
        let mut facts =
            self.push_facts_incremental_snapshot(&previous.facts, cache.lists(), &changes.dirty);
        facts.patch_working_times(&changes.elapsed, &mut elapsed);
        let delta = self.prepare_observation_inputs(delta, previous);
        let delta = delta.set_facts(Arc::new(facts)).set_global(Arc::new(cache));
        Some(self.prepare_attention_notice_receipts(delta, Some(&changes.dirty)))
    }

    pub(in crate::app) fn prepare_incremental_task_snapshot(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
    ) -> Option<SnapshotDelta> {
        self.prepare_incremental_owner_snapshot(delta, previous, &BTreeSet::new())
    }

    pub(in crate::app) fn prepare_full_global_snapshot(
        &self,
        delta: SnapshotDelta,
        previous: &ReadView,
    ) -> SnapshotDelta {
        let (delta, projection) = self.capture_full_projection(delta, previous);
        projection.assemble(delta, previous)
    }

    fn capture_full_projection(
        &self,
        mut delta: SnapshotDelta,
        previous: &ReadView,
    ) -> (SnapshotDelta, FullProjection) {
        delta.maintenance_notice = self.maintenance_notice.get().map(|(revision, _)| revision);
        let board = self.board_projection_rows_with_summaries(Vec::new);
        let projects = self.snapshot_project_list();
        let (workspaces, reusable) = match self.workspace_list_snapshot(&json!({})) {
            Ok(value) => (value, true),
            Err(error) => {
                eprintln!("workspace snapshot: {error}");
                (
                    previous
                        .get_owned("workspace.list", "")
                        .expect("workspace observations warmed before publication"),
                    false,
                )
            }
        };
        let projection = FullProjection::capture(self, board, projects, workspaces, reusable);
        let delta = self.prepare_native_project_snapshots(delta, previous);
        let delta = self.prepare_observation_inputs(delta, previous);
        (
            self.prepare_attention_notice_receipts(delta, None),
            projection,
        )
    }
}
