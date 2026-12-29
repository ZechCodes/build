use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::watch;

mod bounds;
mod checklist;
mod claude_checklist;
mod execution;
mod goal;
mod ledger;
mod observation;
#[cfg(test)]
mod tests;

pub(super) use bounds::bounded_optional;
pub use bounds::{
    CHECKLIST_ITEM_LIMIT, CHECKLIST_TEXT_LIMIT, GOAL_OBJECTIVE_LIMIT, PLAN_EXPLANATION_LIMIT,
    PROVIDER_TOKEN_LIMIT, TERMINAL_EXECUTION_ITEM_LIMIT,
};
pub use checklist::{
    ChecklistCollection, ChecklistProvenance, ChecklistSource, ChecklistState, SurfaceChecklistItem,
};
pub use goal::{GoalState, SurfaceGoal};
pub use ledger::SurfaceLedger;
pub use observation::{
    SurfaceCoverage, SurfaceFreshness, SurfaceObservation, SurfaceObservations, SurfaceSupport,
};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct AgentSurfaces {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<SurfaceGoal>,
    #[serde(skip_serializing_if = "SurfaceObservations::is_empty")]
    pub observations: SurfaceObservations,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub workflows: Vec<SurfaceWorkflow>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub subagents: Vec<SurfaceAgent>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub shells: Vec<SurfaceShell>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub checklist: Vec<SurfaceChecklistItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checklist_provenance: Option<ChecklistProvenance>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SurfaceWorkflow {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub phases: Vec<SurfacePhase>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SurfacePhase {
    pub title: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<SurfaceAgent>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SurfaceAgent {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tool: Option<SurfaceTool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(skip)]
    pub spawning_call_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SurfaceTool {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct SurfaceShell {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tail: Vec<String>,
    #[serde(skip)]
    pub closed_by_notification: bool,
}

/// The live execution facts needed by roster readers. Full surface snapshots
/// also carry labels, results, checklist state and shell output.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct SurfaceActivity {
    agents_running: usize,
    background_running: bool,
    since: Option<u64>,
}

#[cfg(test)]
thread_local! {
    static EXECUTION_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static LEDGER_SNAPSHOTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn surface_read_work() -> (usize, usize) {
    (
        EXECUTION_SCANS.with(std::cell::Cell::get),
        LEDGER_SNAPSHOTS.with(std::cell::Cell::get),
    )
}

impl AgentSurfaces {
    #[cfg(test)]
    pub(crate) fn activity_summary(&self) -> SurfaceActivity {
        SurfaceActivity::from_execution(self.subagents.iter(), &self.shells, &self.workflows)
    }

    pub(crate) fn has_background_work(&self) -> bool {
        let active = |state: Option<&str>| {
            matches!(
                state,
                Some(execution::RUNNING | execution::QUEUED | "working" | "in_progress")
            )
        };
        self.subagents
            .iter()
            .chain(
                self.workflows
                    .iter()
                    .flat_map(|workflow| workflow.phases.iter().flat_map(|phase| &phase.agents)),
            )
            .any(|agent| active(agent.state.as_deref()))
            || self
                .shells
                .iter()
                .any(|shell| active(shell.state.as_deref()))
            || self
                .workflows
                .iter()
                .any(|workflow| active(workflow.state.as_deref()))
    }

    pub fn is_empty(&self) -> bool {
        self.goal.is_none()
            && self.observations.is_empty()
            && self.workflows.is_empty()
            && self.subagents.is_empty()
            && self.shells.is_empty()
            && self.checklist.is_empty()
            && self.checklist_provenance.is_none()
    }

    /// Once the session ends, only reported completions belong in execution
    /// history. The last running observations have no known outcome.
    pub(crate) fn retain_finished_execution(&mut self) {
        self.shells
            .retain(|shell| finished_execution(shell.state.as_deref()));
        self.subagents.retain(SurfaceAgent::is_finished);
        self.workflows
            .retain(|workflow| finished_execution(workflow.state.as_deref()));
        for phase in self
            .workflows
            .iter_mut()
            .flat_map(|workflow| &mut workflow.phases)
        {
            phase.agents.retain(SurfaceAgent::is_finished);
        }
    }

    pub fn wire_value(&self, call_sequence_of: &dyn Fn(&str) -> Option<u64>) -> Value {
        let mut written =
            serde_json::to_value(self).expect("a surfaces snapshot serializes to an object");
        let spawning_sequences = self.subagents.iter().map(|subagent| {
            subagent
                .spawning_call_id
                .as_deref()
                .and_then(call_sequence_of)
        });
        if let Some(entries) = written.get_mut("subagents").and_then(Value::as_array_mut) {
            for (entry, spawning_sequence) in entries.iter_mut().zip(spawning_sequences) {
                match (entry.as_object_mut(), spawning_sequence) {
                    (Some(fields), Some(sequence)) => {
                        fields.insert("call_sequence".to_string(), json!(sequence));
                    }
                    _ => continue,
                }
            }
        }
        written
    }
}

impl SurfaceAgent {
    pub(crate) fn is_finished(&self) -> bool {
        finished_execution(self.state.as_deref())
    }
}

fn finished_execution(state: Option<&str>) -> bool {
    matches!(state, Some(execution::DONE | execution::FAILED))
}

fn is_running_surface(state: Option<&str>) -> bool {
    matches!(state, Some(execution::RUNNING | "working" | "in_progress"))
}

impl SurfaceActivity {
    // Provider writers refresh this aggregate when execution state changes.
    pub(super) fn from_execution<'a>(
        agents: impl Iterator<Item = &'a SurfaceAgent>,
        shells: &[SurfaceShell],
        workflows: &[SurfaceWorkflow],
    ) -> Self {
        #[cfg(test)]
        EXECUTION_SCANS.with(|scans| scans.set(scans.get() + 1));
        let mut activity = Self::default();
        for agent in agents.filter(|agent| agent.state.as_deref() == Some(execution::RUNNING)) {
            activity.agents_running += 1;
            activity.observe_start(agent.started_at);
        }
        for shell in shells
            .iter()
            .filter(|shell| is_running_surface(shell.state.as_deref()))
        {
            activity.background_running = true;
            activity.observe_start(shell.started_at);
        }
        activity.background_running |= workflows
            .iter()
            .any(|workflow| is_running_surface(workflow.state.as_deref()));
        activity
    }

    fn observe_start(&mut self, started_at: Option<u64>) {
        if let Some(start) = started_at {
            self.since = Some(self.since.map_or(start, |since| since.min(start)));
        }
    }
}

#[derive(Debug, Clone)]
pub struct SurfaceRevision(Arc<watch::Sender<u64>>);

impl Default for SurfaceRevision {
    fn default() -> SurfaceRevision {
        SurfaceRevision(Arc::new(watch::Sender::new(0)))
    }
}

impl SurfaceRevision {
    pub fn bump(&self) {
        self.0.send_modify(|counter| *counter += 1);
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.0.subscribe()
    }
}
