//! Brings alerts in step with the rows a transaction changed, just before it
//! commits: who holds each one, where it counts, and whether its thread is
//! still there.

use super::super::StoreError;
use super::venue::{self, Project, Standing};
use super::{
    conditions, current_revision, load, notices, posts, projection, save, surfacing, withdraw,
    AlertPush, AlertRow, RouteBasis,
};
use crate::alert::{AlertHandover, AlertHolder, AlertSource, DetachedAlert, WithdrawReason};
use crate::tracker::Actor;
use rusqlite::{params, Params, Transaction};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

const UNROUTED: &str = "SELECT id FROM alerts WHERE routed=0";

/// Changed rows that an open alert was worked out from.
const CHANGED: &str = "
SELECT agent_id FROM temp.sync_device_agent_touches
 WHERE EXISTS(SELECT 1 FROM alert_watches WHERE row_id=agent_id)
UNION SELECT task_id FROM temp.sync_task_touches
 WHERE EXISTS(SELECT 1 FROM alert_watches WHERE row_id=task_id)";

/// Open alerts worked out from a row when it said something else. Two ranges
/// of the key, so the ones that are up to date are never read.
const OUTDATED: &str = "
SELECT alert_id FROM alert_watches WHERE row_id=?1 AND facts<?2
UNION ALL SELECT alert_id FROM alert_watches WHERE row_id=?1 AND facts>?2";

#[cfg(test)]
thread_local! {
    static REFRESHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
impl super::super::Store {
    /// How many times this thread has worked an alert out.
    pub(crate) fn alert_refreshes() -> usize {
        REFRESHES.with(std::cell::Cell::get)
    }
}

/// The device's alert revision after settling. `rerouting` is whether agents
/// can be given alerts yet; until then the user holds every one, and what a
/// level keeps from them makes no sound.
pub(in crate::store) fn settle(tx: &Transaction<'_>, rerouting: bool) -> Result<u64, StoreError> {
    conditions::settle_tasks(tx)?;
    conditions::forget_removed_agents(tx)?;
    let settling = Settling {
        tx,
        rerouting,
        facts: RefCell::default(),
    };
    posts::hand_on(tx, rerouting)?;
    settling.refresh_each(settling.due()?)?;
    posts::forget_told_by_alert(tx)?;
    tx.prepare_cached(
        "DELETE FROM alert_agent_removals WHERE NOT EXISTS(SELECT 1 FROM agents WHERE id=agent_id)",
    )?
    .execute([])?;
    current_revision(tx)
}

/// Work out again the open alerts whose rows an older bridge changed. It wrote
/// no touches, so every watched row is compared.
pub(super) fn catch_up(tx: &Transaction<'_>, rerouting: bool) -> Result<(), StoreError> {
    let settling = Settling {
        tx,
        rerouting,
        facts: RefCell::default(),
    };
    let mut due = BTreeSet::new();
    for row_id in settling.ids("SELECT DISTINCT row_id FROM alert_watches", [])? {
        due.extend(settling.outdated(&row_id)?);
    }
    settling.refresh_each(due)
}

struct Settling<'a> {
    tx: &'a Transaction<'a>,
    rerouting: bool,
    /// What each row says now. Settling changes none of it.
    facts: RefCell<BTreeMap<String, String>>,
}

impl Settling<'_> {
    /// Alerts nobody has routed yet, and open ones worked out from a row that
    /// has since changed in a way that matters to them.
    fn due(&self) -> Result<BTreeSet<String>, StoreError> {
        let mut due: BTreeSet<_> = self.ids(UNROUTED, [])?.into_iter().collect();
        for row_id in self.ids(CHANGED, [])? {
            due.extend(self.outdated(&row_id)?);
        }
        Ok(due)
    }

    fn outdated(&self, row_id: &str) -> Result<Vec<String>, StoreError> {
        self.ids(OUTDATED, [row_id, &self.facts(row_id)?])
    }

    fn refresh_each(&self, ids: BTreeSet<String>) -> Result<(), StoreError> {
        for id in ids {
            if let Some(row) = load(self.tx, &id)?.filter(AlertRow::is_open) {
                self.refresh(row)?;
            }
        }
        Ok(())
    }

    fn ids(&self, sql: &str, bound: impl Params) -> Result<Vec<String>, StoreError> {
        let mut statement = self.tx.prepare_cached(sql)?;
        let ids = statement.query_map(bound, |row| row.get(0))?;
        Ok(ids.collect::<Result<_, _>>()?)
    }

    fn facts(&self, row_id: &str) -> Result<String, StoreError> {
        if let Some(known) = self.facts.borrow().get(row_id) {
            return Ok(known.clone());
        }
        let facts = venue::facts(self.tx, row_id)?;
        let mut known = self.facts.borrow_mut();
        known.insert(row_id.into(), facts.clone());
        Ok(facts)
    }

    fn refresh(&self, mut row: AlertRow) -> Result<(), StoreError> {
        #[cfg(test)]
        REFRESHES.with(|count| count.set(count.get() + 1));
        let before = row.clone();
        self.find_project(&mut row)?;
        let path = row.context.project_path.clone();
        let project = Project::read(self.tx, &path)?;
        let source = &row.alert.source;
        match project.standing(source, &row.alert.raised_by)? {
            Some(standing) => {
                self.follow(&mut row, &standing, &project)?;
                self.detach_from_reset_thread(&mut row)?;
                self.watch(&row, &standing.watches(&row.alert.holder))?;
            }
            None => match row.alert.source.clone() {
                AlertSource::Task { .. } => return self.forget(&row),
                AlertSource::Agent { agent_id, .. } => {
                    if self.user_removed(&agent_id)? {
                        return self.withdraw_removed(&mut row);
                    }
                    self.outlive_thread(&mut row, &project)?;
                }
            },
        }
        if row != before {
            projection::touch_place(self.tx, &before.alert.place)?;
            save(self.tx, &mut row)?;
        }
        Ok(())
    }

    /// A thread's owner may be written after its messages are, so its project
    /// is only certain here.
    fn find_project(&self, row: &mut AlertRow) -> Result<(), StoreError> {
        if let AlertSource::Agent { entity_id, .. } = &row.alert.source {
            if row.context.project_path.is_empty() {
                row.context.project_path = venue::project_path(self.tx, entity_id)?;
            }
        }
        Ok(())
    }

    /// Hand the alert on when its level or the thread it counts in changed, and
    /// otherwise leave it with whoever has it.
    fn follow(
        &self,
        row: &mut AlertRow,
        standing: &Standing,
        project: &Project<'_>,
    ) -> Result<(), StoreError> {
        let route = standing.routing.route();
        let basis = RouteBasis {
            muted: standing.routing.counted_in_muted(),
            in_raiser_thread: route.in_raiser_thread,
        };
        row.alert.title = standing.title.clone();
        // Once passed up it shows where it was asked, whoever's thread it
        // counted in before.
        let in_raiser_thread = route.in_raiser_thread && row.alert.surfaced.is_empty();
        row.alert.place = standing.place(in_raiser_thread).clone();
        if !standing.raiser_owners.is_empty() {
            row.context.raiser_owners = standing.raiser_owners.clone();
        }
        let previous = row.context.basis.replace(basis);
        if let Some(next) = surfacing::handover(self.tx, row, project)? {
            let unmuted = previous.is_some_and(|it| it.muted) && !basis.muted;
            return self.follow_passed_up(row, next, unmuted);
        }
        let holder = row.alert.holder.clone();
        match previous {
            None if row.context.migrated => {}
            None => {
                row.alert.holder = self.holder(&route.holder);
                row.push = route.push.then_some(AlertPush::Raised);
            }
            Some(previous) if previous != basis => {
                row.alert.holder = self.holder(&route.holder);
                let returned = holder != AlertHolder::User && row.alert.holder == AlertHolder::User;
                if returned {
                    row.push = Some(AlertPush::Returned);
                } else if row.alert.holder != AlertHolder::User || !route.push {
                    row.push = None;
                }
            }
            Some(_) => {
                if self.holder_gone(row)? {
                    row.alert.holder = self.holder(&route.holder);
                }
                // The user muted work Build had muted already: the same basis,
                // but now nothing of it goes to the phone.
                if row.push == Some(AlertPush::Raised) && !route.push {
                    row.push = None;
                }
            }
        }
        if row.alert.holder != holder {
            notices::queue_handover(self.tx, row, &holder, &Actor::User)?;
        }
        Ok(())
    }

    /// Agents passed it up, so it moves on only from an agent, and only towards
    /// the user: once they have it, no level or removal takes it away again.
    fn follow_passed_up(
        &self,
        row: &mut AlertRow,
        next: AlertHandover,
        unmuted: bool,
    ) -> Result<(), StoreError> {
        let holder = row.alert.holder.clone();
        let passed_up = std::mem::take(&mut row.context.passed_up);
        if passed_up || self.holder_gone(row)? {
            row.alert.holder = self.holder(&next.holder);
            row.push = next.push.then_some(AlertPush::Raised);
        }
        if unmuted && row.alert.holder != AlertHolder::User {
            row.alert.holder = AlertHolder::User;
            row.push = Some(AlertPush::Returned);
        }
        if row.alert.holder == holder {
            return Ok(());
        }
        let changed_by = match row.alert.surfaced.last() {
            Some(by) if passed_up => Actor::Agent {
                agent_id: by.agent_id.clone(),
            },
            _ => Actor::User,
        };
        notices::queue_handover(self.tx, row, &holder, &changed_by)
    }

    fn holder(&self, holder: &AlertHolder) -> AlertHolder {
        if self.rerouting {
            holder.clone()
        } else {
            AlertHolder::User
        }
    }

    fn holder_gone(&self, row: &AlertRow) -> Result<bool, StoreError> {
        match &row.alert.holder {
            AlertHolder::User => Ok(false),
            AlertHolder::Agent { agent_id } => Ok(!venue::available(self.tx, agent_id)?),
        }
    }

    /// The conversation was started over: the agent is there, the message not.
    fn detach_from_reset_thread(&self, row: &mut AlertRow) -> Result<(), StoreError> {
        let (AlertSource::Agent { agent_id, .. }, Some(thread_id)) =
            (&row.alert.source, &row.context.thread_id)
        else {
            return Ok(());
        };
        if venue::thread_id(self.tx, agent_id)?.as_ref() != Some(thread_id) {
            detach(row);
        }
        Ok(())
    }

    fn user_removed(&self, agent_id: &str) -> Result<bool, StoreError> {
        Ok(self
            .tx
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM alert_agent_removals WHERE agent_id=?1)")?
            .query_row([agent_id], |row| row.get(0))?)
    }

    fn withdraw_removed(&self, row: &mut AlertRow) -> Result<(), StoreError> {
        let now = super::super::now_rfc3339();
        withdraw(
            self.tx,
            row,
            Actor::User,
            &now,
            WithdrawReason::AgentRemoved,
        )
    }

    /// Somebody else removed the agent, so the alert stays with its holder and
    /// carries its own message.
    fn outlive_thread(&self, row: &mut AlertRow, project: &Project<'_>) -> Result<(), StoreError> {
        detach(row);
        row.context.passed_up = false;
        row.alert.place.project_id = project.id().into();
        row.alert.place.agent_id = None;
        if let AlertSource::Agent { entity_id, .. } = &row.alert.source {
            row.alert.place.workspace_id = venue::workspace_id(self.tx, entity_id)?;
        }
        if self.holder_gone(row)? {
            row.alert.holder = self.next_holder(row, project)?;
            if row.alert.holder != AlertHolder::User {
                notices::queue_handover(self.tx, row, &AlertHolder::User, &Actor::User)?;
            }
        }
        // Settled once, even when the agent went in the transaction that
        // raised it.
        row.context.basis.get_or_insert(RouteBasis {
            muted: false,
            in_raiser_thread: false,
        });
        let watches = match &row.alert.holder {
            AlertHolder::User => BTreeSet::new(),
            AlertHolder::Agent { agent_id } => BTreeSet::from([agent_id.clone()]),
        };
        self.watch(row, &watches)
    }

    fn next_holder(
        &self,
        row: &AlertRow,
        project: &Project<'_>,
    ) -> Result<AlertHolder, StoreError> {
        if let Some(next) = surfacing::handover(self.tx, row, project)? {
            return Ok(next.holder);
        }
        for agent_id in row.context.raiser_owners.iter().chain(&project.agent()) {
            if venue::available(self.tx, agent_id)? {
                return Ok(AlertHolder::Agent {
                    agent_id: agent_id.clone(),
                });
            }
        }
        Ok(AlertHolder::User)
    }

    fn watch(&self, row: &AlertRow, rows: &BTreeSet<String>) -> Result<(), StoreError> {
        let id = &row.alert.id;
        let stored = self
            .tx
            .prepare_cached("SELECT row_id,facts FROM alert_watches WHERE alert_id=?1")?
            .query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<BTreeSet<(String, String)>, _>>()?;
        let watched = rows
            .iter()
            .map(|row_id| Ok((row_id.clone(), self.facts(row_id)?)))
            .collect::<Result<BTreeSet<_>, StoreError>>()?;
        for (row_id, facts) in stored.difference(&watched) {
            self.tx
                .prepare_cached(
                    "DELETE FROM alert_watches WHERE row_id=?1 AND facts=?2 AND alert_id=?3",
                )?
                .execute(params![row_id, facts, id])?;
        }
        for (row_id, facts) in watched.difference(&stored) {
            self.tx
                .prepare_cached(
                    "INSERT INTO alert_watches(row_id,facts,alert_id) VALUES(?1,?2,?3)",
                )?
                .execute(params![row_id, facts, id])?;
        }
        Ok(())
    }

    /// The task was deleted with its project's record, and its history with it.
    fn forget(&self, row: &AlertRow) -> Result<(), StoreError> {
        for sql in [
            "DELETE FROM alert_watches WHERE alert_id=?1",
            "DELETE FROM alert_notices WHERE alert_id=?1",
            "DELETE FROM alerts WHERE id=?1",
        ] {
            self.tx.prepare_cached(sql)?.execute([&row.alert.id])?;
        }
        Ok(())
    }
}

fn detach(row: &mut AlertRow) {
    // Needs You is its only remaining entry point. Keep it reachable.
    if row
        .alert
        .snooze
        .as_ref()
        .is_some_and(|it| it.until.is_none())
    {
        row.alert.snooze = None;
    }
    let body = &row.context.body;
    row.alert
        .detached
        .get_or_insert_with(|| DetachedAlert { body: body.clone() });
}
