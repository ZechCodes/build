use super::layout::Layout;
use super::owner_inputs::OwnerInputs;
use super::rows::{self, Row, TaskRow};
use super::*;

mod workspace_join;
use workspace_join::WorkspaceJoin;

#[derive(Clone, Default)]
pub(in crate::app) struct GlobalProjection {
    pub(super) layout: Option<Arc<Layout>>,
    pub(super) structure: Option<Arc<crate::app::workspaces::ProjectionStructure>>,
    pub(super) board_fields: BTreeMap<String, SharedJson>,
    pub(super) runs: Vec<Row>,
    pub(super) winners: Vec<Row>,
    pub(super) captures: Vec<Row>,
    pub(super) projects: Vec<Row>,
    pub(super) workspaces: Arc<Vec<Row>>,
    pub(super) workspace_join: WorkspaceJoin,
    pub(super) summaries: Arc<Vec<Row>>,
    pub(super) summary_array: SharedJson,
    pub(super) summary_state: Option<Arc<super::summaries::SummaryInputs>>,
    pub(super) tasks: Vec<TaskRow>,
    pub(super) active_owners: BTreeSet<String>,
    pub(super) owner_inputs: Arc<OwnerInputs>,
    pub(super) owner_sessions: Arc<BTreeMap<String, crate::session_summary::SessionSummary>>,
    pub(super) stat_versions: Arc<BTreeMap<String, Option<std::time::Instant>>>,
    pub(super) agent_states: Arc<BTreeMap<String, Vec<crate::agent::AgentLifecycle>>>,
}

impl GlobalProjection {
    pub(super) fn replace_workspace_row(&mut self, position: usize, row: Row) {
        if self.workspaces[position].id == row.id {
            self.mark_workspace_join_changed(&row.id);
        } else {
            self.invalidate_workspace_join();
        }
        Arc::make_mut(&mut self.workspaces)[position] = row;
    }

    pub(super) fn mark_workspace_join_changed(&mut self, workspace_id: &str) {
        self.workspace_join.mark_changed(workspace_id);
    }

    pub(super) fn invalidate_workspace_join(&mut self) {
        self.workspace_join = WorkspaceJoin::default();
    }

    pub(super) fn patch_working_times(
        &mut self,
        owners: &BTreeSet<String>,
        patch: &mut WorkingTimePatch,
    ) {
        if owners.is_empty() {
            return;
        }
        for row in self.runs.iter_mut().chain(&mut self.winners) {
            if owners.contains(&row.id) {
                *row = row.patch(&mut |value| patch.apply(value).unwrap_or_else(|| value.clone()));
            }
        }
    }

    pub(in crate::app) fn project_ids(&self) -> impl Iterator<Item = &str> {
        self.projects.iter().map(|row| row.id.as_str())
    }

    #[cfg(test)]
    pub(in crate::app) fn active_owners_for_test(&self) -> &BTreeSet<String> {
        &self.active_owners
    }

    #[cfg(test)]
    pub(in crate::app) fn named_winner_for_test(&self, owner: &str) -> Option<SharedJson> {
        self.winners
            .iter()
            .find(|row| row.id == owner)
            .map(|row| row.value.clone())
    }

    pub(in crate::app) fn ownership_structure(
        &self,
    ) -> Option<&Arc<crate::app::workspaces::ProjectionStructure>> {
        self.structure.as_ref()
    }

    /// Exactly the owner already captured with the accepted row. A present
    /// row with no owner is a valid selected-none, not an unknown workspace.
    pub(in crate::app) fn mcp_workspace_selection(&self, id: &str) -> Option<(&str, Option<&str>)> {
        self.workspaces
            .iter()
            .find(|row| row.id == id)
            .map(|row| (row.project.as_str(), row.owner.as_deref()))
    }
    pub(in crate::app) fn mcp_project_selection(&self, id: &str) -> Option<Option<&str>> {
        self.projects
            .iter()
            .find(|row| row.id == id)
            .map(|row| row.owner.as_deref())
    }

    pub(in crate::app) fn patch_shared(
        &self,
        patch: &mut impl FnMut(&SharedJson) -> SharedJson,
    ) -> Self {
        let workspace_join = self.workspace_join.patch(patch);
        let workspaces = self.patch_workspace_rows(patch);
        let summaries = self.patch_summary_rows(patch);
        let (summary_array, summary_state) = if Arc::ptr_eq(&summaries, &self.summaries) {
            (self.summary_array.clone(), self.summary_state.clone())
        } else {
            (rows::array(&summaries), None)
        };
        Self {
            layout: self.layout.clone(),
            structure: self.structure.clone(),
            board_fields: self
                .board_fields
                .iter()
                .map(|(key, value)| (key.clone(), patch(value)))
                .collect(),
            runs: self.runs.iter().map(|row| row.patch(patch)).collect(),
            winners: self.winners.iter().map(|row| row.patch(patch)).collect(),
            captures: self.captures.iter().map(|row| row.patch(patch)).collect(),
            projects: self.projects.iter().map(|row| row.patch(patch)).collect(),
            workspaces,
            workspace_join,
            summaries,
            summary_array,
            summary_state,
            tasks: self
                .tasks
                .iter()
                .map(|row| TaskRow {
                    value: patch(&row.value),
                    ..row.clone()
                })
                .collect(),
            active_owners: self.active_owners.clone(),
            owner_inputs: self.owner_inputs.clone(),
            owner_sessions: self.owner_sessions.clone(),
            stat_versions: self.stat_versions.clone(),
            agent_states: self.agent_states.clone(),
        }
    }

    fn patch_workspace_rows(
        &self,
        patch: &mut impl FnMut(&SharedJson) -> SharedJson,
    ) -> Arc<Vec<Row>> {
        let mut workspaces = Arc::clone(&self.workspaces);
        for (position, row) in self.workspaces.iter().enumerate() {
            let next = row.patch(patch);
            if !next.value.ptr_eq(&row.value) {
                Arc::make_mut(&mut workspaces)[position] = next;
            }
        }
        workspaces
    }

    pub(super) fn board(&self) -> SharedJson {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.board_json");
        let mut fields = self.board_fields.clone();
        fields.insert("runs".into(), rows::array(&self.runs));
        fields.insert("workspace_summaries".into(), self.summary_array.clone());
        #[cfg(test)]
        let _item_order_phase =
            crate::timing::phase_samples::phase("publication.incremental.item_order");
        let mut items = self
            .winners
            .iter()
            .chain(&self.captures)
            .map(|row| (row.anchor.as_deref(), row.value.clone()))
            .chain(
                self.tasks
                    .iter()
                    .map(|row| (row.source["anchor"].as_str(), row.value.clone())),
            )
            .collect::<Vec<_>>();
        items.sort_by(|(left, _), (right, _)| crate::branch::compare_anchors(*left, *right));
        #[cfg(test)]
        drop(_item_order_phase);
        fields.insert(
            "items".into(),
            SharedJson::array(items.into_iter().map(|(_, value)| value)),
        );
        SharedJson::object(fields)
    }

    pub(super) fn lists(&mut self) -> SharedJson {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.list_json");
        self.workspace_join = self.workspace_join.refresh(self);
        SharedJson::object([
            ("projects".into(), rows::array(&self.projects)),
            (
                "environments".into(),
                self.board_fields["environments"].clone(),
            ),
            ("workspaces".into(), self.workspace_join.values()),
            (
                "usage_limits".into(),
                self.board_fields["usage_limits"].clone(),
            ),
        ])
    }

    pub(super) fn publish(
        &self,
        inputs: ListInputs,
        mut delta: SnapshotDelta,
        previous: &ReadView,
    ) -> SnapshotDelta {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.publish");
        delta = delta.based_on_projection(previous);
        delta = rows::put(delta, previous, "board.list", "", self.board());
        delta = rows::put(
            delta,
            previous,
            "environment.list",
            "",
            SharedJson::object([(
                "environments".into(),
                self.board_fields["environments"].clone(),
            )]),
        );
        delta = rows::put(
            delta,
            previous,
            "project.list",
            "",
            rows::wrapped("projects", &self.projects),
        );
        delta = rows::put(
            delta,
            previous,
            "workspace.list",
            "",
            rows::wrapped("workspaces", &self.workspaces),
        );
        #[cfg(test)]
        let _project_lists_phase =
            crate::timing::phase_samples::phase("publication.incremental.project_lists");
        let projects = inputs.projects;
        for key in previous
            .keys()
            .filter(|key| key.method == "workspace.list" && !key.owner.is_empty())
        {
            if !projects.contains(key.owner.as_str()) {
                delta = delta.remove(key.method, key.owner.clone());
            }
        }
        for project in projects {
            let rows = self
                .workspaces
                .iter()
                .filter(|row| row.project == project)
                .map(|row| row.value.clone());
            delta = rows::put(
                delta,
                previous,
                "workspace.list",
                &project,
                SharedJson::object([("workspaces".into(), SharedJson::array(rows))]),
            );
        }
        #[cfg(test)]
        drop(_project_lists_phase);
        delta = put_changed(delta, previous, "settings.get", "", inputs.settings);
        put_changed(delta, previous, "models.list", "", inputs.models)
    }
}

pub(super) fn captures(app: &AppState) -> Vec<Row> {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.captures");
    crate::branch::fold_work_items(app.capture_candidates())
        .into_iter()
        .map(|value| Row::new("capture_id", value))
        .collect()
}

pub(super) fn wrapped_rows(value: Value, field: &str, id: &str, structured: bool) -> Vec<Row> {
    let Value::Object(mut fields) = value else {
        return Vec::new();
    };
    rows::take_rows(&mut fields, field, id, structured)
}

pub(super) fn owner_sessions(
    app: &AppState,
) -> BTreeMap<String, crate::session_summary::SessionSummary> {
    app.runs
        .keys()
        .chain(app.plans.keys())
        .map(|owner| (owner.clone(), app.session_summary(owner)))
        .collect()
}

pub(super) fn stat_versions(app: &AppState) -> BTreeMap<String, Option<std::time::Instant>> {
    app.runs
        .keys()
        .map(|id| (id.clone(), app.board.diff().run_stat_changed_at(id)))
        .collect()
}

pub(super) fn agent_states(app: &AppState) -> BTreeMap<String, Vec<crate::agent::AgentLifecycle>> {
    app.plans
        .iter()
        .map(|(id, active)| (id, &active.agents))
        .chain(app.runs.iter().map(|(id, active)| (id, &active.agents)))
        .map(|(id, agents)| (id.clone(), agents.iter().map(|agent| agent.state).collect()))
        .collect()
}

pub(super) fn split_items(items: Option<Value>) -> (HashMap<String, Row>, Vec<Row>) {
    let mut winners = HashMap::new();
    let mut captures = Vec::new();
    let values = match items {
        Some(Value::Array(values)) => values,
        _ => Vec::new(),
    };
    for value in values {
        if value["kind"] == "capture" {
            captures.push(Row::new("capture_id", value));
        } else if value["kind"] == "branch" {
            let row = Row::new("run_id", value);
            winners.insert(row.id.clone(), row);
        }
    }
    (winners, captures)
}

impl GlobalProjection {
    pub(in crate::app) fn memory_counts(&self) -> [(&'static str, usize); 2] {
        [
            ("projection_run_rows", self.runs.len() + self.winners.len()),
            ("projection_workspace_rows", self.workspaces.len()),
        ]
    }
}
