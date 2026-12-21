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
use std::collections::HashMap;
use std::path::Path;

/// Each successfully admitted source move holds its project until its own
/// settlement. Overlapping moves release one hold each, never each other's.
#[derive(Debug, Default)]
pub(in crate::app) struct SourceMoves {
    projects: SourceMoveHolds,
    environments: SourceMoveHolds,
}

#[derive(Debug, Default)]
struct SourceMoveHolds {
    active: HashMap<String, usize>,
    idle: HashMap<String, TopologyRegistration>,
}

impl SourceMoves {
    pub(in crate::app) fn begin(&mut self, project_id: &str) {
        assert_source_project_scope(project_id);
        self.projects.begin(project_id);
    }

    pub(in crate::app) fn end(&mut self, project_id: &str) {
        assert_source_project_scope(project_id);
        self.projects.end(project_id);
    }

    pub(in crate::app) fn begin_environment(&mut self, environment_id: &str) {
        self.environments.begin(environment_id);
    }

    pub(in crate::app) fn end_environment(&mut self, environment_id: &str) {
        self.environments.end(environment_id);
    }

    pub(in crate::app) fn idle_revision(&mut self, project_id: &str) -> Option<TopologyRevision> {
        self.projects.idle_revision(project_id)
    }

    pub(in crate::app) fn environment_idle_revision(
        &mut self,
        environment_id: &str,
    ) -> Option<TopologyRevision> {
        self.environments.idle_revision(environment_id)
    }

    fn moving(&self, project_id: &str) -> bool {
        self.projects.moving(project_id)
    }

    fn environment_moving(&self, environment_id: &str) -> bool {
        self.environments.moving(environment_id)
    }
}

pub(in crate::app) fn assert_source_project_scope(project_id: &str) {
    if scopes::is_entered() {
        scopes::assert_exclusive(&ScopeKey::Project(project_id.to_owned()));
    }
}

impl SourceMoveHolds {
    fn begin(&mut self, id: &str) {
        self.idle.remove(id);
        *self.active.entry(id.to_owned()).or_default() += 1;
    }

    fn end(&mut self, id: &str) {
        let Some(remaining) = self.active.get_mut(id) else {
            return;
        };
        *remaining -= 1;
        if *remaining == 0 {
            self.active.remove(id);
        }
    }

    fn moving(&self, id: &str) -> bool {
        self.active.contains_key(id)
    }

    /// Check after waiting for Git without reacquiring app state. Finishing a
    /// move cannot make a pre-move capture current again.
    fn idle_revision(&mut self, id: &str) -> Option<TopologyRevision> {
        if self.moving(id) {
            return None;
        }
        if let Some(registration) = self.idle.get(id) {
            return Some(registration.revision());
        }
        self.idle
            .retain(|_, registration| registration.has_observers());
        Some(self.idle.entry(id.to_owned()).or_default().revision())
    }
}

impl AppState {
    fn project_has_moving_source(&self, project_id: &str) -> bool {
        self.source_moves.moving(project_id)
            || self.projects.get(project_id).is_some_and(|project| {
                self.source_moves
                    .environment_moving(&project.environment_id)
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
