//! Owned inputs for the list cache, wire responses and matching push facts.
//! Assembly never consults mutable application state.
use super::cache::{agent_states, split_items, stat_versions, wrapped_rows};
use super::layout::Layout;
use super::*;

pub(super) struct ListInputs {
    pub(super) projects: BTreeSet<String>,
    pub(super) settings: Value,
    pub(super) models: Value,
}

impl ListInputs {
    pub(super) fn capture(app: &AppState) -> Self {
        Self {
            projects: app
                .projects
                .iter()
                .map(|project| project.id.clone())
                .collect(),
            settings: app.settings_get_observed(app.snapshot_account_availability()),
            models: app.models_list_snapshot(),
        }
    }
}

pub(in crate::app::snapshot_projection) struct FullProjection {
    cache: GlobalProjection,
    inputs: ListInputs,
    tasks: Vec<Arc<Value>>,
    run_order: Vec<String>,
    board: Value,
    projects: Value,
    workspaces: Value,
    facts: crate::app::facts::PushFacts,
}

impl FullProjection {
    pub(super) fn capture(
        app: &AppState,
        board: Value,
        projects: Value,
        workspaces: Value,
        reusable: bool,
    ) -> Self {
        let layout = reusable.then(|| Arc::new(Layout::capture(app)));
        let cache = GlobalProjection::empty(app, layout);
        Self {
            cache,
            inputs: ListInputs::capture(app),
            tasks: app.snapshot_watched_task_shared_rows(),
            run_order: app.runs.keys().cloned().collect(),
            board,
            projects,
            workspaces,
            facts: app.push_facts_shared_snapshot(SharedJson::default()),
        }
    }

    pub(in crate::app::snapshot_projection) fn assemble(
        self,
        delta: SnapshotDelta,
        previous: &ReadView,
    ) -> SnapshotDelta {
        let Value::Object(mut board) = self.board else {
            unreachable!("board snapshot object")
        };
        let mut cache = self.cache;
        cache.runs = rows::take_rows(&mut board, "runs", "run_id", false);
        let (mut winners, captures) = split_items(board.remove("items"));
        cache.summaries = rows::take_rows(&mut board, "workspace_summaries", "workspace_id", true);
        cache.winners = self
            .run_order
            .iter()
            .filter_map(|id| winners.remove(id))
            .collect();
        cache.captures = captures;
        cache.tasks = rows::tasks(self.tasks, &[]);
        cache.projects = wrapped_rows(self.projects, "projects", "project_id", false);
        cache.workspaces = wrapped_rows(self.workspaces, "workspaces", "workspace_id", true);
        cache.board_fields = board
            .into_iter()
            .map(|(key, value)| (key, SharedJson::value(value)))
            .collect();
        let delta = cache.publish(self.inputs, delta, previous);
        let facts = self.facts.with_lists(cache.lists());
        delta.set_facts(Arc::new(facts)).set_global(Arc::new(cache))
    }
}

impl GlobalProjection {
    pub(super) fn empty(app: &AppState, layout: Option<Arc<Layout>>) -> Self {
        let active_owners = layout
            .as_ref()
            .map(|layout| layout.expand_owners(app, &BTreeSet::new()))
            .unwrap_or_default();
        Self {
            structure: layout
                .is_some()
                .then(|| app.snapshot_projection_structure())
                .flatten(),
            layout,
            active_owners,
            stat_versions: Arc::new(stat_versions(app)),
            agent_states: Arc::new(agent_states(app)),
            ..Default::default()
        }
    }
}
