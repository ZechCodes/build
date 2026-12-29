//! Terminal payload retention. A wall-clock timestamp alone cannot prove age
//! across a restart. Observe the append-only outbox's high water mark over
//! monotonic uptime. Reconciliation gets a new cursor and a new full window.
use super::*;
use std::collections::VecDeque;
use std::time::Instant;

const WINDOW: u64 = 30 * 86400;
const PERIOD: u64 = 6 * 3600;
const KEY: &str = "mutation_retention";
const BATCH: usize = 64;
const BYTE_BUDGET: usize = 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
struct Retention {
    elapsed: u64,
    // At most one (uptime, cursor) per six hours. Date each group by its
    // newest member so coalescing can only lengthen the retry window.
    observations: VecDeque<(u64, i64)>,
    eligible: i64,
    after: i64,
    end: i64,
    next_pass: u64,
}

impl Retention {
    fn load(tx: &Transaction<'_>) -> Result<Self, StoreError> {
        let raw: Option<String> = tx
            .query_row("SELECT value FROM meta WHERE key=?1", [KEY], |row| {
                row.get(0)
            })
            .optional()?;
        match raw {
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|_| invalid("invalid mutation retention progress")),
            None => Ok(Self::default()),
        }
    }

    fn observe(&mut self, elapsed: u64, cursor: i64) {
        self.elapsed = elapsed;
        while let Some(&(at, through)) = self.observations.front() {
            if elapsed.saturating_sub(at) <= WINDOW {
                break;
            }
            self.eligible = through;
            self.observations.pop_front();
        }
        if cursor
            <= self
                .observations
                .back()
                .map_or(self.eligible, |&(_, end)| end)
        {
            return;
        }
        if self
            .observations
            .back()
            .is_some_and(|&(at, _)| at / PERIOD == elapsed / PERIOD)
        {
            self.observations.pop_back();
        }
        self.observations.push_back((elapsed, cursor));
    }

    fn run(
        &mut self,
        tx: &Transaction<'_>,
        now: i64,
        high: i64,
        force: bool,
    ) -> Result<usize, StoreError> {
        if self.end == 0 {
            if !force && self.elapsed < self.next_pass {
                return Ok(0);
            }
            // Freeze the boundary so continuous terminal writes can't keep
            // this pass from wrapping back to previously young records.
            self.end = high;
        }
        let mut count = 0;
        let mut bytes = 0;
        let mut query = tx.prepare(PAGE)?;
        let mut rows = query.query(params![
            self.after,
            self.end,
            BATCH as i64,
            self.eligible,
            now.saturating_sub(WINDOW as i64)
        ])?;
        while let Some(row) = rows.next()? {
            self.after = row.get(0)?;
            if let Some(raw) = row.get::<_, Option<String>>(3)? {
                bytes += raw.len();
                count += compact_one(tx, row, raw)?;
            }
            if bytes >= BYTE_BUDGET {
                break;
            }
        }
        if self.after >= self.end {
            self.end = 0;
            self.after = 0;
            self.next_pass = self.elapsed.saturating_add(PERIOD);
        }
        Ok(count)
    }
}

// Bound entries visited, not just the number matching the age predicate.
// An earlier version left diagnostics even on already-expired records.
const PAGE: &str = "
    SELECT o.cursor, o.command_id, o.revision,
      CASE WHEN c.state IN ('succeeded','failed') AND
        ((o.cursor<=?4 AND c.terminal_at<?5) OR c.intent='') THEN c.record END,
      c.state, c.intent=''
    FROM mutation_outbox o JOIN mutation_commands c USING(command_id)
    WHERE o.cursor>?1 AND o.cursor<=?2 ORDER BY o.cursor LIMIT ?3";

fn compact_one(
    tx: &Transaction<'_>,
    row: &rusqlite::Row<'_>,
    raw: String,
) -> Result<usize, StoreError> {
    let mut record = decode(raw)?;
    // Old outbox entries can reference a newer, freshly reconciled result.
    if record.command_id != row.get::<_, i64>(1)?
        || Some(record.revision) != u64::try_from(row.get::<_, i64>(2)?).ok()
        || record.state != row.get::<_, String>(4)?
        || record.expired != row.get::<_, bool>(5)?
        || !record.execution["residue"].is_null()
    {
        return Ok(0);
    }
    let Some(outcome) = &record.outcome else {
        return Ok(0);
    };
    let summary = match record.state.as_str() {
        "succeeded" if outcome["state"] == "succeeded" => json!({"state":"succeeded"}),
        "failed" if outcome["state"] == "failed" && outcome["effect"] == "unapplied" => {
            json!({"state":"failed","effect":"unapplied"})
        }
        _ => return Ok(0),
    };
    let identity = creation_identity(&record);
    if record.expired && record.execution == identity && outcome == &summary {
        return Ok(0);
    }
    record.expired = true;
    record.acceptance = Value::Null;
    record.params = match record.params["continues"]
        .as_str()
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
    {
        Some(id) => json!({"continues":id.to_string()}),
        None => Value::Null,
    };
    record.execution = identity;
    record.outcome = Some(summary);
    Ok(tx.execute(
        "UPDATE mutation_commands SET intent='',record=?1 WHERE command_id=?2",
        params![
            serde_json::to_string(&record).map_err(|_| invalid("cannot encode tombstone"))?,
            record.command_id
        ],
    )?)
}

// Retain only bindings used by status authority, continuation and checked
// discard. Never keep a clone plan, workspace manifest, step or error object.
fn creation_identity(record: &MutationRecord) -> Value {
    let mut identity = Value::Null;
    if creation::is_creation(&record.method) {
        for field in ["environment_id", "project_id", "project_key"] {
            if let Some(value) = record.execution[field].as_str() {
                identity[field] = json!(value);
            }
        }
        for field in ["run_id", "pinned_agent_id"] {
            if let Some(value) = record.execution["conversation"][field].as_str() {
                identity["conversation"][field] = json!(value);
            }
        }
    }
    identity
}

impl StoreWriter {
    /// Request one bounded page immediately. The supplied wall clock cannot
    /// override the independently measured minimum retention period.
    pub fn compact_mutations(&self, now_unix: i64) -> Result<usize, StoreError> {
        self.retention_batch(Some(now_unix)).map(|(count, _)| count)
    }

    pub(in crate::store) fn maintain_mutations(&self) -> Result<bool, StoreError> {
        self.retention_batch(None).map(|(_, pending)| pending)
    }

    fn retention_batch(&self, now: Option<i64>) -> Result<(usize, bool), StoreError> {
        let mut connection = self.connection();
        let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut progress = Retention::load(&tx)?;
        let (high, wall): (i64, i64) = tx.query_row(
            "SELECT coalesce(max(cursor),0),unixepoch() FROM mutation_outbox",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let (start, prior) = self
            .mutations
            .retention_clock
            .get_or_init(|| (Instant::now(), progress.elapsed));
        progress.observe(prior.saturating_add(start.elapsed().as_secs()), high);
        let count = progress.run(&tx, now.unwrap_or(wall), high, now.is_some())?;
        tx.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",
            params![
                KEY,
                serde_json::to_string(&progress)
                    .map_err(|_| invalid("cannot encode retention progress"))?
            ],
        )?;
        tx.commit()?;
        Ok((count, progress.end != 0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_coalesces_by_latest_revision_without_shortening_the_window() {
        let mut progress = Retention::default();
        progress.observe(0, 1);
        progress.observe(PERIOD - 1, 2);
        progress.observe(WINDOW + 1, 3);
        assert_eq!(progress.eligible, 0);
        progress.observe(WINDOW + PERIOD, 3);
        assert_eq!(progress.eligible, 2);
        assert_eq!(progress.observations.len(), 1);
        for tick in 1..=500 {
            progress.observe(WINDOW + PERIOD * (tick + 1), 3 + tick as i64);
        }
        assert!(progress.observations.len() <= (WINDOW / PERIOD + 1) as usize);
    }

    #[test]
    fn sparse_retention_page_seeks_by_cursor_and_command_primary_keys() {
        let connection = Connection::open_in_memory().unwrap();
        connection.execute_batch(JOURNAL_SCHEMA).unwrap();
        let plan = connection
            .prepare(&format!("EXPLAIN QUERY PLAN {PAGE}"))
            .unwrap()
            .query_map([5000, 10000, 64, 4000, 0], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
            .join("\n");
        assert!(
            plan.contains("SEARCH o USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)"),
            "{plan}"
        );
        assert!(
            plan.contains("SEARCH c USING INTEGER PRIMARY KEY (rowid=?)"),
            "{plan}"
        );
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }
}
