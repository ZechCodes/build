//! The push workspace list shares joined rows with its accepted projection.
use super::{rows, GlobalProjection, SharedJson};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

#[derive(Clone, Default)]
pub(in crate::app::snapshot_projection::incremental) struct WorkspaceJoin {
    joined: Option<JoinedRows>,
    changed: BTreeSet<String>,
}

#[derive(Clone)]
struct JoinedRows {
    values: SharedJson,
    positions: Arc<HashMap<String, usize>>,
}

impl WorkspaceJoin {
    pub(super) fn mark_changed(&mut self, workspace_id: &str) {
        self.changed.insert(workspace_id.to_owned());
    }

    pub(super) fn patch(&self, patch: &mut impl FnMut(&SharedJson) -> SharedJson) -> Self {
        // Accepted attention and thread receipts patch PushFacts and this
        // source together. Their memo retains the same joined array here.
        let mut next = self.clone();
        if let Some(joined) = &mut next.joined {
            joined.values = patch(&joined.values);
        }
        next
    }

    pub(super) fn refresh(&self, cache: &GlobalProjection) -> Self {
        let joined = self
            .joined
            .as_ref()
            .and_then(|previous| previous.refresh(cache, &self.changed))
            .unwrap_or_else(|| JoinedRows::build(cache));
        Self {
            joined: Some(joined),
            changed: BTreeSet::new(),
        }
    }

    pub(super) fn values(&self) -> SharedJson {
        self.joined
            .as_ref()
            .expect("workspace push rows prepared")
            .values
            .clone()
    }
}

impl JoinedRows {
    fn build(cache: &GlobalProjection) -> Self {
        let positions = cache
            .workspaces
            .iter()
            .enumerate()
            .map(|(index, row)| (row.id.clone(), index))
            .collect();
        Self {
            values: rows::push_workspaces(&cache.workspaces, &cache.summaries),
            positions: Arc::new(positions),
        }
    }

    fn refresh(&self, cache: &GlobalProjection, changed: &BTreeSet<String>) -> Option<Self> {
        let previous = self.values.elements()?;
        if self.positions.len() != cache.workspaces.len()
            || previous.len() != cache.workspaces.len()
        {
            return None;
        }
        // Layout equality preserves workspace membership and order. A summary
        // can belong to a workspace omitted from the push list.
        let mut updated = None;
        for id in changed {
            let Some(&position) = self.positions.get(id) else {
                continue;
            };
            let workspace = cache.workspaces.get(position)?;
            if workspace.id != *id {
                return None;
            }
            let joined = rows::join_push_workspace(workspace, cache.summary_row(id));
            updated.get_or_insert_with(|| previous.to_vec())[position] = joined;
        }
        Some(Self {
            values: updated.map_or_else(|| self.values.clone(), SharedJson::array),
            positions: Arc::clone(&self.positions),
        })
    }
}
