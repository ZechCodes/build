//! Durable task hand-offs. Each checkpoint preserves identities across restart.
use super::dispatch::{assignment_notice, envelope_of, AssignTarget, Delivered};
use super::{StoredAnswer, TaskWrite};
use crate::app::device_lifecycle::RegistryJobLease;
use crate::app::git::deferred::DeferredGit;
use crate::app::transactions::AgentWrite;
use crate::app::workspaces::filesystem_claims::FilesystemLease;
use crate::app::{AgentSender, AppState};
use crate::store::{DeliveryClaim, DeliveryIntent};
use crate::tracker::{Actor, Task};
use serde_json::{json, Value};

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::app) enum DeferredDeliveryBoundary {
    Reserved,
    Materialized,
    Agent,
    Frozen,
    Posted,
    Settled,
}

#[cfg(test)]
thread_local! {
    static STOP_AFTER: std::cell::Cell<Option<DeferredDeliveryBoundary>> = const { std::cell::Cell::new(None) };
}

macro_rules! stop_after {
    ($boundary:ident) => {{
        #[cfg(test)]
        {
            let stopped = STOP_AFTER.with(|stop| {
                if stop.get() == Some(DeferredDeliveryBoundary::$boundary) {
                    stop.set(None);
                    true
                } else {
                    false
                }
            });
            if stopped {
                return Ok(());
            }
        }
    }};
}

pub(in crate::app) struct TaskDeliveryWork {
    pub intent: DeliveryIntent,
    pub git: Option<DeliveryGit>,
    pub reservation: super::TaskDeliveryReservation,
}

/// Holds both claims through Git and any wait for settlement.
pub(in crate::app) struct DeliveryGit {
    git: DeferredGit,
    _filesystem: Option<FilesystemLease>,
    _registry: Option<RegistryJobLease>,
}

impl DeliveryGit {
    pub(in crate::app) fn run(&self) -> Result<Value, String> {
        self.git.run()
    }

    pub(super) fn release_claims(self) -> DeferredGit {
        self.git
    }
}

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn stop_task_delivery_after_for_test(
        &self,
        boundary: DeferredDeliveryBoundary,
    ) {
        STOP_AFTER.with(|stop| stop.set(Some(boundary)));
    }

    #[cfg(test)]
    pub(in crate::app) fn pump_task_deliveries_for_test(&mut self) -> Result<bool, String> {
        let page = self
            .tracker_store()?
            .reconcile_waiting_on_excluding_projects(100, &self.archived_project_keys())
            .stored()?;
        let noticed = self.round3_pump_one_notice()?;
        let Some(work) = self.prepare_task_delivery()? else {
            return Ok(page.pending || noticed);
        };
        let result = work.git.as_ref().map(DeliveryGit::run);
        self.finish_prepared_task_delivery(work, result)?;
        Ok(true)
    }

    /// Inline fixtures use the same per-intent writer as the background worker.
    #[cfg(test)]
    pub(in crate::app) fn prepare_task_delivery(
        &mut self,
    ) -> Result<Option<TaskDeliveryWork>, String> {
        let excluded = self.archived_project_keys();
        let candidates = self
            .tracker_store()?
            .delivery_candidate_page(0, i64::MAX, 100, &excluded)
            .stored()?;
        for (_, candidate) in candidates {
            let Some(reservation) = self.task_deliveries.try_reserve(&candidate.id) else {
                continue;
            };
            if let Some(intent) = self.claim_task_delivery(&candidate)? {
                if let Some(work) = self.prepare_claimed_delivery(intent, reservation)? {
                    return Ok(Some(work));
                }
            }
        }
        Ok(None)
    }

    pub(super) fn prepare_claimed_delivery(
        &mut self,
        mut intent: DeliveryIntent,
        reservation: super::TaskDeliveryReservation,
    ) -> Result<Option<TaskDeliveryWork>, String> {
        if self.operation_receipt(&intent.operation_id)?.is_some() {
            return Ok(Some(TaskDeliveryWork {
                intent,
                git: None,
                reservation,
            }));
        }
        match self.prepare_delivery_resource(&mut intent) {
            Ok(git) => {
                // Claim before the service releases the app mutex. Provisioning
                // persists a workspace snapshot just like an ordinary RPC job.
                let git = git.map(|git| DeliveryGit {
                    _filesystem: self.claim_git_filesystem(&git),
                    _registry: git
                        .registry_change
                        .then(|| self.claim_device_registry_job()),
                    git,
                });
                Ok(Some(TaskDeliveryWork {
                    intent,
                    git,
                    reservation,
                }))
            }
            Err(error) => {
                self.fail_task_delivery(&intent, &error)?;
                Ok(None)
            }
        }
    }

    pub(super) fn claim_task_delivery(
        &self,
        intent: &DeliveryIntent,
    ) -> Result<Option<DeliveryIntent>, String> {
        match self
            .tracker_store()?
            .claim_delivery_intent_observed(&intent.id, intent.generation)
            .stored()?
        {
            DeliveryClaim::Claimed(intent) => Ok(Some(intent)),
            DeliveryClaim::Reblocked(intent) => {
                self.publish_task_delivery_state(&intent);
                Ok(None)
            }
            DeliveryClaim::Unavailable => Ok(None),
        }
    }

    pub(super) fn publish_task_delivery_state(&self, intent: &DeliveryIntent) {
        self.assert_tracker_scope(|| crate::app::scopes::ScopeKey::Task(intent.task_id.clone()));
        let Some(project) = self.project_by_key(&intent.project_path) else {
            return;
        };
        let assignment = super::inbox::deferred_assignment(intent)
            .expect("retry or reblock leaves a pending assignment");
        if self.install_snapshot_task_delivery(&project.id, &intent.task_id, assignment) {
            self.publish_task_snapshot_projection();
            self.changes.note_board();
        }
        self.changes
            .note_tasks(&project.id, std::slice::from_ref(&intent.task_id));
    }

    pub(super) fn prepare_delivery_resource(
        &mut self,
        intent: &mut DeliveryIntent,
    ) -> Result<Option<DeferredGit>, String> {
        let (project, task, target) = self.guard_task_delivery(intent)?;
        self.capture_existing_delivery_recipient(intent, &project, &target)?;
        if !matches!(target, AssignTarget::NewWorkspace { .. })
            || intent.reservation["materialized"] == true
        {
            return Ok(None);
        }
        if intent.reservation.get("workspace").is_none() {
            let saved =
                self.reserve_deferred_workspace(&project, &target, &task.title, &intent.actor)?;
            if intent.reservation.is_null() {
                intent.reservation = json!({});
            }
            intent.reservation["workspace"] = saved;
            self.checkpoint_task_delivery(intent)?;
        }
        #[cfg(test)]
        if STOP_AFTER.with(|stop| stop.get() == Some(DeferredDeliveryBoundary::Reserved)) {
            STOP_AFTER.with(|stop| stop.set(None));
            return Ok(None);
        }
        self.guard_task_delivery(intent)?;
        self.prepare_deferred_workspace(&intent.reservation["workspace"])
            .map(Some)
    }

    /// The inline fixture releases the claims under the app mutex, like the
    /// service settlement.
    #[cfg(test)]
    pub(in crate::app) fn finish_prepared_task_delivery(
        &mut self,
        work: TaskDeliveryWork,
        result: Option<Result<Value, String>>,
    ) -> Result<(), String> {
        // Settlement still holds the app mutex, including every error path.
        let git = work.git.map(DeliveryGit::release_claims);
        self.device_lifecycle_holds += 1;
        let finished = self.finish_task_delivery(work.intent, git.as_ref(), result);
        self.device_lifecycle_holds -= 1;
        self.settle_device_lifecycle();
        finished
    }

    pub(super) fn end_delivery_attempt(
        &mut self,
        intent: &DeliveryIntent,
        finished: Result<(), String>,
    ) -> Result<(), String> {
        self.assert_tracker_scope(|| crate::app::scopes::ScopeKey::Task(intent.task_id.clone()));
        if let Err(error) = finished {
            self.fail_task_delivery(intent, &error)?;
        }
        Ok(())
    }

    pub(super) fn finish_task_delivery(
        &mut self,
        mut intent: DeliveryIntent,
        git: Option<&DeferredGit>,
        result: Option<Result<Value, String>>,
    ) -> Result<(), String> {
        let finished = self.finish_delivery_steps(&mut intent, git, result);
        self.end_delivery_attempt(&intent, finished)
    }

    fn finish_delivery_steps(
        &mut self,
        intent: &mut DeliveryIntent,
        git: Option<&DeferredGit>,
        result: Option<Result<Value, String>>,
    ) -> Result<(), String> {
        if let Some(result) = result {
            let git = git.expect("a resource result has its job");
            if !self.settle_delivery_resource(intent, git, result)? {
                return Ok(());
            }
            stop_after!(Materialized);
        }
        if !self
            .tracker_store()?
            .delivery_intent_is_current(&intent.id, intent.generation)
            .stored()?
            && self.operation_receipt(&intent.operation_id)?.is_none()
        {
            return Ok(());
        }
        AgentWrite::inline(self).advance_task_delivery(intent)
    }

    pub(super) fn settle_delivery_resource(
        &mut self,
        intent: &mut DeliveryIntent,
        git: &DeferredGit,
        result: Result<Value, String>,
    ) -> Result<bool, String> {
        let current = self.guard_task_delivery(intent);
        if let Err(error) = current {
            if git.invalidates || git.call.invalidates_on_error() {
                git.call.invalidate(self);
            }
            return Err(error);
        }
        let settled = result.and_then(|value| git.call.settle(self, value));
        if git.invalidates || git.call.invalidates_on_error() {
            git.call.invalidate(self);
        }
        // Materializing the delivery's workspace answers; it hands nothing on.
        let settled = settled?.expect_answered("tasks.delivery");
        if let Some(warnings) = settled.get("warnings") {
            intent.reservation["warnings"] = warnings.clone();
        }
        if !self
            .tracker_store()?
            .delivery_authority_current(&intent.id, intent.generation)
            .stored()?
        {
            return Ok(false);
        }
        intent.reservation["materialized"] = json!(true);
        self.checkpoint_task_delivery(intent)?;
        Ok(true)
    }

    pub(super) fn reserve_delivery_agent(
        &mut self,
        intent: &mut DeliveryIntent,
        project: &str,
        target: &AssignTarget,
    ) -> Result<(), String> {
        let workspace = intent.reservation["workspace"]["id"].as_str();
        let (agent, entity, workspace) =
            self.deferred_assignment_agent(project, target, workspace, &intent.actor, &intent.id)?;
        if intent.reservation.is_null() {
            intent.reservation = json!({});
        }
        intent.reservation["agent_id"] = json!(agent);
        intent.reservation["entity_id"] = json!(entity);
        intent.reservation["workspace_id"] = json!(workspace);
        self.remember_delivery_recipient(intent, &entity, &agent)?;
        self.checkpoint_task_delivery(intent)
    }

    fn capture_existing_delivery_recipient(
        &self,
        intent: &mut DeliveryIntent,
        project: &str,
        target: &AssignTarget,
    ) -> Result<(), String> {
        if intent.admitted.is_some() || intent.reservation.get("frozen_recipient").is_some() {
            return Ok(());
        }
        if let Some(agent) = self.assignment_recipient(project, target, &intent.reservation) {
            let entity = self.live_task_delivery_agent(project, &agent)?;
            self.remember_delivery_recipient(intent, &entity, &agent)?;
            self.checkpoint_task_delivery(intent)?;
        }
        Ok(())
    }

    fn remember_delivery_recipient(
        &self,
        intent: &mut DeliveryIntent,
        entity: &str,
        agent: &str,
    ) -> Result<(), String> {
        if intent.reservation.get("frozen_recipient").is_none() {
            let address = self.delivery_recipient_address(entity, agent)?;
            if intent.reservation.is_null() {
                intent.reservation = json!({});
            }
            intent.reservation["frozen_recipient"] = address;
        }
        Ok(())
    }

    fn delivery_recipient_address(&self, entity: &str, agent: &str) -> Result<Value, String> {
        let address = self.resolve_conversation_address(entity, Some(agent))?;
        Ok(json!([
            entity,
            agent,
            address.conversation_id,
            self.conversation_at(&address)?.id
        ]))
    }

    fn guard_delivery_recipient_generation(
        &self,
        intent: &DeliveryIntent,
        project: &str,
    ) -> Result<(), String> {
        let Some(saved) = intent.reservation.get("frozen_recipient") else {
            return Ok(());
        };
        let agent = saved[1]
            .as_str()
            .ok_or("invalid saved delivery recipient")?;
        let entity = self.live_task_delivery_agent(project, agent)?;
        if self.delivery_recipient_address(&entity, agent)? != *saved {
            return Err("task delivery recipient conversation was reset".into());
        }
        Ok(())
    }

    fn checkpoint_task_delivery(&self, intent: &DeliveryIntent) -> Result<(), String> {
        self.tracker_store()?
            .checkpoint_delivery_intent(
                &intent.id,
                intent.generation,
                intent.reservation.clone(),
                intent.admitted.clone(),
            )
            .stored()?;
        Ok(())
    }

    pub(super) fn guard_task_delivery(
        &mut self,
        intent: &DeliveryIntent,
    ) -> Result<(String, Task, AssignTarget), String> {
        if !self
            .tracker_store()?
            .delivery_intent_is_current(&intent.id, intent.generation)
            .stored()?
        {
            return Err("task delivery is no longer ready or current".into());
        }
        let (project, task) = self.tracker_task(&intent.task_id)?;
        if self.tracker_project_path(&project)? != intent.project_path {
            return Err("task delivery project changed".into());
        }
        self.guard_delivery_sender(intent, &project)?;
        let target = AssignTarget::parse(Some(&intent.target))?;
        self.validate_task_delivery_target(&project, &target)?;
        self.guard_delivery_recipient_generation(intent, &project)?;
        if let Some(agent) = intent.reservation["agent_id"].as_str() {
            let entity = self.live_task_delivery_agent(&project, agent)?;
            if intent.reservation["entity_id"].as_str() != Some(&entity) {
                return Err("task delivery target changed".into());
            }
            self.guard_delivery_workspace(intent, &project, &entity)?;
        }
        Ok((project, task, target))
    }

    pub(super) fn validate_task_delivery_target(
        &self,
        project: &str,
        target: &AssignTarget,
    ) -> Result<(), String> {
        self.tracker_project_path(project)?;
        match target {
            AssignTarget::Agent { agent_id } => {
                self.live_task_delivery_agent(project, agent_id)?;
            }
            AssignTarget::NewAgent { workspace_id, .. } => {
                let workspace = self
                    .workspaces
                    .get(workspace_id)
                    .ok_or_else(|| format!("unknown workspace_id: {workspace_id}"))?;
                if workspace.project_id != project {
                    return Err("task delivery workspace is in another project".into());
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(in crate::app) fn live_task_delivery_agent(
        &self,
        project: &str,
        agent: &str,
    ) -> Result<String, String> {
        let entity = self.agent_of_this_project(project, agent)?;
        let owner = self
            .runs
            .get(&entity)
            .ok_or("task delivery owner was removed")?;
        if owner.run.state.is_terminal() {
            return Err("task delivery owner was retired".into());
        }
        Ok(entity)
    }

    fn guard_delivery_sender(&self, intent: &DeliveryIntent, project: &str) -> Result<(), String> {
        if let Some(saved) = &intent.sender {
            let entity = saved["entity_id"].as_str().ok_or("invalid saved sender")?;
            let agent = saved["agent_id"].as_str().ok_or("invalid saved sender")?;
            if intent.actor.agent_id() != Some(agent) {
                return Err("saved sender does not match assignment actor".into());
            }
            if self.live_task_delivery_agent(project, agent)? != entity {
                return Err("task assigner no longer belongs to project".into());
            }
            let generation = crate::app::mcp::McpConversationGeneration {
                entity_id: entity.into(),
                agent_id: agent.into(),
                thread_id: saved["thread_id"]
                    .as_str()
                    .ok_or("invalid saved sender generation")?
                    .into(),
            };
            generation.guard(self)?;
        } else if matches!(intent.actor, Actor::Agent { .. }) {
            return Err("task assigner has no saved authority".into());
        }
        Ok(())
    }

    fn freeze_task_delivery(&self, intent: &DeliveryIntent, task: &Task) -> Result<Value, String> {
        let entity = intent.reservation["entity_id"]
            .as_str()
            .ok_or("task delivery has no owner")?;
        let agent = intent.reservation["agent_id"]
            .as_str()
            .ok_or("task delivery has no agent")?;
        let address = self.resolve_conversation_address(entity, Some(agent))?;
        let sender = intent.sender.as_ref().map(|saved| AgentSender {
            entity_id: saved["entity_id"].as_str().unwrap(),
            agent_id: saved["agent_id"].as_str().unwrap(),
        });
        let mut body = assignment_notice(task, &self.assigner_name(sender), intent.note.as_deref());
        let released = self.task_dependency_release_context(task)?;
        if !released.is_empty() {
            body.push_str("\n\n");
            body.push_str(&released);
        }
        let (closure, assessed_prerequisite_ids) = self.assignment_closure(task)?;
        if !closure.is_empty() {
            body.push_str("\n\n");
            body.push_str(&closure);
        }
        let requester = sender
            .map(|sender| self.agent_requester(sender))
            .transpose()?;
        let identity = sender.map(|sender| self.sender_identity(sender.entity_id, sender.agent_id));
        Ok(json!({
            "params": {"entity_id":entity,"agent_id":agent,"conversation_id":address.conversation_id,
                "thread_id":self.conversation_at(&address)?.id,"body":body,"operation_id":intent.operation_id},
            "envelope":envelope_of(task), "sender":identity,"requester":requester,
            "intent_id":intent.id,"generation":intent.generation,
            "assessed_prerequisite_ids":assessed_prerequisite_ids,
        }))
    }

    fn settle_task_delivery(
        &mut self,
        intent: &DeliveryIntent,
        entity: &str,
        agent: &str,
    ) -> Result<(), String> {
        if !self
            .tracker_store()?
            .delivery_authority_current(&intent.id, intent.generation)
            .stored()?
        {
            return Ok(());
        }
        let (project, task) = self.tracker_task(&intent.task_id)?;
        let target = AssignTarget::parse(Some(&intent.target))?;
        self.guard_delivery_receipt_target(intent, &project, &target, entity, agent)?;
        let delivered = Delivered {
            workspace_id: intent.reservation["workspace_id"]
                .as_str()
                .map(str::to_string),
            entity_id: entity.into(),
            agent_id: agent.into(),
            operation_id: intent.operation_id.clone(),
        };
        let now = crate::store::now_rfc3339();
        let mut write = TaskWrite::by(intent.actor.clone(), task);
        self.settle_assignment(&mut write, &target, &Some(delivered), &intent.actor, &now)?;
        // Acceptance already recorded assignment. Keep the resolved event
        // for post-commit notices, but append only delivery activity to history.
        let activity = write
            .events
            .iter()
            .filter(|event| event.kind != crate::tracker::TaskEventKind::Assigned)
            .cloned()
            .collect::<Vec<_>>();
        write.task.updated_at = now;
        self.capture_task_identities(
            &mut write.task,
            &write
                .events
                .iter()
                .cloned()
                .map(crate::tracker::TimelineEntry::Event)
                .collect::<Vec<_>>(),
        );
        let sender = intent
            .sender
            .as_ref()
            .and_then(|sender| sender["agent_id"].as_str());
        let footprint =
            self.admitted_delivery_footprint(&write.task, &target, &intent.reservation, sender)?;
        if let Some((observation, additional)) = self
            .tracker_store()?
            .settle_delivery_intent_scoped(
                &intent.id,
                intent.generation,
                &write.task,
                &activity,
                footprint.as_ref(),
            )
            .stored()?
        {
            write.task = observation.current.task.clone();
            write.events.retain(|event| {
                event.kind != crate::tracker::TaskEventKind::Moved
                    || event.payload["to"].as_str() == Some(write.task.status.as_str())
            });
            write.events.extend(additional);
            self.capture_task_completion_authority(
                entity,
                agent,
                &intent.task_id,
                &intent.id,
                intent.generation,
            );
            // The brief already reached this recipient. Other trackers still
            // get ordinary assignment news and the assigner gets its own line.
            write.task.trackers.retain(|tracker| tracker != agent);
            self.publish_observed_task_write(&project, &write, &observation);
        }
        Ok(())
    }

    // Receipt recovery checks current target authority independently of
    // readiness. A valid admitted delivery may settle while reblocked.
    fn guard_delivery_receipt_target(
        &self,
        intent: &DeliveryIntent,
        project: &str,
        target: &AssignTarget,
        entity: &str,
        agent: &str,
    ) -> Result<(), String> {
        if self.tracker_project_path(project)? != intent.project_path {
            return Err("task delivery project changed".into());
        }
        self.validate_task_delivery_target(project, target)?;
        if intent.reservation["entity_id"].as_str() != Some(entity)
            || intent.reservation["agent_id"].as_str() != Some(agent)
            || self.live_task_delivery_agent(project, agent)? != entity
        {
            return Err("task delivery receipt target changed".into());
        }
        self.guard_delivery_workspace(intent, project, entity)
    }

    fn guard_delivery_workspace(
        &self,
        intent: &DeliveryIntent,
        project: &str,
        entity: &str,
    ) -> Result<(), String> {
        let Some(workspace) = intent.reservation["workspace_id"].as_str() else {
            return Ok(());
        };
        self.refuse_foreign_link(project, "workspace_id", workspace)?;
        let root = self
            .workspaces
            .get(workspace)
            .map(|row| self.cached_snapshot_root(&row.root));
        let current = self
            .workspace_of_conversation_in_project(entity, Some(project))
            .and_then(|id| self.workspaces.get(&id))
            .map(|row| self.cached_snapshot_root(&row.root));
        if current != root {
            return Err("task delivery recipient moved to another workspace".into());
        }
        Ok(())
    }

    fn reset_stale_assessment(
        &self,
        intent: &DeliveryIntent,
    ) -> Result<Option<DeliveryIntent>, String> {
        self.tracker_store()?
            .reset_stale_assessment(&intent.id, intent.generation)
            .stored()
    }

    pub(super) fn fail_task_delivery(
        &self,
        intent: &DeliveryIntent,
        error: &str,
    ) -> Result<(), String> {
        let observation = self
            .tracker_store()?
            .fail_delivery_intent_observed(&intent.id, intent.generation, error)
            .stored()?;
        if let Some((current, project)) = observation.zip(self.project_by_key(&intent.project_path))
        {
            let publication = crate::store::TrackerTaskPublication {
                current,
                related: Vec::new(),
                stall_cleared_ancestors: Vec::new(),
            };
            self.publish_observed_task_rows(&project.id, &publication);
        }
        Ok(())
    }
}

impl AgentWrite<'_> {
    pub(super) fn advance_task_delivery(
        &mut self,
        intent: &mut DeliveryIntent,
    ) -> Result<(), String> {
        if let Some(receipt) = self.operation_receipt(&intent.operation_id)? {
            return self.settle_task_delivery(intent, &receipt.entity_id, &receipt.agent_id);
        }
        let (project, task, target) = self.guard_task_delivery(intent)?;
        if matches!(target, AssignTarget::NewWorkspace { .. })
            && intent.reservation["materialized"] != true
        {
            return Ok(());
        }
        if intent.reservation.get("agent_id").is_none() {
            self.reserve_delivery_agent(intent, &project, &target)?;
            stop_after!(Agent);
        }
        self.guard_task_delivery(intent)?;
        if intent.admitted.is_some() {
            if let Some(refreshed) = self.reset_stale_assessment(intent)? {
                *intent = refreshed;
            }
        }
        if intent.admitted.is_none() {
            intent.admitted = Some(self.freeze_task_delivery(intent, &task)?);
            self.checkpoint_task_delivery(intent)?;
            stop_after!(Frozen);
        }
        self.guard_task_delivery(intent)?;
        let admitted = intent.admitted.as_ref().expect("assignment was frozen");
        if let Some(owner) = admitted["params"]["entity_id"].as_str() {
            self.resume_workspace_for(owner)?;
        }
        self.thread_post_frozen_task(admitted)?;
        stop_after!(Posted);
        let receipt = self
            .operation_receipt(&intent.operation_id)?
            .ok_or("task delivery has no admission receipt")?;
        self.settle_task_delivery(intent, &receipt.entity_id, &receipt.agent_id)?;
        stop_after!(Settled);
        Ok(())
    }

    pub(super) fn finish_scoped_delivery(
        &mut self,
        intent: &mut DeliveryIntent,
    ) -> Result<(), String> {
        let outcome = self.advance_if_current(intent);
        self.end_delivery_attempt(intent, outcome)
    }

    fn advance_if_current(&mut self, intent: &mut DeliveryIntent) -> Result<(), String> {
        if !self
            .tracker_store()?
            .delivery_intent_is_current(&intent.id, intent.generation)
            .stored()?
            && self.operation_receipt(&intent.operation_id)?.is_none()
        {
            return Ok(());
        }
        if self.operation_receipt(&intent.operation_id)?.is_none()
            && !self.delivery_can_post(intent)
        {
            return Err("task delivery recipient changed during admission".into());
        }
        self.advance_task_delivery(intent)
    }
}
