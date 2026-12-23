//! Accepted board ordering. Equal anchors follow the original producer slots.
use super::super::task_observations::TaskSources;
use super::rows::Row;
use super::{GlobalProjection, SharedJson};
use imbl::ordmap::DiffItem;
use imbl::OrdMap;
use std::sync::Arc;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Winner(usize),
    Capture(usize),
    Task(String, u64),
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Anchor {
    Date(String),
    Missing,
}

impl Anchor {
    fn from_value(value: Option<&str>) -> Self {
        value.map_or(Self::Missing, |value| Self::Date(value.to_owned()))
    }
}

#[derive(Clone, Default)]
pub(super) struct ItemOrder {
    anchors: OrdMap<Source, Anchor>,
    rows: OrdMap<(Anchor, Source), SharedJson>,
    array: Option<SharedJson>,
}

impl ItemOrder {
    fn insert(&mut self, source: Source, anchor: Option<&str>, value: SharedJson) {
        #[cfg(test)]
        super::super::work_counts::item_order::ordered_item();
        let anchor = Anchor::from_value(anchor);
        if let Some(old) = self.anchors.insert(source.clone(), anchor.clone()) {
            if old != anchor {
                self.rows.remove(&(old, source.clone()));
            }
        }
        self.rows.insert((anchor, source), value);
        self.array = None;
    }

    fn remove(&mut self, source: Source) {
        if let Some(anchor) = self.anchors.remove(&source) {
            #[cfg(test)]
            super::super::work_counts::item_order::ordered_item();
            self.rows.remove(&(anchor, source));
            self.array = None;
        }
    }

    pub(super) fn array(&mut self) -> SharedJson {
        self.array
            .get_or_insert_with(|| SharedJson::array(self.rows.values().cloned()))
            .clone()
    }

    pub(super) fn patch(&self, patch: &mut impl FnMut(&SharedJson) -> SharedJson) -> Self {
        let mut next = self.clone();
        let array = self.array.as_ref().map(&mut *patch);
        if matches!((&self.array, &array), (Some(old), Some(new)) if old.ptr_eq(new)) {
            return next;
        }
        // The patch memo already holds the board's accepted array and rows.
        // Keep its changes without moving the source or anchor ordering keys.
        for (key, value) in self.rows.iter() {
            let patched = patch(value);
            if !patched.ptr_eq(value) {
                next.rows.insert(key.clone(), patched);
            }
        }
        next.array = array;
        next
    }

    fn update_tasks(&mut self, old: &TaskSources, new: &TaskSources) {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.task_index");
        for (project, previous) in old {
            if let Some(current) = new.get(project) {
                for change in previous.diff(current) {
                    match change {
                        DiffItem::Add(position, row)
                        | DiffItem::Update {
                            new: (position, row),
                            ..
                        } => {
                            self.set_task(project, *position, &row.0);
                        }
                        DiffItem::Remove(position, _) => self.remove_task(project, *position),
                    }
                }
            } else {
                for (position, _) in previous {
                    self.remove_task(project, *position);
                }
            }
        }
        for (project, current) in new {
            if !old.contains_key(project) {
                for (position, row) in current {
                    self.set_task(project, *position, &row.0);
                }
            }
        }
    }

    fn set_task(&mut self, project: &str, position: u64, row: &Arc<serde_json::Value>) {
        #[cfg(test)]
        super::super::work_counts::item_order::task_source();
        let anchor = row["anchor"].as_str();
        self.insert(
            Source::Task(project.to_owned(), position),
            anchor,
            SharedJson::from_shared(Arc::clone(row)),
        );
    }

    fn remove_task(&mut self, project: &str, position: u64) {
        #[cfg(test)]
        super::super::work_counts::item_order::task_source();
        self.remove(Source::Task(project.to_owned(), position));
    }
}

impl GlobalProjection {
    pub(super) fn install_winners(&mut self, rows: Vec<Row>) {
        for position in rows.len()..self.winners.len() {
            self.item_order.remove(Source::Winner(position));
        }
        for (position, row) in rows.iter().enumerate() {
            self.item_order.insert(
                Source::Winner(position),
                row.anchor.as_deref(),
                row.value.clone(),
            );
        }
        self.winners = rows;
    }

    pub(super) fn replace_winner(&mut self, position: usize, row: Row) {
        self.item_order.insert(
            Source::Winner(position),
            row.anchor.as_deref(),
            row.value.clone(),
        );
        self.winners[position] = row;
    }

    pub(super) fn install_captures(&mut self, mut rows: Vec<Row>) {
        for position in rows.len()..self.captures.len() {
            self.item_order.remove(Source::Capture(position));
        }
        for (position, row) in rows.iter_mut().enumerate() {
            if let Some(accepted) = self
                .captures
                .get(position)
                .filter(|old| old.value == row.value)
            {
                *row = accepted.clone();
            } else {
                self.item_order.insert(
                    Source::Capture(position),
                    row.anchor.as_deref(),
                    row.value.clone(),
                );
            }
        }
        self.captures = rows;
    }

    pub(super) fn install_task_sources(&mut self, sources: TaskSources) {
        self.item_order.update_tasks(&self.task_sources, &sources);
        self.task_sources = sources;
    }
}
