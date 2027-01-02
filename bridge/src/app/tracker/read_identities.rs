//! Live availability is an immutable observation; durable names come from the
//! same SQL snapshot as the task, so a failed roster save cannot leak into it.
use super::identities::{mentioned, plan_identities, retain_known_fields};
use super::read_source::TaskReadSource;
use crate::app::AppState;
use crate::store::PersistedRun;
use crate::tracker::{Task, TaskAgentIdentity, TimelineEntry};
use std::cell::OnceCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Clone, Default)]
pub(super) struct TaskIdentityContext {
    live: HashMap<String, LiveTaskLocation>,
    workspaces: Arc<HashMap<PathBuf, String>>,
    coordinator_by_project: HashMap<String, String>,
}

#[derive(Clone)]
struct LiveTaskLocation {
    owner: String,
    project_id: String,
    coordinator_name: Option<String>,
    workspace_id: Option<String>,
    workspace_name: Option<String>,
    available: bool,
}

#[derive(Default)]
pub(super) struct ReadRosters {
    known: OnceCell<HashMap<String, TaskAgentIdentity>>,
}

impl AppState {
    pub(super) fn task_identity_context(&self) -> TaskIdentityContext {
        let _ownership = self.begin_snapshot_ownership();
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("read_context.task_identity");
        let context = self
            .snapshot_ownership_context()
            .expect("ownership guard captures a context");
        let live = self
            .plans
            .iter()
            .map(|(owner, plan)| (owner, &plan.agents))
            .chain(self.runs.iter().map(|(owner, run)| (owner, &run.agents)))
            .flat_map(|(owner, roster)| roster.agents().iter().map(move |agent| (owner, agent)))
            .filter_map(|(owner, agent)| {
                self.task_live_location(&context, owner, &agent.id)
                    .map(|location| (agent.id.clone(), location))
            })
            .collect();
        let workspaces = Arc::clone(context.task_paths());
        let coordinator_by_project = self
            .projects
            .iter()
            .filter_map(|project| {
                let owner = self.project_snapshot_conversation_run(&project.id)?;
                let pin = self.project_pin(&owner)?;
                Some((project.id.clone(), pin.to_owned()))
            })
            .collect();
        TaskIdentityContext {
            live,
            workspaces,
            coordinator_by_project,
        }
    }

    fn task_live_location(
        &self,
        context: &crate::app::workspaces::ProjectionOwnership,
        owner: &str,
        agent: &str,
    ) -> Option<LiveTaskLocation> {
        let project_agent = crate::agent::is_project_agent(agent);
        let workspace = if project_agent {
            None
        } else {
            self.runs.get(owner)?;
            self.projects.project_id_of(owner)?;
            context
                .task_workspace(owner)
                .and_then(|id| self.workspaces.get(id))
        };
        Some(LiveTaskLocation {
            owner: owner.into(),
            coordinator_name: self.coordinator_default(owner, agent),
            project_id: self
                .projects
                .project_id_of(owner)
                .unwrap_or_default()
                .to_owned(),
            workspace_id: workspace.map(|workspace| workspace.id.clone()),
            workspace_name: workspace.map(|workspace| workspace.name.clone()),
            available: !self.session_registry.agent_binding_retired(agent)
                && (project_agent
                    || workspace.is_some_and(|workspace| {
                        workspace.status == crate::workspace::WorkspaceStatus::Ready
                    })),
        })
    }
}

impl super::read::TaskReadContext {
    #[cfg(unix)]
    pub(in crate::app) fn reader_workspace_name(&self, agent: &str) -> Option<&str> {
        self.identities.live.get(agent)?.workspace_name.as_deref()
    }

    pub(in crate::app) fn coordinator_default(&self, id: &str) -> Option<&str> {
        self.identities.live.get(id)?.coordinator_name.as_deref()
    }
}

impl TaskIdentityContext {
    /// Page readers resolve only referenced agents through maintained point
    /// facts. They never restore the device's entire historical roster set.
    pub(super) fn read_task_bounded(
        &self,
        source: &impl TaskReadSource,
        mut task: Task,
        timeline: &[TimelineEntry],
    ) -> Result<Task, String> {
        use super::StoredAnswer;
        let ids = mentioned(&task, timeline);
        task.identities.retain(|id, _| ids.contains(id));
        for id in ids {
            if let Some((durable, _)) = source.task_summary_identity_with_owner(&id).stored()? {
                let identity = self.identity(&id, &durable);
                task.identities
                    .entry(id)
                    .and_modify(|prior| {
                        *prior = retain_known_fields(prior, identity.clone());
                    })
                    .or_insert(identity);
            } else {
                task.identities
                    .entry(id.clone())
                    .or_insert_with(|| unknown_identity(&id));
            }
        }
        for identity in task.identities.values_mut() {
            identity.available = self
                .live
                .get(&identity.agent_id)
                .is_some_and(|live| live.available);
        }
        Ok(task)
    }

    /// The writer's capture from published state: durable fields from the
    /// edit's own snapshot, association and availability from the published
    /// observation. Like the locked capture, it adds only the agents the task
    /// mentions and resolves, merged with what the task already saved.
    pub(super) fn capture_task(
        &self,
        source: &impl TaskReadSource,
        task: &mut Task,
        timeline: &[TimelineEntry],
    ) {
        let ids = mentioned(task, timeline);
        let rosters = ReadRosters::default();
        AppState::capture_identity_ids_with(task, ids, |id| {
            let known = rosters.known.get_or_init(|| self.stored_identities(source));
            known
                .get(id)
                .map(|durable| self.capture_identity(id, durable))
        });
    }

    pub(super) fn retain_live_owners(
        &mut self,
        previous: &Self,
        app: &AppState,
        published: Option<(&str, bool)>,
    ) {
        self.retain_with(previous, app, |owner| {
            published
                .filter(|(saved, _)| *saved == owner)
                .map(|(_, saved)| saved)
        });
    }

    pub(super) fn retain_saved_owners(
        &mut self,
        previous: &Self,
        app: &AppState,
        owners: &std::collections::HashSet<String>,
    ) {
        self.retain_with(previous, app, |owner| {
            owners.contains(owner).then_some(true)
        });
    }

    fn retain_with(
        &mut self,
        previous: &Self,
        app: &AppState,
        published: impl Fn(&str) -> Option<bool>,
    ) {
        self.live.retain(|id, live| match published(&live.owner) {
            Some(true) => true,
            Some(false) => match previous.live.get(id) {
                Some(prior) => {
                    // A roster rollback preserves committed association,
                    // but cannot undo actual runtime retirement or start.
                    let available = live.available;
                    *live = prior.clone();
                    live.available = available;
                    true
                }
                None => false,
            },
            None => previous.live.contains_key(id),
        });
        for (id, live) in &previous.live {
            let present = app.plans.contains_key(&live.owner) || app.runs.contains_key(&live.owner);
            let publishing = published(&live.owner).is_some();
            if !present && !publishing {
                self.live.entry(id.clone()).or_insert_with(|| live.clone());
            }
        }
    }

    pub(super) fn forget_live_owner(&mut self, owner: &str) {
        self.live.retain(|_, live| live.owner != owner);
    }

    pub(super) fn read_task(
        &self,
        source: &impl TaskReadSource,
        mut task: Task,
        timeline: &[TimelineEntry],
        rosters: &ReadRosters,
    ) -> Task {
        for id in mentioned(&task, timeline) {
            let known = rosters.known.get_or_init(|| self.stored_identities(source));
            if let Some(durable) = known.get(&id) {
                let identity = self.identity(&id, durable);
                task.identities
                    .entry(id)
                    .and_modify(|prior| {
                        *prior = retain_known_fields(prior, identity.clone());
                    })
                    .or_insert(identity);
            } else {
                task.identities
                    .entry(id.clone())
                    .or_insert_with(|| unknown_identity(&id));
            }
        }
        for identity in task.identities.values_mut() {
            identity.available = self
                .live
                .get(&identity.agent_id)
                .is_some_and(|live| live.available);
        }
        task
    }

    pub(super) fn identity(&self, id: &str, durable: &TaskAgentIdentity) -> TaskAgentIdentity {
        let mut identity = self.capture_identity(id, durable);
        if identity.name.is_none() {
            identity.name = self
                .live
                .get(id)
                .and_then(|live| live.coordinator_name.clone());
        }
        identity
    }

    // Writers retain only the chosen name. Readers apply the current project label.
    fn capture_identity(&self, id: &str, durable: &TaskAgentIdentity) -> TaskAgentIdentity {
        let mut identity = durable.clone();
        identity.available = self.live.get(id).is_some_and(|live| live.available);
        if let Some(live) = self.live.get(id) {
            // Only association and availability are observations. Durable
            // names/provider/purpose/ordinal never come from a failed candidate.
            identity.workspace_id = live.workspace_id.clone().or(identity.workspace_id);
            identity.workspace_name = live.workspace_name.clone().or(identity.workspace_name);
        }
        if identity.project_role.is_some() {
            identity.workspace_id = None;
            identity.workspace_name = None;
        }
        identity
    }

    pub(super) fn committed_identity(
        &self,
        mut identity: TaskAgentIdentity,
        owner_worktree_path: Option<&str>,
    ) -> TaskAgentIdentity {
        if identity.project_role.is_none() {
            identity.workspace_id = owner_worktree_path
                .and_then(|path| self.workspaces.get(Path::new(path)))
                .cloned();
        }
        identity
    }

    fn stored_identities(
        &self,
        source: &impl TaskReadSource,
    ) -> HashMap<String, TaskAgentIdentity> {
        let Ok(runs) = source.load_all_run_rosters() else {
            return HashMap::new();
        };
        let plans = source.load_all_plan_rosters().unwrap_or_default();
        let mut known = HashMap::new();
        for identity in self.run_identities(&runs).chain(plan_identities(&plans)) {
            known.entry(identity.agent_id.clone()).or_insert(identity);
        }
        known
    }

    fn run_identities<'a>(
        &'a self,
        runs: &'a [PersistedRun],
    ) -> impl Iterator<Item = TaskAgentIdentity> + 'a {
        runs.iter().flat_map(|run| {
            let workspace_id = self.workspaces.get(Path::new(&run.worktree_path)).cloned();
            run.members()
                .into_iter()
                .map(move |member| TaskAgentIdentity {
                    agent_id: member.id,
                    name: member.name,
                    project_role: member.project_role,
                    ordinal: Some(member.ordinal),
                    workspace_id: workspace_id
                        .clone()
                        .filter(|_| member.project_role.is_none()),
                    workspace_name: member
                        .project_role
                        .is_none()
                        .then(|| run.worktree_name.clone()),
                    provider: Some(member.provider.wire_id().to_string()),
                    available: false,
                })
        })
    }
}

pub(super) fn unknown_identity(id: &str) -> TaskAgentIdentity {
    TaskAgentIdentity {
        agent_id: id.to_string(),
        name: None,
        project_role: None,
        ordinal: None,
        workspace_id: None,
        workspace_name: None,
        provider: None,
        available: false,
    }
}

#[cfg(test)]
mod tests;

impl TaskIdentityContext {
    pub(super) fn project_dependency_owners(
        &self,
        source: &impl TaskReadSource,
        project: &str,
        dependencies: &mut crate::store::DependencySummary,
        row: &mut serde_json::Value,
    ) -> Result<(), String> {
        use super::StoredAnswer;
        for edge in &mut dependencies.waiting_on {
            let pin = self.coordinator_by_project.get(project).map(String::as_str);
            let id = dependency_owner(edge, pin, |id| {
                self.live
                    .get(id)
                    .is_some_and(|live| live.available && live.project_id == project)
            });
            let Some(id) = id else { continue };
            let identity = source
                .task_summary_identity_with_owner(&id)
                .stored()?
                .map_or_else(
                    || unknown_identity(&id),
                    |(durable, _)| self.identity(&id, &durable),
                );
            row["identities"][&id] = serde_json::json!(identity);
        }
        Ok(())
    }
}

pub(super) fn dependency_owner(
    edge: &mut crate::store::DependencyDigest,
    coordinator: Option<&str>,
    current_member: impl Fn(&str) -> bool,
) -> Option<String> {
    use crate::tracker::Assignee;
    match edge.responsible_actor.as_ref()? {
        Assignee::User => None,
        Assignee::Agent { agent_id } => Some(agent_id.clone()),
        Assignee::ProjectAgent => {
            let [assigner, filer] = &edge.owner_candidates;
            let id = assigner
                .as_deref()
                .filter(|id| current_member(id))
                .or_else(|| {
                    filer
                        .as_deref()
                        .filter(|id| crate::agent::is_project_agent(id) && current_member(id))
                })
                .or_else(|| coordinator.filter(|id| current_member(id)))?
                .to_owned();
            edge.responsible_actor = Some(Assignee::Agent {
                agent_id: id.clone(),
            });
            Some(id)
        }
    }
}
