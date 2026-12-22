use super::rows::Row;
use super::{AppState, SharedJson, Value};

/// The matching layout covers the row's owner, roster, registry fields, and
/// inherited policy. The message session can change without an owner mark.
pub(super) fn session_summary_changed(app: &AppState, row: &Row) -> bool {
    let Some(fields) = row.value.fields() else {
        return true;
    };
    let summary = row
        .owner
        .as_deref()
        .map(|owner| app.session_summary(owner))
        .unwrap_or_default();
    let changed = timestamp(fields.get("session_started_ms")) != Some(summary.session_started_ms)
        || timestamp(fields.get("last_activity_ms")) != Some(summary.last_activity_ms);
    #[cfg(test)]
    if !changed {
        super::verify::check_row("workspace list", &row.id, Some(&row.value), || {
            app.workspaces
                .get(&row.id)
                .and_then(|workspace| app.workspace_list_snapshot_row(workspace).ok())
                .map(SharedJson::value)
        });
    }
    changed
}

/// A null timestamp is a known value. Rebuild when it cannot be read.
fn timestamp(field: Option<&SharedJson>) -> Option<Option<i64>> {
    match field?.leaf()? {
        Value::Null => Some(None),
        value => value.as_i64().map(Some),
    }
}
