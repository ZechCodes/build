use crate::api::v1::lifecycle::AttentionView;
use crate::app::board_index::EntityClock;
use crate::app::{
    require_str, view_thread_detail, AppState, DigestCaptures, DigestScope, RenderedDigests,
};
use crate::models::ModelChoice;
use crate::orchestrator::ActiveRun;
use crate::run::{RunState, StageProgress, StageProgressState};
use crate::thread::{Thread, ThreadDetail, UnreadSummary};
use serde_json::{json, Value};
use std::path::PathBuf;

pub(in crate::app) fn diff_json(diff: &crate::diff::WorktreeDiff) -> Value {
    let files: Vec<Value> = diff
        .files()
        .iter()
        .map(|file| {
            json!({
                "path": file.path,
                "status": format!("{:?}", file.status),
                "additions": file.additions,
                "deletions": file.deletions,
                "content_key": file.content_key,
            })
        })
        .collect();
    json!({
        "stat": diff.stat().to_json(),
        "files": files,
        "patch": diff.patch(),
    })
}

/// Modification times for changed paths that still exist in a checkout.
/// Deleted paths are omitted because neither Git nor the filesystem retains
/// their last worktree modification time.
pub(in crate::app) fn diff_file_edited_at(
    worktree_path: &std::path::Path,
    diff: &crate::diff::WorktreeDiff,
) -> serde_json::Map<String, Value> {
    diff.files()
        .iter()
        .filter_map(|file| {
            let edited_at = crate::diff::file_edited_at(worktree_path, &file.path)?;
            Some((file.path.clone(), json!(edited_at)))
        })
        .collect()
}

pub(in crate::app) fn worktree_diff_json(
    worktree_path: &std::path::Path,
    diff: &crate::diff::WorktreeDiff,
) -> Value {
    let mut value = diff_json(diff);
    value["file_edited_at"] = Value::Object(diff_file_edited_at(worktree_path, diff));
    value
}

/// The wire view of a run stage's execution progress: id, sub-state, immutable
/// commit boundaries, and publication evidence.
pub(in crate::app) fn run_stage_json(progress: &StageProgress) -> Value {
    json!({
        "id": progress.stage_id,
        "state": run_stage_progress_str(&progress.state),
        "start_sha": progress.start_sha,
        "built_sha": progress.built_sha,
        "completion_sha": progress.completion_sha,
        "publication": progress.publication,
        "invalidation_reason": progress.invalidation_reason,
    })
}

/// The wire string for a run state.
pub(in crate::app) fn run_state_str(state: &RunState) -> String {
    match state {
        RunState::Created => "created",
        RunState::Building => "building",
        RunState::StageGate => "stage_gate",
        RunState::Review => "review",
        RunState::Blocked => "blocked",
        RunState::Failed => "failed",
        RunState::IdleUnreported => "idle_unreported",
        RunState::Interrupted => "interrupted",
        RunState::Merged => "merged",
        RunState::Abandoned => "abandoned",
        RunState::Archived => "archived",
    }
    .to_string()
}

/// The wire string for a run-side stage progress state.
pub(in crate::app) fn run_stage_progress_str(state: &StageProgressState) -> String {
    match state {
        StageProgressState::Building => "building",
        StageProgressState::Completed => "completed",
    }
    .to_string()
}

/// Owned inputs for the run row, shared by the foreground and maintenance renderers.
struct RunRow {
    run_id: String,
    plan_id: Option<String>,
    goal: String,
    state: RunState,
    unread: UnreadSummary,
    muted: bool,
    dismissed: bool,
    branch: String,
    base_branch: String,
    base_sha: Option<String>,
    worktree_path: PathBuf,
    summary: Option<String>,
    last_error: Option<String>,
    project: String,
    project_id: String,
    harness: String,
    model_choice: ModelChoice,
    auto_advance: bool,
    current_stage_id: Option<String>,
    adopted: bool,
    can_finish: bool,
    clock: EntityClock,
    attention: AttentionView,
}

impl RunRow {
    fn render(self, thread: Value, agents: Vec<Value>, stages: &[StageProgress]) -> Value {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::run_row();
        let mut view = json!({
            "run_id": self.run_id,
            "implementation_id": self.run_id,
            "task_id": self.plan_id,
            "plan_id": self.plan_id,
            "goal": self.goal,
            "state": run_state_str(&self.state),
            // Event-driven, and `needs_attention` is the same fact under the
            // name the SPA already reads.
            "needs_attention": self.unread.is_unread(),
            "unread": self.unread.is_unread(),
            "unread_count": self.unread.count,
            "unread_reason": self.unread.reason,
            // Muted entries stay visible with their badge zeroed. Dismissed
            // entries stay out of the inbox until a new message revives them.
            "muted": self.muted,
            "dismissed": self.dismissed,
            "branch": self.branch,
            "base_branch": self.base_branch,
            "base_sha": self.base_sha,
            "worktree_path": self.worktree_path.display().to_string(),
            "summary": self.summary,
            "last_error": self.last_error,
            "project": self.project,
            "project_id": self.project_id,
            "harness": self.harness,
            "provider": self.model_choice.provider,
            "model": self.model_choice.model,
            "effort": self.model_choice.effort,
            // Review prioritization: an overlay on the diff, never a gate.
            "auto_advance": self.auto_advance,
            "current_stage_id": self.current_stage_id,
            "adopted": self.adopted,
            "can_finish": self.can_finish,
            "created_at": self.clock.created_at,
            "updated_at": self.clock.updated_at,
            "state_changed_at": self.clock.state_changed_at,
            "attention": self.attention,
        });
        view["thread"] = thread;
        // The rail's bubble strip — see `plan_view`. This renderer already
        // returns owned JSON, so attach it without serializing a second copy.
        view["agents"] = Value::Array(agents);
        view["stages"] = Value::Array(stages.iter().map(run_stage_json).collect());
        view
    }
}

impl AppState {
    pub(crate) fn run_get(&mut self, params: &Value) -> Result<Value, String> {
        let run_id = require_str(params, "run_id")?;
        let active = self.runs.get(&run_id).ok_or("unknown run_id")?;
        // Which conversation, and how much of it: the rail's open bubble names
        // the agent, and the client's cursor says what it already holds.
        // Neither → the thread the view builds itself, cut the same way.
        let detail_thread = self.detail_thread_value(&run_id, params)?;
        let mut view = self.run_view(
            &run_id,
            active,
            view_thread_detail(&detail_thread, params),
            DigestScope::Detail,
        );
        if let Some(thread) = detail_thread {
            view.as_object_mut()
                .expect("run_view returns an object")
                .insert("thread".to_string(), thread);
        }
        Ok(view)
    }

    /// The wire view of a run (spec §board.list): identity + plan link, state,
    /// branch/base, per-stage execution progress, model, and
    /// timestamps. The live diffstat rides along in `board.list`.
    /// `thread_detail` picks a bounded digest (list surfaces) or the full
    /// conversation (detail surfaces + mutation responses).
    pub(in crate::app) fn run_view(
        &self,
        run_id: &str,
        active: &ActiveRun,
        thread_detail: ThreadDetail,
        scope: DigestScope,
    ) -> Value {
        let conversation = self.conversation_thread_for_run(active);
        let row = self.capture_run_row(run_id, active, conversation);
        // A branch with no agents has no conversation yet, and an empty one is
        // what says so: the client paints the new-agent view under it.
        let no_conversation = Thread::default();
        let conversation = conversation.unwrap_or(&no_conversation);
        let thread = match thread_detail {
            ThreadDetail::Digest => self.snapshot_thread_digest(conversation),
            ThreadDetail::Full => conversation.wire_value(),
            ThreadDetail::Page(limit) => self.first_thread_page(conversation, limit),
        };
        row.render(thread, self.agent_digests(run_id, scope), &active.stages)
    }

    /// Take the current list inputs under the app guard for rendering on the worker.
    pub(in crate::app) fn capture_run_view(
        &self,
        run_id: &str,
        active: &ActiveRun,
        scope: DigestScope,
        captures: &mut DigestCaptures,
    ) -> impl FnOnce(&RenderedDigests) -> Value + Send + 'static {
        let conversation = self.conversation_thread_for_run(active);
        let row = self.capture_run_row(run_id, active, conversation);
        let no_conversation = Thread::default();
        let thread = self.capture_thread_digest(conversation.unwrap_or(&no_conversation));
        let agents = self.capture_agent_digests(run_id, scope, captures);
        let stages = active.stages.clone();
        move |digests| row.render(thread(), agents(digests), &stages)
    }

    fn capture_run_row(
        &self,
        run_id: &str,
        active: &ActiveRun,
        conversation: Option<&Thread>,
    ) -> RunRow {
        let project_id = self.projects.project_id_of(run_id).unwrap_or_default();
        let project = self
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| p.name.clone())
            .unwrap_or_default();
        RunRow {
            run_id: run_id.to_owned(),
            plan_id: active.run.plan_id.as_ref().map(|id| id.0.clone()),
            goal: active.run.goal.clone(),
            state: active.run.state,
            unread: self.unread_for(run_id, conversation),
            muted: self.is_muted(run_id),
            dismissed: self.is_dismissed(run_id),
            branch: self.snapshot_run_branch(run_id, &active.worktree),
            base_branch: active.worktree.base_branch.clone(),
            base_sha: active.base_sha.clone(),
            worktree_path: active.worktree.path.clone(),
            summary: active.last_summary.clone(),
            last_error: active.last_error.clone(),
            project,
            project_id: project_id.to_owned(),
            harness: if self.qa_agent {
                self.harness.as_str()
            } else {
                active.model_choice.provider.label()
            }
            .to_owned(),
            model_choice: active.model_choice.clone(),
            auto_advance: active.auto_advance,
            current_stage_id: active.current_stage_id.clone(),
            adopted: active.adopted,
            can_finish: active.run.state == RunState::Merged
                || (active.run.state == RunState::Review
                    && self.snapshot_path_exists(&active.worktree.path)),
            clock: self.board.attention().clock(run_id),
            attention: self.attention_view(run_id),
        }
    }

    /// The live run that already owns the checkout a client names by
    /// `worktree_id`. Adoption takes the worktree off the external list, so the
    /// id is re-derived from each run's canonical worktree root — the same way
    /// the scanner minted it. A terminal run has let go of the checkout, so it
    /// does not answer here.
    pub(in crate::app) fn run_owning_worktree_id(
        &self,
        project_id: &str,
        worktree_id: &str,
    ) -> Option<String> {
        self.runs
            .iter()
            .find(|(run_id, active)| {
                !active.run.state.is_terminal()
                    && self.projects.project_id_of(run_id) == Some(project_id)
                    && crate::worktree::external_worktree_id(&Self::canonical_root(
                        &active.worktree.path,
                    )) == worktree_id
            })
            .map(|(run_id, _)| run_id.clone())
    }
}
