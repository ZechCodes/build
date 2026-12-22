//! Native inputs for reusing active owners' rows under an equal layout.
use crate::agent::Agent;
use crate::app::board_index::EntityClock;
use crate::app::read_view::{history::HistoryProjectionToken, ReadView};
use crate::app::runtime::sessions::AgentDigestFacts;
use crate::app::{AppState, TabKey};
use crate::attention::Attention;
use crate::compaction::CompactionThreshold;
use crate::models::ModelChoice;
use crate::run::StageProgress;
use crate::thread::{AgentIdentity, Thread, ThreadEventKind, ThreadItem};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub(super) type OwnerInputs = BTreeMap<String, ActiveOwnerInputs>;

#[derive(PartialEq, Eq)]
pub(super) struct ActiveOwnerInputs {
    clock: EntityClock,
    attention: Option<Attention>,
    working_since: Option<String>,
    run: Option<RunInputs>,
    agents: Vec<AgentInputs>,
}

impl ActiveOwnerInputs {
    pub(super) fn capture_all(app: &AppState, owners: &BTreeSet<String>) -> OwnerInputs {
        if app.snapshot_ownership_context().is_none() {
            return BTreeMap::new();
        }
        let view = app.read_view.load();
        owners
            .iter()
            .filter_map(|owner| Some((owner.clone(), Self::capture(app, &view, owner)?)))
            .collect()
    }

    fn capture(app: &AppState, view: &ReadView, owner: &str) -> Option<Self> {
        // Without the creation clock, several attention fields read now.
        let clock = app.board.attention().clock(owner);
        clock.created_at.as_ref()?;
        let active_run = app.runs.get(owner);
        if let Some(run) = active_run {
            if let Some(agent) = run.agents.primary() {
                let rendered = app.conversation_thread_for_run(run)?;
                let canonical = app.agent_conversation(owner, Some(&agent.id)).ok()?;
                if !std::ptr::eq(rendered, canonical) {
                    return None;
                }
            }
        }
        let run = active_run.map(RunInputs::from);
        let scope = AgentInputScope {
            root: app.entity_agent_snapshot_root(owner),
            run: run.is_some(),
        };
        let agents = app
            .entity_agents(owner)
            .ok()?
            .iter()
            .map(|agent| AgentInputs::capture(app, view, owner, agent, &scope))
            .collect::<Option<Vec<_>>>()?;
        let working_since = run
            .as_ref()
            .and_then(|_| app.snapshot_branch_working_since(owner));
        Some(Self {
            clock,
            attention: app.board.attention().attention(owner).cloned(),
            working_since,
            run,
            agents,
        })
    }

    pub(super) fn has_working_clock(&self) -> bool {
        self.agents
            .iter()
            .any(|agent| agent.record.working_since.is_some())
    }
}

#[derive(PartialEq, Eq)]
struct RunInputs {
    goal: String,
    summary: Option<String>,
    error: Option<String>,
    choice: ModelChoice,
    auto_advance: bool,
    stage: Option<String>,
    stages: Vec<StageProgress>,
}

impl From<&crate::orchestrator::ActiveRun> for RunInputs {
    fn from(run: &crate::orchestrator::ActiveRun) -> Self {
        Self {
            goal: run.run.goal.clone(),
            summary: run.last_summary.clone(),
            error: run.last_error.clone(),
            choice: run.model_choice.clone(),
            auto_advance: run.auto_advance,
            stage: run.current_stage_id.clone(),
            stages: run.stages.clone(),
        }
    }
}

struct AgentInputScope {
    root: Option<std::path::PathBuf>,
    run: bool,
}

#[derive(PartialEq, Eq)]
struct AgentInputs {
    record: Agent,
    thread: ThreadInputs,
    list_session: Option<Arc<AgentDigestFacts>>,
    detail_session: Option<Arc<AgentDigestFacts>>,
    compaction_override: Option<CompactionThreshold>,
    opening_title: Option<String>,
}

impl AgentInputs {
    fn capture(
        app: &AppState,
        view: &ReadView,
        owner: &str,
        agent: &Agent,
        scope: &AgentInputScope,
    ) -> Option<Self> {
        let thread = app.agent_conversation(owner, Some(&agent.id)).ok()?;
        let key = scope
            .root
            .as_deref()
            .filter(|_| scope.run)
            .map(|root| TabKey::agent(root, &agent.id));
        Some(Self {
            record: agent.clone_without_thread(),
            thread: ThreadInputs::capture(view, thread),
            list_session: key
                .as_ref()
                .and_then(|key| app.snapshot_agent_session_facts(key, false)),
            detail_session: key
                .as_ref()
                .and_then(|key| app.snapshot_agent_session_facts(key, true)),
            compaction_override: app.canonical_compaction_override(owner, &agent.id).ok()?,
            opening_title: AppState::agent_digest_opening_title(agent, thread),
        })
    }
}

#[derive(PartialEq, Eq)]
struct ThreadInputs {
    id: String,
    generation: u64,
    agent: AgentIdentity,
    sequence: u64,
    total: u64,
    resident_floor: u64,
    history_floor: Option<u64>,
    resident_range: (Option<u64>, Option<u64>, usize),
    last_event: Option<(ThreadEventKind, String)>,
    last_message_at: Option<String>,
    completed_at: Option<String>,
    conversation_activity_at: Option<String>,
    dismissal_line: u64,
    attention_line: u64,
    accepted: Option<HistoryProjectionToken>,
}

impl ThreadInputs {
    fn capture(view: &ReadView, thread: &Thread) -> Self {
        Self {
            id: thread.id.clone(),
            generation: thread.generation_revision,
            agent: thread.agent.clone(),
            sequence: thread.publication_sequence(),
            total: thread.total_item_count(),
            resident_floor: thread.resident_from_sequence(),
            history_floor: thread.history_start_sequence,
            resident_range: (
                thread.items.first().map(ThreadItem::sequence),
                thread.items.last().map(ThreadItem::sequence),
                thread.items.len(),
            ),
            last_event: thread
                .latest_digest_event()
                .map(|(kind, at)| (kind, at.to_owned())),
            last_message_at: thread.last_message_at(),
            completed_at: thread.completed_at(),
            conversation_activity_at: thread.conversation_activity_at().map(str::to_owned),
            dismissal_line: thread.last_own_message_sequence(),
            attention_line: thread.last_attention_sequence(),
            accepted: view
                .history(&thread.agent.id)
                .map(|history| history.projection_token()),
        }
    }
}
