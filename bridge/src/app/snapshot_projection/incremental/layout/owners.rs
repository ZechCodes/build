//! Reuse an accepted owner's layout and closure index after checking live inputs.
use super::{AppState, Arc, BTreeSet, HashMap, PathBuf};
use crate::agent::AgentRoster;
use crate::orchestrator::{ActivePlan, ActiveRun};
use std::{path::Path, sync::OnceLock};

#[derive(PartialEq, Eq)]
struct OwnerLayout {
    id: String,
    project: Option<String>,
    retained_project_path: String,
    root: Option<PathBuf>,
    raw_root: Option<PathBuf>,
    docs_root: Option<PathBuf>,
    structure: OwnerStructure,
    agents: Vec<AgentLayout>,
}

// Equality is the only consumer. Keep native owner fields instead of
// serializing an array for every run and plan during guarded capture.
#[derive(PartialEq, Eq)]
enum OwnerStructure {
    Run {
        branch: String,
        base_branch: String,
        base_sha: Option<String>,
        state: crate::run::RunState,
        plan: Option<crate::plan::PlanId>,
        adopted: bool,
        pinned_agent: Option<String>,
    },
    Plan {
        state: crate::plan::PlanState,
        archived_at: Option<String>,
        base_branch: String,
    },
}

#[derive(PartialEq, Eq)]
struct AgentLayout {
    id: String,
    conversation: Option<String>,
    thread: String,
    generation: u64,
    level: crate::alert::AttentionLevel,
    inbox_pinned_at: Option<String>,
    snooze: Option<crate::snooze::Snooze>,
    choice_revision: u64,
}

fn agent_layouts(
    app: &AppState,
    owner: &str,
    roster: &crate::agent::AgentRoster,
) -> Vec<AgentLayout> {
    roster
        .iter()
        .map(|agent| {
            let thread = app
                .agent_conversation(owner, Some(&agent.id))
                .unwrap_or(&agent.thread);
            AgentLayout {
                id: agent.id.clone(),
                conversation: agent.conversation_id.clone(),
                thread: thread.id.clone(),
                generation: thread.generation_revision,
                level: agent.level(),
                inbox_pinned_at: agent.inbox_pinned_at.clone(),
                snooze: agent.snooze.clone(),
                choice_revision: agent.choice_revision,
            }
        })
        .collect()
}

fn owner_layouts(app: &AppState) -> Vec<OwnerLayout> {
    let runs = app.runs.iter().map(|(id, active)| OwnerLayout {
        id: id.clone(),
        project: app.projects.project_id_of(id).map(str::to_owned),
        retained_project_path: app.projects.project_key_for(id),
        root: Some(app.snapshot_root(&active.worktree.path)),
        raw_root: Some(active.worktree.path.clone()),
        docs_root: None,
        structure: OwnerStructure::Run {
            branch: app.snapshot_run_branch(id, &active.worktree),
            base_branch: active.worktree.base_branch.clone(),
            base_sha: active.base_sha.clone(),
            state: active.run.state,
            plan: active.run.plan_id.clone(),
            adopted: active.adopted,
            pinned_agent: active.pinned_agent_id.clone(),
        },
        agents: agent_layouts(app, id, &active.agents),
    });
    let plans = app.plans.iter().map(|(id, active)| OwnerLayout {
        id: id.clone(),
        project: app.projects.project_id_of(id).map(str::to_owned),
        retained_project_path: app.projects.project_key_for(id),
        root: active
            .workspace
            .as_ref()
            .map(|workspace| app.snapshot_root(&workspace.checkout)),
        raw_root: active
            .workspace
            .as_ref()
            .map(|workspace| workspace.checkout.clone()),
        docs_root: active
            .workspace
            .as_ref()
            .map(|workspace| workspace.docs_dir.clone()),
        structure: OwnerStructure::Plan {
            state: active.plan.state,
            archived_at: active.plan.archived_at.clone(),
            base_branch: active.base_branch.clone(),
        },
        agents: agent_layouts(app, id, &active.agents),
    });
    runs.chain(plans).collect()
}

/// Both the validated native shapes and their derived lookups belong to the
/// same immutable owner layout. Equality checks the shapes in traversal order.
pub(super) struct OwnerLayouts {
    rows: Vec<OwnerLayout>,
    lookup: OnceLock<OwnerLookup>,
}

impl PartialEq for OwnerLayouts {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self, other) || self.rows == other.rows
    }
}

impl Eq for OwnerLayouts {}

impl OwnerLayouts {
    pub(super) fn capture(app: &AppState, previous: Option<&Arc<Self>>) -> Arc<Self> {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_owners");
        if let Some(previous) = previous.filter(|cached| cached.matches(app)) {
            return Arc::clone(previous);
        }
        Arc::new(Self {
            rows: owner_layouts(app),
            lookup: OnceLock::new(),
        })
    }

    fn matches(&self, app: &AppState) -> bool {
        // Startup captures disk-backed inputs through the existing producers.
        // Warm comparisons borrow the observed branches and canonical roots.
        let run_count = app.runs.len();
        if !app.snapshot_projection_initialized() || self.rows.len() != run_count + app.plans.len()
        {
            return false;
        }
        let (runs, plans) = self.rows.split_at(run_count);
        runs.iter()
            .zip(app.runs.iter())
            .all(|(before, (id, run))| before.matches_run(app, id, run))
            && plans
                .iter()
                .zip(app.plans.iter())
                .all(|(before, (id, plan))| before.matches_plan(app, id, plan))
    }

    pub(super) fn with_active_owners<T>(
        &self,
        app: &AppState,
        capture: impl FnOnce(&OwnerIndexes<'_>, BTreeSet<String>) -> T,
    ) -> T {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.owner_closure");
        #[cfg(test)]
        let discovery = super::super::super::work_counts::owner_closure::discover();
        let mut active = app.session_registry.projection_agent_owners();
        active.extend(
            self.rows
                .iter()
                .filter(|owner| {
                    #[cfg(test)]
                    super::super::super::work_counts::owner_closure::discovery_owner(&owner.id);
                    app.entity_agents_working(&owner.id)
                        || app.board.attention().clock(&owner.id).created_at.is_none()
                })
                .map(|owner| owner.id.clone()),
        );
        #[cfg(test)]
        drop(discovery);
        let indexes = OwnerIndexes {
            layouts: &self.rows,
            lookup: self.lookup.get_or_init(|| OwnerLookup::new(&self.rows)),
        };
        capture(&indexes, indexes.expand(&active))
    }
}

impl OwnerLayout {
    fn matches_run(&self, app: &AppState, id: &str, run: &ActiveRun) -> bool {
        let OwnerStructure::Run {
            branch,
            base_branch,
            base_sha,
            state,
            plan,
            adopted,
            pinned_agent,
        } = &self.structure
        else {
            return false;
        };
        branch
            == app
                .snapshot_observations
                .branches
                .get(id)
                .unwrap_or(&run.worktree.recorded_branch)
            && base_branch == &run.worktree.base_branch
            && base_sha == &run.base_sha
            && state == &run.run.state
            && plan == &run.run.plan_id
            && adopted == &run.adopted
            && pinned_agent == &run.pinned_agent_id
            && self.matches_owner(app, id, Some(&run.worktree.path), None, &run.agents)
    }

    fn matches_plan(&self, app: &AppState, id: &str, plan: &ActivePlan) -> bool {
        let OwnerStructure::Plan {
            state,
            archived_at,
            base_branch,
        } = &self.structure
        else {
            return false;
        };
        state == &plan.plan.state
            && archived_at == &plan.plan.archived_at
            && base_branch == &plan.base_branch
            && self.matches_owner(
                app,
                id,
                plan.workspace
                    .as_ref()
                    .map(|workspace| workspace.checkout.as_path()),
                plan.workspace
                    .as_ref()
                    .map(|workspace| workspace.docs_dir.as_path()),
                &plan.agents,
            )
    }

    fn matches_owner(
        &self,
        app: &AppState,
        id: &str,
        raw_root: Option<&Path>,
        docs_root: Option<&Path>,
        agents: &AgentRoster,
    ) -> bool {
        let project = app.projects.project_id_of(id);
        let root = raw_root.map(|path| {
            #[cfg(test)]
            crate::workspace::read_work_counts::observed_root();
            app.snapshot_observations
                .paths
                .get(path)
                .map_or(path, PathBuf::as_path)
        });
        self.id == id
            && self.project.as_deref() == project
            && self.raw_root.as_deref() == raw_root
            && self.root.as_deref() == root
            && self.docs_root.as_deref() == docs_root
            && self.matches_project_key(app, id, project)
            && self.agents.len() == agents.len()
            && self
                .agents
                .iter()
                .zip(agents.iter())
                .all(|(before, agent)| before.matches(app, id, agent))
    }

    fn matches_project_key(&self, app: &AppState, id: &str, project: Option<&str>) -> bool {
        if let Some(project) = project.and_then(|id| app.projects.get(id)) {
            self.retained_project_path == project.project_key
        } else {
            self.retained_project_path == app.projects.project_key_for(id)
        }
    }
}

impl AgentLayout {
    fn matches(&self, app: &AppState, owner: &str, agent: &crate::agent::Agent) -> bool {
        let thread = app
            .agent_conversation(owner, Some(&agent.id))
            .unwrap_or(&agent.thread);
        self.id == agent.id
            && self.conversation == agent.conversation_id
            && self.thread == thread.id
            && self.generation == thread.generation_revision
            && self.level == agent.level()
            && self.inbox_pinned_at == agent.inbox_pinned_at
            && self.snooze == agent.snooze
            && self.choice_revision == agent.choice_revision
    }
}

struct OwnerLookup {
    positions: HashMap<String, usize>,
    conversations: HashMap<String, Vec<usize>>,
    roots: HashMap<String, HashMap<PathBuf, Vec<usize>>>,
}

impl OwnerLookup {
    fn new(layouts: &[OwnerLayout]) -> Self {
        #[cfg(test)]
        super::super::super::work_counts::owner_closure::index_build();
        let mut lookup = Self {
            positions: HashMap::new(),
            conversations: HashMap::new(),
            roots: HashMap::new(),
        };
        for (position, owner) in layouts.iter().enumerate() {
            #[cfg(test)]
            super::super::super::work_counts::owner_closure::index_owner(&owner.id);
            lookup.positions.insert(owner.id.clone(), position);
            for agent in &owner.agents {
                lookup
                    .conversations
                    .entry(agent.conversation.as_ref().unwrap_or(&agent.id).clone())
                    .or_default()
                    .push(position);
            }
            if let Some(root) = &owner.root {
                lookup
                    .roots
                    .entry(owner.project.clone().unwrap_or_default())
                    .or_default()
                    .entry(root.clone())
                    .or_default()
                    .push(position);
            }
        }
        lookup
    }
}

pub(in crate::app::snapshot_projection::incremental) struct OwnerIndexes<'a> {
    layouts: &'a [OwnerLayout],
    lookup: &'a OwnerLookup,
}

impl OwnerIndexes<'_> {
    pub(in crate::app::snapshot_projection::incremental) fn expand(
        &self,
        requested: &BTreeSet<String>,
    ) -> BTreeSet<String> {
        let mut owners = requested.clone();
        let mut pending = owners.iter().cloned().collect::<Vec<_>>();
        while let Some(id) = pending.pop() {
            for position in self.dependencies(&id) {
                let dependency = &self.layouts[position].id;
                if !owners.contains(dependency) {
                    owners.insert(dependency.clone());
                    pending.push(dependency.clone());
                }
            }
        }
        owners
    }

    fn dependencies(&self, id: &str) -> impl Iterator<Item = usize> + '_ {
        let owner = self
            .lookup
            .positions
            .get(id)
            .map(|&position| &self.layouts[position]);
        let aliases = owner
            .into_iter()
            .flat_map(|owner| &owner.agents)
            .flat_map(|agent| {
                [
                    agent.id.as_str(),
                    agent.conversation.as_deref().unwrap_or(&agent.id),
                ]
            })
            .flat_map(move |id| {
                self.lookup
                    .conversations
                    .get(id)
                    .into_iter()
                    .flatten()
                    .copied()
            });
        let roots = owner
            .and_then(|owner| {
                let root = owner.root.as_ref()?;
                self.lookup
                    .roots
                    .get(owner.project.as_deref().unwrap_or_default())?
                    .get(root)
            })
            .into_iter()
            .flatten()
            .copied();
        aliases.chain(roots)
    }
}
