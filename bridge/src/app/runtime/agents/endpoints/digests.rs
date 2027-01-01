use super::DigestScope;
use crate::agent::{Agent, AgentLifecycle};
use crate::app::board::views::seconds_since_at;
use crate::app::runtime::sessions::{AgentDigestFacts, CapturedAgentSurfaces};
use crate::app::workspaces::AgentDigestKey;
use crate::app::{AppState, TabKey};
use crate::harness::harness_for;
use crate::models::ModelChoice;
use crate::project_roster::ProjectRole;
use crate::thread::{Thread, UnreadSummary};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

/// The most of an opening message a bubble's title wears.
const TITLE_MAX_CHARS: usize = 120;

fn digest_key(
    owner: &str,
    agent: &Agent,
    root: Option<&Path>,
    scope: DigestScope,
) -> AgentDigestKey {
    (
        owner.to_owned(),
        agent.id.clone(),
        root.map(Path::to_owned),
        matches!(scope, DigestScope::Detail),
    )
}

/// A session can change even while the app guard is held. Each periodic
/// candidate samples a canonical digest once, then its rows share the slot.
#[derive(Default)]
pub(in crate::app) struct DigestCaptures {
    slots: BTreeMap<AgentDigestKey, usize>,
    inputs: Vec<AgentDigest>,
}

pub(in crate::app) struct RenderedDigests(Vec<Value>);

impl DigestCaptures {
    fn slot(&mut self, key: AgentDigestKey, capture: impl FnOnce() -> AgentDigest) -> usize {
        *self.slots.entry(key).or_insert_with(|| {
            let index = self.inputs.len();
            self.inputs.push(capture());
            index
        })
    }

    pub(in crate::app) fn render(self) -> RenderedDigests {
        RenderedDigests(self.inputs.into_iter().map(AgentDigest::render).collect())
    }
}

struct AgentDigest {
    id: String,
    watched: bool,
    level: crate::alert::AttentionLevel,
    inbox_pinned_at: Option<String>,
    snooze: Option<crate::snooze::Snooze>,
    conversation_id: String,
    thread_id: String,
    thread_generation_revision: u64,
    ordinal: u32,
    choice: ModelChoice,
    active_model: Option<String>,
    active_effort: Option<String>,
    rejected_model: Option<String>,
    state: AgentLifecycle,
    unread: UnreadSummary,
    read_through_sequence: u64,
    working: bool,
    turn_open: bool,
    working_time: Option<(String, Option<u64>)>,
    choice_revision: u64,
    has_terminal: bool,
    can_interrupt: bool,
    surface_session_generation: Option<String>,
    start_error: Option<String>,
    created_at: String,
    topic: Option<String>,
    name: Option<String>,
    created_by: Option<String>,
    last_context_tokens: Option<u64>,
    last_context_at: Option<String>,
    session_cache_read_tokens: Option<u64>,
    max_context_tokens: Option<crate::compaction::CompactionThreshold>,
    compact_at_tokens: Option<u64>,
    compaction: Box<dyn FnOnce() -> Value + Send>,
    opening_title: Option<String>,
    inbox: InboxMessageFacts,
    surfaces: CapturedAgentSurfaces,
    project_role: Option<ProjectRole>,
}

impl AppState {
    pub(in crate::app) fn agent_digest_opening_title(
        agent: &Agent,
        thread: &Thread,
    ) -> Option<String> {
        agent
            .topic
            .is_none()
            .then(|| thread.first_user_line(TITLE_MAX_CHARS))
            .flatten()
    }

    /// Detection and rendering share the same provider sample inside a candidate.
    pub(in crate::app) fn snapshot_agent_session_facts(
        &self,
        key: &TabKey,
        detail: bool,
    ) -> Option<Arc<AgentDigestFacts>> {
        let sample = || {
            self.session_registry
                .agent_digest_facts(key, detail)
                .map(Arc::new)
        };
        match self.snapshot_ownership_context() {
            Some(context) => context.rendering.session_facts(key, detail, sample),
            None => sample(),
        }
    }

    /// What the rail's bubble strip renders for one entity: one digest per
    /// agent, in rail order. A project owner's is its pin alone
    /// ([`AppState::listed_agents`]); `agent.list` is where its workers are.
    pub(in crate::app) fn agent_digests(&self, entity_id: &str, scope: DigestScope) -> Vec<Value> {
        let root = self.entity_agent_snapshot_root(entity_id);
        self.listed_agents(entity_id, false)
            .into_iter()
            .map(|agent| self.agent_digest(entity_id, agent, root.as_deref(), scope))
            .collect()
    }

    /// Capture the current facts for each bubble in rail order. The renderer
    /// owns its inputs so maintenance can finish the digests off the app lock.
    pub(in crate::app) fn capture_agent_digests(
        &self,
        entity_id: &str,
        scope: DigestScope,
        captures: &mut DigestCaptures,
    ) -> impl FnOnce(&RenderedDigests) -> Vec<Value> + Send + 'static {
        self.capture_listed_digests(entity_id, scope, false, captures)
    }

    fn capture_listed_digests(
        &self,
        entity_id: &str,
        scope: DigestScope,
        include_workers: bool,
        captures: &mut DigestCaptures,
    ) -> impl FnOnce(&RenderedDigests) -> Vec<Value> + Send + 'static {
        let root = self.entity_agent_snapshot_root(entity_id);
        let slots = self
            .listed_agents(entity_id, include_workers)
            .into_iter()
            .map(|agent| {
                let key = digest_key(entity_id, agent, root.as_deref(), scope);
                captures.slot(key, || {
                    self.capture_agent_digest(entity_id, agent, root.as_deref(), scope)
                })
            })
            .collect::<Vec<_>>();
        move |digests| {
            slots
                .into_iter()
                .map(|slot| digests.0[slot].clone())
                .collect()
        }
    }

    pub(in crate::app) fn capture_snapshot_agent_list(
        &self,
        owner: &str,
        captures: &mut DigestCaptures,
    ) -> Option<impl FnOnce(&RenderedDigests) -> Value + Send + 'static> {
        self.entity_agents(owner).ok()?;
        let agents = self.capture_listed_digests(
            owner,
            self.project_agent_list_scope(owner),
            true,
            captures,
        );
        let pin = self.project_pin(owner).map(str::to_owned);
        let owner = owner.to_owned();
        Some(move |digests: &RenderedDigests| {
            super::agent_list_row(&owner, agents(digests), pin.as_deref())
        })
    }

    pub(super) fn project_agent_list_scope(&self, owner: &str) -> DigestScope {
        if self.is_project_snapshot_conversation_owner(owner) {
            DigestScope::Detail
        } else {
            DigestScope::List
        }
    }

    /// One bubble: who the agent is, what it runs on, whether it is live, and
    /// how much of its conversation is waiting for the human.
    ///
    /// Unread is counted from the agent's canonical conversation binding.
    pub(in crate::app) fn agent_digest(
        &self,
        entity_id: &str,
        agent: &crate::agent::Agent,
        root: Option<&std::path::Path>,
        scope: DigestScope,
    ) -> Value {
        // Snapshot callers borrow the immutable canonical roster. A preview
        // may supply a changed copy; keep rendering its supplied metadata.
        let Some(context) = self.snapshot_ownership_context().filter(|_| {
            self.entity_agents(entity_id).is_ok_and(|roster| {
                roster
                    .by_id(&agent.id)
                    .is_some_and(|canonical| std::ptr::eq(canonical, agent))
            })
        }) else {
            return self
                .capture_agent_digest(entity_id, agent, root, scope)
                .render();
        };
        let key = digest_key(entity_id, agent, root, scope);
        if let Some(cached) = context.rendering.agent_digest(&key) {
            return cached;
        }
        let digest = self
            .capture_agent_digest(entity_id, agent, root, scope)
            .render();
        context.rendering.remember_agent_digest(key, &digest);
        digest
    }

    fn capture_agent_digest(
        &self,
        entity_id: &str,
        agent: &Agent,
        root: Option<&std::path::Path>,
        scope: DigestScope,
    ) -> AgentDigest {
        let thread = self
            .agent_conversation(entity_id, Some(&agent.id))
            .unwrap_or(&agent.thread);
        let unread = self.agent_unread(entity_id, agent, thread);
        let tab = root.map(|root| TabKey::agent(root, &agent.id));
        let mut tab = tab
            .as_ref()
            .and_then(|key| {
                self.snapshot_agent_session_facts(key, matches!(scope, DigestScope::Detail))
            })
            .map(Arc::unwrap_or_clone);
        let live = tab.as_ref().is_some_and(|tab| tab.live);
        let max_context_tokens = self
            .canonical_compaction_override(entity_id, &agent.id)
            .unwrap_or(None);
        let configured = self
            .resolve_snapshot_compaction_policy(entity_id, &agent.id, true)
            .ok();
        let compact_at_tokens = configured.as_ref().map_or_else(
            || self.fallback_compact_at_tokens(agent),
            |policy| policy.tokens(),
        );
        let working = tab.as_ref().is_some_and(|tab| tab.working);
        let compaction = self.capture_agent_compaction(
            entity_id,
            &agent.id,
            configured,
            tab.as_mut().and_then(|tab| tab.compaction.take()),
            tab.as_ref()
                .and_then(|tab| tab.admitted_between_turn_compaction.as_ref()),
        );
        AgentDigest {
            id: agent.id.clone(),
            watched: agent.watched,
            level: agent.level(),
            inbox_pinned_at: agent.inbox_pinned_at.clone(),
            snooze: agent.snooze.clone(),
            conversation_id: agent.conversation_id().to_owned(),
            thread_id: thread.id.clone(),
            thread_generation_revision: thread.generation_revision,
            ordinal: agent.ordinal,
            choice: agent.choice.clone(),
            active_model: agent.active_model.clone(),
            active_effort: agent.active_effort.clone(),
            rejected_model: tab.as_ref().and_then(|tab| tab.rejected_model.clone()),
            state: if live {
                AgentLifecycle::Live
            } else {
                agent.state
            },
            unread,
            read_through_sequence: self.read_cursor(entity_id, &agent.id),
            working,
            turn_open: tab.as_ref().is_some_and(|tab| tab.turn_open),
            working_time: agent.working_since.as_ref().map(|since| {
                (
                    since.clone(),
                    seconds_since_at(since, self.snapshot_elapsed_now()),
                )
            }),
            choice_revision: agent.choice_revision,
            // A running session answers for its terminal. Before spawn, the
            // provider knows whether it will open one.
            has_terminal: tab.as_ref().map_or_else(
                || harness_for(agent.choice.provider).has_terminal(),
                |tab| tab.has_terminal,
            ),
            // Only the spawned child can announce this capability.
            can_interrupt: tab.as_ref().is_some_and(|tab| tab.can_interrupt),
            surface_session_generation: tab
                .as_ref()
                .and_then(|tab| tab.surface_session_generation.clone()),
            start_error: agent.start_error.clone(),
            created_at: agent.created_at.clone(),
            topic: agent.topic.clone(),
            name: self.displayed_agent_name(agent),
            created_by: agent.created_by.clone(),
            last_context_tokens: agent.last_context_tokens,
            last_context_at: agent.last_context_at.clone(),
            session_cache_read_tokens: agent.session_cache_read_tokens,
            max_context_tokens,
            compact_at_tokens,
            compaction: Box::new(compaction),
            opening_title: Self::agent_digest_opening_title(agent, thread),
            inbox: InboxMessageFacts::capture(thread, working),
            surfaces: tab.map(|tab| tab.surfaces).unwrap_or_default(),
            project_role: agent.project_role,
        }
    }
}

impl AgentDigest {
    fn render(self) -> Value {
        #[cfg(test)]
        crate::app::snapshot_projection::work_counts::agent();
        let (surface_activity, surfaces) = self.surfaces.render();
        let mut digest = json!({
            "id": self.id,
            "watched": self.watched,
            "level": self.level,
            "conversation_id": self.conversation_id,
            "thread_id": self.thread_id,
            "thread_generation_revision": self.thread_generation_revision,
            "ordinal": self.ordinal,
            "provider": self.choice.provider,
            "model": self.choice.model.as_deref().unwrap_or_default(),
            "effort": self.choice.effort.as_deref().unwrap_or_default(),
            "active_model": self.active_model.as_deref().or(self.choice.model.as_deref()).unwrap_or_default(),
            "active_effort": self.active_effort.unwrap_or_default(),
            "state": self.state.as_str(),
            "unread_count": self.unread.count,
            "unread_reason": self.unread.reason,
            // The panel uses the reader's cursor to place the unread divider.
            "read_through_sequence": self.read_through_sequence,
            "working": self.working,
            "turn_open": self.turn_open,
            "working_time": self.working_time.map(|(since, seconds)| json!({ "since": since, "seconds": seconds })),
            "surface_activity": surface_activity,
            "choice_revision": self.choice_revision,
            "has_terminal": self.has_terminal,
            "can_interrupt": self.can_interrupt,
            // Scope cached surfaces to the process that observed them.
            "surface_session_generation": self.surface_session_generation,
            "start_error": self.start_error,
            "created_at": self.created_at,
            "topic": self.topic,
            "name": self.name,
            "created_by": self.created_by,
            "last_context_tokens": self.last_context_tokens,
            "last_context_at": self.last_context_at,
            "session_cache_read_tokens": self.session_cache_read_tokens,
            "max_context_tokens": self.max_context_tokens,
            "compact_at_tokens": self.compact_at_tokens,
            "title": self.topic.as_ref().or(self.opening_title.as_ref()),
        });
        digest["compaction"] = (self.compaction)();
        if let Some(model) = self.rejected_model {
            digest["rejected_model"] = json!(model);
        }
        self.inbox.insert(&mut digest);
        if let Some(surfaces) = surfaces {
            digest["surfaces"] = surfaces;
        }
        if let Some(role) = self.project_role {
            digest["project_role"] = json!(role);
        }
        if let Some(at) = self.inbox_pinned_at {
            digest["inbox_pinned_at"] = json!(at);
        }
        if let Some(snooze) = self.snooze {
            digest["snooze"] = json!(snooze);
        }
        digest
    }
}

/// The inbox's chat facts (`inbox.messageFacts`), present only when known.
struct InboxMessageFacts {
    last_message_at: Option<String>,
    ended_at: Option<String>,
}

impl InboxMessageFacts {
    fn capture(thread: &Thread, working: bool) -> Self {
        Self {
            last_message_at: thread.last_message_at(),
            // An ending holds only while no turn is working on it.
            ended_at: (!working).then(|| thread.completed_at()).flatten(),
        }
    }

    fn insert(self, digest: &mut Value) {
        if let Some(at) = self.last_message_at {
            digest["last_message_at"] = json!(at);
        }
        if let Some(at) = self.ended_at {
            digest["ended_at"] = json!(at);
        }
    }
}

#[cfg(test)]
mod inbox_message_facts_tests {
    use super::*;

    #[test]
    fn a_working_turn_keeps_a_complete_from_ending_the_chat() {
        let mut thread = crate::thread::Thread::for_agent("agent-a");
        thread.post_outcome(
            crate::thread::MessageOutcome::Completed,
            "done",
            None,
            "2026-12-14T11:00:00Z",
        );
        thread.wear_thread_post(crate::thread::NewPost::Said);
        let mut idle = json!({});
        InboxMessageFacts::capture(&thread, false).insert(&mut idle);
        assert_eq!(idle["ended_at"], "2026-12-14T11:00:00Z");
        let mut working = json!({});
        InboxMessageFacts::capture(&thread, true).insert(&mut working);
        assert_eq!(working["last_message_at"], "2026-12-14T11:00:00Z");
        assert!(working.get("ended_at").is_none(), "{working:?}");
    }
}
