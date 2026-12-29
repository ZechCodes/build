//! Alerts: one row each, from the message, comment or condition that raised it
//! to its one resolution. The row is the truth; what older apps read from
//! comments is projected from it (`alerts/projection.rs`).
//!
//! Raising only records the alert. Who holds it is decided once per
//! transaction, just before the writer commits, from the levels and owners as
//! they then are (`alerts/settle.rs`). A level change and the alerts it moves
//! therefore commit together, whichever write came first.

use super::{ReadTransaction, Store, StoreError};
use crate::alert::{
    Alert, AlertAnswer, AlertHolder, AlertKind, AlertPlace, AlertResolution, AlertSource,
    AlertState, CheckedAlertDraft, WithdrawReason,
};
use crate::tracker::Actor;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

mod comments;
mod conditions;
mod listing;
mod migrate;
mod notices;
mod outgoing;
mod posts;
mod projection;
mod raising;
mod settle;
mod surfacing;
mod venue;

pub(super) use conditions::agent_written;
#[cfg(test)]
pub(crate) use listing::AlertPage;
pub(crate) use listing::{AlertFilter, AlertPageBounds, AlertParty};
pub(super) use migrate::migrate;
pub(crate) use notices::{AlertNotice, AlertNoticeKind};
pub(super) use outgoing::CommitSignals;
pub(crate) use outgoing::UnsentAlert;
pub(crate) use posts::HandedPost;
pub(crate) use raising::message_alert_id;
pub(super) use raising::{comment_inserted, item_inserted};
pub(super) use settle::settle;

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS alerts (
 id TEXT PRIMARY KEY,
 revision INTEGER NOT NULL UNIQUE,
 state TEXT NOT NULL,
 routed INTEGER NOT NULL,
 project_id TEXT NOT NULL,
 source_id TEXT NOT NULL,
 source_item TEXT,
 place_agent TEXT,
 holder_agent TEXT,
 created_at TEXT NOT NULL,
 push TEXT,
 operation_id TEXT,
 context TEXT NOT NULL,
 record TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS alerts_unrouted ON alerts(id) WHERE routed=0;
CREATE INDEX IF NOT EXISTS alerts_unsent ON alerts(revision) WHERE push IS NOT NULL;
CREATE INDEX IF NOT EXISTS alerts_newest ON alerts(state, created_at, id);
CREATE INDEX IF NOT EXISTS alerts_by_source ON alerts(source_id, source_item);
CREATE INDEX IF NOT EXISTS alerts_open_by_place ON alerts(place_agent) WHERE state='open';
CREATE INDEX IF NOT EXISTS alerts_open_by_holder ON alerts(holder_agent)
 WHERE state='open' AND holder_agent IS NOT NULL;
CREATE TABLE IF NOT EXISTS alert_revision (
 only_row INTEGER PRIMARY KEY CHECK(only_row=1),
 value INTEGER NOT NULL
);
INSERT OR IGNORE INTO alert_revision VALUES (1, 0);
-- Every agent and task an open alert's place or holder was worked out from,
-- and a digest of what that row then said (`venue::facts`). Rows are written
-- far more often than any of that changes, and the key finds the alerts for
-- which it did without reading the rest.
CREATE TABLE IF NOT EXISTS alert_watches (
 row_id TEXT NOT NULL,
 facts TEXT NOT NULL,
 alert_id TEXT NOT NULL,
 PRIMARY KEY(row_id, facts, alert_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS alert_watches_by_alert ON alert_watches(alert_id);
-- Agents the user asked to remove. Read when their rows go; without a mark a
-- removal is an agent's or a cleanup's, and alerts outlive it.
CREATE TABLE IF NOT EXISTS alert_agent_removals (agent_id TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS alert_notices (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 alert_id TEXT NOT NULL,
 agent_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 UNIQUE(alert_id, agent_id, kind)
);";

pub(super) fn install(conn: &Connection) -> Result<(), StoreError> {
    conn.execute_batch(TABLES)?;
    conn.execute_batch(conditions::TABLES)?;
    conn.execute_batch(posts::TABLES)?;
    Ok(())
}

/// Why the phone hears of an alert, until it has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AlertPush {
    Raised,
    /// It was with an owner, and unmuting its source gave it to the user.
    Returned,
}

impl AlertPush {
    fn as_str(self) -> &'static str {
        match self {
            Self::Raised => "raised",
            Self::Returned => "returned",
        }
    }

    fn parse(stored: &str) -> Option<Self> {
        [Self::Raised, Self::Returned]
            .into_iter()
            .find(|push| push.as_str() == stored)
    }
}

/// What the bridge remembers of an alert and never sends.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct AlertContext {
    project_path: String,
    /// The conversation it was posted in. A reset starts another.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread_id: Option<String>,
    /// The whole message, for when its thread can no longer be opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    /// The agents above the raiser, nearest first, as last seen: who is told
    /// when the raiser itself is gone.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    raiser_owners: Vec<String>,
    /// From before there were alerts. The user had it already, so it stays
    /// with them and makes no sound.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    migrated: bool,
    /// What the holder was chosen by. Absent until the first settle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    basis: Option<RouteBasis>,
    /// Its holder passed it up in this transaction, and the settle before the
    /// commit has yet to choose who has it next.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    passed_up: bool,
}

/// The alert is handed on only when one of these changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
struct RouteBasis {
    muted: bool,
    in_raiser_thread: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AlertRow {
    alert: Alert,
    context: AlertContext,
    push: Option<AlertPush>,
    operation_id: Option<String>,
}

/// An alert as its raiser hands it over. Its id names what raised it, so
/// raising the same thing twice changes nothing.
pub(crate) struct NewAlert {
    pub id: String,
    pub source: AlertSource,
    pub project_path: String,
    pub thread_id: Option<String>,
    pub raised_by: Actor,
    pub draft: CheckedAlertDraft,
    pub body: Option<String>,
    pub created_at: String,
}

/// How an alert is ended by somebody who asked for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AlertEnding {
    Answer(AlertAnswer),
    Clear {
        reason: Option<String>,
    },
    /// The raiser takes it back.
    Withdraw {
        reason: Option<String>,
    },
}

/// The alert as it stands, and whether this request is what changed it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedAlert {
    pub alert: Alert,
    pub applied: bool,
}

/// Why a request to end an alert was turned down.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AlertRefusal {
    #[error("Unknown alert")]
    Unknown,
    #[error("The user has this alert now, so only they can answer or clear it")]
    NotHeld,
    #[error("Only the agent that raised an alert can take it back")]
    NotRaiser,
    #[error("You do not hold this alert, so you cannot pass it up")]
    NotYoursToSurface,
    #[error("The conversation this alert came from is gone, so the user could not open it there. Raise your own in your thread instead")]
    SourceGone,
    #[error("{0}")]
    Invalid(String),
}

impl AlertRow {
    fn decode(row: &Row<'_>) -> rusqlite::Result<(String, String, Option<String>, Option<String>)> {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    }

    /// Whether its holder is still to be chosen before the commit.
    fn is_unrouted(&self) -> bool {
        self.is_open() && (self.context.basis.is_none() || self.context.passed_up)
    }

    fn is_open(&self) -> bool {
        self.alert.state == AlertState::Open
    }
}

pub(super) const COLUMNS: &str = "record, context, push, operation_id";

fn read_row(
    (record, context, push, operation_id): (String, String, Option<String>, Option<String>),
) -> Result<AlertRow, StoreError> {
    let corrupt = |source| StoreError::Corrupt {
        path: "alerts".into(),
        source,
    };
    Ok(AlertRow {
        alert: serde_json::from_str(&record).map_err(corrupt)?,
        context: serde_json::from_str(&context).map_err(corrupt)?,
        push: push.as_deref().and_then(AlertPush::parse),
        operation_id,
    })
}

#[cfg(test)]
thread_local! {
    static ALERT_ROW_QUERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
impl Store {
    pub(crate) fn alert_row_queries(&self) -> usize {
        ALERT_ROW_QUERIES.get()
    }
}

fn load(conn: &Connection, id: &str) -> Result<Option<AlertRow>, StoreError> {
    #[cfg(test)]
    ALERT_ROW_QUERIES.set(ALERT_ROW_QUERIES.get() + 1);
    conn.prepare_cached(&format!("SELECT {COLUMNS} FROM alerts WHERE id=?1"))?
        .query_row([id], AlertRow::decode)
        .optional()?
        .map(read_row)
        .transpose()
}

fn next_revision(tx: &Transaction<'_>) -> Result<u64, StoreError> {
    Ok(tx
        .prepare_cached("UPDATE alert_revision SET value=value+1 RETURNING value")?
        .query_row([], |row| row.get::<_, i64>(0))? as u64)
}

pub(super) fn current_revision(conn: &Connection) -> Result<u64, StoreError> {
    Ok(conn
        .prepare_cached("SELECT value FROM alert_revision")?
        .query_row([], |row| row.get::<_, i64>(0))? as u64)
}

/// Write a new or changed alert under the next revision, with everything
/// derived from it.
fn save(tx: &Transaction<'_>, row: &mut AlertRow) -> Result<(), StoreError> {
    row.alert.revision = next_revision(tx)?;
    let alert = &row.alert;
    let (source_id, source_item) = source_key(&alert.source);
    let holder = match &alert.holder {
        AlertHolder::User => None,
        AlertHolder::Agent { agent_id } => Some(agent_id),
    };
    tx.prepare_cached(
        "INSERT INTO alerts(id,revision,state,routed,project_id,source_id,source_item,
            place_agent,holder_agent,created_at,push,operation_id,context,record)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
         ON CONFLICT(id) DO UPDATE SET revision=?2,state=?3,routed=?4,project_id=?5,
            place_agent=?8,holder_agent=?9,push=?11,operation_id=?12,context=?13,record=?14",
    )?
    .execute(params![
        alert.id,
        alert.revision as i64,
        state_name(alert.state),
        !row.is_unrouted(),
        alert.place.project_id,
        source_id,
        source_item,
        alert.place.agent_id,
        holder,
        alert.created_at,
        row.push.map(AlertPush::as_str),
        row.operation_id,
        serde_json::to_string(&row.context).expect("an alert's context always serializes"),
        serde_json::to_string(alert).expect("an alert always serializes"),
    ])?;
    projection::touch_place(tx, &alert.place)?;
    projection::recount_task(tx, alert)?;
    projection::sync_comment(tx, alert)
}

/// Counts the open alerts the user holds that were raised on `source`, an SQL
/// expression.
pub(in crate::store) fn users_open_on_source(source: &str) -> String {
    format!(
        "(SELECT COUNT(*) FROM alerts WHERE source_id={source} AND state='open' AND holder_agent IS NULL)"
    )
}

/// Alerts by the id of the message or comment that carries each.
pub(crate) type CarriedAlerts = BTreeMap<String, Alert>;

/// How many open alerts the user holds that count on this agent's row.
pub(in crate::store) fn users_open_on_agent(
    conn: &Connection,
    agent_id: &str,
) -> Result<u64, StoreError> {
    let count: i64 = conn
        .prepare_cached(
            "SELECT COUNT(*) FROM alerts WHERE place_agent=?1 AND state='open' AND holder_agent IS NULL",
        )?
        .query_row([agent_id], |row| row.get(0))?;
    Ok(count.unsigned_abs())
}

impl ReadTransaction<'_> {
    /// Every agent whose row counts open alerts the user holds, and how many.
    pub(crate) fn alerts_open_by_agent(&self) -> Result<BTreeMap<String, u64>, StoreError> {
        let mut statement = self.connection().prepare_cached(
            "SELECT place_agent,COUNT(*) FROM alerts
             WHERE state='open' AND holder_agent IS NULL AND place_agent IS NOT NULL
             GROUP BY place_agent",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get(0)?, row.get::<_, i64>(1)?.unsigned_abs()))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

/// The agent or task it was raised on, and the message or comment there.
fn source_key(source: &AlertSource) -> (&str, Option<&str>) {
    match source {
        AlertSource::Agent {
            agent_id,
            message_id,
            ..
        } => (agent_id, message_id.as_deref()),
        AlertSource::Task {
            task_id,
            comment_id,
            ..
        } => (task_id, comment_id.as_deref()),
    }
}

pub(super) fn state_name(state: AlertState) -> &'static str {
    match state {
        AlertState::Open => "open",
        AlertState::Answered => "answered",
        AlertState::Cleared => "cleared",
        AlertState::Withdrawn => "withdrawn",
    }
}

/// Record a new alert with the user. The settle before commit decides who
/// really holds it, so nothing reads this placeholder.
pub(super) fn raise(tx: &Transaction<'_>, new: NewAlert) -> Result<(), StoreError> {
    if load(tx, &new.id)?.is_some() {
        return Ok(());
    }
    save(
        tx,
        &mut AlertRow {
            alert: Alert {
                id: new.id,
                revision: 0,
                kind: new.draft.kind,
                state: AlertState::Open,
                source: new.source,
                place: AlertPlace {
                    project_id: venue::project_id(tx, &new.project_path)?,
                    workspace_id: None,
                    agent_id: None,
                    task_ids: Vec::new(),
                },
                title: String::new(),
                raised_by: new.raised_by,
                text: new.draft.text,
                options: new.draft.options,
                selection: new.draft.selection,
                holder: AlertHolder::User,
                surfaced: Vec::new(),
                created_at: new.created_at,
                detached: None,
                resolution: None,
                snooze: None,
            },
            context: AlertContext {
                project_path: new.project_path,
                thread_id: new.thread_id,
                body: new.body,
                migrated: migrate::migrating(tx)?,
                ..AlertContext::default()
            },
            push: None,
            operation_id: None,
        },
    )
}

/// End an alert for good, and tell the agent that held it.
fn close(
    tx: &Transaction<'_>,
    row: &mut AlertRow,
    state: AlertState,
    resolution: AlertResolution,
) -> Result<(), StoreError> {
    let by = resolution.by.clone();
    end(tx, row, state, resolution)?;
    notices::queue_taken(tx, row, &row.alert.holder, &by)?;
    notices::queue_passed_up_ended(tx, row, &by, None)
}

/// End an alert for good, and tell its raiser and the agent that held it.
fn resolve(
    tx: &Transaction<'_>,
    row: &mut AlertRow,
    state: AlertState,
    resolution: AlertResolution,
) -> Result<(), StoreError> {
    end(tx, row, state, resolution)?;
    notices::queue_ending(tx, row)
}

/// The holder is kept, as who had it when it ended.
fn end(
    tx: &Transaction<'_>,
    row: &mut AlertRow,
    state: AlertState,
    resolution: AlertResolution,
) -> Result<(), StoreError> {
    row.alert.state = state;
    row.alert.resolution = Some(resolution);
    row.alert.snooze = None;
    row.push = None;
    save(tx, row)?;
    tx.prepare_cached("DELETE FROM alert_watches WHERE alert_id=?1")?
        .execute([&row.alert.id])?;
    Ok(())
}

fn withdraw(
    tx: &Transaction<'_>,
    row: &mut AlertRow,
    by: Actor,
    at: &str,
    reason: WithdrawReason,
) -> Result<(), StoreError> {
    resolve(
        tx,
        row,
        AlertState::Withdrawn,
        AlertResolution {
            by,
            at: at.into(),
            option_ids: Vec::new(),
            text: None,
            reason: Some(reason),
        },
    )
}

/// Dismiss a comment's ask the way a client that knows only mentions does.
/// Whether it was still open with the user.
pub(super) fn clear_comment_alert(
    tx: &Transaction<'_>,
    comment_id: &str,
    now: &str,
) -> Result<bool, StoreError> {
    let row = load(tx, &raising::comment_alert_id(comment_id))?;
    let Some(mut row) = row.filter(|row| is_users_open_ask(&row.alert)) else {
        return Ok(false);
    };
    resolve(
        tx,
        &mut row,
        AlertState::Cleared,
        AlertResolution {
            by: Actor::User,
            at: now.into(),
            option_ids: Vec::new(),
            text: None,
            reason: None,
        },
    )?;
    Ok(true)
}

impl AlertEnding {
    /// Whether `by` may end it this way. The user may always; an agent only
    /// what it holds, or its own.
    fn allowed(&self, alert: &Alert, by: &Actor) -> Result<(), AlertRefusal> {
        match (self, by) {
            (Self::Withdraw { .. }, _) if alert.raised_by != *by => Err(AlertRefusal::NotRaiser),
            (Self::Withdraw { .. }, _) | (_, Actor::User) => Ok(()),
            _ => match &alert.holder {
                AlertHolder::Agent { agent_id } if by.agent_id() == Some(agent_id) => Ok(()),
                _ => Err(AlertRefusal::NotHeld),
            },
        }
    }

    fn resolution(
        &self,
        alert: &Alert,
        by: Actor,
        at: &str,
    ) -> Result<(AlertState, AlertResolution), AlertRefusal> {
        let ended = |option_ids, text, reason| AlertResolution {
            by,
            at: at.into(),
            option_ids,
            text,
            reason,
        };
        Ok(match self {
            Self::Answer(answer) => {
                let answer = alert
                    .checked_answer(answer)
                    .map_err(AlertRefusal::Invalid)?;
                (
                    AlertState::Answered,
                    ended(answer.option_ids, answer.text, None),
                )
            }
            Self::Clear { reason } => (
                AlertState::Cleared,
                ended(Vec::new(), checked_reason(reason)?, None),
            ),
            Self::Withdraw { reason } => (
                AlertState::Withdrawn,
                ended(
                    Vec::new(),
                    checked_reason(reason)?,
                    Some(WithdrawReason::ByRaiser),
                ),
            ),
        })
    }
}

fn checked_reason(reason: &Option<String>) -> Result<Option<String>, AlertRefusal> {
    let reason = reason.as_deref().map(str::trim).filter(|it| !it.is_empty());
    let limit = crate::thread::MAX_OPTION_MESSAGE_BYTES;
    match reason {
        Some(reason) if reason.len() > limit => Err(AlertRefusal::Invalid(format!(
            "a reason is at most {limit} bytes"
        ))),
        reason => Ok(reason.map(str::to_string)),
    }
}

/// An alert that has ended is given back only to the user and to an agent it
/// concerns. To any other agent it is an id that does not exist.
fn may_have_back(alert: &Alert, agent_id: Option<&str>) -> Result<(), AlertRefusal> {
    match agent_id {
        Some(agent_id) if !alert.concerns(agent_id) => Err(AlertRefusal::Unknown),
        _ => Ok(()),
    }
}

impl Store {
    #[cfg(test)]
    pub(crate) fn raise_alert(&self, new: NewAlert) -> Result<(), StoreError> {
        self.in_transaction(|tx| raise(tx, new))
    }

    /// Change the user's attention setting while they hold this open alert.
    pub(crate) fn set_alert_snooze(
        &self,
        alert_id: &str,
        snooze: Option<crate::snooze::Snooze>,
    ) -> Result<Alert, StoreError> {
        self.in_transaction(|tx| {
            let mut row = load(tx, alert_id)?.ok_or(AlertRefusal::Unknown)?;
            if !row.is_open() || row.alert.holder != AlertHolder::User {
                return Err(AlertRefusal::Invalid(
                    "Only open alerts you hold can be snoozed".into(),
                )
                .into());
            }
            if row.alert.detached.is_some() && snooze.as_ref().is_some_and(|it| it.until.is_none())
            {
                return Err(
                    AlertRefusal::Invalid("This alert can be snoozed until a time".into()).into(),
                );
            }
            if row.alert.snooze != snooze {
                if snooze.is_some() {
                    // Discard a notification the phone has not yet claimed.
                    row.push = None;
                }
                row.alert.snooze = snooze;
                save(tx, &mut row)?;
            }
            Ok(row.alert)
        })
    }

    /// End an alert, once. The first resolution stands: a retry of the
    /// operation that made it is still `applied`, and anyone else who may have
    /// it gets the standing one back.
    pub(crate) fn end_alert(
        &self,
        alert_id: &str,
        operation_id: &str,
        by: &Actor,
        ending: &AlertEnding,
        now: &str,
    ) -> Result<ResolvedAlert, StoreError> {
        self.in_transaction(|tx| {
            let mut row = load(tx, alert_id)?.ok_or(AlertRefusal::Unknown)?;
            if !row.is_open() {
                may_have_back(&row.alert, by.agent_id())?;
                return Ok(ResolvedAlert {
                    applied: row.operation_id.as_deref() == Some(operation_id),
                    alert: row.alert,
                });
            }
            ending.allowed(&row.alert, by)?;
            let (state, resolution) = ending.resolution(&row.alert, by.clone(), now)?;
            row.operation_id = Some(operation_id.into());
            resolve(tx, &mut row, state, resolution)?;
            Ok(ResolvedAlert {
                alert: row.alert,
                applied: true,
            })
        })
    }

    /// Test-only: leave every alert with the user, as when alerts are off.
    #[cfg(test)]
    pub(crate) fn stop_rerouting_alerts(&self) {
        self.writer.alerts.reroute(false);
    }

    pub(crate) fn load_alert(&self, id: &str) -> Result<Option<Alert>, StoreError> {
        Ok(load(&self.connection(), id)?.map(|row| row.alert))
    }

    /// The key of the project an alert belongs to. It is kept with the alert, so
    /// it is known after the project has left the registry.
    pub(crate) fn alert_project_key(&self, id: &str) -> Result<Option<String>, StoreError> {
        Ok(load(&self.connection(), id)?.map(|row| row.context.project_path))
    }

    #[cfg(test)]
    pub(crate) fn alert_push(&self, id: &str) -> Result<Option<AlertPush>, StoreError> {
        Ok(load(&self.connection(), id)?.and_then(|row| row.push))
    }

    #[cfg(test)]
    pub(crate) fn migrate_one_alert_batch(&self) -> Result<bool, StoreError> {
        self.in_transaction(migrate::migrate_batch)
    }

    /// What every open does to the alerts of a store that is already open.
    #[cfg(test)]
    pub(crate) fn catch_up_alerts(&self) -> Result<(), StoreError> {
        migrate::migrate(&self.writer)
    }

    /// The agent's last turn failed without the agent ending it.
    pub(crate) fn turn_failed(
        &self,
        owner_id: &str,
        agent_id: &str,
        said: &str,
    ) -> Result<(), StoreError> {
        let now = super::now_rfc3339();
        self.in_transaction(|tx| conditions::turn_failed(tx, owner_id, agent_id, said, &now))
    }

    /// Whether Build has an alert, or had one the user cleared, for a failure
    /// this agent has not come back from.
    pub(crate) fn failure_is_alerted(&self, agent_id: &str) -> Result<bool, StoreError> {
        conditions::failure_stands(&self.connection(), agent_id)
    }

    /// The agent's last turn stopped at a usage limit.
    pub(crate) fn usage_exhausted(
        &self,
        owner_id: &str,
        agent_id: &str,
        said: &str,
    ) -> Result<(), StoreError> {
        let now = super::now_rfc3339();
        self.in_transaction(|tx| conditions::usage_exhausted(tx, owner_id, agent_id, said, &now))
    }

    /// A turn succeeded, or the agent runs on another model or account now.
    pub(crate) fn usage_restored(&self, agent_id: &str) -> Result<(), StoreError> {
        if !conditions::usage_is_exhausted(&self.connection(), agent_id)? {
            return Ok(());
        }
        let now = super::now_rfc3339();
        self.in_transaction(|tx| conditions::usage_restored(tx, agent_id, &now))
    }

    /// [`ReadTransaction::alerts_carried`], outside a transaction.
    pub(crate) fn alerts_carried(
        &self,
        source_id: &str,
        items: &[&str],
    ) -> Result<CarriedAlerts, StoreError> {
        ReadTransaction::new(&self.connection()).alerts_carried(source_id, items)
    }

    /// [`ReadTransaction::users_alerts_on_task`], outside a transaction.
    pub(crate) fn users_alerts_on_task(&self, task_id: &str) -> Result<u64, StoreError> {
        ReadTransaction::new(&self.connection()).users_alerts_on_task(task_id)
    }

    /// Whether an ask this agent raised, in its thread or on a task, is open.
    pub(crate) fn agent_has_open_ask(&self, agent_id: &str) -> Result<bool, StoreError> {
        Ok(self
            .connection()
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM alerts WHERE state='open'
                 AND json_extract(record,'$.kind')='ask'
                 AND json_extract(record,'$.raised_by.agent_id')=?1)",
            )?
            .query_row([agent_id], |row| row.get(0))?)
    }

    /// Whether the user has commented on this task after `at`.
    pub(crate) fn user_commented_since(&self, task_id: &str, at: &str) -> Result<bool, StoreError> {
        Ok(self
            .connection()
            .prepare_cached(
                "SELECT EXISTS(SELECT 1 FROM tracker_comments WHERE task_id=?1 AND created_at>?2
                 AND CASE WHEN json_valid(record) THEN json_extract(record,'$.author.kind')='user' END)",
            )?
            .query_row([task_id, at], |row| row.get(0))?)
    }
}

/// Note that the user is deleting this conversation owner, such as a
/// workspace's run, so the alerts of its agents go with them. Without it their
/// alerts stay open. It is part of the delete, so one that fails leaves none.
pub(in crate::store) fn note_user_removal_of_owner(
    tx: &Transaction<'_>,
    owner_id: &str,
) -> Result<(), StoreError> {
    tx.prepare_cached(
        "INSERT OR IGNORE INTO alert_agent_removals SELECT id FROM agents WHERE owner_id=?1",
    )?
    .execute([owner_id])?;
    Ok(())
}

/// Note that the user asked for this agent to go, as
/// [`note_user_removal_of_owner`] does for all of an owner's.
pub(in crate::store) fn note_user_removal(
    tx: &Transaction<'_>,
    agent_id: &str,
) -> Result<(), StoreError> {
    tx.prepare_cached("INSERT OR IGNORE INTO alert_agent_removals VALUES(?1)")?
        .execute([agent_id])?;
    Ok(())
}

impl ReadTransaction<'_> {
    /// Whether this agent gets what is raised on `source_id`, an agent or a
    /// task, when the user does not.
    pub(crate) fn owns_alert_source(
        &self,
        agent_id: &str,
        source_id: &str,
    ) -> Result<bool, StoreError> {
        Ok(venue::owner_of(self.connection(), source_id)?.as_deref() == Some(agent_id))
    }

    /// The alert each of these messages of one agent, or comments of one task,
    /// carries, open or ended, by the message's or comment's id.
    pub(crate) fn alerts_carried(
        &self,
        source_id: &str,
        items: &[&str],
    ) -> Result<CarriedAlerts, StoreError> {
        let mut statement = self.connection().prepare_cached(&format!(
            "SELECT {COLUMNS} FROM alerts WHERE source_id=?1 AND source_item=?2"
        ))?;
        let mut carried = CarriedAlerts::new();
        for item in items {
            let row = statement
                .query_row([source_id, item], AlertRow::decode)
                .optional()?;
            if let Some(row) = row {
                carried.insert((*item).to_owned(), read_row(row)?.alert);
            }
        }
        Ok(carried)
    }

    /// How many open alerts the user holds that were raised on this task.
    pub(crate) fn users_alerts_on_task(&self, task_id: &str) -> Result<u64, StoreError> {
        let count: i64 = self
            .connection()
            .prepare_cached(&format!("SELECT {}", users_open_on_source("?1")))?
            .query_row([task_id], |row| row.get(0))?;
        Ok(count as u64)
    }
}

/// An ask is what a client that knows only mentions can show.
fn is_users_open_ask(alert: &Alert) -> bool {
    alert.state == AlertState::Open
        && alert.kind == AlertKind::Ask
        && alert.holder == AlertHolder::User
}
