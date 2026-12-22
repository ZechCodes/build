//! Conflict ownership of lifecycle work. The board keeps its own ordered
//! display rows. Directory work has no project ID and claims its checkout
//! in that namespace.
use crate::app::read_view::{ReadViewSlot, SharedJson, SnapshotDelta};
use crate::changes::ChangeBus;
use crate::lifecycle::{PendingRow, PendingState};
use serde_json::Value;
use std::collections::HashMap;
use std::hash::Hash;
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
pub(in crate::app) struct LifecycleClaims(Arc<Mutex<ClaimedRows>>);

#[derive(Default)]
struct ClaimedRows {
    projects: HashMap<Option<String>, Vec<Arc<PendingRow>>>,
    entities: HashMap<String, Vec<Arc<PendingRow>>>,
    display: Vec<Arc<PendingRow>>,
}

impl LifecycleClaims {
    pub(in crate::app) fn reserve(
        &self,
        row: PendingRow,
        predecessor: Option<&LifecycleClaim>,
        view: &ReadViewSlot,
        changes: &Arc<ChangeBus>,
    ) -> Result<LifecycleClaim, String> {
        let mut rows = self.0.lock().unwrap();
        if let Some(held) = rows.claiming(&row) {
            // A stage can share the exact claim its predecessor is settling.
            // The predecessor stays live until its apply returns.
            if let Some(predecessor) =
                predecessor.filter(|claim| Arc::ptr_eq(held, claim.row()) && same_keys(held, &row))
            {
                return Ok(LifecycleClaim(Arc::clone(&predecessor.0)));
            }
            return Err(format!(
                "{:?} is already {} — wait for that to finish",
                held.title,
                held.state.as_str()
            ));
        }
        let row = Arc::new(row);
        rows.add(&row);
        Ok(LifecycleClaim(Arc::new(Claim {
            row: Some(row),
            registry: self.clone(),
            view: view.clone(),
            changes: Arc::clone(changes),
        })))
    }

    pub(in crate::app) fn claiming(&self, row: &PendingRow) -> Option<Arc<PendingRow>> {
        self.0.lock().unwrap().claiming(row).cloned()
    }

    pub(in crate::app) fn pending_rows(&self) -> Vec<Arc<PendingRow>> {
        self.0.lock().unwrap().display.clone()
    }

    pub(in crate::app) fn holds_entity(&self, id: &str) -> bool {
        self.0.lock().unwrap().entities.contains_key(id)
    }

    pub(in crate::app) fn updating_entity(&self, id: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .entities
            .get(id)
            .is_some_and(|rows| rows.iter().any(|row| row.state == PendingState::Updating))
    }
}

fn same_keys(left: &PendingRow, right: &PendingRow) -> bool {
    left.project_id == right.project_id
        && left.entity_id == right.entity_id
        && left.branch == right.branch
        && left.checkout_id == right.checkout_id
        && left.implements == right.implements
}

impl ClaimedRows {
    fn claiming(&self, row: &PendingRow) -> Option<&Arc<PendingRow>> {
        self.projects.get(&row.project_id)?.iter().find(|held| {
            held.entity_id == row.entity_id
                || (held.branch.is_some() && held.branch == row.branch)
                || (held.checkout_id.is_some() && held.checkout_id == row.checkout_id)
                || (held.implements.is_some() && held.implements == row.implements)
        })
    }

    fn add(&mut self, row: &Arc<PendingRow>) {
        self.projects
            .entry(row.project_id.clone())
            .or_default()
            .push(Arc::clone(row));
        self.entities
            .entry(row.entity_id.clone())
            .or_default()
            .push(Arc::clone(row));
        self.display.push(Arc::clone(row));
    }

    fn release(&mut self, row: &Arc<PendingRow>) {
        release_from(&mut self.projects, &row.project_id, row);
        release_from(&mut self.entities, &row.entity_id, row);
        self.display.retain(|held| !Arc::ptr_eq(row, held));
    }
}

/// Admission owns this token through off-lock work and the entire apply.
/// Row observations have their own Arc and cannot extend the claim.
pub struct LifecycleClaim(Arc<Claim>);

impl LifecycleClaim {
    pub(in crate::app) fn row(&self) -> &Arc<PendingRow> {
        self.0.row.as_ref().expect("claim has not been released")
    }

    /// A successful apply publishes its result and pending row together.
    /// A successor sharing the claim will retire it when its apply finishes.
    pub(super) fn finish(self) -> bool {
        let Some(mut claim) = Arc::into_inner(self.0) else {
            return false;
        };
        let row = claim.row.take().expect("claim has not been released");
        claim.registry.0.lock().unwrap().release(&row);
        true
    }
}

struct Claim {
    row: Option<Arc<PendingRow>>,
    registry: LifecycleClaims,
    view: ReadViewSlot,
    changes: Arc<ChangeBus>,
}

impl Drop for Claim {
    fn drop(&mut self) {
        let Some(row) = self.row.take() else { return };
        let mut rows = self.registry.0.lock().unwrap();
        rows.release(&row);
        let Some(project) = row.project_id.as_deref() else {
            return;
        };
        // Keep admission out until the cached row is retired. Its project
        // and entity can name a new claim as soon as the leaf unlocks.
        self.view.publish_current(|previous, version| {
            let mut board = previous.get_shared("board.list", "")?.fields()?.clone();
            let pending = board.get("pending")?.leaf()?.as_array()?;
            let pending = pending
                .iter()
                .filter(|item| {
                    item["project_id"] != project || item["entity_id"] != row.entity_id.as_str()
                })
                .cloned()
                .collect();
            board.insert("pending".into(), SharedJson::value(Value::Array(pending)));
            Some(SnapshotDelta::new(version).put_shared(
                "board.list",
                "",
                SharedJson::object(board),
            ))
        });
        drop(rows);
        self.changes.note_board();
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
