use crate::app::{require_str, AppState};
use crate::store::{StoreError, THREAD_DISMISSAL_SYNC_LIMIT};
use crate::thread::ThreadItem;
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

pub(super) fn attach_dismissal_delta(
    value: &mut Value,
    params: &Value,
    watermark: impl FnOnce() -> u64,
    lookup: impl FnOnce(u64, u64) -> Result<Vec<ThreadItem>, StoreError>,
) -> Result<(), String> {
    let Some(after) = dismissal_cursor(params) else {
        return Ok(());
    };
    let through = watermark();
    value["thread_last_sequence"] = json!(through);
    if through <= after {
        return Ok(());
    }
    if through - after > DISMISSAL_MUTATION_SPAN {
        value["dismissals_truncated"] = json!(true);
        return Ok(());
    }
    let items = lookup(after, through).map_err(|error| format!("conversation store: {error}"))?;
    if items.len() > THREAD_DISMISSAL_SYNC_LIMIT {
        value["dismissals_truncated"] = json!(true);
    } else if !items.is_empty() {
        value["dismissed_items"] = json!(items);
    }
    Ok(())
}

fn dismissal_cursor(params: &Value) -> Option<u64> {
    (params["include_dismissals"].as_bool() == Some(true))
        .then(|| params["after_sequence"].as_u64())
        .flatten()
}
