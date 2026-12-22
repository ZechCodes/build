//! Opt-in comparison of retained rows against the ordinary renderers.
use crate::app::read_view::SharedJson;
use crate::app::snapshot_projection::work_counts;
use serde_json::Value;
use std::cell::Cell;
use std::sync::OnceLock;

use super::refresh::run_stat;
use super::GlobalProjection;
use crate::app::read_view::{ReadView, ReadViewSlot, SnapshotDelta};
use crate::app::{AppState, DigestScope};
use crate::thread::ThreadDetail;
use std::collections::BTreeSet;

thread_local! {
    static SUSPENDED: Cell<bool> = const { Cell::new(false) };
    static RENDERING: Cell<bool> = const { Cell::new(false) };
}

pub(in crate::app) fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("BUILD_VERIFY_REUSED_ROWS").is_some())
        && !SUSPENDED.get()
}

pub(in crate::app) fn rendering() -> bool {
    RENDERING.get()
}

/// Some fence tests deliberately omit an owner with unpublished writes.
pub(in crate::app) fn without_verification<T>(run: impl FnOnce() -> T) -> T {
    SUSPENDED.with(|suspended| with_flag(suspended, run))
}

fn with_flag<T>(flag: &Cell<bool>, run: impl FnOnce() -> T) -> T {
    struct Restore<'a>(&'a Cell<bool>, bool);
    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            self.0.set(self.1);
        }
    }
    let _restore = Restore(flag, flag.replace(true));
    run()
}

pub(super) fn reused_owner_rows(
    app: &AppState,
    previous: &ReadView,
    cache: &GlobalProjection,
    changed: &BTreeSet<String>,
) {
    if !enabled() {
        return;
    }
    for row in cache.runs.iter().filter(|row| !changed.contains(&row.id)) {
        check_row("run", &row.id, Some(&row.value), || {
            let mut fresh = app.run_view(
                &row.id,
                &app.runs[&row.id],
                ThreadDetail::Digest,
                DigestScope::List,
            );
            fresh["stat"] = run_stat(app, &row.id);
            Some(SharedJson::value(fresh))
        });
    }
    for row in cache
        .winners
        .iter()
        .filter(|row| !changed.contains(&row.id))
    {
        check_row("branch winner", &row.id, Some(&row.value), || {
            Some(app.snapshot_named_branch_row(&row.id, &run_stat(app, &row.id)))
        });
    }
    for owner in app
        .runs
        .keys()
        .chain(app.plans.keys())
        .filter(|owner| !changed.contains(*owner))
    {
        let old = previous.facts.state_for_test(owner);
        check_row("push state", owner, old.as_ref(), || {
            app.entity_state_shared_item(owner)
        });
    }
    RENDERING.with(|rendering| {
        with_flag(rendering, || {
            without_counts(|| workspace_details(app, previous, changed))
        })
    });
}

fn workspace_details(app: &AppState, previous: &ReadView, changed: &BTreeSet<String>) {
    let slot = ReadViewSlot::default();
    let empty = slot.load();
    let fresh = app.prepare_workspace_snapshot_details(
        SnapshotDelta::new(slot.next_version()),
        &empty,
        None,
    );
    assert!(slot.publish_delta(fresh));
    let fresh = slot.load();
    let keys = previous
        .keys()
        .chain(fresh.keys())
        .filter(|key| key.method == "workspace.get")
        .map(|key| key.owner.as_str())
        .collect::<BTreeSet<_>>();
    for key in keys {
        let old = previous.get_shared("workspace.get", key);
        let new = fresh.get_shared("workspace.get", key);
        let rebuilt = [old, new].into_iter().flatten().any(|row| {
            row.field("entity_id")
                .and_then(|owner| owner.leaf()?.as_str().map(|id| changed.contains(id)))
                .unwrap_or(false)
        });
        if !rebuilt {
            check_row("workspace detail", key, old, || new.cloned());
        }
    }
}

#[track_caller]
pub(in crate::app) fn check_row(
    kind: &str,
    id: &str,
    retained: Option<&SharedJson>,
    render: impl FnOnce() -> Option<SharedJson>,
) {
    if !enabled() {
        return;
    }
    let (mut retained, mut fresh) = without_counts(|| {
        (
            retained.map(SharedJson::materialize),
            render().as_ref().map(SharedJson::materialize),
        )
    });
    for row in [&mut retained, &mut fresh].into_iter().flatten() {
        normalize_elapsed(row);
    }
    if retained != fresh {
        let (path, old, new) = difference("$".into(), retained.as_ref(), fresh.as_ref());
        panic!(
            "reused {kind} {id:?} differs at {path}: retained {}, fresh {}",
            Preview(old),
            Preview(new),
        );
    }
}

/// The oracle can do real rendering work without including it in measured
/// publication work. Keep the assertion outside the temporary count scopes.
pub(in crate::app) fn without_counts<T>(verify: impl FnOnce() -> T) -> T {
    let ((((result, _), _), _), _) = work_counts::measure(|| {
        work_counts::detail_scans::measure(|| {
            work_counts::named_branch::measure(|| work_counts::policy_observations::measure(verify))
        })
    });
    result
}

fn normalize_elapsed(row: &mut Value) {
    if let Value::Array(rows) = row {
        rows.iter_mut().for_each(normalize_elapsed);
        return;
    }
    let Some(fields) = row.as_object_mut() else {
        return;
    };
    let elapsed = fields
        .get_mut("working_time")
        .and_then(Value::as_object_mut)
        .filter(|time| time.get("since").is_some_and(Value::is_string))
        .and_then(|time| time.get_mut("seconds"));
    if let Some(seconds) = elapsed {
        *seconds = Value::Null;
    }
    for field in ["agents", "run"] {
        if let Some(value) = fields.get_mut(field) {
            normalize_elapsed(value);
        }
    }
}

type Difference<'a> = (String, Option<&'a Value>, Option<&'a Value>);

fn difference<'a>(path: String, old: Option<&'a Value>, new: Option<&'a Value>) -> Difference<'a> {
    match (old, new) {
        (Some(Value::Object(old)), Some(Value::Object(new))) => {
            if let Some(key) = old
                .keys()
                .chain(new.keys())
                .find(|key| old.get(*key) != new.get(*key))
            {
                return difference(format!("{path}.{key}"), old.get(key), new.get(key));
            }
        }
        (Some(Value::Array(old)), Some(Value::Array(new))) => {
            if let Some(index) =
                (0..old.len().max(new.len())).find(|&index| old.get(index) != new.get(index))
            {
                return difference(format!("{path}[{index}]"), old.get(index), new.get(index));
            }
        }
        _ => (),
    }
    (path, old, new)
}

struct Preview<'a>(Option<&'a Value>);

impl std::fmt::Display for Preview<'_> {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let Some(value) = self.0 else {
            return output.write_str("<missing>");
        };
        let encoded = value.to_string();
        let mut letters = encoded.chars();
        let preview = letters.by_ref().take(140).collect::<String>();
        output.write_str(&preview)?;
        if letters.next().is_some() {
            output.write_str("…")?;
        }
        Ok(())
    }
}

#[test]
fn normalization_keeps_other_seconds_and_missing_fields() {
    use serde_json::json;

    let mut row = json!({
        "working_time": {"since": "2026-01-01T00:00:00Z", "seconds": 3},
        "agents": [
            {"working_time": {"since": "2026-01-01T00:00:00Z", "seconds": 4}},
        ],
        "run": {"agents": [{"working_time": {"since": "2026-01-01T00:00:00Z"}}]},
        "thread": {"working_time": {"since": "2026-01-01T00:00:00Z", "seconds": 8}},
        "stat": {"seconds": 9},
    });
    normalize_elapsed(&mut row);
    assert_eq!(row["working_time"]["since"], "2026-01-01T00:00:00Z");
    assert!(row["working_time"]["seconds"].is_null());
    assert!(row["agents"][0]["working_time"]["seconds"].is_null());
    assert!(row["run"]["agents"][0]["working_time"]
        .get("seconds")
        .is_none());
    assert_eq!(row["thread"]["working_time"]["seconds"], 8);
    assert_eq!(row["stat"]["seconds"], 9);
}
