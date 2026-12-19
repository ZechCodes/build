//! Durable dependency and failure notices. These never grant assignment authority.
use super::dispatch::envelope_of;
use super::notice_words;
use super::StoredAnswer;
use crate::app::transactions::AgentWrite;
use crate::app::AppState;
#[cfg(test)]
use crate::store::ScreenedRelease;
use crate::store::{DeliveryIntent, DeliveryNotice, ReleaseFacts, ReleaseStanding};
use crate::tracker::{Assignee, Task, TaskEvent, TaskEventKind};
use serde_json::{json, Value};

mod scoped;
pub(super) use scoped::pump_scoped_delivery_notice;

impl AppState {
    /// Delivers the next ready notice. A release is acted on only with the
    /// standing and facts `screened` found for it outside the app lock, and
    /// only while no task write has committed since that screen began; any
    /// other release is left for the next step to screen again. A screened
    /// release that was held counts as progress.
    #[cfg(test)]
    pub(super) fn pump_task_delivery_notices(
        &mut self,
        screened: Option<ScreenedRelease>,
    ) -> Result<bool, String> {
        let held = screened
            .as_ref()
            .is_some_and(|release| release.standing == ReleaseStanding::AwaitingReconciliation);
        let generation = self.tracker_store()?.task_write_generation();
        let screened = screened.filter(|release| release.generation == generation);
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
        let (standing, facts) = match screened {
            Some(release) if release.id == notice.id => (release.standing, release.facts),
            _ if notice.payload["kind"] == "unblocked" => return Ok(true),
            _ => (ReleaseStanding::Current, ReleaseFacts::default()),
        };
        match standing {
            ReleaseStanding::Current => {}
            ReleaseStanding::AwaitingReconciliation => return Ok(true),
            ReleaseStanding::Finished | ReleaseStanding::Superseded => {
                return self.settle_task_delivery_notice(&notice.id)
            }
        }
        let release = Release { standing, facts };
        if notice.admitted.is_none() {
            let frozen = self.freeze_task_delivery_notice(&project, &task, &notice, &release)?;
            notice = self
                .tracker_store()?
                .checkpoint_delivery_notice(&notice.id, frozen)
                .stored()?;
        }
        let event: TaskEvent =
            serde_json::from_value(notice.payload.clone()).map_err(|e| e.to_string())?;
        let intent = self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?;
        let holder = self.holder_release(&project, &task, standing, intent.as_ref());
        let mut writer = AgentWrite::inline(self);
        for message in notice
            .admitted
            .as_ref()
            .unwrap()
            .as_array()
            .ok_or("invalid saved dependency notice")?
        {
            writer.post_saved_delivery_notice(
                &project,
                &task,
                &event,
                message,
                holder.as_deref(),
                &release.facts,
            )?;
        }
        writer.settle_task_delivery_notice(&notice.id)
    }

    #[cfg(test)]
    fn settle_task_delivery_notice(&self, id: &str) -> Result<bool, String> {
        self.tracker_store()?.settle_delivery_notice(id).stored()?;
        Ok(true)
    }

    #[cfg(test)]
    fn freeze_task_delivery_notice(
        &mut self,
        project: &str,
        task: &Task,
        notice: &DeliveryNotice,
        release: &Release,
    ) -> Result<Value, String> {
        let standing = release.standing;
        let event: TaskEvent =
            serde_json::from_value(notice.payload.clone()).map_err(|e| e.to_string())?;
        let recipients = self.task_delivery_notice_recipients(project, task, &event, standing)?;
        self.freeze_notice_messages(project, task, &event, notice, &release.facts, recipients)
    }

    fn freeze_notice_messages(
        &self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        notice: &DeliveryNotice,
        facts: &ReleaseFacts,
        recipients: NoticeRecipients,
    ) -> Result<Value, String> {
        let mut messages = Vec::new();
        for agent in &recipients.agents {
            let Ok(entity) = self.live_task_delivery_agent(project, agent) else {
                continue;
            };
            let address = self.resolve_conversation_address(&entity, Some(agent))?;
            let audience = if event.kind == TaskEventKind::Unblocked {
                recipients.audience(self, &entity, agent)
            } else {
                ReleaseAudience::Tracker
            };
            let body = task_delivery_notice_body(task, event, audience, facts);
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

    #[cfg(test)]
    fn task_delivery_notice_recipients(
        &mut self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        standing: ReleaseStanding,
    ) -> Result<NoticeRecipients, String> {
        let intent = self
            .tracker_store()?
            .current_delivery_intent(&task.id)
            .stored()?;
        let pending = match &intent {
            Some(intent) if intent.state != "delivered" => {
                self.operation_receipt(&intent.operation_id)?.is_none()
            }
            _ => false,
        };
        let mut recipients =
            self.notice_recipients(project, task, event, standing, intent.as_ref(), pending);
        self.ensure_notice_coordinator(project, &mut recipients)?;
        Ok(recipients)
    }

    /// Compute the exact audience without minting a recipient or running SQL.
    fn notice_recipients(
        &self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        standing: ReleaseStanding,
        intent: Option<&DeliveryIntent>,
        pending: bool,
    ) -> NoticeRecipients {
        match event.kind {
            TaskEventKind::Unblocked => self.release_recipients(project, task, standing, intent),
            TaskEventKind::DispatchFailed => NoticeRecipients {
                coordinator: true,
                ..Default::default()
            },
            _ => self.dependency_recipients(project, task, intent, pending),
        }
    }

    fn ensure_notice_coordinator(
        &mut self,
        project: &str,
        recipients: &mut NoticeRecipients,
    ) -> Result<(), String> {
        if recipients.coordinator {
            let coordinator = match self.notice_coordinator(project) {
                Some(agent) => agent,
                None => {
                    let owner = self.project_ensure_conversation(&json!({"project_id":project}))?;
                    let entity = owner["run_id"].as_str().ok_or("coordinator has no owner")?;
                    self.ensure_primary_agent(entity)?
                }
            };
            recipients.push(coordinator);
        }
        Ok(())
    }

    fn notice_coordinator(&self, project: &str) -> Option<String> {
        let owner = self.project_snapshot_conversation_run(project)?;
        self.project_pin(&owner).map(str::to_owned)
    }

    fn dependency_recipients(
        &self,
        project: &str,
        task: &Task,
        intent: Option<&DeliveryIntent>,
        pending: bool,
    ) -> NoticeRecipients {
        let mut recipients = NoticeRecipients {
            agents: task.trackers.clone(),
            ..Default::default()
        };
        if let Some(intent) = intent.filter(|_| pending) {
            let holder = self.pending_delivery_holder(project, task, intent);
            recipients
                .agents
                .retain(|agent| Some(agent.as_str()) != holder.as_deref());
            return recipients;
        }
        if let Some(Assignee::Agent { agent_id }) = &task.assignee {
            recipients.push(agent_id.clone());
        }
        if let Some(agent) = intent.and_then(|intent| intent.reservation["agent_id"].as_str()) {
            recipients.push(agent.to_owned());
        }
        recipients
    }

    /// Project agent authority names the currently pinned coordinator.
    fn holding_agent(&self, project: &str, task: &Task) -> Option<String> {
        match &task.assignee {
            Some(Assignee::Agent { agent_id }) => Some(agent_id.clone()),
            Some(Assignee::ProjectAgent) => self.notice_coordinator(project),
            _ => None,
        }
    }

    fn holder_release(
        &self,
        project: &str,
        task: &Task,
        standing: ReleaseStanding,
        intent: Option<&DeliveryIntent>,
    ) -> Option<String> {
        if standing != ReleaseStanding::Current
            || intent.is_some()
            || task.state != crate::tracker::TaskState::Open
            || !crate::store::holder_stopped_on_a_blocker(task)
        {
            return None;
        }
        self.holding_agent(project, task)
    }

    fn release_recipients(
        &self,
        project: &str,
        task: &Task,
        standing: ReleaseStanding,
        intent: Option<&DeliveryIntent>,
    ) -> NoticeRecipients {
        // An active assignment gives the holder its brief through dispatch.
        // Only a holder who stopped on its wait receives the release wake.
        let holder = intent
            .and_then(|intent| self.pending_delivery_holder(project, task, intent))
            .or_else(|| self.holding_agent(project, task));
        let holder_release = self.holder_release(project, task, standing, intent);
        let mut recipients = NoticeRecipients {
            agents: task
                .trackers
                .iter()
                .filter(|agent| Some(agent.as_str()) != holder.as_deref())
                .cloned()
                .collect(),
            coordinator: task.assignee.is_none() && intent.is_none(),
            holder_release: holder_release.clone(),
        };
        if let Some(holder) = holder_release {
            recipients.push(holder);
        }
        recipients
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
            return self.notice_coordinator(project);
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
        let mut removed = Vec::new();
        for id in event.payload["removed_task_ids"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let task = self.tracker_store()?.load_tracker_task(id).stored()?;
            removed.push((id.to_string(), task.map(|t| (t.number, t.title))));
        }
        Ok(removed_prerequisites_text(&removed))
    }
}

impl AgentWrite<'_> {
    fn post_saved_delivery_notice(
        &mut self,
        project: &str,
        task: &Task,
        event: &TaskEvent,
        message: &Value,
        holder: Option<&str>,
        facts: &ReleaseFacts,
    ) -> Result<(), String> {
        let params = &message["params"];
        let (Some(agent), Some(entity)) =
            (params["agent_id"].as_str(), params["entity_id"].as_str())
        else {
            return Ok(());
        };
        // A saved holder release is checked again on every attempt: the
        // holder may have been reassigned or picked the task up meanwhile.
        if message["holder_release"].is_string() && holder != Some(agent) {
            return Ok(());
        }
        if self
            .live_task_delivery_agent(project, agent)
            .ok()
            .as_deref()
            != Some(entity)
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
        let address = self.resolve_conversation_address(entity, Some(agent))?;
        if Some(self.conversation_at(&address)?.id.as_str()) != params["thread_id"].as_str() {
            return Ok(());
        }
        let message = refreshed_notice_message(task, event, message, facts);
        self.thread_post_frozen_task(&message)?;
        Ok(())
    }
}

#[derive(Default)]
struct NoticeRecipients {
    agents: Vec<String>,
    coordinator: bool,
    holder_release: Option<String>,
}

impl NoticeRecipients {
    fn push(&mut self, agent: String) {
        if !self.agents.contains(&agent) {
            self.agents.push(agent);
        }
    }

    fn audience(&self, app: &AppState, entity: &str, agent: &str) -> ReleaseAudience {
        if self.holder_release.as_deref() == Some(agent) {
            return ReleaseAudience::Holder;
        }
        if self.coordinator && app.is_project_coordinator(entity, agent) {
            return ReleaseAudience::Coordinator;
        }
        ReleaseAudience::Tracker
    }
}

/// The saved message with its body written from the facts screened for it:
/// recipients, conversation and operation stay as saved, but a release held
/// through later changes names what is true when it is sent. A message saved
/// without an audience is sent as it was saved.
fn refreshed_notice_message(
    task: &Task,
    event: &TaskEvent,
    message: &Value,
    facts: &ReleaseFacts,
) -> Value {
    let mut message = message.clone();
    if let Some(audience) = ReleaseAudience::saved(&message["audience"]) {
        message["params"]["body"] = json!(task_delivery_notice_body(task, event, audience, facts));
    }
    message
}

fn removed_prerequisites_text(removed: &[(String, Option<(u64, String)>)]) -> String {
    if removed.is_empty() {
        return String::new();
    }
    let names: Vec<String> = removed
        .iter()
        .map(|(id, task)| match task {
            Some((number, title)) => notice_words::removed_prerequisite(*number, title, id),
            None => id.clone(),
        })
        .collect();
    notice_words::prerequisites_removed(&names)
}

fn task_delivery_notice_body(
    task: &Task,
    event: &TaskEvent,
    audience: ReleaseAudience,
    facts: &ReleaseFacts,
) -> String {
    let mut body = match audience {
        ReleaseAudience::Holder => notice_words::holder_release_line(task),
        _ => notice_words::dependency_line(task, event, audience == ReleaseAudience::Coordinator),
    };
    if event.kind == TaskEventKind::Unblocked {
        let closed: Vec<notice_words::ClosedPrerequisite> = facts
            .closed
            .iter()
            .map(|edge| (edge.number, edge.title.as_str(), edge.task_id.as_str()))
            .collect();
        let closure = if closed.is_empty() {
            String::new()
        } else {
            notice_words::prerequisites_closed(&closed, task)
        };
        for context in [removed_prerequisites_text(&facts.removed), closure] {
            if !context.is_empty() {
                body.push_str("\n\n");
                body.push_str(&context);
            }
        }
    }
    body
}

/// The standing and facts a delivery attempt acts on, from the screen.
#[cfg(test)]
struct Release {
    standing: ReleaseStanding,
    facts: ReleaseFacts,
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
            let store = self.tracker_store().unwrap().clone();
            let release = Release {
                standing: store
                    .unblocked_release_standing(&task.project_path, &task.id, &notice.id)
                    .unwrap(),
                facts: store.release_facts_for_test(&notice),
            };
            let frozen = self
                .freeze_task_delivery_notice(&project, &task, &notice, &release)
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
    pub(in crate::app) fn review6_pump_screened(&mut self, screened: Option<ScreenedRelease>) {
        assert!(self.pump_task_delivery_notices(screened).unwrap());
    }

    /// Refreshes a saved holder message from facts screened off the lock.
    pub(in crate::app) fn review6_refresh(
        &self,
        task: &Task,
        notice: &DeliveryNotice,
        facts: &ReleaseFacts,
    ) {
        let event: TaskEvent = serde_json::from_value(notice.payload.clone()).unwrap();
        let msg = &notice.admitted.as_ref().unwrap()[0];
        assert_eq!(msg["audience"], "holder");
        refreshed_notice_message(task, &event, msg, facts);
    }
}
