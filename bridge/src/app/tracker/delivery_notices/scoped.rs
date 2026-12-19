//! Discover the queued notice without mutating it, then claim its task and
//! addressed rosters. A busy notice must leave assignment polling available.
use super::{AgentWrite, AppState, NoticeRecipients, ReleaseStanding, StoredAnswer, TaskEvent};
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet, ScopeSetBuilder};
use crate::app::tracker::delivery_admission::{covers, discovery_set};
use crate::app::tracker::scoped::mutation::add_agent_claims;
use crate::app::AppMutex;
use crate::store::{DeliveryNoticeObservation, Store};
use crate::timing::FrameTimer;
use crate::tracker::Task;
use serde_json::Value;

pub(in crate::app::tracker) fn pump_scoped_delivery_notice(
    state: &AppMutex,
    timer: &FrameTimer,
    store: &Store,
    page_size: usize,
    excluded: &[String],
) -> Result<bool, String> {
    let through = store.delivery_notice_end().stored()?;
    let mut cursor = 0;
    while cursor < through {
        let page = store
            .delivery_notice_page(cursor, through, page_size, excluded)
            .stored()?;
        if page.is_empty() {
            break;
        }
        for (rowid, id) in page {
            cursor = rowid;
            if try_delivery_notice(state, timer, store, &id)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn try_delivery_notice(
    state: &AppMutex,
    timer: &FrameTimer,
    store: &Store,
    id: &str,
) -> Result<bool, String> {
    let Some(next) = store.observe_delivery_notice(id).stored()? else {
        return Ok(false);
    };
    let set = {
        let Ok(app) = state.try_scoped(timer.family(), discovery_set()) else {
            return Ok(false);
        };
        next.claims(&app)?
    };
    let Some(grant) = state.scopes().try_reserve(timer.family(), set) else {
        return Ok(false);
    };
    let Some(current) = store.observe_delivery_notice(id).stored()? else {
        return Ok(false);
    };
    let app = timer.lock_reserved(state, grant);
    if app
        .archived_project_keys()
        .contains(&current.notice.project_path)
        || store.task_write_generation() != current.generation
        || !covers(app.reservation(), &current.claims(&app)?)
    {
        return Ok(false);
    }
    current.deliver(&mut AgentWrite::reserved(state, timer, app))
}

impl DeliveryNoticeObservation {
    fn claims(&self, app: &AppState) -> Result<ScopeSet, String> {
        if app.device_lifecycle_dirty.get() {
            return Ok(ScopeSet::legacy_exclusive());
        }
        let Some(project) = app.project_by_key(&self.notice.project_path) else {
            return Ok(ScopeSet::legacy_exclusive());
        };
        let owner = OwnerChain {
            task: Some(self.notice.task_id.clone()),
            ..OwnerChain::project(&project.id)
        };
        let mut set = ScopeSet::builder().exclusive(&owner, ScopeLevel::Task);
        let Some(task) = self.current_task() else {
            return Ok(set.build());
        };
        if self.standing != ReleaseStanding::Current {
            return Ok(set.build());
        }
        // A linked review may change a prerequisite's approval without
        // writing the dependent directly. Hold the prerequisite through the
        // detached post, even when it contributes no name to the message.
        let prerequisites = self.facts.prerequisites.iter().chain(
            self.facts
                .removed
                .iter()
                .filter(|(_, task)| task.is_some())
                .map(|(id, _)| id),
        );
        for id in prerequisites {
            let Ok(chain) = app.resolve_scope_owner(Some(&ScopeKey::Task(id.clone())), None) else {
                return Ok(ScopeSet::legacy_exclusive());
            };
            set = set.shared(&chain, ScopeLevel::Task);
        }
        let routed = match self.notice.admitted.as_ref() {
            Some(saved) => self.saved_claims(app, &project.id, task, set, saved),
            None => self.new_claims(app, &project.id, task, set)?,
        };
        Ok(routed.map_or_else(ScopeSet::legacy_exclusive, ScopeSetBuilder::build))
    }

    fn saved_claims(
        &self,
        app: &AppState,
        project: &str,
        task: &Task,
        mut set: ScopeSetBuilder,
        saved: &Value,
    ) -> Option<ScopeSetBuilder> {
        let holder = app.holder_release(project, task, self.standing, self.intent.as_ref());
        for message in saved.as_array()? {
            let params = &message["params"];
            let Some(agent) = params["agent_id"].as_str() else {
                continue;
            };
            if message["holder_release"].is_string() && holder.as_deref() != Some(agent) {
                continue;
            }
            let Ok(owner) = app.live_task_delivery_agent(project, agent) else {
                continue;
            };
            if params["entity_id"].as_str() == Some(owner.as_str()) {
                set = add_agent_claims(app, set, &owner, agent)?;
            }
        }
        Some(set)
    }

    fn new_claims(
        &self,
        app: &AppState,
        project: &str,
        task: &Task,
        mut set: ScopeSetBuilder,
    ) -> Result<Option<ScopeSetBuilder>, String> {
        let event = self.event()?;
        let mut recipients = self.recipients(app, project, task, &event);
        if recipients.coordinator {
            let Some(pin) = app.notice_coordinator(project) else {
                // The legacy mint path is eligible only when Device is idle.
                return Ok(None);
            };
            recipients.push(pin);
        }
        for agent in recipients.agents {
            if let Ok(owner) = app.live_task_delivery_agent(project, &agent) {
                let Some(claimed) = add_agent_claims(app, set, &owner, &agent) else {
                    return Ok(None);
                };
                set = claimed;
            }
        }
        Ok(Some(set))
    }

    fn current_task(&self) -> Option<&Task> {
        self.task
            .as_ref()
            .filter(|task| task.project_path == self.notice.project_path)
    }

    fn event(&self) -> Result<TaskEvent, String> {
        serde_json::from_value(self.notice.payload.clone()).map_err(|error| error.to_string())
    }

    fn recipients(
        &self,
        app: &AppState,
        project: &str,
        task: &Task,
        event: &TaskEvent,
    ) -> NoticeRecipients {
        app.notice_recipients(
            project,
            task,
            event,
            self.standing,
            self.intent.as_ref(),
            self.holder_pending,
        )
    }

    fn deliver(&self, app: &mut AgentWrite<'_>) -> Result<bool, String> {
        let id = &self.notice.id;
        match self.standing {
            ReleaseStanding::AwaitingReconciliation => {
                return app
                    .with_store(|store| store.hold_delivery_notice(id))
                    .ok_or("no task store configured")?
                    .stored();
            }
            ReleaseStanding::Finished | ReleaseStanding::Superseded => {
                return settle(app, id);
            }
            ReleaseStanding::Current => {}
        }
        let Some(task) = self.current_task() else {
            return settle(app, id);
        };
        let Some(project) = app
            .project_by_key(&task.project_path)
            .map(|row| row.id.clone())
        else {
            return settle(app, id);
        };
        let event = self.event()?;
        let messages = self.admitted_messages(app, &project, task, &event)?;
        let holder = app.holder_release(&project, task, self.standing, self.intent.as_ref());
        for message in messages
            .as_array()
            .ok_or("invalid saved dependency notice")?
        {
            app.post_saved_delivery_notice(
                &project,
                task,
                &event,
                message,
                holder.as_deref(),
                &self.facts,
            )?;
        }
        settle(app, id)
    }

    fn admitted_messages(
        &self,
        app: &mut AgentWrite<'_>,
        project: &str,
        task: &Task,
        event: &TaskEvent,
    ) -> Result<Value, String> {
        if let Some(saved) = &self.notice.admitted {
            return Ok(saved.clone());
        }
        let mut recipients = self.recipients(app, project, task, event);
        app.ensure_notice_coordinator(project, &mut recipients)?;
        let frozen = app.freeze_notice_messages(
            project,
            task,
            event,
            &self.notice,
            &self.facts,
            recipients,
        )?;
        let admitted = app
            .with_store(|store| store.checkpoint_delivery_notice(&self.notice.id, frozen))
            .ok_or("no task store configured")?
            .stored()?;
        admitted
            .admitted
            .ok_or_else(|| "delivery notice has no saved messages".into())
    }
}

fn settle(app: &mut AgentWrite<'_>, id: &str) -> Result<bool, String> {
    app.with_store(|store| store.settle_delivery_notice(id))
        .ok_or("no task store configured")?
        .stored()?;
    Ok(true)
}
