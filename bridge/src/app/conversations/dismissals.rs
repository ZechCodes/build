use crate::app::{require_str, AppState};
use crate::store::{DismissalRange, StoreError};
use crate::thread::{Thread, ThreadItem};
use serde_json::{json, Value};

// Keep the cursor seek bounded even when a client resumes an old cache.
const DISMISSAL_MUTATION_SPAN: u64 = 4096;

impl AppState {
    pub(crate) fn thread_dismiss_failed(&mut self, params: &Value) -> Result<Value, String> {
        let owner = require_str(params, "entity_id")?;
        let address = self.resolve_conversation_params(&owner, params)?;
        self.guard_conversation_reservation(&address)?;
        let thread_id = require_str(params, "thread_id")?;
        let sequence = params["sequence"]
            .as_u64()
            .filter(|sequence| *sequence > 0 && *sequence <= i64::MAX as u64)
            .ok_or("invalid sequence: expected a positive conversation sequence")?;
        let delta = self
            .history_store()?
            .dismiss_failed_message(&address.conversation_id, &thread_id, sequence)
            .map_err(|error| format!("conversation store: {error}"))?
            .ok_or("stale message: only your own failed message can be dismissed")?;
        self.apply_committed_thread_items(&delta);
        Ok(json!({ "item": delta.items[0], "thread_id": delta.thread_id }))
    }
}

pub(super) fn attach_page_dismissals(
    value: &mut Value,
    params: &Value,
    watermark: impl FnOnce() -> u64,
    lookup: impl FnOnce(DismissalRange) -> Result<Vec<ThreadItem>, StoreError>,
) -> Result<(), String> {
    if params["include_dismissals"].as_bool() != Some(true) {
        return Ok(());
    }
    let through = watermark();
    let Some(range) = dismissal_range(value, params, through) else {
        return Ok(());
    };
    let limit = range.limit();
    let items = lookup(range).map_err(|error| format!("conversation store: {error}"))?;
    if items.len() > limit {
        value["dismissals_truncated"] = json!(true);
    } else if !items.is_empty() {
        value["dismissed_items"] = json!(items);
    }
    Ok(())
}

/// Older clients seek from their first returned item. Cross a fully dismissed
/// window server-side so those clients can reach the remaining history.
pub(super) fn refill_legacy_page(
    value: &mut Value,
    params: &Value,
    previous_visible: impl FnOnce(u64) -> Result<Option<u64>, StoreError>,
    read_page: impl FnOnce(&Value) -> Result<Value, String>,
) -> Result<(), String> {
    if params["include_dismissals"].as_bool() == Some(true)
        || params["after_sequence"].is_u64()
        || value["has_more"].as_bool() != Some(true)
        || value["items"]
            .as_array()
            .is_none_or(|items| !items.is_empty())
    {
        return Ok(());
    }
    let Some(oldest) = value["oldest_sequence"].as_u64() else {
        return Ok(());
    };
    if let Some(previous) =
        previous_visible(oldest).map_err(|error| format!("conversation store: {error}"))?
    {
        let mut earlier = params.clone();
        earlier["before_sequence"] = json!(previous + 1);
        *value = read_page(&earlier)?;
    } else {
        value["has_more"] = json!(false);
    }
    Ok(())
}

fn dismissal_range(value: &mut Value, params: &Value, through: u64) -> Option<DismissalRange> {
    if let Some(after) = params["after_sequence"].as_u64() {
        value["thread_last_sequence"] = json!(through);
        if through <= after {
            return None;
        }
        if through - after > DISMISSAL_MUTATION_SPAN {
            value["dismissals_truncated"] = json!(true);
            return None;
        }
        return Some(DismissalRange::Updated(after + 1..=through));
    }
    let oldest = value["oldest_sequence"].as_u64()?;
    let latest = params["before_sequence"]
        .as_u64()
        .map_or(through, |before| through.min(before.saturating_sub(1)));
    Some(DismissalRange::Created(oldest..=latest))
}

pub(super) fn resident_dismissals(thread: &Thread, range: DismissalRange) -> Vec<ThreadItem> {
    thread
        .items
        .iter()
        .filter(|item| item.is_dismissed() && range.includes(item))
        .take(range.limit() + 1)
        .cloned()
        .collect()
}

pub(super) fn previous_resident_visible_sequence(thread: &Thread, before: u64) -> Option<u64> {
    thread
        .items
        .iter()
        .rev()
        .find(|item| item.sequence() < before && !item.is_dismissed())
        .map(ThreadItem::sequence)
}
