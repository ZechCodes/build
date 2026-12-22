//! Capture workspace row inputs while the live app state is available.
use super::workspace_json;
use crate::app::config::ScopeCompaction;
use crate::app::snapshot_projection::WorkspaceReviewObservation;
use crate::app::AppState;
use crate::compaction::CompactionScope;
use crate::reclaim::LifecycleRecord;
use crate::session_summary::SessionSummary;
use crate::workspace::Workspace;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;

pub(super) struct WorkspaceFields {
    pub(super) owner: Option<String>,
    compaction: ScopeCompaction,
    summary: SessionSummary,
    conversations: Vec<String>,
    review: Option<Arc<Value>>,
}

impl WorkspaceFields {
    pub(super) fn render(self, workspace: &Workspace) -> (Value, Option<String>) {
        let mut row = workspace_json(workspace);
        self.compaction.write_to(&mut row);
        row["session_started_ms"] = json!(self.summary.session_started_ms);
        row["last_activity_ms"] = json!(self.summary.last_activity_ms);
        row["conversations"] = Value::Array(
            self.conversations
                .into_iter()
                .map(|id| json!({ "conversation_id": id }))
                .collect(),
        );
        if let Some(review) = self.review {
            WorkspaceReviewObservation::add_fields(&review, &mut row);
        }
        (row, self.owner)
    }
}

struct WorkspaceListFields {
    base: WorkspaceFields,
    environment_id: String,
    lifecycle: Option<LifecycleRecord>,
}

impl WorkspaceListFields {
    fn render(self, workspace: &Workspace) -> Value {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::workspace_list_row();
        let (mut row, owner) = self.base.render(workspace);
        row["environment_id"] = Value::String(self.environment_id);
        row["entity_id"] = json!(owner);
        // A row has no verdict before the first sweep or size measurement.
        row["lifecycle"] = serde_json::to_value(self.lifecycle).unwrap_or(Value::Null);
        row
    }
}

impl AppState {
    pub(super) fn capture_workspace_fields(&self, workspace: &Workspace) -> WorkspaceFields {
        let owner = self.workspace_snapshot_conversation_owner(workspace);
        let summary = owner
            .as_deref()
            .map(|id| self.session_summary(id))
            .unwrap_or_default();
        let conversations = owner
            .as_deref()
            .map(|id| self.workspace_conversation_ids(id))
            .unwrap_or_default();
        WorkspaceFields {
            owner,
            compaction: self
                .capture_scope_compaction(&CompactionScope::Workspace(workspace.id.clone())),
            summary,
            conversations,
            review: self.capture_workspace_review(&workspace.id),
        }
    }

    fn workspace_conversation_ids(&self, owner: &str) -> Vec<String> {
        let mut seen = HashSet::new();
        self.listed_agents(owner, false)
            .into_iter()
            .map(|agent| agent.conversation_id())
            .filter(|id| seen.insert(*id))
            .map(str::to_owned)
            .collect()
    }

    fn capture_workspace_list_fields(&self, workspace: &Workspace) -> WorkspaceListFields {
        WorkspaceListFields {
            base: self.capture_workspace_fields(workspace),
            environment_id: self
                .projects
                .get(&workspace.project_id)
                .map(|project| project.environment_id.clone())
                .unwrap_or_default(),
            lifecycle: self.workspace_lifecycle.get(&workspace.id).cloned(),
        }
    }

    pub(in crate::app) fn workspace_list_snapshot_row(
        &self,
        workspace: &Workspace,
    ) -> Result<Value, String> {
        let mut fields = self.capture_workspace_list_fields(workspace);
        let initialized = self.snapshot_projection_initialized();
        if !initialized {
            fields.base.review = None;
        }
        let mut row = fields.render(workspace);
        if !initialized {
            self.load_workspace_review_summary(&workspace.id, &mut row)?;
        }
        Ok(row)
    }

    pub(in crate::app) fn capture_workspace_list_row(
        &self,
        workspace: &Workspace,
    ) -> impl FnOnce() -> Value + Send + 'static {
        let fields = self.capture_workspace_list_fields(workspace);
        let workspace = workspace.clone();
        move || fields.render(&workspace)
    }
}
