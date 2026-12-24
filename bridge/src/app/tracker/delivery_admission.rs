//! Scope a saved assignment from the task graph and its current recipient.

use super::{AssignTarget, StoredAnswer};
use crate::app::scopes::{
    OwnerChain, Reservation, ScopeKey, ScopeLevel, ScopeSet, ScopeSetBuilder,
};
use crate::app::{AppMutex, AppState};
use crate::store::{DeliveryIntent, Store, TaskEditFootprint};
use crate::timing::{FrameTimer, LockedFor};
use crate::tracker::Task;
use serde_json::Value;

pub(super) struct DeliveryTask {
    task: Task,
    footprint: Option<TaskEditFootprint>,
}

impl DeliveryTask {
    pub(super) fn load(store: &Store, intent: &DeliveryIntent) -> Result<Option<Self>, String> {
        store.read_task_projection(|read| {
            let Some(task) = read.load_tracker_task(&intent.task_id).stored()? else {
                return Ok(None);
            };
            if task.is_finished() || task.project_path != intent.project_path {
                return Ok(None);
            }
            let footprint = read.task_edit_footprint(&task, &task).stored()?;
            Ok(Some(Self { task, footprint }))
        })
    }

    pub(super) fn claims(
        &self,
        app: &AppState,
        intent: &DeliveryIntent,
        phase: DeliveryPhase,
    ) -> Option<ScopeSet> {
        let target = AssignTarget::parse(Some(&intent.target)).ok()?;
        let sender = intent
            .sender
            .as_ref()
            .and_then(|saved| saved["agent_id"].as_str());
        let mut claims = app.task_delivery_claims(
            &self.task,
            &target,
            &intent.reservation,
            sender,
            self.footprint.as_ref()?,
        )?;
        if phase == DeliveryPhase::Recipient {
            let project = &app.project_by_key(&intent.project_path)?.id;
            claims = app.assignment_owner_claims(claims, project, &target, intent)?;
        }
        Some(claims.build())
    }

    pub(super) fn admission(&self) -> Option<(&Task, &TaskEditFootprint)> {
        self.footprint
            .as_ref()
            .map(|footprint| (&self.task, footprint))
    }
}

impl AppState {
    pub(super) fn admitted_delivery_footprint(
        &self,
        proposed: &Task,
        target: &AssignTarget,
        reservation: &Value,
        sender: Option<&str>,
    ) -> Result<Option<TaskEditFootprint>, String> {
        let Some(admitted) = crate::app::scopes::entered_set() else {
            return Ok(None);
        };
        if admitted.includes(&ScopeSet::legacy_exclusive()) {
            return Ok(None);
        }
        let changed = || "conflict: assignment owners changed during admission".to_owned();
        self.tracker_store()?.read_task_projection(|read| {
            let current = read
                .load_tracker_task(&proposed.id)
                .stored()?
                .ok_or_else(changed)?;
            let footprint = read
                .task_edit_footprint(&current, proposed)
                .stored()?
                .ok_or_else(changed)?;
            let required = self
                .task_delivery_claims(&current, target, reservation, sender, &footprint)
                .ok_or_else(changed)?
                .build();
            if !admitted.includes(&required) {
                return Err(changed());
            }
            Ok(Some(footprint))
        })
    }

    pub(super) fn task_delivery_claims(
        &self,
        task: &Task,
        target: &AssignTarget,
        reservation: &Value,
        sender: Option<&str>,
        footprint: &TaskEditFootprint,
    ) -> Option<ScopeSetBuilder> {
        let (project, key) = super::scoped::task_project_identity(self, &task.id).ok()?;
        if key != task.project_path {
            return None;
        }
        let mut claims = super::scoped::board::edit_claims(self, &project, &task.id, footprint)?;
        let agent = self.assignment_recipient(&project, target, reservation);
        let workspace = self.assignment_workspace(&project, target, reservation, agent.as_deref());
        if let Some(workspace) = workspace {
            claims = self.claim_assignment_workspace(claims, &project, &workspace)?;
        } else if matches!(target, AssignTarget::NewWorkspace { .. }) {
            // Until the intent has a workspace ID, its project owns the first
            // manifest write. Detached provisioning later admits the saved ID.
            claims = claims.exclusive(&OwnerChain::project(&project), ScopeLevel::Project);
        }
        for recipient in task
            .trackers
            .iter()
            .map(String::as_str)
            .chain(sender)
            .chain(agent.as_deref())
        {
            claims = super::scoped::mutation::claim_agent(self, claims, recipient)?;
        }
        Some(claims)
    }

    fn claim_assignment_workspace(
        &self,
        mut claims: ScopeSetBuilder,
        project: &str,
        workspace: &str,
    ) -> Option<ScopeSetBuilder> {
        claims = super::scoped::workspace_claims(
            self,
            claims,
            project,
            &[workspace.to_owned()].into_iter().collect(),
        )?;
        let Some(row) = self.workspaces.get(workspace) else {
            return Some(claims);
        };
        let root = self.cached_snapshot_root(&row.root);
        for alias in self
            .workspaces
            .iter()
            .filter(|alias| alias.id != workspace && self.cached_snapshot_root(&alias.root) == root)
        {
            claims = claims.exclusive(
                &OwnerChain {
                    workspaces: vec![alias.id.clone()],
                    ..OwnerChain::project(&alias.project_id)
                },
                ScopeLevel::Workspace,
            );
        }
        Some(claims)
    }

    pub(super) fn assignment_recipient(
        &self,
        project: &str,
        target: &AssignTarget,
        reservation: &Value,
    ) -> Option<String> {
        if let Some(agent) = reservation["agent_id"].as_str() {
            return Some(agent.to_owned());
        }
        match target {
            AssignTarget::Agent { agent_id } => Some(agent_id.clone()),
            AssignTarget::ProjectAgent => self
                .project_conversation_run(project)
                .and_then(|owner| self.project_pin(&owner).map(str::to_owned)),
            _ => None,
        }
    }

    fn assignment_workspace(
        &self,
        project: &str,
        target: &AssignTarget,
        reservation: &Value,
        recipient: Option<&str>,
    ) -> Option<String> {
        if let AssignTarget::NewAgent { workspace_id, .. } = target {
            return Some(workspace_id.clone());
        }
        reservation["workspace_id"]
            .as_str()
            .or_else(|| reservation["workspace"]["id"].as_str())
            .map(str::to_owned)
            .or_else(|| {
                let entity = self.entity_of_agent(recipient?)?;
                self.workspace_snapshot_for_conversation(&entity, Some(project))
                    .map(|workspace| workspace.id.clone())
            })
    }

    fn assignment_owner_claims(
        &self,
        claims: ScopeSetBuilder,
        project: &str,
        target: &AssignTarget,
        intent: &DeliveryIntent,
    ) -> Option<ScopeSetBuilder> {
        if let Some(owner) = self.assignment_owner(project, target, intent) {
            let chain = self
                .resolve_scope_owner(Some(&ScopeKey::Run(owner)), None)
                .ok()?;
            return Some(claims.exclusive(&chain, ScopeLevel::Record));
        }
        if matches!(
            target,
            AssignTarget::ProjectAgent | AssignTarget::NewProjectAgent { .. }
        ) {
            return Some(claims.exclusive(
                &OwnerChain::project(project),
                ScopeLevel::ProjectConversation,
            ));
        }
        Some(claims)
    }

    pub(super) fn assignment_owner(
        &self,
        project: &str,
        target: &AssignTarget,
        intent: &DeliveryIntent,
    ) -> Option<String> {
        if let Some((owner, _)) = self.runs.iter().find(|(_, run)| {
            run.agents
                .iter()
                .any(|agent| agent.creation_id.as_deref() == Some(&intent.id))
        }) {
            return Some(owner.clone());
        }
        match target {
            AssignTarget::ProjectAgent | AssignTarget::NewProjectAgent { .. } => {
                self.project_conversation_run(project)
            }
            AssignTarget::NewAgent { .. } | AssignTarget::NewWorkspace { .. } => {
                let workspace =
                    self.assignment_workspace(project, target, &intent.reservation, None)?;
                self.workspace_snapshot_conversation_owner(self.workspaces.get(&workspace)?)
            }
            _ => None,
        }
    }

    /// Creating a fresh recipient needs its own admission after the owner
    /// exists; it cannot use the claims of a previously reserved recipient.
    pub(super) fn delivery_can_post(&self, intent: &DeliveryIntent) -> bool {
        if intent.reservation["agent_id"].is_string() {
            return true;
        }
        match AssignTarget::parse(Some(&intent.target)) {
            Ok(AssignTarget::Agent { .. }) => true,
            Ok(AssignTarget::ProjectAgent) => self
                .project_by_key(&intent.project_path)
                .and_then(|project| {
                    self.assignment_recipient(
                        &project.id,
                        &AssignTarget::ProjectAgent,
                        &intent.reservation,
                    )
                })
                .is_some(),
            _ => false,
        }
    }
}

pub(in crate::app) fn discovery_set() -> ScopeSet {
    ScopeSet::builder()
        .shared(&OwnerChain::default(), ScopeLevel::Device)
        .build()
}

pub(in crate::app) fn covers(grant: &Reservation, claims: &ScopeSet) -> bool {
    grant.set().includes(claims)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum DeliveryPhase {
    Resources,
    Recipient,
    Post,
}

#[derive(Clone, Copy)]
pub(super) enum SettlementAdmission {
    Wait,
    Try,
}

impl SettlementAdmission {
    fn discover<T>(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        read: impl FnOnce(&AppState) -> T,
    ) -> Option<T> {
        let grant = self.reserve(state, timer, discovery_set())?;
        Some(read(&timer.lock_reserved(state, grant)))
    }

    fn reserve(
        self,
        state: &AppMutex,
        timer: &FrameTimer,
        claims: ScopeSet,
    ) -> Option<Reservation> {
        match self {
            Self::Wait => Some(
                state
                    .scopes()
                    .reserve(timer.family(), claims, None)
                    .expect("unbounded settlement reservation"),
            ),
            Self::Try => state.scopes().try_reserve(timer.family(), claims),
        }
    }

    /// Recompute from the committed facts after each detached step. Busy
    /// claims leave a sweep's continuation parked at its current step.
    pub(super) fn lock<'a>(
        self,
        state: &'a AppMutex,
        timer: &'a FrameTimer,
        intent: &DeliveryIntent,
        phase: DeliveryPhase,
    ) -> Option<LockedFor<'a, AppState>> {
        let store = self.discover(state, timer, |app| app.tracker_store().ok().cloned())?;
        if let Some(store) = store {
            for _ in 0..=3 {
                let Ok(Some(task)) = DeliveryTask::load(&store, intent) else {
                    break;
                };
                let claims = self.discover(state, timer, |app| task.claims(app, intent, phase))?;
                let Some(claims) = claims else {
                    break;
                };
                let grant = self.reserve(state, timer, claims)?;
                if let Some(app) = covered_settlement(state, timer, &store, intent, phase, grant) {
                    return Some(app);
                }
            }
        }
        let grant = self.reserve(state, timer, ScopeSet::legacy_exclusive())?;
        Some(timer.lock_reserved(state, grant))
    }
}

fn covered_settlement<'a>(
    state: &'a AppMutex,
    timer: &'a FrameTimer,
    store: &Store,
    intent: &DeliveryIntent,
    phase: DeliveryPhase,
    grant: Reservation,
) -> Option<LockedFor<'a, AppState>> {
    let current = DeliveryTask::load(store, intent).ok()??;
    let app = timer.lock_reserved(state, grant);
    current
        .claims(&app, intent, phase)
        .is_some_and(|required| covers(app.reservation(), &required))
        .then_some(app)
}
