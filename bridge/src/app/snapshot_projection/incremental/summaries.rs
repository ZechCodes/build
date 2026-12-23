//! Snapshot summaries retain their inputs with the accepted board rows.
use super::rows::{self, Row};
use super::*;
use crate::app::board::views::WorkspaceSummaryFields;
use imbl::ordmap::DiffItem;
use std::collections::HashSet;

#[derive(Default)]
struct SummaryIndex {
    positions: HashMap<String, usize>,
    by_root: HashMap<PathBuf, Vec<usize>>,
}

pub(super) struct SummaryInputs {
    index: Arc<SummaryIndex>,
    revisions: imbl::OrdMap<String, u64>,
    working_roots: HashSet<PathBuf>,
}

pub(super) enum SummaryUpdate {
    Keep,
    Full(Arc<SummaryInputs>, Vec<WorkspaceSummaryFields>),
    Partial(Arc<SummaryInputs>, Vec<(usize, WorkspaceSummaryFields)>),
}

impl SummaryUpdate {
    /// Pass the accepted cache only after validating the workspace layout
    /// and its canonical path observations.
    pub(super) fn capture(app: &AppState, previous: Option<&GlobalProjection>) -> Self {
        let revisions = app.board.diff().workspace_summary_revisions();
        let working_roots = if app.workspaces.iter().len() == 0 {
            HashSet::new()
        } else {
            app.snapshot_working_roots()
        };
        if let Some(update) =
            previous.and_then(|cache| Self::capture_partial(app, cache, revisions, &working_roots))
        {
            return update;
        }
        let mut index = SummaryIndex::default();
        let inputs = app
            .workspaces
            .list(None)
            .into_iter()
            .enumerate()
            .map(|(position, workspace)| {
                let root = app.snapshot_root(&workspace.root);
                let working = working_roots.contains(&root);
                index.positions.insert(workspace.id.clone(), position);
                index.by_root.entry(root).or_default().push(position);
                app.workspace_summary_fields(workspace, working)
            })
            .collect();
        let state = Arc::new(SummaryInputs {
            index: Arc::new(index),
            revisions: revisions.clone(),
            working_roots,
        });
        Self::Full(state, inputs)
    }

    fn capture_partial(
        app: &AppState,
        cache: &GlobalProjection,
        revisions: &imbl::OrdMap<String, u64>,
        working_roots: &HashSet<PathBuf>,
    ) -> Option<Self> {
        let previous = cache.summary_state.as_ref()?;
        let index = &previous.index;
        if index.positions.len() != cache.summaries.len() {
            return None;
        }
        if previous.revisions.ptr_eq(revisions) && &previous.working_roots == working_roots {
            return Some(Self::Keep);
        }
        let positions = previous
            .revisions
            .diff(revisions)
            .filter_map(|change| {
                let id = match change {
                    DiffItem::Add(id, _) | DiffItem::Remove(id, _) => id,
                    DiffItem::Update { new: (id, _), .. } => id,
                };
                index.positions.get(id).copied()
            })
            .chain(
                previous
                    .working_roots
                    .symmetric_difference(working_roots)
                    .filter_map(|root| index.by_root.get(root))
                    .flatten()
                    .copied(),
            )
            .collect::<BTreeSet<_>>();
        let inputs = positions
            .into_iter()
            .map(|position| {
                let row = cache.summaries.get(position)?;
                let workspace = app.workspaces.get(&row.id)?;
                let working = working_roots.contains(&app.snapshot_root(&workspace.root));
                Some((position, app.workspace_summary_fields(workspace, working)))
            })
            .collect::<Option<Vec<_>>>()?;
        let state = Arc::new(SummaryInputs {
            index: Arc::clone(index),
            revisions: revisions.clone(),
            working_roots: working_roots.clone(),
        });
        Some(Self::Partial(state, inputs))
    }

    pub(super) fn install(self, cache: &mut GlobalProjection) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.board_workspace_summaries");
        match self {
            Self::Keep => {}
            Self::Full(state, inputs) => {
                cache.summaries = Arc::new(inputs.into_iter().map(render_row).collect());
                cache.summary_array = rows::array(&cache.summaries);
                cache.summary_state = Some(state);
                cache.invalidate_workspace_join();
            }
            Self::Partial(state, inputs) => {
                let mut changed = false;
                for (position, fields) in inputs {
                    let row = render_row(fields);
                    if cache.summaries[position].value != row.value {
                        cache.mark_workspace_join_changed(&row.id);
                        Arc::make_mut(&mut cache.summaries)[position] = row;
                        changed = true;
                    }
                }
                if changed {
                    cache.summary_array = rows::array(&cache.summaries);
                }
                cache.summary_state = Some(state);
            }
        }
    }
}

fn render_row(fields: WorkspaceSummaryFields) -> Row {
    Row::object("workspace_id", fields.render())
}

impl GlobalProjection {
    pub(super) fn summary_row(&self, id: &str) -> Option<&Row> {
        if let Some(state) = &self.summary_state {
            let position = *state.index.positions.get(id)?;
            return self.summaries.get(position);
        }
        self.summaries.iter().find(|row| row.id == id)
    }

    pub(super) fn patch_summary_rows(
        &self,
        patch: &mut impl FnMut(&SharedJson) -> SharedJson,
    ) -> Arc<Vec<Row>> {
        let mut result = Arc::clone(&self.summaries);
        for (position, previous) in self.summaries.iter().enumerate() {
            let row = previous.patch(patch);
            if !row.value.ptr_eq(&previous.value) {
                Arc::make_mut(&mut result)[position] = row;
            }
        }
        result
    }
}
