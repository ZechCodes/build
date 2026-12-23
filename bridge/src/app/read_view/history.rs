//! Immutable conversation snapshots. Only changed item paths are copied when
//! publishing a new generation of the view; readers borrow every history row.

use crate::app::{thread_cursor, thread_detail};
use crate::store::Store;
use crate::thread::{
    cut_activity_runs, PageCut, RunCensus, Thread, ThreadDetail, ThreadItem, UnreadSummary,
};
use serde_json::{json, Value};
use std::sync::{Arc, Weak};

mod committed;
mod tree;
use tree::{insert, remove, retain_from, Node};

pub(super) const HISTORY_ITEM_INLINE_BYTES: usize =
    std::mem::size_of::<Node>() + std::mem::size_of::<ThreadItem>();

#[derive(Clone)]
pub(in crate::app) struct SharedHistory {
    metadata: Value,
    root: Option<Arc<Node>>,
    generation: u64,
    thread_id: String,
    last_sequence: u64,
    publication_sequence: u64,
    resident_floor: Option<u64>,
    retained_from: u64,
}

/// Only retains the identity of immutable item storage, including committed
/// edits below the resident tail. Rewrapping identical history keeps the token.
#[derive(Clone)]
pub(in crate::app) struct HistoryProjectionToken {
    thread_id: String,
    generation: u64,
    sequence: u64,
    root: Option<Weak<Node>>,
}

impl PartialEq for HistoryProjectionToken {
    fn eq(&self, other: &Self) -> bool {
        self.thread_id == other.thread_id
            && self.generation == other.generation
            && self.sequence == other.sequence
            && match (&self.root, &other.root) {
                (Some(left), Some(right)) => Weak::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            }
    }
}

impl Eq for HistoryProjectionToken {}

impl SharedHistory {
    pub(super) fn item_count(&self) -> usize {
        self.root
            .as_ref()
            .map_or(0, |root| usize::try_from(root.count).unwrap_or(usize::MAX))
    }

    pub(super) fn items_below_retention_floor(&self) -> usize {
        if self.retained_from == 0 {
            return 0;
        }
        usize::try_from(Node::count_before(&self.root, self.retained_from)).unwrap_or(usize::MAX)
    }

    pub(in crate::app) fn projection_token(&self) -> HistoryProjectionToken {
        HistoryProjectionToken {
            thread_id: self.thread_id.clone(),
            generation: self.generation,
            sequence: self.last_sequence,
            root: self.root.as_ref().map(Arc::downgrade),
        }
    }

    /// Warm all rows before publication. Resident copies win over the stored
    /// rows, including in-place mutations in an old creation sequence.
    pub fn warm(thread: &Thread, store: Option<&Store>) -> Result<Self, String> {
        let mut history = Self::empty(thread);
        if thread.total_item_count() > thread.items.len() as u64 {
            let store = store.ok_or("this conversation's history is not stored")?;
            for item in store
                .thread_items(&thread.agent.id)
                .map_err(|error| format!("conversation store: {error}"))?
            {
                history.root = Some(insert(&history.root, Arc::new(item)));
            }
        }
        history.install(thread, true);
        Ok(history)
    }

    /// Call only with a successfully saved canonical conversation. An older
    /// generation is never allowed to replace a reset conversation.
    pub fn updated(&self, thread: &Thread) -> Self {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::history_update();
        let older_revision = thread.generation_revision == self.generation
            && thread.id == self.thread_id
            && thread.publication_sequence() < self.publication_sequence;
        if thread.generation_revision < self.generation || older_revision {
            return self.clone();
        }
        let reset = thread.generation_revision != self.generation || thread.id != self.thread_id;
        let mut next = if reset {
            Self::empty(thread)
        } else {
            self.clone()
        };
        next.install(thread, reset);
        next
    }

    fn empty(thread: &Thread) -> Self {
        Self {
            metadata: Value::Null,
            root: None,
            generation: thread.generation_revision,
            thread_id: thread.id.clone(),
            last_sequence: 0,
            publication_sequence: 0,
            resident_floor: None,
            retained_from: 0,
        }
    }

    fn install(&mut self, thread: &Thread, all: bool) {
        let floor = thread.history_start_sequence.unwrap_or(0);
        if floor > self.retained_from {
            // Store retention can remove rows that the live thread has never
            // held. Drop that prefix before reconciling its resident tail.
            self.root = retain_from(&self.root, floor);
            self.retained_from = floor;
        }
        for item in &thread.items {
            if item.sequence() >= self.retained_from
                && (all || item.latest_sequence() > self.last_sequence)
            {
                self.root = Some(insert(&self.root, Arc::new(item.clone())));
            }
        }
        if self
            .root
            .as_ref()
            .is_some_and(|node| node.count > thread.total_item_count())
        {
            let resident: std::collections::BTreeSet<_> =
                thread.items.iter().map(ThreadItem::sequence).collect();
            let removed: Vec<_> = self
                .items()
                .into_iter()
                .map(ThreadItem::sequence)
                .filter(|sequence| {
                    *sequence >= thread.resident_from_sequence() && !resident.contains(sequence)
                })
                .collect();
            for sequence in removed {
                self.root = remove(&self.root, sequence);
            }
        }
        // The formatter supplies the exact existing metadata and counters,
        // without serializing or cloning a resident conversation's items.
        let cut = PageCut::<&ThreadItem> {
            items: Vec::new(),
            digests: Vec::new(),
        };
        self.metadata = thread.wire_value_of_page(&cut, false);
        self.last_sequence = thread.last_sequence().max(Node::last_sequence(&self.root));
        self.metadata["thread_last_sequence"] = json!(self.last_sequence);
        self.publication_sequence = thread.publication_sequence().max(self.last_sequence);
        self.resident_floor = thread
            .items
            .first()
            .map(|_| thread.resident_from_sequence());
    }

    pub fn render(&self, params: &Value) -> Value {
        if let Some(after) = thread_cursor(params) {
            let mut items = Vec::new();
            Node::collect_after(&self.root, after, &mut items);
            return self.wire(items, true);
        }
        match thread_detail(params) {
            ThreadDetail::Page(limit) => self.page(limit),
            _ => self.wire(self.items(), false),
        }
    }

    /// Legacy task details send their resident tail when no window is asked
    /// for. Explicit pages and cursors still address the complete history.
    pub fn render_task(&self, params: &Value) -> Value {
        if thread_cursor(params).is_some() || matches!(thread_detail(params), ThreadDetail::Page(_))
        {
            return self.render(params);
        }
        let mut items = Vec::new();
        if let Some(floor) = self.resident_floor {
            Node::collect_from(&self.root, floor, &mut items);
        }
        self.wire(items, false)
    }

    fn wire(&self, items: Vec<&ThreadItem>, delta: bool) -> Value {
        let mut value = self.metadata.clone();
        let object = value.as_object_mut().expect("thread metadata is an object");
        for key in ["oldest_sequence", "has_more", "activity_digests"] {
            object.remove(key);
        }
        if !delta {
            object.remove("thread_total");
            object.remove("thread_last_sequence");
        }
        value["items"] = json!(crate::thread::wire_thread_items(items));
        value
    }

    fn page(&self, limit: usize) -> Value {
        let mut span = Vec::new();
        Node::collect_page(&self.root, &mut 0, limit, &mut span);
        let census = |from, through| {
            Ok::<_, std::convert::Infallible>(
                span.iter()
                    .filter(|item| (from..=through).contains(&item.sequence()))
                    .fold(RunCensus::default(), |mut census, item| {
                        census.rows += u64::from(item.is_activity());
                        census.tool_calls += u64::from(item.is_tool_call());
                        census
                    }),
            )
        };
        let cut = cut_activity_runs(span.clone(), limit, census).expect("infallible memory census");
        let oldest = cut.items.first().map(|item| item.sequence());
        let mut value = self.metadata.clone();
        value["items"] = json!(crate::thread::wire_thread_items(cut.items.iter().copied()));
        value["activity_digests"] = json!(cut.digests);
        value["oldest_sequence"] = json!(oldest);
        value["has_more"] = json!(oldest.is_some_and(|oldest| self.root.as_ref().is_some_and(
            |node| node.count > cut.items.len() as u64 && self.first_sequence() < oldest
        )));
        value
    }

    pub fn unread_since(&self, cursor: u64) -> UnreadSummary {
        Node::unread_after(&self.root, cursor)
    }

    fn first_sequence(&self) -> u64 {
        let mut node = self.root.as_deref();
        while let Some(current) = node {
            if current.left.is_none() {
                return current.item.sequence();
            }
            node = current.left.as_deref();
        }
        0
    }

    fn items(&self) -> Vec<&ThreadItem> {
        let mut items = Vec::new();
        Node::collect(&self.root, &mut items);
        items
    }

    fn item(&self, sequence: u64) -> Option<&Arc<ThreadItem>> {
        let mut node = self.root.as_ref();
        while let Some(current) = node {
            match sequence.cmp(&current.item.sequence()) {
                std::cmp::Ordering::Equal => return Some(&current.item),
                std::cmp::Ordering::Less => node = current.left.as_ref(),
                std::cmp::Ordering::Greater => node = current.right.as_ref(),
            }
        }
        None
    }
}

#[cfg(test)]
mod tests;

/// Existing row summaries share the same committed tip as the history. These
/// delivery-only edits do not change attention membership or unread counts.
#[cfg(test)]
pub(in crate::app) fn thread_digests_need_patch(
    value: &Value,
    delta: &crate::store::CommittedThreadItems,
) -> bool {
    super::shared_json::value_needs_digest_patch(
        value,
        &delta.thread_id,
        delta.generation_revision,
        delta.sequence,
    )
}

#[cfg(test)]
pub(in crate::app) fn patch_thread_digests(
    value: &mut Value,
    delta: &crate::store::CommittedThreadItems,
) -> bool {
    super::shared_json::patch_value_digests(
        value,
        &delta.thread_id,
        delta.generation_revision,
        delta.sequence,
    )
}
