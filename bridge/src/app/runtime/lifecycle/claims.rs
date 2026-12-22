//! Conflict ownership of lifecycle work. The board keeps its own ordered
//! display rows. Directory work has no project ID and claims its checkout
//! in that namespace.
use crate::lifecycle::{PendingRow, PendingState};
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::Arc;

#[derive(Default)]
pub(in crate::app) struct LifecycleClaims {
    projects: HashMap<Option<String>, Vec<Arc<PendingRow>>>,
    entities: HashMap<String, Vec<Arc<PendingRow>>>,
}

impl LifecycleClaims {
    pub(in crate::app) fn claiming(&self, row: &PendingRow) -> Option<&Arc<PendingRow>> {
        self.projects.get(&row.project_id)?.iter().find(|held| {
            held.entity_id == row.entity_id
                || (held.branch.is_some() && held.branch == row.branch)
                || (held.checkout_id.is_some() && held.checkout_id == row.checkout_id)
                || (held.implements.is_some() && held.implements == row.implements)
        })
    }

    pub(in crate::app) fn add(&mut self, row: &Arc<PendingRow>) {
        self.projects
            .entry(row.project_id.clone())
            .or_default()
            .push(Arc::clone(row));
        self.entities
            .entry(row.entity_id.clone())
            .or_default()
            .push(Arc::clone(row));
    }

    pub(in crate::app) fn release(&mut self, row: &Arc<PendingRow>) {
        release_from(&mut self.projects, &row.project_id, row);
        release_from(&mut self.entities, &row.entity_id, row);
    }

    pub(in crate::app) fn holds_entity(&self, id: &str) -> bool {
        self.entities.contains_key(id)
    }

    pub(in crate::app) fn updating_entity(&self, id: &str) -> bool {
        self.entities
            .get(id)
            .is_some_and(|rows| rows.iter().any(|row| row.state == PendingState::Updating))
    }
}

fn release_from<K: Eq + Hash>(
    index: &mut HashMap<K, Vec<Arc<PendingRow>>>,
    key: &K,
    row: &Arc<PendingRow>,
) {
    if let Some(rows) = index.get_mut(key) {
        rows.retain(|held| !Arc::ptr_eq(row, held));
        if rows.is_empty() {
            index.remove(key);
        }
    }
}
