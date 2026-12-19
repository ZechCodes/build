use super::*;
use crate::app::runtime::sessions::ProjectionRegistration;
use crate::workspace::WorkspaceRows;
use std::time::Instant;

/// Only structural inputs belong here. Message contents and active session
/// observations are refreshed through the owner closure instead.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Layout {
    state_root: PathBuf,
    owners: Vec<OwnerLayout>,
    projects: Vec<Value>,
    parked_projects: Vec<Value>,
    project_paths: Vec<(PathBuf, PathBuf)>,
    project_sources: Vec<Vec<crate::app::projects::ProjectSource>>,
    workspaces: WorkspaceRows,
    paths: imbl::OrdMap<PathBuf, PathBuf>,
    existing_paths: BTreeSet<PathBuf>,
    branches: BTreeMap<String, String>,
    reviews: BTreeMap<String, Arc<Value>>,
    lifecycle: HashMap<String, crate::reclaim::LifecycleRecord>,
    registrations: Vec<ProjectionRegistration>,
    pub(super) settings: Value,
    render_mode: (bool, String),
    external_versions: Vec<Option<Instant>>,
    // Probe generations advance on every tick, including identical results.
    // Keep the effective values for the worker. Installation still fences
    // stale loads with the live observation generations.
    pub(super) project_observations: BTreeMap<String, Value>,
    deleting: std::collections::HashSet<String>,
    compaction_policies: crate::app::config::CompactionPolicies,
}

#[derive(Clone, PartialEq, Eq)]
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
#[derive(Clone, PartialEq, Eq)]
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

#[derive(Clone, PartialEq, Eq)]
struct AgentLayout {
    id: String,
    conversation: Option<String>,
    thread: String,
    generation: u64,
    watched: bool,
    choice_revision: u64,
}

impl Layout {
    pub fn capture(app: &AppState) -> Self {
        Self::capture_with_projects(app, None)
    }

    pub fn capture_with_projects(
        app: &AppState,
        projects: Option<&[crate::app::ProjectListRow]>,
    ) -> Self {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_capture");
        #[cfg(test)]
        let _workspace_shape_phase =
            crate::timing::phase_samples::phase("publication.incremental.layout_workspaces");
        // The registry is persistent. Its values include the name and ID
        // that determine list order, so equality needs no sort or deep copy.
        let workspaces = app.workspaces.snapshot_rows();
        #[cfg(test)]
        drop(_workspace_shape_phase);
        Self {
            state_root: app.state_root.clone(),
            owners: owner_layouts(app),
            projects: project_layouts(app, projects),
            parked_projects: app.projects.parked().to_vec(),
            project_paths: app
                .projects
                .iter()
                .map(|project| {
                    (
                        project.home_path.clone(),
                        app.project_worktrees_root(&project.id),
                    )
                })
                .collect(),
            project_sources: app
                .projects
                .iter()
                .map(|project| project.sources.clone())
                .collect(),
            workspaces,
            paths: app.snapshot_observations.paths.clone(),
            existing_paths: app.snapshot_observations.existing_paths.clone(),
            branches: app.snapshot_observations.branches.clone(),
            reviews: app
                .snapshot_observations
                .workspace_reviews
                .iter()
                // The first empty SQL observation after adoption contributes
                // the same wire fields as no observation at all.
                .filter(|(_, review)| {
                    review.value.get("active_review").is_some()
                        || review.value.get("legacy_review").is_some()
                })
                .map(|(id, observed)| (id.clone(), observed.value.clone()))
                .collect(),
            lifecycle: app.workspace_lifecycle.clone(),
            registrations: app.session_registry.projection_layout(),
            settings: app.settings_get_observed(app.snapshot_account_availability()),
            render_mode: (app.qa_agent, app.harness.as_str().to_owned()),
            external_versions: app
                .projects
                .iter()
                .map(|project| {
                    app.board
                        .diff()
                        .external_scan_cache(&project.id)
                        .map(|scan| scan.changed_at)
                })
                .collect(),
            deleting: app.deletion_pending_addresses(),
            project_observations: app
                .snapshot_observations
                .projects
                .lock()
                .unwrap()
                .iter()
                .map(|(id, observed)| (id.clone(), observed.value.clone()))
                .collect(),
            compaction_policies: app.compaction_policies.clone(),
        }
    }

    pub fn expand_owners(&self, app: &AppState, requested: &BTreeSet<String>) -> BTreeSet<String> {
        self.with_owner_inputs(app, |indexes, active| indexes.expand(active, requested))
    }

    /// Keep a status-only publication compatible with the next incremental
    /// build. Every other captured layout input keeps its original fence.
    pub(super) fn refresh_source_sync_statuses(&mut self, app: &AppState) {
        for (row, sources) in self.projects.iter_mut().zip(&mut self.project_sources) {
            let Some(project) = row["id"].as_str().and_then(|id| app.projects.get(id)) else {
                continue;
            };
            if let Some(next) = super::source_sync::patch_status_row(row, &project.sources) {
                *row = next;
            }
            for source in sources {
                if let Some(current) = project.sources.iter().find(|current| {
                    current.id == source.id
                        && current.path == source.path
                        && current.base_branch == source.base_branch
                        && current.is_git == source.is_git
                }) {
                    source.sync_status.clone_from(&current.sync_status);
                }
            }
        }
    }

    pub fn expand_owner_sets(
        &self,
        app: &AppState,
        requested: &BTreeSet<String>,
    ) -> (BTreeSet<String>, BTreeSet<String>) {
        self.with_owner_inputs(app, |indexes, active| {
            (
                indexes.expand(active, requested),
                indexes.expand(active, &BTreeSet::new()),
            )
        })
    }

    fn with_owner_inputs<T>(
        &self,
        app: &AppState,
        expand: impl FnOnce(&OwnerIndexes<'_>, &BTreeSet<String>) -> T,
    ) -> T {
        #[cfg(test)]
        let _phase = crate::timing::phase_samples::phase("publication.incremental.owner_closure");
        let mut owners = BTreeSet::new();
        #[cfg(test)]
        let _discovery = super::super::work_counts::owner_closure::discover();
        owners.extend(app.session_registry.projection_agent_owners());
        owners.extend(
            self.owners
                .iter()
                .filter(|owner| {
                    #[cfg(test)]
                    super::super::work_counts::owner_closure::discovery_owner(&owner.id);
                    app.entity_agents_working(&owner.id)
                        || app.board.attention().clock(&owner.id).created_at.is_none()
                })
                .map(|owner| owner.id.clone()),
        );
        #[cfg(test)]
        drop(_discovery);
        let indexes = OwnerIndexes::new(&self.owners);
        expand(&indexes, &owners)
    }
}

struct OwnerIndexes<'a> {
    owners: HashMap<&'a str, &'a OwnerLayout>,
    conversations: HashMap<&'a str, Vec<&'a str>>,
    roots: HashMap<(&'a str, &'a std::path::Path), Vec<&'a str>>,
}

impl<'a> OwnerIndexes<'a> {
    fn new(owners: &'a [OwnerLayout]) -> Self {
        #[cfg(test)]
        super::super::work_counts::owner_closure::index_build();
        let mut indexes = Self {
            owners: HashMap::new(),
            conversations: HashMap::new(),
            roots: HashMap::new(),
        };
        for owner in owners {
            #[cfg(test)]
            super::super::work_counts::owner_closure::index_owner(&owner.id);
            indexes.owners.insert(&owner.id, owner);
            for agent in &owner.agents {
                indexes
                    .conversations
                    .entry(agent.conversation.as_deref().unwrap_or(&agent.id))
                    .or_default()
                    .push(&owner.id);
            }
            if let Some(root) = &owner.root {
                indexes
                    .roots
                    .entry((owner.project.as_deref().unwrap_or_default(), root.as_path()))
                    .or_default()
                    .push(&owner.id);
            }
        }
        indexes
    }

    fn expand(&self, active: &BTreeSet<String>, requested: &BTreeSet<String>) -> BTreeSet<String> {
        let mut owners = requested.clone();
        owners.extend(active.iter().cloned());
        let mut pending = owners.iter().cloned().collect::<Vec<_>>();
        while let Some(id) = pending.pop() {
            for dependency in self.dependencies(&id) {
                if owners.insert(dependency.to_owned()) {
                    pending.push(dependency.to_owned());
                }
            }
        }
        owners
    }

    fn dependencies(&self, id: &str) -> Vec<&'a str> {
        let Some(owner) = self.owners.get(id) else {
            return Vec::new();
        };
        let aliases = owner.agents.iter().flat_map(|agent| {
            [
                agent.id.as_str(),
                agent.conversation.as_deref().unwrap_or(&agent.id),
            ]
            .into_iter()
            .flat_map(|id| self.conversations.get(id).into_iter().flatten().copied())
        });
        let roots = owner
            .root
            .as_ref()
            .and_then(|root| {
                self.roots
                    .get(&(owner.project.as_deref().unwrap_or_default(), root.as_path()))
            })
            .into_iter()
            .flatten()
            .copied();
        aliases.chain(roots).collect()
    }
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
                watched: agent.watched,
                choice_revision: agent.choice_revision,
            }
        })
        .collect()
}

fn owner_layouts(app: &AppState) -> Vec<OwnerLayout> {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_owners");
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

fn project_layouts(app: &AppState, projects: Option<&[crate::app::ProjectListRow]>) -> Vec<Value> {
    #[cfg(test)]
    let _phase = crate::timing::phase_samples::phase("publication.incremental.layout_projects");
    let captured;
    let projects = match projects {
        Some(projects) => projects,
        None => {
            captured = app.project_list_rows();
            &captured
        }
    };
    projects.iter().map(|row| json!({
        "id": row.project_id, "archived_at":row.archived_at, "name": row.name, "base": row.base_branch, "git": row.is_git,
        "environment_id":row.environment_id, "environment_name":row.environment_name,
        "project_key":row.project_key, "diverged":row.diverged, "device":row.device,
        "sources": row.sources.iter().map(|source| source.wire_observed(Value::Null)).collect::<Vec<_>>(),
        "isolation": row.isolation, "default": row.isolation_default,
        "compaction": row.compaction, "thresholds": row.compaction_thresholds, "owner": row.conversation,
        "task_stall_thresholds": row.task_stall_thresholds,
    })).collect()
}
