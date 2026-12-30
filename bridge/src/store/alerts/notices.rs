//! What agents are owed about an alert, queued in the transaction that made it
//! due. A row leaves only once its notice is stored in the agent's thread, so a
//! restart neither loses one nor sends it twice.

use super::super::{Store, StoreError};
use super::{load, venue, AlertRow};
use crate::alert::{Alert, AlertHolder, AlertKind, AlertNoticeReceipt, AlertState};
use crate::tracker::Actor;
use rusqlite::{params, OptionalExtension, Transaction};
use std::collections::BTreeSet;

/// Why an agent is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AlertNoticeKind {
    /// Its ask was answered or dismissed, or it stands in for a raiser that is
    /// gone.
    Resolved,
    /// It was given the alert.
    Handed,
    /// The alert it held ended, or went back to the user.
    Taken,
}

impl AlertNoticeKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Resolved => "resolved",
            Self::Handed => "handed",
            Self::Taken => "taken",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AlertNotice {
    pub seq: i64,
    pub agent_id: String,
    pub alert: Alert,
    pub kind: AlertNoticeKind,
}

impl AlertNotice {
    /// What the message carrying this notice settles.
    pub(crate) fn receipt(&self) -> AlertNoticeReceipt {
        AlertNoticeReceipt::Notice {
            seq: self.seq,
            holding: (self.kind != AlertNoticeKind::Resolved).then(|| self.alert.id.clone()),
        }
    }
}

fn queue(
    tx: &Transaction<'_>,
    alert_id: &str,
    agent_id: &str,
    kind: AlertNoticeKind,
) -> Result<(), StoreError> {
    tx.prepare_cached(
        "INSERT OR IGNORE INTO alert_notices(alert_id,agent_id,kind) VALUES(?1,?2,?3)",
    )?
    .execute(params![alert_id, agent_id, kind.as_str()])?;
    Ok(())
}

/// Forget a notice that has not been sent. Whether there was one.
fn unqueue(
    tx: &Transaction<'_>,
    alert_id: &str,
    agent_id: &str,
    kind: AlertNoticeKind,
) -> Result<bool, StoreError> {
    let forgotten = tx
        .prepare_cached("DELETE FROM alert_notices WHERE alert_id=?1 AND agent_id=?2 AND kind=?3")?
        .execute(params![alert_id, agent_id, kind.as_str()])?;
    Ok(forgotten != 0)
}

/// The alert moved from `before` to its holder now.
pub(super) fn queue_handover(
    tx: &Transaction<'_>,
    row: &AlertRow,
    before: &AlertHolder,
    changed_by: &Actor,
) -> Result<(), StoreError> {
    queue_taken(tx, row, before, changed_by)?;
    let AlertHolder::Agent { agent_id } = &row.alert.holder else {
        return Ok(());
    };
    if !unqueue(tx, &row.alert.id, agent_id, AlertNoticeKind::Taken)? {
        queue(tx, &row.alert.id, agent_id, AlertNoticeKind::Handed)?;
    }
    Ok(())
}

/// Tell an agent that what it held is no longer with it. One never told that
/// it had the alert has nothing to take back.
pub(super) fn queue_taken(
    tx: &Transaction<'_>,
    row: &AlertRow,
    holder: &AlertHolder,
    changed_by: &Actor,
) -> Result<(), StoreError> {
    let Some(agent_id) = holder.told_when_taken(changed_by) else {
        return Ok(());
    };
    if unqueue(tx, &row.alert.id, agent_id, AlertNoticeKind::Handed)?
        || !venue::available(tx, agent_id)?
    {
        return Ok(());
    }
    queue(tx, &row.alert.id, agent_id, AlertNoticeKind::Taken)
}

/// Tell whoever is owed an ending. One agent due it twice is told once, as the
/// raiser, because that notice carries the answer.
pub(super) fn queue_ending(tx: &Transaction<'_>, row: &AlertRow) -> Result<(), StoreError> {
    let Some(resolution) = &row.alert.resolution else {
        return Ok(());
    };
    let recipient = raisers_side(tx, row)?.filter(|id| resolution.by.agent_id() != Some(id));
    if let Some(agent_id) = &recipient {
        queue(tx, &row.alert.id, agent_id, AlertNoticeKind::Resolved)?;
        if matches!(&row.alert.holder, AlertHolder::Agent { agent_id: holder } if holder == agent_id)
        {
            unqueue(tx, &row.alert.id, agent_id, AlertNoticeKind::Handed)?;
            return queue_passed_up_ended(tx, row, &resolution.by, recipient.as_deref());
        }
    }
    queue_taken(tx, row, &row.alert.holder, &resolution.by)?;
    queue_passed_up_ended(tx, row, &resolution.by, recipient.as_deref())
}

/// The agent has acted on what it was given, so it need not be told of it.
pub(super) fn forget_handed(
    tx: &Transaction<'_>,
    alert_id: &str,
    agent_id: &str,
) -> Result<(), StoreError> {
    unqueue(tx, alert_id, agent_id, AlertNoticeKind::Handed).map(|_| ())
}

/// Tell each agent that passed the alert up how it ended, except the one that
/// ended it and one that hears it as the raiser's stand-in.
pub(super) fn queue_passed_up_ended(
    tx: &Transaction<'_>,
    row: &AlertRow,
    ended_by: &Actor,
    told: Option<&str>,
) -> Result<(), StoreError> {
    for surfacer in &row.alert.surfaced {
        let agent_id = surfacer.agent_id.as_str();
        let knows = ended_by.agent_id() == Some(agent_id) || told == Some(agent_id);
        if !knows && venue::available(tx, agent_id)? {
            queue(tx, &row.alert.id, agent_id, AlertNoticeKind::Taken)?;
        }
    }
    Ok(())
}

/// The agent an answer or a dismissal goes to: the raiser, or the nearest agent
/// above it that can still be told.
fn raisers_side(tx: &Transaction<'_>, row: &AlertRow) -> Result<Option<String>, StoreError> {
    first_available(tx, raiser_and_owners(tx, row)?)
}

/// Who stands in for an agent that could not be told. Only those above it, so
/// a notice nobody can be given comes to an end.
fn stand_in(
    tx: &Transaction<'_>,
    row: &AlertRow,
    gone: &str,
) -> Result<Option<String>, StoreError> {
    let mut candidates = raiser_and_owners(tx, row)?;
    if let Some(at) = candidates.iter().position(|id| id == gone) {
        candidates.drain(..=at);
    }
    first_available(tx, candidates)
}

fn first_available(
    tx: &Transaction<'_>,
    candidates: Vec<String>,
) -> Result<Option<String>, StoreError> {
    for candidate in candidates {
        if venue::available(tx, &candidate)? {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

/// Everyone the ending may go to, nearest first and each once. Empty when it is
/// not owed to an agent.
fn raiser_and_owners(tx: &Transaction<'_>, row: &AlertRow) -> Result<Vec<String>, StoreError> {
    let alert = &row.alert;
    let said = alert.resolution.as_ref().and_then(|it| it.text.as_ref());
    let due = match alert.state {
        AlertState::Answered => true,
        AlertState::Cleared => alert.kind == AlertKind::Ask && alert.raised_by != Actor::Build,
        AlertState::Open | AlertState::Withdrawn => false,
    };
    if !due {
        return Ok(Vec::new());
    }
    let project = venue::Project::read(tx, &row.context.project_path)?;
    let mut candidates = match &alert.raised_by {
        Actor::User => return Ok(Vec::new()),
        // Only words on an ask Build raised before #533 are for anyone: the
        // task's filer.
        Actor::Build if said.is_none() => return Ok(Vec::new()),
        Actor::Build => match project.standing(&alert.source, &alert.raised_by)? {
            Some(standing) => standing.owners(),
            None => return Ok(Vec::new()),
        },
        Actor::Agent { agent_id } => {
            let mut above = row.context.raiser_owners.clone();
            above.insert(0, agent_id.clone());
            above
        }
    };
    candidates.extend(project.agent());
    let mut met = BTreeSet::new();
    candidates.retain(|id| met.insert(id.clone()));
    Ok(candidates)
}

impl Store {
    /// The next notices agents are owed past `after`, oldest first.
    pub(crate) fn alert_notices(
        &self,
        kind: AlertNoticeKind,
        after: i64,
    ) -> Result<Vec<AlertNotice>, StoreError> {
        self.with_read(|read| {
            let connection = read.connection();
            let mut statement = connection.prepare_cached(
                "SELECT seq,alert_id,agent_id FROM alert_notices WHERE kind=?1 AND seq>?2 \
                 ORDER BY seq LIMIT 64",
            )?;
            let due = statement
                .query_map(params![kind.as_str(), after], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<Result<Vec<(i64, String, String)>, _>>()?;
            let mut notices = Vec::with_capacity(due.len());
            for (seq, alert_id, agent_id) in due {
                if let Some(row) = load(connection, &alert_id)? {
                    notices.push(AlertNotice {
                        seq,
                        agent_id,
                        alert: row.alert,
                        kind,
                    });
                }
            }
            Ok(notices)
        })?
    }

    /// Every open alert this agent holds, oldest first.
    pub(crate) fn alerts_held_by(&self, agent_id: &str) -> Result<Vec<Alert>, StoreError> {
        self.with_read(|read| {
            let connection = read.connection();
            let held = connection
                .prepare_cached(
                    "SELECT id FROM alerts WHERE holder_agent=?1 AND state='open' \
                     ORDER BY created_at,id",
                )?
                .query_map([agent_id], |row| row.get(0))?
                .collect::<Result<Vec<String>, _>>()?;
            let mut alerts = Vec::with_capacity(held.len());
            for id in held {
                alerts.extend(load(connection, &id)?.map(|row| row.alert));
            }
            Ok(alerts)
        })?
    }

    /// The notice needs no message: it was stored, or its reader is gone.
    pub(crate) fn alert_notice_settled(&self, seq: i64) -> Result<(), StoreError> {
        self.in_transaction(|tx| settled(tx, seq))
    }

    /// The agent a notice is for is gone. It goes to whoever stands in for that
    /// agent now, if anybody does. One that is read settles as its message is
    /// stored (`raising.rs`).
    pub(crate) fn alert_notice_unread(&self, seq: i64) -> Result<(), StoreError> {
        self.in_transaction(|tx| {
            let notice: Option<(String, String)> = tx
                .prepare_cached("SELECT alert_id,agent_id FROM alert_notices WHERE seq=?1")?
                .query_row([seq], |row| Ok((row.get(0)?, row.get(1)?)))
                .optional()?;
            settled(tx, seq)?;
            let Some((alert_id, gone)) = notice else {
                return Ok(());
            };
            let Some(row) = load(tx, &alert_id)? else {
                return Ok(());
            };
            let resolver = row
                .alert
                .resolution
                .as_ref()
                .and_then(|it| it.by.agent_id());
            match stand_in(tx, &row, &gone)? {
                Some(next) if resolver != Some(&next) => {
                    queue(tx, &alert_id, &next, AlertNoticeKind::Resolved)
                }
                _ => Ok(()),
            }
        })
    }
}

pub(super) fn settled(tx: &Transaction<'_>, seq: i64) -> Result<(), StoreError> {
    tx.prepare_cached("DELETE FROM alert_notices WHERE seq=?1")?
        .execute([seq])?;
    Ok(())
}

/// A message carrying this notice was stored in `agent_id`'s thread. When the
/// alert moved again after its words were read, the agent now believes
/// something that is no longer so, and is owed the correction.
pub(super) fn delivered(
    tx: &Transaction<'_>,
    seq: i64,
    holding: Option<&String>,
    agent_id: &str,
) -> Result<(), StoreError> {
    let was_due = tx
        .prepare_cached("DELETE FROM alert_notices WHERE seq=?1")?
        .execute([seq])?
        != 0;
    let Some(alert_id) = holding.filter(|_| !was_due) else {
        return Ok(());
    };
    let Some(row) = load(tx, alert_id)? else {
        return Ok(());
    };
    if row.alert.was_passed_up_by(agent_id) {
        return Ok(());
    }
    if row.alert.is_held_by(agent_id) {
        return queue(tx, alert_id, agent_id, AlertNoticeKind::Handed);
    }
    let changed_by = row
        .alert
        .resolution
        .as_ref()
        .and_then(|it| it.by.agent_id());
    if changed_by == Some(agent_id) || !venue::available(tx, agent_id)? {
        return Ok(());
    }
    queue(tx, alert_id, agent_id, AlertNoticeKind::Taken)
}
