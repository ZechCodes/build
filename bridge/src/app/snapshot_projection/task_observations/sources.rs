//! Immutable watched-task sources in their producer order.
use imbl::OrdMap;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

#[derive(Clone)]
pub(in crate::app::snapshot_projection) struct TaskSource(pub Arc<Value>);

impl PartialEq for TaskSource {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

pub(in crate::app::snapshot_projection) type TaskSources =
    BTreeMap<String, OrdMap<u64, TaskSource>>;

#[derive(Clone)]
pub(super) struct WatchedTasks {
    pub(super) sources: OrdMap<u64, TaskSource>,
    // Legacy or ambiguous inputs retain the original ordered lookup.
    positions: Option<OrdMap<String, u64>>,
}

impl Default for WatchedTasks {
    fn default() -> Self {
        Self {
            sources: OrdMap::new(),
            positions: Some(OrdMap::new()),
        }
    }
}

impl WatchedTasks {
    pub(super) fn with_complete_rows(&self, rows: Vec<Arc<Value>>) -> Self {
        if self.sources.len() != rows.len()
            || self
                .sources
                .values()
                .zip(&rows)
                .any(|(old, new)| old.0["task_id"] != new["task_id"])
        {
            let mut next = Self::default();
            for (position, row) in (0..).zip(rows) {
                next.append(position, row);
            }
            return next;
        }
        let mut next = self.clone();
        for ((position, old), new) in self.sources.iter().zip(rows) {
            if !Arc::ptr_eq(&old.0, &new) {
                next.replace(*position, new);
            }
        }
        next
    }

    fn append(&mut self, position: u64, row: Arc<Value>) {
        if let (Some(id), Some(positions)) = (row["task_id"].as_str(), &mut self.positions) {
            #[cfg(test)]
            super::super::work_counts::item_order::task_index();
            if positions.insert(id.to_owned(), position).is_some() {
                self.positions = None;
            }
        }
        self.replace(position, row);
    }

    pub(super) fn replace(&mut self, position: u64, row: Arc<Value>) {
        self.sources.insert(position, TaskSource(row));
    }

    fn position(&self, task: &str) -> Option<u64> {
        match &self.positions {
            Some(index) => index.get(task).copied(),
            None => self
                .sources
                .iter()
                .find(|(_, row)| row.0["task_id"] == task)
                .map(|(position, _)| *position),
        }
    }

    pub(super) fn get(&self, task: &str) -> Option<&Arc<Value>> {
        // The old maintenance lookup collected duplicate keys last.
        if self.positions.is_none() {
            return self
                .sources
                .values()
                .rev()
                .find(|row| row.0["task_id"] == task)
                .map(|row| &row.0);
        }
        self.sources.get(&self.position(task)?).map(|row| &row.0)
    }

    pub(super) fn get_mut(&mut self, task: &str) -> Option<&mut Arc<Value>> {
        let position = self.position(task)?;
        self.sources.get_mut(&position).map(|row| &mut row.0)
    }

    pub(super) fn edit(&mut self, task: &str, row: Option<Arc<Value>>) {
        let Some(row) = row else {
            self.remove(task);
            return;
        };
        let position = self.position(task);
        if let Some(position) = position {
            if self.sources.get(&position).is_some_and(|old| old.0 == row) {
                return;
            }
            if row["task_id"] != task {
                self.positions = None;
            }
            self.replace(position, row);
        } else {
            let position = self
                .sources
                .iter()
                .next_back()
                .map_or(0, |(last, _)| last + 1);
            self.append(position, row);
        }
    }

    fn remove(&mut self, task: &str) {
        if let Some(index) = &mut self.positions {
            if let Some(position) = index.remove(task) {
                self.sources.remove(&position);
            }
        } else {
            let positions = self
                .sources
                .iter()
                .filter_map(|(position, row)| (row.0["task_id"] == task).then_some(*position))
                .collect::<Vec<_>>();
            for position in positions {
                self.sources.remove(&position);
            }
        }
    }
}
