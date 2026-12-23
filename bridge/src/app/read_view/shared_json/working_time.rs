//! Update elapsed seconds on retained rows without rebuilding their inputs.
use super::{Kind, Node, SharedJson};
use crate::app::board::views::seconds_since_at;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use time::OffsetDateTime;

// These fields contain the nested run and agent rows.
const NESTED_ROWS: [&str; 2] = ["run", "agents"];

pub(in crate::app) struct WorkingTimePatch {
    now: OffsetDateTime,
    memo: HashMap<(bool, usize), (SharedJson, Option<SharedJson>)>,
}

impl WorkingTimePatch {
    pub(in crate::app) fn new(now: OffsetDateTime) -> Self {
        Self {
            now,
            memo: HashMap::new(),
        }
    }

    /// Callers have checked the working interval and other row inputs.
    pub(in crate::app) fn apply(&mut self, row: &SharedJson) -> Option<SharedJson> {
        let identity = match &row.0.kind {
            Kind::Leaf(leaf) => (true, Arc::as_ptr(leaf) as usize),
            _ => (false, Arc::as_ptr(&row.0) as usize),
        };
        if let Some((_, patched)) = self.memo.get(&identity) {
            return patched.clone();
        }
        let kind = match &row.0.kind {
            Kind::Leaf(value) => self
                .patch_value(value)
                .map(|value| Kind::Leaf(Arc::new(value))),
            Kind::Object(fields) => self.patch_fields(fields).map(Kind::Object),
            Kind::Array(rows) => patch_rows(rows, |row| self.apply(row)).map(Kind::Array),
        };
        let patched = kind.map(|kind| with_same_digests(row, kind));
        self.memo.insert(identity, (row.clone(), patched.clone()));
        patched
    }

    fn patch_fields(
        &mut self,
        fields: &BTreeMap<String, SharedJson>,
    ) -> Option<BTreeMap<String, SharedJson>> {
        let mut changed = BTreeMap::new();
        if let Some(clock) = fields
            .get("working_time")
            .and_then(|clock| self.patch_clock(clock))
        {
            changed.insert("working_time".into(), clock);
        }
        for key in NESTED_ROWS {
            if let Some(row) = fields.get(key).and_then(|row| self.apply(row)) {
                changed.insert(key.into(), row);
            }
        }
        (!changed.is_empty()).then(|| {
            let mut next = fields.clone();
            next.extend(changed);
            next
        })
    }

    fn patch_value(&self, row: &Value) -> Option<Value> {
        match row {
            Value::Object(fields) => self.patch_value_fields(fields).map(Value::Object),
            Value::Array(rows) => patch_rows(rows, |row| self.patch_value(row)).map(Value::Array),
            _ => None,
        }
    }

    fn patch_value_fields(&self, fields: &Map<String, Value>) -> Option<Map<String, Value>> {
        let mut changed = Map::new();
        if let Some(clock) = fields
            .get("working_time")
            .and_then(|clock| self.patch_value_clock(clock))
        {
            changed.insert("working_time".into(), clock);
        }
        for key in NESTED_ROWS {
            if let Some(row) = fields.get(key).and_then(|row| self.patch_value(row)) {
                changed.insert(key.into(), row);
            }
        }
        (!changed.is_empty()).then(|| {
            let mut next = fields.clone();
            next.extend(changed);
            next
        })
    }

    fn patch_clock(&self, clock: &SharedJson) -> Option<SharedJson> {
        if let Some(value) = clock.leaf() {
            let next = self.patch_value_clock(value)?;
            return Some(with_same_digests(clock, Kind::Leaf(Arc::new(next))));
        }
        let fields = clock.fields()?;
        let seconds = self.changed_seconds(
            fields.get("since")?.leaf()?.as_str()?,
            fields.get("seconds")?.leaf()?,
        )?;
        let mut next = fields.clone();
        next.insert("seconds".into(), SharedJson::value(seconds));
        Some(with_same_digests(clock, Kind::Object(next)))
    }

    fn patch_value_clock(&self, clock: &Value) -> Option<Value> {
        let fields = clock.as_object()?;
        let seconds =
            self.changed_seconds(fields.get("since")?.as_str()?, fields.get("seconds")?)?;
        let mut next = fields.clone();
        next.insert("seconds".into(), seconds);
        Some(Value::Object(next))
    }

    fn changed_seconds(&self, since: &str, previous: &Value) -> Option<Value> {
        if !previous.is_null() && previous.as_u64().is_none() {
            return None;
        }
        let next = json!(seconds_since_at(since, self.now));
        (previous != &next).then_some(next)
    }
}

fn patch_rows<T: Clone>(rows: &[T], mut patch: impl FnMut(&T) -> Option<T>) -> Option<Vec<T>> {
    let mut next = None;
    for (index, row) in rows.iter().enumerate() {
        if let Some(row) = patch(row) {
            next.get_or_insert_with(|| rows.to_vec())[index] = row;
        }
    }
    next
}

fn with_same_digests(previous: &SharedJson, kind: Kind) -> SharedJson {
    // The digest index depends on thread id, generation and sequence.
    SharedJson(Arc::new(Node {
        kind,
        digests: previous.0.digests.clone(),
        #[cfg(test)]
        _drop_probe: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patches_only_row_clocks_and_shares_the_unchanged_payloads() {
        let since = "2026-01-01T00:00:00Z";
        let now = OffsetDateTime::parse(
            "2026-01-01T00:00:05Z",
            &time::format_description::well_known::Rfc3339,
        )
        .unwrap();
        let clock = SharedJson::object([
            ("since".into(), SharedJson::value(json!(since))),
            ("seconds".into(), SharedJson::value(json!(0))),
        ]);
        let agents = SharedJson::value(json!([
            {"working_time": {"since": since, "seconds": 0}},
            {"working_time": null}
        ]));
        let thread = SharedJson::value(json!({"working_time": {"since": since, "seconds": 0}}));
        let run = SharedJson::object([
            ("agents".into(), agents.clone()),
            ("working_time".into(), clock),
            ("thread".into(), thread.clone()),
        ]);
        let original = SharedJson::object([("agents".into(), agents), ("run".into(), run)]);
        let mut patch = WorkingTimePatch::new(now);
        let patched = patch.apply(&original).unwrap();
        let run = patched.field("run").unwrap();
        let agents = patched.field("agents").unwrap();
        assert!(agents.ptr_eq(&run.field("agents").unwrap()));
        assert!(thread.ptr_eq(&run.field("thread").unwrap()));
        assert_eq!(agents.leaf().unwrap()[0]["working_time"]["seconds"], 5);
        assert_eq!(
            run.field("working_time")
                .unwrap()
                .field("seconds")
                .unwrap()
                .leaf(),
            Some(&json!(5))
        );
        assert_eq!(original.materialize()["run"]["working_time"]["seconds"], 0);
        assert!(patch.apply(&patched).is_none());
    }
}
