//! Brings alerts in step with the rows a transaction changed, just before it
//! commits: who holds each one, where it counts, and whether its thread is
//! still there.

use super::super::StoreError;
use super::venue::{self, Project, Standing};
use super::{
    conditions, current_revision, load, notices, projection, save, withdraw, AlertPush, AlertRow,
    RouteBasis,
};
use crate::alert::{AlertHolder, AlertRoute, AlertSource, DetachedAlert, WithdrawReason};
use crate::tracker::Actor;
use rusqlite::{params, Transaction};
use std::collections::BTreeSet;

/// Alerts nobody has routed yet, and open ones worked out from a changed row.
const DUE: &str = "
SELECT id FROM alerts WHERE routed=0
UNION SELECT watch.alert_id FROM temp.sync_device_agent_touches AS touched
 JOIN alert_watches AS watch ON watch.row_id=touched.agent_id
UNION SELECT watch.alert_id FROM temp.sync_task_touches AS touched
 JOIN alert_watches AS watch ON watch.row_id=touched.task_id";

/// The device's alert revision after settling. `rerouting` is whether agents
/// can be given alerts yet; until then the user holds every one, and what a
/// level keeps from them makes no sound.
pub(in crate::store) fn settle(tx: &Transaction<'_>, rerouting: bool) -> Result<u64, StoreError> {
    conditions::settle_tasks(tx)?;
    conditions::forget_removed_agents(tx)?;
    let due = tx
        .prepare_cached(DUE)?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    for id in due {
        if let Some(row) = load(tx, &id)?.filter(AlertRow::is_open) {
            Settling { tx, rerouting }.refresh(row)?;
        }
    }
    tx.prepare_cached(
        "DELETE FROM alert_agent_removals WHERE NOT EXISTS(SELECT 1 FROM agents WHERE id=agent_id)",
    )?
    .execute([])?;
    current_revision(tx)
}

struct Settling<'a> {
    tx: &'a Transaction<'a>,
    rerouting: bool,
}

impl Settling<'_> {
    fn refresh(&self, mut row: AlertRow) -> Result<(), StoreError> {
        let before = row.clone();
        self.find_project(&mut row)?;
        let path = row.context.project_path.clone();
        let project = Project::read(self.tx, &path)?;
        let source = &row.alert.source;
        let assigned = row.context.assigned_to_user;
        match project.standing(source, &row.alert.raised_by, assigned)? {
            Some(standing) => {
                self.follow(&mut row, &standing)?;
                self.detach_from_reset_thread(&mut row)?;
                self.watch(&row, standing.watches())?;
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
    fn follow(&self, row: &mut AlertRow, standing: &Standing) -> Result<(), StoreError> {
        let route = standing.routing.route();
        let basis = RouteBasis {
            muted: standing.routing.counted_in_muted(),
            in_raiser_thread: route.in_raiser_thread,
        };
        row.alert.title = standing.title.clone();
        row.alert.place = standing.place(route.in_raiser_thread).clone();
        if !standing.raiser_owners.is_empty() {
            row.context.raiser_owners = standing.raiser_owners.clone();
        }
        let previous = row.context.basis.replace(basis);
        let holder = row.alert.holder.clone();
        match previous {
            None if row.context.migrated => {}
            None => {
                row.alert.holder = self.holder(&route);
                row.push = route.push.then_some(AlertPush::Raised);
            }
            Some(previous) if previous != basis => {
                row.alert.holder = self.holder(&route);
                let returned = holder != AlertHolder::User && row.alert.holder == AlertHolder::User;
                if returned {
                    row.push = Some(AlertPush::Returned);
                } else if row.alert.holder != AlertHolder::User {
                    row.push = None;
                }
            }
            Some(_) if self.holder_gone(row)? => row.alert.holder = self.holder(&route),
            Some(_) => {}
        }
        if row.alert.holder != holder {
            notices::queue_handover(self.tx, row, &holder, &Actor::User)?;
        }
        Ok(())
    }

    fn holder(&self, route: &AlertRoute) -> AlertHolder {
        if self.rerouting {
            route.holder.clone()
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
            .prepare_cached("SELECT row_id FROM alert_watches WHERE alert_id=?1")?
            .query_map([id], |row| row.get::<_, String>(0))?
            .collect::<Result<BTreeSet<_>, _>>()?;
        for gone in stored.difference(rows) {
            self.tx
                .prepare_cached("DELETE FROM alert_watches WHERE row_id=?1 AND alert_id=?2")?
                .execute(params![gone, id])?;
        }
        for new in rows.difference(&stored) {
            self.tx
                .prepare_cached("INSERT INTO alert_watches VALUES(?1,?2)")?
                .execute(params![new, id])?;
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
    let body = &row.context.body;
    row.alert
        .detached
        .get_or_insert_with(|| DetachedAlert { body: body.clone() });
}
