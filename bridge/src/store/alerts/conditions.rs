//! Alerts Build raises itself. Each stands for a condition that begins and
//! ends, and Build takes its alert back when the condition ends. Clearing one
//! does not raise it again until the condition has ended and come back.

use super::super::StoreError;
use super::{load, migrate, raise, venue, withdraw, NewAlert};
use crate::agent::Agent;
use crate::alert::{AlertDraft, AlertKind, AlertSource, CheckedAlertDraft, WithdrawReason};
use crate::thread::{ThreadEvent, ThreadEventKind, ThreadItem};
use crate::tracker::{Actor, CLOSED_STATUS, DONE_STATUS};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

pub(super) const TABLES: &str = "
CREATE TABLE IF NOT EXISTS alert_conditions (
 subject TEXT NOT NULL,
 kind TEXT NOT NULL,
 episode INTEGER NOT NULL,
 active INTEGER NOT NULL,
 since TEXT NOT NULL,
 cause TEXT,
 PRIMARY KEY(subject, kind)
) WITHOUT ROWID;";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Condition {
    Crashed,
    StartFailed,
    UsageExhausted,
    ReviewUndelivered,
    ReviewWaits,
    HandsOn,
}

impl Condition {
    fn as_str(self) -> &'static str {
        match self {
            Self::Crashed => "crashed",
            Self::StartFailed => "start-failed",
            Self::UsageExhausted => "usage-exhausted",
            Self::ReviewUndelivered => "review-undelivered",
            Self::ReviewWaits => "review-waits",
            Self::HandsOn => "hands-on",
        }
    }

    /// The work itself is the user's, so they hold it whatever the level.
    fn assigned_to_user(self) -> bool {
        matches!(self, Self::ReviewWaits | Self::HandsOn)
    }

    fn draft(self, said: &str) -> Option<CheckedAlertDraft> {
        let kind = if self.assigned_to_user() {
            AlertKind::Ask
        } else {
            AlertKind::Update
        };
        AlertDraft {
            kind,
            text: None,
            options: Vec::new(),
            multi_select: None,
        }
        .checked(said)
        .ok()
    }

    /// Whether this event shows that the agent came back from it.
    fn ended_by(self, event: ThreadEventKind) -> bool {
        match event {
            ThreadEventKind::Done => matches!(self, Self::Crashed | Self::UsageExhausted),
            ThreadEventKind::SessionStarted | ThreadEventKind::RunStarted => self == Self::Crashed,
            _ => false,
        }
    }

    fn alert_id(self, subject: &str, episode: i64) -> String {
        format!("al-{}-{subject}-{episode}", self.as_str())
    }
}

/// What a condition is about, and where its alert goes.
struct Subject<'a> {
    id: &'a str,
    source: AlertSource,
    project_path: String,
}

struct Episode {
    number: i64,
    active: bool,
    since: String,
}

fn episode(
    conn: &Connection,
    subject: &str,
    condition: Condition,
) -> Result<Option<Episode>, StoreError> {
    Ok(conn
        .prepare_cached(
            "SELECT episode,active,since FROM alert_conditions WHERE subject=?1 AND kind=?2",
        )?
        .query_row([subject, condition.as_str()], |row| {
            Ok(Episode {
                number: row.get(0)?,
                active: row.get(1)?,
                since: row.get(2)?,
            })
        })
        .optional()?)
}

fn begin(
    tx: &Transaction<'_>,
    subject: Subject<'_>,
    condition: Condition,
    said: &str,
    now: &str,
) -> Result<(), StoreError> {
    let last = episode(tx, subject.id, condition)?;
    if last.as_ref().is_some_and(|last| last.active) {
        return Ok(());
    }
    let Some(draft) = condition.draft(said) else {
        return Ok(());
    };
    let number = last.map_or(1, |last| last.number + 1);
    tx.prepare_cached("INSERT OR REPLACE INTO alert_conditions VALUES(?1,?2,?3,1,?4,NULL)")?
        .execute(params![subject.id, condition.as_str(), number, now])?;
    // A failure from before alerts is on its row already and is not news.
    if !condition.assigned_to_user() && migrate::migrating(tx)? {
        return Ok(());
    }
    raise(
        tx,
        NewAlert {
            id: condition.alert_id(subject.id, number),
            source: subject.source,
            project_path: subject.project_path,
            thread_id: None,
            raised_by: Actor::Build,
            draft,
            body: Some(said.into()),
            assigned_to_user: condition.assigned_to_user(),
            created_at: now.into(),
        },
    )
}

fn end(
    tx: &Transaction<'_>,
    subject: &str,
    condition: Condition,
    now: &str,
) -> Result<(), StoreError> {
    let Some(last) = episode(tx, subject, condition)?.filter(|last| last.active) else {
        return Ok(());
    };
    tx.prepare_cached("UPDATE alert_conditions SET active=0 WHERE subject=?1 AND kind=?2")?
        .execute([subject, condition.as_str()])?;
    let row = load(tx, &condition.alert_id(subject, last.number))?;
    match row.filter(|row| row.is_open()) {
        Some(mut row) => {
            let ended = WithdrawReason::ConditionEnded;
            withdraw(tx, &mut row, Actor::Build, now, ended)
        }
        None => Ok(()),
    }
}

/// Agents this transaction removed can neither fail nor recover any more. What
/// Build raised about them stays with whoever holds it.
pub(super) fn forget_removed_agents(tx: &Transaction<'_>) -> Result<(), StoreError> {
    tx.prepare_cached(
        "DELETE FROM alert_conditions WHERE subject IN(
          SELECT agent_id FROM temp.sync_device_agent_touches
          WHERE agent_id NOT IN(SELECT id FROM agents))",
    )?
    .execute([])?;
    Ok(())
}

fn forget(tx: &Transaction<'_>, subject: &str) -> Result<(), StoreError> {
    tx.prepare_cached("DELETE FROM alert_conditions WHERE subject=?1")?
        .execute([subject])?;
    Ok(())
}

fn agent_subject<'a>(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent_id: &'a str,
) -> Result<Subject<'a>, StoreError> {
    Ok(Subject {
        id: agent_id,
        source: AlertSource::Agent {
            entity_id: owner_id.into(),
            agent_id: agent_id.into(),
            message_id: None,
        },
        project_path: venue::project_path(tx, owner_id)?,
    })
}

/// A failure or a start joined the agent's thread.
pub(super) fn event_inserted(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent_id: &str,
    event: &ThreadEvent,
) -> Result<(), StoreError> {
    if event.is_a_crash() {
        let said = event.summary.as_deref().unwrap_or_default();
        return turn_failed(tx, owner_id, agent_id, said, &event.created_at);
    }
    if Condition::Crashed.ended_by(event.event) {
        end(tx, agent_id, Condition::Crashed, &event.created_at)?;
    }
    Ok(())
}

/// The agent's own row says whether its last start failed and whether it works.
pub(in crate::store) fn agent_written(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent: &Agent,
) -> Result<(), StoreError> {
    if agent.start_error.is_none() && !troubled(tx, &agent.id)? {
        return Ok(());
    }
    let limited = cause_of(tx, &agent.id, Condition::UsageExhausted)?;
    if limited.is_some_and(|limited| limited != model_of(agent)) {
        usage_restored(tx, &agent.id, &super::super::now_rfc3339())?;
    }
    match &agent.start_error {
        // The work was already over, so nothing is wrong with the agent.
        Some(why) if why == crate::agent::START_DECLINED_SESSION_OVER => {}
        Some(why) => {
            let subject = agent_subject(tx, owner_id, &agent.id)?;
            let now = super::super::now_rfc3339();
            begin(tx, subject, Condition::StartFailed, why, &now)?;
        }
        None => end(
            tx,
            &agent.id,
            Condition::StartFailed,
            &super::super::now_rfc3339(),
        )?,
    }
    let Some(working_since) = &agent.working_since else {
        return Ok(());
    };
    // The crash is written while the turn it ended still looks like work.
    let crash = episode(tx, &agent.id, Condition::Crashed)?.filter(|crash| crash.active);
    match crash {
        Some(crash) if later(working_since, &crash.since) => {
            end(tx, &agent.id, Condition::Crashed, working_since)
        }
        _ => Ok(()),
    }
}

/// Whether anything is wrong with it. Agents are written far more often than
/// they fail, so this one read is all a healthy one costs.
fn troubled(tx: &Transaction<'_>, agent_id: &str) -> Result<bool, StoreError> {
    Ok(tx
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM alert_conditions WHERE subject=?1 AND active=1)",
        )?
        .query_row([agent_id], |row| row.get(0))?)
}

/// The provider and model a usage limit belongs to; effort does not change it.
fn model_of(agent: &Agent) -> String {
    let model = agent.choice.model.as_deref().unwrap_or_default();
    format!("{:?}:{model}", agent.choice.provider)
}

/// What a standing condition came from: the model a usage limit was reached
/// on, or the hand-off that failed.
fn cause_of(
    tx: &Transaction<'_>,
    subject: &str,
    condition: Condition,
) -> Result<Option<String>, StoreError> {
    let cause = tx
        .prepare_cached(
            "SELECT cause FROM alert_conditions WHERE subject=?1 AND kind=?2 AND active=1",
        )?
        .query_row([subject, condition.as_str()], |row| row.get(0))
        .optional()?;
    Ok(cause.flatten())
}

fn note_cause(
    tx: &Transaction<'_>,
    subject: &str,
    condition: Condition,
    cause: &str,
) -> Result<(), StoreError> {
    tx.prepare_cached(
        "UPDATE alert_conditions SET cause=?3 WHERE subject=?1 AND kind=?2 AND cause IS NOT ?3",
    )?
    .execute([subject, condition.as_str(), cause])?;
    Ok(())
}

fn later(at: &str, than: &str) -> bool {
    use crate::session_summary::message_millis;
    message_millis(at) > message_millis(than)
}

fn or_else<'a>(said: &'a str, fallback: &'a str) -> &'a str {
    if said.trim().is_empty() {
        fallback
    } else {
        said
    }
}

pub(super) fn usage_is_exhausted(conn: &Connection, agent_id: &str) -> Result<bool, StoreError> {
    let limited = episode(conn, agent_id, Condition::UsageExhausted)?;
    Ok(limited.is_some_and(|limited| limited.active))
}

pub(super) fn failure_stands(conn: &Connection, agent_id: &str) -> Result<bool, StoreError> {
    let crash = episode(conn, agent_id, Condition::Crashed)?;
    Ok(crash.is_some_and(|crash| crash.active) || usage_is_exhausted(conn, agent_id)?)
}

/// The agent's turn ended without the agent ending it: its process went, or its
/// provider refused the turn. An agent that reports failure itself stays quiet
/// here, because its own report says so.
pub(super) fn turn_failed(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent_id: &str,
    said: &str,
    now: &str,
) -> Result<(), StoreError> {
    // A turn that died at a usage limit is that condition, not a crash.
    if usage_is_exhausted(tx, agent_id)? {
        return Ok(());
    }
    let subject = agent_subject(tx, owner_id, agent_id)?;
    let said = or_else(said, "The agent stopped unexpectedly.");
    begin(tx, subject, Condition::Crashed, said, now)
}

pub(super) fn usage_exhausted(
    tx: &Transaction<'_>,
    owner_id: &str,
    agent_id: &str,
    said: &str,
    now: &str,
) -> Result<(), StoreError> {
    let stored: Option<String> = tx
        .prepare_cached("SELECT record FROM agents WHERE id=?1")?
        .query_row([agent_id], |row| row.get(0))
        .optional()?;
    let Some(agent) = stored.and_then(|raw| serde_json::from_str::<Agent>(&raw).ok()) else {
        return Ok(());
    };
    // The failed turn may have been written before the limit it died at.
    end(tx, agent_id, Condition::Crashed, now)?;
    let subject = agent_subject(tx, owner_id, agent_id)?;
    let said = or_else(said, "This agent has reached its usage limit.");
    begin(tx, subject, Condition::UsageExhausted, said, now)?;
    note_cause(tx, agent_id, Condition::UsageExhausted, &model_of(&agent))
}

pub(super) fn usage_restored(
    tx: &Transaction<'_>,
    agent_id: &str,
    now: &str,
) -> Result<(), StoreError> {
    end(tx, agent_id, Condition::UsageExhausted, now)
}

/// What a task's own row and its review say.
struct TaskFacts {
    project_path: String,
    number: i64,
    unfinished: bool,
    users: bool,
    /// The review's status. `None` when the task is not a review.
    review: Option<String>,
}

const TASK_FACTS: &str = "
SELECT task.project_key, task.number,
 task.status NOT IN (?2,?3) AND task.state<>'closed',
 COALESCE(json_extract(task.record,'$.assignee.kind'),'')='user',
 CASE WHEN review.task_id IS NOT NULL THEN COALESCE(
  json_extract(review.record,'$.pull_request.status'),json_extract(review.record,'$.state'),'') END
FROM tracker_tasks AS task LEFT JOIN reviews AS review ON review.task_id=task.id
WHERE task.id=?1";

fn task_facts(tx: &Transaction<'_>, task_id: &str) -> Result<Option<TaskFacts>, StoreError> {
    Ok(tx
        .prepare_cached(TASK_FACTS)?
        .query_row(params![task_id, DONE_STATUS, CLOSED_STATUS], |row| {
            Ok(TaskFacts {
                project_path: row.get(0)?,
                number: row.get(1)?,
                unfinished: row.get(2)?,
                users: row.get(3)?,
                review: row.get(4)?,
            })
        })
        .optional()?)
}

impl TaskFacts {
    fn review_waits(&self) -> Standing {
        let waits = self.review.as_deref() == Some("open");
        Standing::when(
            self.unfinished && self.users && waits,
            "This review is waiting for you.",
        )
    }

    fn hands_on(&self) -> Standing {
        Standing::when(
            self.unfinished && self.users && self.review.is_none(),
            "This task is assigned to you.",
        )
    }

    fn review_is_active(&self) -> bool {
        let status = self.review.as_deref();
        self.unfinished && matches!(status, Some("open" | "changes_requested" | "approved"))
    }

    fn source(&self, task_id: &str) -> AlertSource {
        AlertSource::Task {
            task_id: task_id.into(),
            number: self.number as u64,
            comment_id: None,
        }
    }
}

/// How a condition stands now.
enum Standing {
    Holds {
        said: String,
        cause: Option<String>,
    },
    /// These are being tried again. A failure of one of them still stands.
    Retrying(Vec<String>),
    Over,
}

impl Standing {
    fn when(holds: bool, said: &str) -> Self {
        if holds {
            Self::Holds {
                said: said.into(),
                cause: None,
            }
        } else {
            Self::Over
        }
    }

    /// The first hand-off that failed is the one to tell the user about.
    fn of(handoffs: Vec<Handoff>, fallback: &str) -> Self {
        if let Some(failed) = handoffs.iter().find(|it| it.failed) {
            return Self::Holds {
                said: or_else(&failed.error, fallback).into(),
                cause: Some(failed.id.clone()),
            };
        }
        Self::Retrying(handoffs.into_iter().map(|it| it.id).collect())
    }
}

/// Work on its way to an agent that has not arrived.
struct Handoff {
    id: String,
    failed: bool,
    error: String,
    /// Who it was for, once Build has chosen or made them.
    agent_id: Option<String>,
}

/// Only the newest hand-off counts: what replaced a failed one is what matters.
const NEWEST_START: &str = "
SELECT id, state, COALESCE(json_extract(record,'$.error'),''),
 json_extract(record,'$.reservation.agent_id')
FROM tracker_delivery_intents WHERE task_id=?1 ORDER BY generation DESC LIMIT 1";

/// A verdict counts until the revision after it.
const NEWEST_VERDICT: &str = "
SELECT comment_id, CASE WHEN json_extract(record,'$.revision')>=COALESCE(
  (SELECT MAX(number) FROM review_snapshots WHERE task_id=?1),0) THEN state ELSE 'superseded' END,
 COALESCE(json_extract(record,'$.error'),''), NULL
FROM review_verdict_deliveries WHERE task_id=?1 ORDER BY created_at DESC, comment_id DESC LIMIT 1";

const NEWEST_REVISION: &str = "
SELECT snapshot_id, state, COALESCE(error,''), recipient_agent_id
FROM review_revision_dispatches WHERE task_id=?1 ORDER BY number DESC LIMIT 1";

/// The task's newest hand-off of one kind, unless it arrived or was given up.
fn handoff(
    tx: &Transaction<'_>,
    newest: &str,
    task_id: &str,
) -> Result<Option<Handoff>, StoreError> {
    let found = tx
        .prepare_cached(newest)?
        .query_row([task_id], |row| {
            let state: String = row.get(1)?;
            let over = matches!(state.as_str(), "delivered" | "cancelled" | "superseded");
            Ok((!over).then_some(Handoff {
                id: row.get(0)?,
                failed: state == "failed",
                error: row.get(2)?,
                agent_id: row.get(3)?,
            }))
        })
        .optional()?;
    Ok(found.flatten())
}

fn undelivered(
    tx: &Transaction<'_>,
    task_id: &str,
    facts: &TaskFacts,
) -> Result<Standing, StoreError> {
    if !facts.review_is_active() {
        return Ok(Standing::Over);
    }
    let verdict = handoff(tx, NEWEST_VERDICT, task_id)?;
    let revision = handoff(tx, NEWEST_REVISION, task_id)?;
    let handoffs = verdict.into_iter().chain(revision).collect();
    Ok(Standing::of(
        handoffs,
        "This review could not be delivered.",
    ))
}

/// Bring every task this transaction touched in step with its conditions.
pub(super) fn settle_tasks(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let touched = tx
        .prepare_cached("SELECT task_id FROM temp.sync_task_touches")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for task_id in touched {
        settle_task(tx, &task_id)?;
    }
    Ok(())
}

pub(super) fn settle_task(tx: &Transaction<'_>, task_id: &str) -> Result<(), StoreError> {
    let Some(facts) = task_facts(tx, task_id)? else {
        return forget(tx, task_id);
    };
    for (condition, standing) in [
        (Condition::ReviewWaits, facts.review_waits()),
        (Condition::HandsOn, facts.hands_on()),
        (
            Condition::ReviewUndelivered,
            undelivered(tx, task_id, &facts)?,
        ),
    ] {
        settle(tx, task_id, condition, standing, || {
            Ok((facts.source(task_id), facts.project_path.clone()))
        })?;
    }
    settle_start(tx, task_id, &facts)
}

/// Work assigned to an agent that never reached one. Its place is the agent,
/// or the task when Build had none to give it to.
fn settle_start(tx: &Transaction<'_>, task_id: &str, facts: &TaskFacts) -> Result<(), StoreError> {
    let start = handoff(tx, NEWEST_START, task_id)?.filter(|_| facts.unfinished);
    let agent_id = start.as_ref().and_then(|start| start.agent_id.clone());
    let standing = Standing::of(
        start.into_iter().collect(),
        "The agent for this task could not start.",
    );
    settle(tx, task_id, Condition::StartFailed, standing, || {
        if let Some(agent_id) = &agent_id {
            if let Some(owner_id) = owner_of(tx, agent_id)? {
                let agent = agent_subject(tx, &owner_id, agent_id)?;
                return Ok((agent.source, agent.project_path));
            }
        }
        Ok((facts.source(task_id), facts.project_path.clone()))
    })
}

/// Tasks that a condition may hold for, and subjects one is recorded for.
const STANDING_TASKS: &str = "
SELECT id FROM tracker_tasks WHERE status NOT IN(?1,?2) AND state<>'closed'
UNION SELECT subject FROM alert_conditions WHERE active=1 AND subject NOT IN(SELECT id FROM agents)";

const TROUBLED_AGENTS: &str = "
SELECT id,owner_id,record FROM agents
WHERE id IN(SELECT subject FROM alert_conditions WHERE active=1)
 OR CASE WHEN json_valid(record) THEN json_extract(record,'$.start_error') IS NOT NULL END";

/// Bring every condition in step with rows an older bridge wrote.
pub(super) fn catch_up(tx: &Transaction<'_>) -> Result<(), StoreError> {
    let tasks = tx
        .prepare_cached(STANDING_TASKS)?
        .query_map([DONE_STATUS, CLOSED_STATUS], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for task_id in &tasks {
        settle_task(tx, task_id)?;
    }
    let agents = tx
        .prepare_cached(TROUBLED_AGENTS)?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<Vec<(String, String, String)>, _>>()?;
    for (agent_id, owner_id, record) in &agents {
        if let Ok(agent) = serde_json::from_str::<Agent>(record) {
            agent_written(tx, owner_id, &agent)?;
        }
        for condition in [Condition::Crashed, Condition::UsageExhausted] {
            end_if_recovered(tx, agent_id, condition)?;
        }
    }
    Ok(())
}

/// End a failure that the agent's own thread shows it came back from.
fn end_if_recovered(
    tx: &Transaction<'_>,
    agent_id: &str,
    condition: Condition,
) -> Result<(), StoreError> {
    let failed = episode(tx, agent_id, condition)?.filter(|failed| failed.active);
    let Some(failed) = failed else {
        return Ok(());
    };
    match recovery_after(tx, agent_id, condition, &failed.since)? {
        Some(at) => end(tx, agent_id, condition, &at),
        None => Ok(()),
    }
}

/// Read from the newest item back to the failure, and no further.
fn recovery_after(
    tx: &Transaction<'_>,
    agent_id: &str,
    condition: Condition,
    since: &str,
) -> Result<Option<String>, StoreError> {
    let mut newest_first = tx
        .prepare_cached("SELECT item FROM thread_items WHERE agent_id=?1 ORDER BY sequence DESC")?;
    let mut rows = newest_first.query([agent_id])?;
    while let Some(row) = rows.next()? {
        let Ok(item) = serde_json::from_str::<ThreadItem>(&row.get::<_, String>(0)?) else {
            continue;
        };
        let (at, recovered) = match &item {
            ThreadItem::Message(message) => (&message.created_at, message.done),
            ThreadItem::Event(event) => (&event.created_at, condition.ended_by(event.event)),
        };
        if !later(at, since) {
            return Ok(None);
        }
        if recovered {
            return Ok(Some(at.clone()));
        }
    }
    Ok(None)
}

fn owner_of(tx: &Transaction<'_>, agent_id: &str) -> Result<Option<String>, StoreError> {
    Ok(tx
        .prepare_cached("SELECT owner_id FROM agents WHERE id=?1")?
        .query_row([agent_id], |row| row.get(0))
        .optional()?)
}

/// Raise or take back one of a task's conditions, as it stands now.
fn settle(
    tx: &Transaction<'_>,
    task_id: &str,
    condition: Condition,
    standing: Standing,
    place: impl FnOnce() -> Result<(AlertSource, String), StoreError>,
) -> Result<(), StoreError> {
    let now = super::super::now_rfc3339();
    match standing {
        Standing::Holds { said, cause } => {
            let (source, project_path) = place()?;
            let subject = Subject {
                id: task_id,
                source,
                project_path,
            };
            begin(tx, subject, condition, &said, &now)?;
            match cause {
                Some(cause) => note_cause(tx, task_id, condition, &cause),
                None => Ok(()),
            }
        }
        Standing::Retrying(handoffs)
            if cause_of(tx, task_id, condition)?.is_some_and(|it| handoffs.contains(&it)) =>
        {
            Ok(())
        }
        Standing::Retrying(_) | Standing::Over => end(tx, task_id, condition, &now),
    }
}
