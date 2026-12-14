//! Durable dependency and failure notices. These never grant assignment authority.
use super::dispatch::envelope_of;
use super::notice_words;
use super::StoredAnswer;
use crate::app::AppState;
use crate::store::{DeliveryIntent, DeliveryNotice, ReleaseStanding};
use crate::tracker::{Assignee, Task, TaskEvent, TaskEventKind};
use serde_json::{json, Value};

impl AppState {
    /// Delivers the next ready notice. A release is acted on only with the
    /// standing `screened` found for it outside the app lock; one that was
    /// not screened is left for the next step to screen. A screened release
    /// that was held counts as progress.
    pub(super) fn pump_task_delivery_notices(
        &mut self,
        screened: Option<(String, ReleaseStanding)>,
    ) -> Result<bool, String> {
        let held = matches!(screened, Some((_, ReleaseStanding::AwaitingReconciliation)));
        let excluded = self.archived_project_keys();
        let Some(mut notice) = self
            .tracker_store()?
            .delivery_notices_ready_excluding_projects(1, &excluded)
            .stored()?
            .into_iter()
            .next()
        else {
            return Ok(held);
        };
        let (project, task) = match self.tracker_task(&notice.task_id) {
            Ok(found) if found.1.project_path == notice.project_path => found,
            _ => return self.settle_task_delivery_notice(&notice.id),
        };
        let standing = match screened {
            Some((id, standing)) if id == notice.id => standing,
            _ if notice.payload["kind"] == "unblocked" => return Ok(true),
            _ => ReleaseStanding::Current,
        };
        match standing {
            ReleaseStanding::Current => {}
            ReleaseStanding::AwaitingReconciliation => return Ok(true),
            ReleaseStanding::Finished | ReleaseStanding::Superseded => {
                return self.settle_task_delivery_notice(&notice.id)
            }
        }
        if notice.admitted.is_none() {
            let frozen = self.freeze_task_delivery_notice(&project, &task, &notice, standing)?;
            notice = self
                .tracker_store()?
                .checkpoint_delivery_notice(&notice.id, frozen)
                .stored()?;
        }
        let event: TaskEvent =
            serde_json::from_value(notice.payload.clone()).map_err(|e| e.to_string())?;
        for message in notice
            .admitted
            .as_ref()
            .unwrap()
            .as_array()
            .ok_or("invalid saved dependency notice")?
        {
            self.post_saved_delivery_notice(&project, &task, &event, message)?;
        }
        self.settle_task_delivery_notice(&notice.id)
    }

    fn settle_task_delivery_notice(&self, id: &str) -> Result<bool, String> {
        self.tracker_store()?.settle_delivery_notice(id).stored()?;
        Ok(true)
    }

    fn post_saved_delivery_notice(
        &mut self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        message: &Value,
    ) -> Result<(), String> {
        let params = &message["params"];
        let Some(agent) = params["agent_id"].as_str() else {
            return Ok(());
        };
        // A saved holder release is checked again on every attempt: the
        // holder may have been reassigned or picked the task up meanwhile.
        if message["holder_release"].is_string()
            && self
                .current_holder_release(project, task, ReleaseStanding::Current)?
                .as_deref()
                != Some(agent)
        {
            return Ok(());
        }
        if self
            .live_task_delivery_agent(project, agent)
            .ok()
            .as_deref()
            != params["entity_id"].as_str()
        {
            return Ok(());
        }
        if self
            .operation_receipt(
                params["operation_id"]
                    .as_str()
                    .ok_or("notice has no operation")?,
            )?
            .is_some()
        {
            return Ok(());
        }
        // A reset or retired owner revokes the addressed generation. Do
        // not redirect an old notice to the replacement conversation.
        let address =
            self.resolve_conversation_address(params["entity_id"].as_str().unwrap(), Some(agent))?;
        if Some(self.conversation_at(&address)?.id.as_str()) != params["thread_id"].as_str() {
            return Ok(());
        }
        let message = self.refreshed_notice_message(task, event, message)?;
        self.thread_post_frozen_task(&message)?;
        Ok(())
    }

    /// The saved message with its body written from the task as it is now:
    /// recipients, conversation and operation stay as saved, but a release
    /// held through later changes names what is true when it is sent.
    fn refreshed_notice_message(
        &self,
        task: &Task,
        event: &TaskEvent,
        message: &Value,
    ) -> Result<Value, String> {
        let Some(audience) = ReleaseAudience::saved(&message["audience"]) else {
            return Ok(message.clone());
        };
        let mut message = message.clone();
        message["params"]["body"] = json!(self.task_delivery_notice_body(task, event, audience)?);
        Ok(message)
    }

    fn freeze_task_delivery_notice(
        &mut self,
        project: &str,
        task: &Task,
        notice: &DeliveryNotice,
        standing: ReleaseStanding,
    ) -> Result<Value, String> {
        let event: TaskEvent =
            serde_json::from_value(notice.payload.clone()).map_err(|e| e.to_string())?;
        let recipients = self.task_delivery_notice_recipients(project, task, &event, standing)?;
        let mut messages = Vec::new();
        for agent in recipients {
            let Ok(entity) = self.live_task_delivery_agent(project, &agent) else {
                continue;
            };
            let address = self.resolve_conversation_address(&entity, Some(&agent))?;
            let audience =
                self.release_audience(project, task, &event, standing, &entity, &agent)?;
            let body = self.task_delivery_notice_body(task, &event, audience)?;
            let holder_release = (audience == ReleaseAudience::Holder).then_some(&event.id);
            messages.push(json!({
                "params":{"entity_id":entity,"agent_id":agent,"conversation_id":address.conversation_id,
                    "thread_id":self.conversation_at(&address)?.id,"body":body,
                    "operation_id":format!("{}-{}",notice.operation_id,agent)},
                "envelope":envelope_of(task),"sender":null,"requester":null,
                "holder_release":holder_release,"audience":audience.saved_name(),
            }));
        }
        Ok(json!(messages))
    }

    fn task_delivery_notice_recipients(
        &mut self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        standing: ReleaseStanding,
    ) -> Result<Vec<String>, String> {
        if event.kind == TaskEventKind::Unblocked {
            return self.unblocked_notice_recipients(project, task, standing);
        }
        if event.kind == TaskEventKind::DispatchFailed {
            let owner = self.project_ensure_conversation(&json!({"project_id":project}))?;
            let entity = owner["run_id"].as_str().ok_or("coordinator has no owner")?;
            return Ok(vec![self.ensure_primary_agent(entity)?]);
        }
        let mut recipients = task.trackers.clone();
        let intent = self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?;
        if self.task_delivery_notice_holder_is_pending(intent.as_ref())? {
            let holder = self.pending_delivery_holder(project, task, intent.as_ref().unwrap());
            recipients.retain(|agent| Some(agent.as_str()) != holder.as_deref());
            return Ok(recipients);
        }
        if let Some(Assignee::Agent { agent_id }) = &task.assignee {
            if !recipients.contains(agent_id) {
                recipients.push(agent_id.clone());
            }
        }
        if let Some(intent) = intent {
            if let Some(agent) = intent.reservation["agent_id"].as_str() {
                if !recipients.iter().any(|id| id == agent) {
                    recipients.push(agent.into());
                }
            }
        }
        Ok(recipients)
    }

    fn unassigned_task_needs_coordinator(&self, task: &Task) -> Result<bool, String> {
        Ok(task.assignee.is_none() && self.has_no_live_assignment(task)?)
    }

    fn release_audience(
        &self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        standing: ReleaseStanding,
        entity: &str,
        agent: &str,
    ) -> Result<ReleaseAudience, String> {
        if event.kind != TaskEventKind::Unblocked {
            return Ok(ReleaseAudience::Tracker);
        }
        if self
            .current_holder_release(project, task, standing)?
            .as_deref()
            == Some(agent)
        {
            return Ok(ReleaseAudience::Holder);
        }
        if self.unassigned_task_needs_coordinator(task)?
            && self.is_project_coordinator(entity, agent)
        {
            return Ok(ReleaseAudience::Coordinator);
        }
        Ok(ReleaseAudience::Tracker)
    }

    /// The agent holder of a Ready task with no live assignment: it moved the
    /// task back to Ready to wait, which cancelled its assignment. The
    /// release that clears its last wait is its one wake-up.
    fn stopped_holder(&self, project: &str, task: &Task) -> Result<Option<String>, String> {
        if !crate::store::holder_stopped_on_a_blocker(task) || !self.has_no_live_assignment(task)? {
            return Ok(None);
        }
        Ok(self.holding_agent(project, task))
    }

    /// The agent the assignee names: the agent itself, or the project agent
    /// role's pinned agent.
    fn holding_agent(&self, project: &str, task: &Task) -> Option<String> {
        match &task.assignee {
            Some(Assignee::Agent { agent_id }) => Some(agent_id.clone()),
            Some(Assignee::ProjectAgent) => self
                .project_conversation_run(project)
                .and_then(|entity| self.project_pin(&entity).map(str::to_string)),
            _ => None,
        }
    }

    /// The stopped holder a release wakes: the task is open, Ready and held
    /// by it with no live assignment, and the release, screened before the
    /// app lock, is current. Checked when the notice is frozen and again
    /// before each delivery attempt.
    fn current_holder_release(
        &self,
        project: &str,
        task: &Task,
        standing: ReleaseStanding,
    ) -> Result<Option<String>, String> {
        if task.state != crate::tracker::TaskState::Open || standing != ReleaseStanding::Current {
            return Ok(None);
        }
        self.stopped_holder(project, task)
    }

    fn has_no_live_assignment(&self, task: &Task) -> Result<bool, String> {
        Ok(self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?
            .is_none())
    }

    /// The release is informational to other trackers. A holder with a live
    /// assignment gets its brief from dispatch, so a release never grants it
    /// another turn; a holder that stopped on its waits is woken once here.
    fn unblocked_notice_recipients(
        &mut self,
        project: &str,
        task: &Task,
        standing: ReleaseStanding,
    ) -> Result<Vec<String>, String> {
        let intent = self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?;
        let holder = intent
            .as_ref()
            .and_then(|intent| self.pending_delivery_holder(project, task, intent))
            .or_else(|| self.holding_agent(project, task));
        let mut recipients = task
            .trackers
            .iter()
            .filter(|agent| Some(agent.as_str()) != holder.as_deref())
            .cloned()
            .collect::<Vec<_>>();
        if let Some(stopped) = self.current_holder_release(project, task, standing)? {
            recipients.push(stopped);
        }
        if self.unassigned_task_needs_coordinator(task)? {
            let owner = self.project_ensure_conversation(&json!({"project_id":project}))?;
            let entity = owner["run_id"].as_str().ok_or("coordinator has no owner")?;
            let coordinator = self.ensure_primary_agent(entity)?;
            if !recipients.contains(&coordinator) {
                recipients.push(coordinator);
            }
        }
        Ok(recipients)
    }

    fn task_delivery_notice_holder_is_pending(
        &self,
        intent: Option<&DeliveryIntent>,
    ) -> Result<bool, String> {
        let Some(intent) = intent else {
            return Ok(false);
        };
        Ok(intent.state != "delivered" && self.operation_receipt(&intent.operation_id)?.is_none())
    }

    fn pending_delivery_holder(
        &self,
        project: &str,
        task: &Task,
        intent: &DeliveryIntent,
    ) -> Option<String> {
        if let Some(agent) = intent.reservation["agent_id"].as_str() {
            return Some(agent.to_string());
        }
        if let Some(agent) = task.assignee.as_ref().and_then(Assignee::agent_id) {
            return Some(agent.to_string());
        }
        if intent.target["kind"] == "project_agent" {
            let entity = self.project_conversation_run(project)?;
            return self.project_pin(&entity).map(str::to_string);
        }
        None
    }

    pub(super) fn task_dependency_release_context(&self, task: &Task) -> Result<String, String> {
        let timeline = self
            .tracker_store()?
            .load_tracker_timeline(&task.id)
            .stored()?;
        let release = timeline.iter().rev()
            .take_while(|entry| !matches!(entry, crate::tracker::TimelineEntry::Event(event) if event.kind == TaskEventKind::Assigned))
            .find_map(|entry| match entry {
                crate::tracker::TimelineEntry::Event(event) if event.kind == TaskEventKind::Unblocked => Some(event),
                _ => None,
            });
        match release {
            Some(event) => self.removed_prerequisite_context(event),
            None => Ok(String::new()),
        }
    }

    fn removed_prerequisite_context(&self, event: &TaskEvent) -> Result<String, String> {
        let Some(ids) = event.payload["removed_task_ids"].as_array() else {
            return Ok(String::new());
        };
        let mut names = Vec::new();
        for id in ids.iter().filter_map(Value::as_str) {
            let name = match self.tracker_store()?.load_tracker_task(id).stored()? {
                Some(task) => notice_words::removed_prerequisite(task.number, &task.title, id),
                None => id.to_string(),
            };
            names.push(name);
        }
        if names.is_empty() {
            return Ok(String::new());
        }
        Ok(notice_words::prerequisites_removed(&names))
    }

    fn task_delivery_notice_body(
        &self,
        task: &Task,
        event: &TaskEvent,
        audience: ReleaseAudience,
    ) -> Result<String, String> {
        let mut body = match audience {
            ReleaseAudience::Holder => notice_words::holder_release_line(task),
            _ => {
                notice_words::dependency_line(task, event, audience == ReleaseAudience::Coordinator)
            }
        };
        if event.kind == TaskEventKind::Unblocked {
            let removed = self.removed_prerequisite_context(event)?;
            if !removed.is_empty() {
                body.push_str("\n\n");
                body.push_str(&removed);
            }
            let context = self.assignment_closure_context(task)?;
            if !context.is_empty() {
                body.push_str("\n\n");
                body.push_str(&context);
            }
        }
        Ok(body)
    }
}

/// Who a dependency notice speaks to, which picks its opening line. Saved
/// with each frozen message so its body is written again when it is sent.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ReleaseAudience {
    Tracker,
    Coordinator,
    Holder,
}

impl ReleaseAudience {
    const NAMES: [(ReleaseAudience, &'static str); 3] = [
        (ReleaseAudience::Tracker, "tracker"),
        (ReleaseAudience::Coordinator, "coordinator"),
        (ReleaseAudience::Holder, "holder"),
    ];

    fn saved_name(self) -> &'static str {
        Self::NAMES
            .iter()
            .find(|(audience, _)| *audience == self)
            .map_or("tracker", |(_, name)| name)
    }

    /// Messages saved before audiences were recorded keep their saved body.
    fn saved(value: &Value) -> Option<Self> {
        Self::NAMES
            .iter()
            .find(|(_, name)| value.as_str() == Some(*name))
            .map(|(audience, _)| *audience)
    }
}

#[cfg(test)]
impl AppState {
    /// Saves every ready notice's messages without posting them, as if the
    /// bridge stopped between the checkpoint and the first delivery attempt.
    pub(in crate::app) fn checkpoint_delivery_notices_for_test(&mut self) {
        let notices = self
            .tracker_store()
            .unwrap()
            .delivery_notices_ready_excluding_projects(100, &[])
            .unwrap();
        for notice in notices
            .into_iter()
            .filter(|notice| notice.admitted.is_none())
        {
            let (project, task) = self.tracker_task(&notice.task_id).unwrap();
            let standing = self
                .tracker_store()
                .unwrap()
                .unblocked_release_standing(&task.project_path, &task.id, &notice.id)
                .unwrap();
            let frozen = self
                .freeze_task_delivery_notice(&project, &task, &notice, standing)
                .unwrap();
            self.tracker_store()
                .unwrap()
                .checkpoint_delivery_notice(&notice.id, frozen)
                .unwrap();
        }
    }
}

#[cfg(test)]
impl AppState {
    pub(in crate::app) fn round3_pump_one_notice(&mut self) -> Result<bool, String> {
        let screened = self
            .tracker_store()?
            .screen_next_release(&self.archived_project_keys())
            .stored()?;
        self.pump_task_delivery_notices(screened)
    }
}

#[cfg(test)]
impl AppState {
    pub(in crate::app) fn review6_pump_screened(
        &mut self,
        screened: Option<(String, ReleaseStanding)>,
    ) {
        assert!(self.pump_task_delivery_notices(screened).unwrap());
    }

    pub(in crate::app) fn review6_refresh(&self, task: &Task, notice: &DeliveryNotice) {
        let event: TaskEvent = serde_json::from_value(notice.payload.clone()).unwrap();
        let msg = &notice.admitted.as_ref().unwrap()[0];
        assert_eq!(msg["audience"], "holder");
        self.refreshed_notice_message(task, &event, msg).unwrap();
    }
}
