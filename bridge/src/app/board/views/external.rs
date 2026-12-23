//! Reuse checkout scan rows by exact cache identity and project scope.
//! Working roots and attention are sampled for each publication.
use super::{external_worktree_row, AppState, ExternalRowScope, SharedJson, Value};
use crate::worktree::ExternalWorktree;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

struct ProjectScope {
    id: String,
    name: String,
    base_branch: String,
}

struct IndexedCheckout {
    project: usize,
    worktree: ExternalWorktree,
}

struct CheckoutIndex {
    inputs: Arc<()>,
    projects: Vec<ProjectScope>,
    first: BTreeMap<String, IndexedCheckout>,
    order: Vec<String>,
    scanning: bool,
}

impl CheckoutIndex {
    fn capture(app: &AppState) -> Self {
        let mut index = Self {
            inputs: Arc::clone(app.board.diff().external_inputs()),
            projects: Vec::new(),
            first: BTreeMap::new(),
            order: Vec::new(),
            scanning: false,
        };
        for project in app.projects.iter().filter(|project| project.is_git) {
            let position = index.projects.len();
            index.projects.push(ProjectScope {
                id: project.id.clone(),
                name: project.name.clone(),
                base_branch: project.base_branch.clone(),
            });
            let scan = app.board.diff().external_scan(&project.id);
            index.scanning |= scan.settled_at.is_none();
            for worktree in scan.worktrees {
                #[cfg(test)]
                crate::app::snapshot_projection::work_counts::external_candidate();
                index.order.push(worktree.id.clone());
                index
                    .first
                    .entry(worktree.id.clone())
                    .or_insert_with(|| IndexedCheckout {
                        project: position,
                        worktree: worktree.clone(),
                    });
            }
        }
        index
    }

    fn matches(&self, app: &AppState) -> bool {
        Arc::ptr_eq(&self.inputs, app.board.diff().external_inputs())
            && self
                .projects
                .iter()
                .map(|project| {
                    (
                        project.id.as_str(),
                        project.name.as_str(),
                        project.base_branch.as_str(),
                    )
                })
                .eq(app
                    .projects
                    .iter()
                    .filter(|project| project.is_git)
                    .map(|project| {
                        (
                            project.id.as_str(),
                            project.name.as_str(),
                            project.base_branch.as_str(),
                        )
                    }))
    }
}

#[derive(Default, PartialEq, Eq)]
struct CheckoutSignals {
    agents: BTreeMap<String, (bool, bool)>,
    attention: BTreeMap<String, Value>,
}

impl CheckoutSignals {
    fn capture(app: &AppState, index: &CheckoutIndex) -> Self {
        let mut agents = BTreeMap::new();
        // Registration order is the single-row reader's tie-break for a
        // root shared by tabs with different statuses.
        for (root, working) in app.session_registry.agent_working_roots() {
            let id = crate::worktree::external_worktree_id(&root);
            if index.first.contains_key(&id) {
                agents.entry(id).or_insert((working, !working));
            }
        }
        let attention = app
            .board
            .attention()
            .attention_ids()
            .filter(|id| index.first.contains_key(*id))
            .map(|id| (id.to_owned(), app.attention_json(id)))
            .collect();
        Self { agents, attention }
    }

    fn changed<'a>(&'a self, previous: &'a Self) -> BTreeSet<&'a String> {
        self.agents
            .keys()
            .chain(previous.agents.keys())
            .filter(|id| self.agents.get(*id) != previous.agents.get(*id))
            .chain(
                self.attention
                    .keys()
                    .chain(previous.attention.keys())
                    .filter(|id| self.attention.get(*id) != previous.attention.get(*id)),
            )
            .collect()
    }
}

pub(in crate::app) struct ExternalRows {
    index: Arc<CheckoutIndex>,
    signals: CheckoutSignals,
    by_id: imbl::OrdMap<String, SharedJson>,
    rows: SharedJson,
}

impl ExternalRows {
    pub(in crate::app) fn scanning(&self) -> bool {
        self.index.scanning
    }

    pub(in crate::app) fn rows(&self) -> &SharedJson {
        &self.rows
    }

    pub(in crate::app) fn row(&self, id: &str) -> Option<&SharedJson> {
        self.by_id.get(id)
    }

    pub(in crate::app) fn states(&self) -> impl Iterator<Item = (&String, &SharedJson)> {
        self.by_id.iter()
    }
}

pub(in crate::app) struct CapturedExternalRows {
    index: Arc<CheckoutIndex>,
    signals: CheckoutSignals,
    previous: Option<Arc<ExternalRows>>,
    hidden_states: BTreeSet<String>,
}

impl CapturedExternalRows {
    pub(in crate::app) fn render(self) -> (Arc<ExternalRows>, BTreeSet<String>) {
        let Self {
            index,
            signals,
            previous,
            hidden_states,
        } = self;
        let render = |id: &str| {
            let checkout = &index.first[id];
            let project = &index.projects[checkout.project];
            SharedJson::value(external_worktree_row(
                &checkout.worktree,
                &ExternalRowScope {
                    project_id: &project.id,
                    project_name: &project.name,
                    base_branch: &project.base_branch,
                },
                signals.agents.get(id).copied().unwrap_or_default(),
                signals.attention.get(id).cloned(),
            ))
        };
        let by_id = if let Some(previous) = previous {
            if signals == previous.signals {
                return (previous, hidden_states);
            }
            let mut rows = previous.by_id.clone();
            for id in signals.changed(&previous.signals) {
                rows.insert(id.clone(), render(id));
            }
            rows
        } else {
            index
                .first
                .keys()
                .map(|id| (id.clone(), render(id)))
                .collect()
        };
        let rows = SharedJson::array(index.order.iter().map(|id| by_id[id].clone()));
        (
            Arc::new(ExternalRows {
                index,
                signals,
                by_id,
                rows,
            }),
            hidden_states,
        )
    }
}

impl AppState {
    pub(in crate::app) fn capture_external_worktree_rows(
        &self,
        previous: Option<&Arc<ExternalRows>>,
        exclude_states: bool,
    ) -> CapturedExternalRows {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.board_external_rows");
        let previous = previous.filter(|rows| rows.index.matches(self));
        let index = previous.map_or_else(
            || Arc::new(CheckoutIndex::capture(self)),
            |rows| Arc::clone(&rows.index),
        );
        let signals = CheckoutSignals::capture(self, &index);
        let hidden_states = if exclude_states {
            self.runs
                .keys()
                .filter(|id| index.first.contains_key(*id))
                .cloned()
                .collect()
        } else {
            BTreeSet::new()
        };
        CapturedExternalRows {
            index,
            signals,
            previous: previous.cloned(),
            hidden_states,
        }
    }
}
