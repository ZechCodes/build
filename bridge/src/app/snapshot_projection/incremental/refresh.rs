use super::cache::{agent_states, captures, owner_sessions, stat_versions, GlobalProjection};
use super::layout::Layout;
use super::owner_inputs::ActiveOwnerInputs;
use super::rows::Row;
use super::summaries::SummaryUpdate;
use super::*;
use crate::app::DigestScope;
use crate::thread::ThreadDetail;

pub(super) struct OwnerChanges {
    pub(super) dirty: BTreeSet<String>,
    pub(super) elapsed: BTreeSet<String>,
}

impl GlobalProjection {
    pub(super) fn refresh(
        &self,
        app: &AppState,
        requested: &BTreeSet<String>,
    ) -> Option<(Self, OwnerChanges)> {
        #[cfg(test)]
        let _layout_phase =
            crate::timing::phase_samples::phase("publication.incremental.layout_check");
        let projects = app.project_list_rows();
        let accepted = self.layout.as_deref()?;
        let current = Arc::new(Layout::capture_with_projects(
            app,
            Some(&projects),
            Some(accepted),
        ));
        if accepted != current.as_ref() {
            return None;
        }
        #[cfg(test)]
        drop(_layout_phase);
        let (mut next, changes) = self.refresh_inputs(app, requested, current);
        refresh_runs(app, &changes.dirty, &mut next.runs);
        refresh_winners(app, &changes.dirty, &mut next);
        refresh_workspaces(app, &mut next)?;
        refresh_projects(app, &changes.dirty, &mut next.projects, projects);
        next.install_task_sources(app.snapshot_watched_task_sources());
        next.install_captures(captures(app));
        #[cfg(test)]
        let _summaries_phase =
            crate::timing::phase_samples::phase("publication.incremental.summary_rows");
        SummaryUpdate::capture(app, Some(self)).install(&mut next);
        #[cfg(test)]
        drop(_summaries_phase);
        #[cfg(test)]
        let _external_phase =
            crate::timing::phase_samples::phase("publication.incremental.external_rows");
        let (checkouts, _) = app
            .capture_external_worktree_rows(next.external_rows.as_ref(), false)
            .render();
        next.board_fields
            .insert("external_worktrees".into(), checkouts.rows().clone());
        next.board_fields.insert(
            "scanning".into(),
            SharedJson::value(Value::Bool(checkouts.scanning())),
        );
        if let Some(context) = app.snapshot_ownership_context() {
            context
                .rendering
                .remember_external_rows(Arc::clone(&checkouts));
        }
        next.external_rows = Some(checkouts);
        #[cfg(test)]
        drop(_external_phase);
        #[cfg(test)]
        let _dynamic_phase =
            crate::timing::phase_samples::phase("publication.incremental.pending_usage");
        next.board_fields.insert(
            "pending".into(),
            SharedJson::value(Value::Array(app.pending_rows_json())),
        );
        next.board_fields.insert(
            "usage_limits".into(),
            SharedJson::value(app.usage_limits_json()),
        );
        next.board_fields.insert(
            "environments".into(),
            SharedJson::value(app.snapshot_environment_list()["environments"].clone()),
        );
        #[cfg(test)]
        drop(_dynamic_phase);
        Some((next, changes))
    }

    pub(super) fn refresh_inputs(
        &self,
        app: &AppState,
        requested: &BTreeSet<String>,
        current: Arc<Layout>,
    ) -> (Self, OwnerChanges) {
        #[cfg(test)]
        let _owners_phase =
            crate::timing::phase_samples::phase("publication.incremental.owner_inputs");
        let mut requested = requested.clone();
        let agent_states = agent_states(app);
        requested.extend(
            agent_states
                .iter()
                .filter(|(id, states)| self.agent_states.get(*id) != Some(*states))
                .map(|(id, _)| id.clone()),
        );
        let stat_versions = stat_versions(app);
        requested.extend(
            stat_versions
                .iter()
                .filter(|(id, token)| self.stat_versions.get(*id) != Some(*token))
                .map(|(id, _)| id.clone()),
        );
        let sessions = owner_sessions(app);
        requested.extend(
            sessions
                .iter()
                .filter(|(id, summary)| self.owner_sessions.get(*id) != Some(*summary))
                .map(|(id, _)| id.clone()),
        );
        let (changes, active_owners, owner_inputs) =
            current.with_active_owners(app, |indexes, active| {
                let inputs = ActiveOwnerInputs::capture_all(app, &active);
                // A departing active owner gets one cleanup, even without a receipt.
                requested.extend(self.active_owners.difference(&active).cloned());
                requested.extend(
                    active
                        .iter()
                        .filter(|owner| {
                            let observed = inputs.get(*owner);
                            observed.is_none() || observed != self.owner_inputs.get(*owner)
                        })
                        .cloned(),
                );
                let dirty = indexes.expand(&requested);
                let elapsed = active
                    .difference(&dirty)
                    .filter(|owner| {
                        inputs
                            .get(*owner)
                            .is_some_and(ActiveOwnerInputs::has_working_clock)
                    })
                    .cloned()
                    .collect();
                (OwnerChanges { dirty, elapsed }, active, inputs)
            });
        #[cfg(test)]
        super::super::work_counts::owner_closure::outputs(&changes.dirty, &active_owners);
        #[cfg(test)]
        drop(_owners_phase);
        #[cfg(test)]
        let _clone_phase =
            crate::timing::phase_samples::phase("publication.incremental.cache_clone");
        let mut next = self.clone();
        next.layout = Some(current);
        next.structure = app.snapshot_projection_structure();
        next.active_owners = active_owners;
        next.owner_inputs = Arc::new(owner_inputs);
        next.owner_sessions = Arc::new(sessions);
        next.stat_versions = Arc::new(stat_versions);
        next.agent_states = Arc::new(agent_states);
        #[cfg(test)]
        drop(_clone_phase);
        (next, changes)
    }
}

pub(super) fn run_stat(app: &AppState, owner: &str) -> Value {
    app.board
        .diff()
        .run_stat(owner)
        .map(|stat| stat.value.clone())
        .unwrap_or(Value::Null)
}

fn refresh_runs(app: &AppState, owners: &BTreeSet<String>, rows: &mut [Row]) {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.run_rows");
    for row in rows.iter_mut().filter(|row| owners.contains(&row.id)) {
        let mut value = app.run_view(
            &row.id,
            &app.runs[&row.id],
            ThreadDetail::Digest,
            DigestScope::List,
        );
        value["stat"] = run_stat(app, &row.id);
        *row = Row::new("run_id", value);
    }
}

fn refresh_winners(app: &AppState, owners: &BTreeSet<String>, cache: &mut GlobalProjection) {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.winner_rows");
    for position in 0..cache.winners.len() {
        let row = &cache.winners[position];
        if !owners.contains(&row.id) {
            continue;
        }
        #[cfg(test)]
        let _source = crate::app::snapshot_projection::work_counts::named_branch::source(
            &row.id,
            crate::app::snapshot_projection::work_counts::named_branch::Source::Winner,
        );
        let named = app.snapshot_named_branch_row(&row.id, &run_stat(app, &row.id));
        cache.replace_winner(position, Row::from_shared("run_id", named));
    }
}

fn refresh_workspaces(app: &AppState, cache: &mut GlobalProjection) -> Option<()> {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.workspace_rows");
    let changed = cache
        .workspaces
        .iter()
        .enumerate()
        .filter(|(_, row)| super::workspaces::session_summary_changed(app, row))
        .map(|(position, row)| {
            let workspace = app.workspaces.get(&row.id)?;
            let row = app.workspace_list_snapshot_row(workspace).ok()?;
            Some((position, Row::object("workspace_id", row)))
        })
        .collect::<Option<Vec<_>>>()?;
    for (position, row) in changed {
        cache.replace_workspace_row(position, row);
    }
    Some(())
}

fn refresh_projects(
    app: &AppState,
    owners: &BTreeSet<String>,
    rows: &mut [Row],
    captured: Vec<crate::app::ProjectListRow>,
) {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.project_rows");
    #[cfg(test)]
    let _project_filter_phase =
        crate::timing::phase_samples::phase("publication.incremental.project_capture_filter");
    let projects = owners
        .iter()
        .filter_map(|owner| app.projects.project_id_of(owner))
        .chain(owners.iter().map(String::as_str))
        .collect::<BTreeSet<_>>();
    let observed = app.snapshot_observations.projects.lock().unwrap();
    let previous = rows
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let mut captured = captured
        .into_iter()
        .filter(|row| {
            projects.contains(row.project_id.as_str())
                || previous
                    .get(row.project_id.as_str())
                    .is_some_and(|cached| project_row_changed(row, cached))
        })
        .map(|row| (row.project_id.clone(), row))
        .collect::<HashMap<_, _>>();
    #[cfg(test)]
    drop(_project_filter_phase);
    for row in rows {
        let Some(captured) = captured.remove(&row.id) else {
            continue;
        };
        let observation = observed
            .get(&row.id)
            .expect("live project observation warmed");
        let value = captured.render_observed(
            observation.value["isolation_available"].clone(),
            Some(&observation.value),
        );
        *row = Row::new("project_id", value);
    }
}

/// Counts change without changing the registry's layout or requesting an owner.
/// Project rows are rendered leaves, so inspecting them does not materialize a list.
fn project_row_changed(captured: &crate::app::ProjectListRow, cached: &Row) -> bool {
    let previous = cached.value.leaf().expect("project row is a rendered leaf");
    previous["open_tasks"].as_u64() != Some(captured.open_tasks)
        || previous["total_tasks"].as_u64() != Some(captured.total_tasks)
        || previous["workspaces"].as_u64() != u64::try_from(captured.workspaces).ok()
        || previous["conversations"].as_array() != Some(&captured.conversations)
        || previous["session_started_ms"].as_i64() != captured.session.session_started_ms
        || previous["last_activity_ms"].as_i64() != captured.session.last_activity_ms
}
