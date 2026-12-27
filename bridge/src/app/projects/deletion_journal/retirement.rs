//! Reconstruct retirement from recorded identities and the live registry on
//! every attempt. Removed tabs' unreaped receipts survive a failed attempt.
use super::*;
use crate::app::git::deferred::DeferredGitWork;
use crate::app::runtime::delivery::queue::DeliveryCompletion;
use crate::store::secrets::ProjectTaskRetirement;

struct RetireDeletionSessions {
    operation: DeletionOperation,
    deletion: ProjectDeletion,
    retirements: Vec<crate::reaper::Retirement>,
    deliveries: Vec<DeliveryCompletion>,
    store: Store,
    sources: Vec<PathBuf>,
    handed_on: HandedOn,
}
impl AppState {
    /// Retire the project's sessions now; the returned stage waits for them.
    pub(super) fn deletion_retirement(
        &mut self,
        deletion: ProjectDeletion,
        operation: DeletionOperation,
    ) -> Result<DeferredWork, String> {
        operation.check(self)?;
        let plan = &deletion.plan;
        let mut retirements = self
            .project_deletion_retirements
            .get(&plan.project_id)
            .cloned()
            .unwrap_or_default();
        let deliveries = agents::deliveries(self, plan);
        let stopping = self
            .session_registry
            .retiring_project_sessions(&plan.project_id);
        let keys = self.session_registry.project_deletion_keys(plan);
        for key in keys {
            if let Some(retirement) = self.retire_tab(&key, "closed") {
                retirements.push(retirement);
            }
        }
        self.revoke_project_agents(&plan.run_ids);
        self.revoke_project_agents(&plan.plan_ids);
        self.project_deletion_retirements
            .insert(plan.project_id.clone(), retirements.clone());
        retirements.extend(stopping);
        Ok(Self::project_deletion_work(RetireDeletionSessions {
            operation,
            sources: self.deletion_sources(&deletion.plan),
            deletion,
            retirements,
            deliveries,
            store: self.store.clone().ok_or("missing deletion store")?,
            handed_on: HandedOn::default(),
        }))
    }
    fn recorded_cleanup(
        &mut self,
        deletion: ProjectDeletion,
        operation: DeletionOperation,
    ) -> Result<DeferredWork, String> {
        operation.check(self)?;
        if deletion.phase == "prepared" {
            super::registration::config_removal(self, deletion, operation)
        } else {
            Ok(Self::project_deletion_work(
                super::execution::DeleteRecordedProject::capture(self, deletion, operation)?,
            ))
        }
    }
}
impl DeferredGitWork for RetireDeletionSessions {
    fn run(&self, _: &Value) -> Result<Value, String> {
        for retirement in &self.retirements {
            if !retirement.wait(crate::orchestrator::CHECKOUT_REAP_WAIT) {
                return Err(
                    "Project deletion-pending: a process has not exited; retry project.delete"
                        .into(),
                );
            }
        }
        for delivery in &self.deliveries {
            if !delivery.wait(crate::orchestrator::CHECKOUT_REAP_WAIT) {
                return Err(
                    "Project deletion-pending: an agent is still stopping; retry project.delete"
                        .into(),
                );
            }
        }
        validate_plan(&self.store, &self.deletion, &self.sources)?;
        self.store
            .writer()
            .mark_sync_dirty("registry", "lifecycle", crate::store::sync::now_ms())
            .map_err(|e| e.to_string())?;
        if self.deletion.phase == "prepared" {
            let task_retirement = if self.deletion.plan.delete_tasks {
                ProjectTaskRetirement::UnboundOnly
            } else {
                ProjectTaskRetirement::All
            };
            self.store
                .writer()
                .secrets_retire_project_before_deletion(
                    &self.deletion.plan.project_id,
                    task_retirement,
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(Value::Null)
    }
    fn settle(&self, app: &mut AppState, _: Value) -> Result<crate::app::VerbReply, String> {
        self.operation.check(app)?;
        // A delivery caught by the fence may requeue itself as its last
        // callback runs. Drop those retries before the owners disappear.
        if !self.deliveries.is_empty() {
            let plan = &self.deletion.plan;
            app.delivery_queue.retain_queued(|turn| {
                !plan.run_ids.contains(&turn.owner) && !plan.plan_ids.contains(&turn.owner)
            });
        }
        app.project_deletion_retirements.remove(&self.operation.id);
        let cleanup = app.recorded_cleanup(self.deletion.clone(), self.operation.clone())?;
        Ok(self.handed_on.hand_on(cleanup))
    }
    fn invalidates_on_error(&self) -> bool {
        true
    }
    fn invalidate(&self, app: &mut AppState) {
        if !self.handed_on.get() {
            self.operation.finish(app);
        }
    }
}
