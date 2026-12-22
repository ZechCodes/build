//! A project's live workers hold its folders in place.
//!
//! A worker may stand in, and write to, any of its project's sources, so
//! while one is running — or being started, or has a turn queued to start
//! it — none of them may move or leave the project. The refusal names who
//! must stop first; nothing here stops anybody. The other direction holds
//! too: while a source is moving, no worker is started into the folders
//! that are changing under it. This is lifecycle consistency, not isolation.

use crate::app::scopes::{self, ScopeKey};
use crate::app::{AppState, TabKey};
use crate::project_roster::ProjectRole;
use crate::workspace::{TopologyRegistration, TopologyRevision, Workspace};
use std::path::Path;
use std::sync::{Arc, Mutex};

/// Runtime state of one registered project or environment. A source edit
/// invalidates the previous idle revision even if it fails or moves back.
#[derive(Default)]
pub(in crate::app) struct SourceMoveOwner(Arc<Mutex<SourceMoveState>>);

#[derive(Default)]
struct SourceMoveState {
    active: usize,
    idle: Option<TopologyRegistration>,
}

/// An admitted edit keeps its owners busy through its last settlement. If a
/// deferred stage is discarded or unwinds, only that edit's hold is released.
pub(in crate::app) struct SourceMoveClaim(Arc<Mutex<SourceMoveState>>);

impl SourceMoveOwner {
    pub(super) fn claim(&self) -> SourceMoveClaim {
        let mut state = self.0.lock().unwrap();
        state.idle = None;
        state.active += 1;
        SourceMoveClaim(Arc::clone(&self.0))
    }

    fn moving(&self) -> bool {
        self.0.lock().unwrap().active != 0
    }

    pub(super) fn idle_revision(&self) -> Option<TopologyRevision> {
        let mut state = self.0.lock().unwrap();
        (state.active == 0).then(|| state.idle.get_or_insert_with(Default::default).revision())
    }
}

impl Drop for SourceMoveClaim {
    fn drop(&mut self) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .active -= 1;
    }
}

pub(in crate::app) fn assert_source_project_scope(project_id: &str) {
    if scopes::is_entered() {
        scopes::assert_exclusive(&ScopeKey::Project(project_id.to_owned()));
    }
}

impl AppState {
    fn project_has_moving_source(&self, project_id: &str) -> bool {
        self.projects
            .project_source_move_owner(project_id)
            .is_some_and(SourceMoveOwner::moving)
            || self.projects.get(project_id).is_some_and(|project| {
                self.projects
                    .environment_source_move_owner(&project.environment_id)
                    .is_some_and(SourceMoveOwner::moving)
            })
    }

    pub(in crate::app) fn workspace_has_moving_source(&self, workspace: &Workspace) -> bool {
        self.project_has_moving_source(&workspace.project_id)
            || self
                .projects
                .iter()
                .filter(|project| self.project_has_moving_source(&project.id))
                .flat_map(|project| &project.sources)
                .any(|source| workspace_uses_source(workspace, &source.path))
    }

    pub(in crate::app) fn refuse_source_move_during_reclaim(
        &self,
        project_ids: &[String],
        source: &Path,
    ) -> Result<(), String> {
        if self.workspaces.iter().any(|workspace| {
            self.workspace_reclaim_reserved(&workspace.id)
                && (project_ids.contains(&workspace.project_id)
                    || workspace_uses_source(workspace, source))
        }) {
            return Err(crate::reclaim::BUSY.to_string());
        }
        Ok(())
    }

    /// The workers of `project_id` that hold its sources: a session that is
    /// live, one being started, or a turn that will start one. Named the way
    /// the user knows them.
    fn workers_holding_sources(&self, project_id: &str) -> Vec<String> {
        let Some(owner) = self.project_conversation_run(project_id) else {
            return Vec::new();
        };
        let (Ok(roster), Ok(root)) = (self.entity_agents(&owner), self.entity_agent_root(&owner))
        else {
            return Vec::new();
        };
        let root = Self::canonical_root(&root);
        roster
            .iter()
            .filter(|agent| agent.project_role == Some(ProjectRole::Worker))
            .filter(|agent| self.agent_session_held(&TabKey::agent(&root, &agent.id)))
            .map(|agent| agent.name.clone().unwrap_or_else(|| agent.id.clone()))
            .collect()
    }

    /// Whether the session at `key` is running, being started, or owed a
    /// queued or in-flight turn that would start it.
    pub(in crate::app) fn agent_session_held(&self, key: &TabKey) -> bool {
        self.session_registry.agent_snapshot(key).is_some()
            || self.session_registry.claim_is_held(key)
            || self.delivery_queue.holds_agent(key)
    }

    /// Refuse to move or remove any of `project_id`'s sources while one of
    /// its workers holds them, naming the workers to stop first.
    pub(in crate::app) fn refuse_moving_sources_under_workers(
        &self,
        project_id: &str,
    ) -> Result<(), String> {
        let holding = self.workers_holding_sources(project_id);
        if holding.is_empty() {
            return Ok(());
        }
        Err(format!(
            "Build cannot move or remove this project's folders while its workers are working in them. Stop {} first.",
            holding.join(", ")
        ))
    }

    /// Refuse to start a project worker while one of its project's sources
    /// is moving. The move holds the folders until it settles.
    pub(in crate::app) fn refuse_worker_during_source_move(
        &self,
        owner: &str,
        agent_id: &str,
    ) -> Result<(), String> {
        let is_worker = self
            .entity_agents(owner)
            .ok()
            .and_then(|roster| roster.by_id(agent_id))
            .is_some_and(|agent| agent.project_role == Some(ProjectRole::Worker));
        let moving = self
            .projects
            .project_id_of(owner)
            .is_some_and(|project_id| self.project_has_moving_source(project_id));
        if is_worker && moving {
            return Err(
                "Build cannot start this agent while one of its project's folders is moving. Start it once the move finishes."
                    .to_string(),
            );
        }
        Ok(())
    }
}

pub(in crate::app) fn workspace_uses_source(workspace: &Workspace, source: &Path) -> bool {
    workspace.root == source
        || workspace
            .directories
            .iter()
            .any(|directory| directory.source_path == source || directory.path == source)
}
