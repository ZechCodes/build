//! The registry owns no AppState callback and performs no filesystem,
//! persistence, process wait, or conversation mutation.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Weak};
use std::time::Instant;

use serde_json::Value;

use crate::harness::surfaces::{AgentSurfaces, SurfaceActivity};
use crate::harness::{AgentSession, AgentStatus, SessionOutput, SessionStatusSnapshot};
use crate::reaper::Retirement;
use crate::screen::{ScreenHandle, ScreenIdentity, TerminalHandle};
use crate::thread::SessionInstance;

use super::{
    LifecycleDiagnostic, MintedCallRow, SessionEnd, SessionEndReason, Tab, TabKey, TabPumps,
    TabRole,
};
use crate::app::runtime::terminals::{TabAttachment, TabFacts};

mod spawn_claims;
mod tabs;

use spawn_claims::{ShellCheckoutHold, SpawnClaims};
pub(in crate::app) use spawn_claims::{SpawnClaimToken, SpawnCompletion};
#[cfg(test)]
use tabs::TabMut;
use tabs::Tabs;
pub(in crate::app) use tabs::{PublishedTab, TabIndex, WireLookup};

/// Compare an MCP token without making the compared byte position depend on
/// either input's length. This is the exact body currently used by AppState.
pub(in crate::app) fn constant_time_token_eq(actual: &str, expected: &str) -> bool {
    let actual = actual.as_bytes();
    let expected = expected.as_bytes();
    let mut difference = actual.len() ^ expected.len();
    let width = actual.len().max(expected.len());
    for index in 0..width {
        difference |= usize::from(
            actual.get(index).copied().unwrap_or(0) ^ expected.get(index).copied().unwrap_or(0),
        );
    }
    difference == 0
}

/// All daemon-local terminal and agent-session registrations.
///
/// The enclosing AppState mutex remains the only lock protecting this value.
pub(in crate::app) struct SessionRegistry {
    tabs: Tabs,
    /// The last selected execution for each agent, including retained tabs
    /// whose final status can arrive after EOF releases the live execution.
    executions: HashMap<String, SelectedExecution>,
    shell_generation: u64,
    spawns: SpawnClaims,
    /// Accepted project attribution survives owner unbinding and tab removal.
    tab_projects: HashMap<TabKey, String>,
    retiring: Vec<ProjectRetirement>,
    waiting_screens: HashMap<TabKey, ScreenHandle>,
    mcp_tokens: HashMap<String, String>,
    mcp_read_authority: super::McpReadAuthority,
    secret_authority: super::SecretSessionAuthority,
    secret_launch: Option<SecretLaunchContext>,
    /// A failed roster save cannot undo an agent binding's actual retirement.
    /// Agent IDs are shared by aliases; owner IDs only support deletion cleanup.
    retired_bindings: HashMap<String, String>,
    stall_nudges: HashMap<String, StallNudge>,
    next_terminal: u64,
    /// Where the tabs' byte pumps paint: the daemon's push runtime, or — with
    /// none set, as in the tests — whatever runtime starts them.
    push_runtime: Option<tokio::runtime::Handle>,
}

struct SelectedExecution {
    key: TabKey,
    instance: SessionInstance,
    released: bool,
}

struct StallNudge {
    owner: String,
    session: Option<Weak<dyn AgentSession>>,
    before: Option<StallNudgeBoundary>,
}

struct StallNudgeBoundary {
    ended_turns: u64,
    last_worked_at: Option<String>,
}

impl StallNudge {
    fn covers(&self, snapshot: Option<&SessionStatusSnapshot>) -> bool {
        let Some((before, snapshot)) = self.before.as_ref().zip(snapshot) else {
            return true;
        };
        // ADK counts parent turns even while background activity keeps its
        // state Working. Codex and Pi also carry the previous departure from
        // Working, which identifies a subsequent execution interval.
        if snapshot.ended_turn_count > before.ended_turns {
            snapshot.ended_turn_count == before.ended_turns.saturating_add(1)
                && snapshot.turn_open != Some(true)
        } else {
            snapshot.status != AgentStatus::Working
                || snapshot.last_worked_at == before.last_worked_at
        }
    }
}

struct SecretLaunchContext {
    device: Option<String>,
    channel: String,
    socket: String,
    stage_socket: String,
}

struct ProjectRetirement {
    project: String,
    blocker: String,
    receipt: Retirement,
}

/// The exact token installed for one pending child. Conditional revocation
/// prevents an old cancellation from removing a newer child's token.
#[derive(Clone)]
pub(in crate::app) struct McpTokenLease {
    agent_id: String,
    token: String,
}

#[cfg(test)]
impl McpTokenLease {
    pub(in crate::app) fn test_token(&self) -> &str {
        &self.token
    }
}

/// What the existing spawn loop can observe while holding the app guard.
pub(in crate::app) enum SpawnAvailability {
    Live(String),
    Claimed(Arc<SpawnCompletion>),
    Available,
}

/// Stable facts used by the adapter's exact stale-owner predicate.
pub(in crate::app) struct AgentTabFact {
    pub key: TabKey,
    pub owner: String,
    pub agent_id: String,
    pub instance: Option<SessionInstance>,
}

/// Immutable registration identity retained across an off-lock root probe.
/// Keeping the handles alive also prevents allocation identity from being reused.
pub(in crate::app) enum TerminalCleanupCandidate {
    Tab {
        key: TabKey,
        role: TabRole,
        session: Arc<dyn AgentSession>,
        instance: Option<SessionInstance>,
    },
    WaitingScreen {
        key: TabKey,
        screen: ScreenHandle,
    },
}

/// Accepted projections retain weak allocation identities. This prevents ABA
/// while allowing retired sessions and terminal buffers to drop immediately.
#[derive(Clone)]
pub(in crate::app) enum ProjectionRegistration {
    Tab {
        key: TabKey,
        role: TabRole,
        session: Weak<dyn AgentSession>,
        instance: Option<SessionInstance>,
    },
    WaitingScreen {
        key: TabKey,
        screen: ScreenIdentity,
    },
}

impl PartialEq for ProjectionRegistration {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Tab {
                    key,
                    role,
                    session,
                    instance,
                },
                Self::Tab {
                    key: other_key,
                    role: other_role,
                    session: other_session,
                    instance: other_instance,
                },
            ) => {
                key == other_key
                    && role == other_role
                    && instance == other_instance
                    && session.ptr_eq(other_session)
            }
            (
                Self::WaitingScreen { key, screen },
                Self::WaitingScreen {
                    key: other_key,
                    screen: other_screen,
                },
            ) => key == other_key && screen == other_screen,
            _ => false,
        }
    }
}

impl Eq for ProjectionRegistration {}

impl TerminalCleanupCandidate {
    pub(in crate::app) fn key(&self) -> &TabKey {
        match self {
            Self::Tab { key, .. } | Self::WaitingScreen { key, .. } => key,
        }
    }
}

#[derive(Clone)]
pub(in crate::app) struct ShellTabFact {
    pub project_source: Option<crate::changes::ProjectSourceScope>,
    pub key: TabKey,
    pub tab_id: String,
    pub created_at: String,
    pub screen: Option<ScreenHandle>,
}

/// Owned facts for preflight, capture, digest, and callback adapters. Session
/// behavior is queried after release only where the current caller already does
/// so; application-owned conversation and model lookups remain in the adapter.
pub(in crate::app) struct AgentSessionSnapshot {
    pub key: TabKey,
    pub role: TabRole,
    pub session: Arc<dyn AgentSession>,
    pub instance: Option<SessionInstance>,
    pub live: bool,
    pub end: SessionEnd,
}

impl AgentSessionSnapshot {
    /// A removed session's last strong reference can run child shutdown.
    /// Retain only its weak registration identity across readmission.
    pub(in crate::app) fn spawn_probe(self) -> (ProjectionRegistration, Arc<dyn AgentSession>) {
        let identity = ProjectionRegistration::Tab {
            key: self.key,
            role: self.role,
            instance: self.instance,
            session: Arc::downgrade(&self.session),
        };
        (identity, self.session)
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(in crate::app) struct AgentDigestFacts {
    pub rejected_model: Option<String>,
    pub compaction: Option<crate::harness::compaction::AppliedCompactionPolicy>,
    /// Known Build fallback before the child confirms startup. Kept separate
    /// from applied policy so unopened native settings remain unobserved.
    pub admitted_between_turn_compaction:
        Option<crate::harness::compaction::AppliedCompactionPolicy>,
    pub live: bool,
    pub working: bool,
    pub turn_open: bool,
    pub has_terminal: bool,
    pub can_interrupt: bool,
    pub surface_session_generation: Option<String>,
    pub surfaces: CapturedAgentSurfaces,
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(in crate::app) enum CapturedAgentSurfaces {
    #[default]
    Empty,
    Activity(SurfaceActivity),
    Detail {
        activity: SurfaceActivity,
        snapshot: Arc<AgentSurfaces>,
        sequences: HashMap<String, u64>,
        live: bool,
    },
}

impl CapturedAgentSurfaces {
    pub(in crate::app) fn render(self) -> (SurfaceActivity, Option<Value>) {
        match self {
            Self::Empty => (SurfaceActivity::default(), None),
            Self::Activity(activity) => (activity, None),
            Self::Detail {
                activity,
                snapshot,
                sequences,
                live,
            } => {
                let call_sequence = |id: &str| sequences.get(id).copied();
                let surfaces = if live {
                    snapshot.wire_value(&call_sequence)
                } else {
                    let mut snapshot = Arc::unwrap_or_clone(snapshot);
                    snapshot.retain_finished_execution();
                    snapshot.wire_value(&call_sequence)
                };
                (activity, Some(surfaces))
            }
        }
    }
}

fn capture_agent_surfaces(tab: &Tab, live: bool, include_surfaces: bool) -> CapturedAgentSurfaces {
    if !include_surfaces {
        return if live {
            CapturedAgentSurfaces::Activity(tab.session.surface_activity())
        } else {
            CapturedAgentSurfaces::Empty
        };
    }
    let (snapshot, activity) = tab.session.surfaces_with_activity();
    let activity = if live {
        activity
    } else {
        SurfaceActivity::default()
    };
    let Some(snapshot) = snapshot else {
        return CapturedAgentSurfaces::Activity(activity);
    };
    // Only the referenced call sequences travel with the snapshot.
    let sequences = snapshot
        .subagents
        .iter()
        .filter(|agent| live || agent.is_finished())
        .filter_map(|agent| agent.spawning_call_id.as_ref())
        .filter_map(|id| Some((id.clone(), tab.call_sequences.get(id)?.sequence)))
        .collect();
    CapturedAgentSurfaces::Detail {
        activity,
        snapshot: Arc::new(snapshot),
        sequences,
        live,
    }
}

pub(in crate::app) enum IdleObservation {
    Active,
    Idle {
        exit_code: Option<i32>,
        epitaph: Option<String>,
    },
}

/// Registry-owned removal result. Conversation lineage is settled by the app
/// adapter only after every selected tab has been removed.
pub(in crate::app) struct RetiredAgent {
    pub wire_id: String,
    pub instance: Option<SessionInstance>,
    pub retirement: Retirement,
}

/// Removal that intentionally keeps the screen and says nothing to its clients.
pub(in crate::app) struct RetainedTab {
    pub retirement: Retirement,
    pub screen: Option<ScreenHandle>,
}

impl SessionRegistry {
    pub(in crate::app) fn new() -> Self {
        Self {
            tabs: Tabs::new(),
            executions: HashMap::new(),
            shell_generation: 0,
            spawns: SpawnClaims::default(),
            tab_projects: HashMap::new(),
            retiring: Vec::new(),
            waiting_screens: HashMap::new(),
            mcp_tokens: HashMap::new(),
            mcp_read_authority: super::McpReadAuthority::new(),
            secret_authority: super::SecretSessionAuthority::new(),
            secret_launch: None,
            retired_bindings: HashMap::new(),
            stall_nudges: HashMap::new(),
            next_terminal: 1,
            push_runtime: None,
        }
    }

    /// Remember which provider interval came from a stalled-task report or
    /// restart notice. The caller fences this to the current session.
    pub(in crate::app) fn remember_stall_nudge(
        &mut self,
        owner: &str,
        agent: &str,
        session: Option<&Arc<dyn AgentSession>>,
        before: Option<&SessionStatusSnapshot>,
    ) {
        self.stall_nudges.insert(
            agent.to_owned(),
            StallNudge {
                owner: owner.to_owned(),
                session: session.map(Arc::downgrade),
                before: before.map(|snapshot| StallNudgeBoundary {
                    ended_turns: snapshot.ended_turn_count,
                    last_worked_at: snapshot.last_worked_at.clone(),
                }),
            },
        );
    }

    /// Resolve the origin against the registered process, its conversation
    /// binding and its newest status. The status pump may not have observed
    /// a real turn that followed the maintenance turn yet.
    pub(in crate::app) fn stall_maintenance_for_resume(
        &self,
        owner: &str,
        agent: &str,
        conversation: &str,
    ) -> bool {
        let Some(notice) = self
            .stall_nudges
            .get(agent)
            .filter(|notice| notice.owner == owner)
        else {
            return false;
        };
        let Some(session) = notice.session.as_ref().and_then(Weak::upgrade) else {
            return false;
        };
        let current = self.tabs.values().any(|tab| {
            tab.live
                && Arc::ptr_eq(&tab.session, &session)
                && tab.session_instance.as_ref().is_some_and(|instance| {
                    instance.entity_id == owner
                        && instance.agent_id == agent
                        && instance.conversation_id == conversation
                })
        });
        if !current {
            return false;
        }
        let status = session.status_changed();
        let snapshot = status.as_ref().map(|status| status.borrow());
        notice.covers(snapshot.as_deref())
    }

    pub(in crate::app) fn stall_nudge_only(
        &self,
        owner: &str,
        agent: &str,
        snapshot: Option<&SessionStatusSnapshot>,
    ) -> bool {
        self.stall_nudges
            .get(agent)
            .is_some_and(|notice| notice.owner == owner && notice.covers(snapshot))
    }

    pub(in crate::app) fn forget_stall_nudge(&mut self, owner: &str, agent: &str) -> bool {
        self.stall_nudge_only(owner, agent, None) && self.stall_nudges.remove(agent).is_some()
    }

    fn insert_tab(&mut self, key: TabKey, tab: Tab) -> Option<Tab> {
        let shell = tab.role == TabRole::Shell;
        let project = self.tab_projects.remove(&key);
        let previous = self.tabs.insert(key, tab);
        if let Some(previous) = previous.as_ref() {
            self.forget_released_execution(previous);
            if project.is_some() {
                self.begin_retirement(previous, project);
            }
        }
        if shell
            || previous
                .as_ref()
                .is_some_and(|tab| tab.role == TabRole::Shell)
        {
            self.shell_generation += 1;
        }
        previous
    }

    fn remove_tab(&mut self, key: &TabKey) -> Option<(Tab, Option<String>)> {
        let tab = self.tabs.remove(key)?;
        self.forget_released_execution(&tab);
        let project = self.tab_projects.remove(key);
        if let Some((_, agent)) = tab.role.agent() {
            self.secret_authority.revoke(agent);
        }
        if tab.role == TabRole::Shell {
            self.shell_generation += 1;
        }
        Some((tab, project))
    }

    fn begin_retirement(&mut self, tab: &Tab, project: Option<String>) -> Retirement {
        tab.end.record(SessionEndReason::RequestedStop);
        let receipt = Retirement::begin(Arc::clone(&tab.session));
        if let Some(project) = project {
            self.retiring.retain(|entry| !entry.receipt.is_reaped());
            let subject = if tab.role == TabRole::Shell {
                "closed terminal"
            } else {
                "stopped agent"
            };
            self.retiring.push(ProjectRetirement {
                project,
                blocker: format!("wait for the {subject} to exit ({})", tab.wire_id()),
                receipt: receipt.clone(),
            });
        }
        receipt
    }

    /// A tab stopped just before deletion can still be writing to its checkout.
    pub(in crate::app) fn retiring_project_sessions(&self, project: &str) -> Vec<Retirement> {
        self.retiring
            .iter()
            .filter(|entry| entry.project == project && !entry.receipt.is_reaped())
            .map(|entry| entry.receipt.clone())
            .collect()
    }

    /// Nonblocking receipts remain separate from the visible tab list.
    pub(in crate::app) fn retiring_project_blockers(&mut self, project: &str) -> Vec<String> {
        self.retiring.retain(|entry| !entry.receipt.is_reaped());
        self.retiring
            .iter()
            .filter(|entry| entry.project == project)
            .map(|entry| entry.blocker.clone())
            .collect()
    }

    pub(in crate::app) fn set_push_runtime(&mut self, runtime: tokio::runtime::Handle) {
        self.push_runtime = Some(runtime);
    }

    /// A tab's pumps, told where to paint.
    fn pumps_of(&self, tab: &Tab, output: SessionOutput) -> TabPumps {
        TabPumps {
            push_runtime: self.push_runtime.clone(),
            ..tab.pumps(output)
        }
    }

    pub(in crate::app) fn next_terminal_id(&mut self) -> String {
        let id = format!("term-{}", self.next_terminal);
        self.next_terminal += 1;
        id
    }

    pub(in crate::app) fn take_shell_spawn_claim(
        &mut self,
        key: TabKey,
        project_id: String,
        workspace_id: Option<String>,
        raw_root: std::path::PathBuf,
    ) -> SpawnClaimToken {
        self.spawns.take(
            key,
            Some(ShellCheckoutHold {
                project_id,
                workspace_id,
                raw_root,
            }),
        )
    }

    pub(in crate::app) fn pending_shell_for_project(&self, project_id: &str) -> bool {
        self.spawns.shells().any(|claim| {
            claim
                .shell
                .as_ref()
                .is_some_and(|hold| hold.project_id == project_id)
        })
    }

    /// Deletion uses immutable owner IDs, never a shared source-root match.
    pub(in crate::app) fn project_deletion_keys(
        &self,
        plan: &crate::store::ProjectDeletionPlan,
    ) -> Vec<TabKey> {
        self.tab_keys()
            .into_iter()
            .filter(|key| {
                if let Some((owner, _)) = self.tabs.get(key).and_then(|tab| tab.role.agent()) {
                    return owner == plan.project_id
                        || plan.run_ids.iter().any(|id| id == owner)
                        || plan.plan_ids.iter().any(|id| id == owner)
                        || plan.workspace_ids.iter().any(|id| id == owner);
                }
                match self.tab_projects.get(key) {
                    Some(project) => project == &plan.project_id,
                    None => plan.roots.iter().any(|path| key.root.starts_with(path)),
                }
            })
            .collect()
    }

    pub(in crate::app) fn live_shell_for_project(&self, project_id: &str) -> bool {
        self.tab_projects.iter().any(|(key, project)| {
            project == project_id
                && self
                    .tabs
                    .get(key)
                    .is_some_and(|tab| tab.role == TabRole::Shell && tab.session_is_live())
        })
    }

    pub(in crate::app) fn pending_shell_for_workspace(&self, workspace_id: &str) -> bool {
        self.spawns.shells().any(|claim| {
            claim
                .shell
                .as_ref()
                .is_some_and(|hold| hold.workspace_id.as_deref() == Some(workspace_id))
        })
    }

    pub(in crate::app) fn pending_shell_within(&self, root: &Path) -> bool {
        self.spawns.shells().any(|claim| {
            claim.key.root.starts_with(root)
                || claim
                    .shell
                    .as_ref()
                    .is_some_and(|hold| hold.raw_root.starts_with(root))
        })
    }

    pub(in crate::app) fn pending_shell_roots(
        &self,
    ) -> impl Iterator<Item = std::path::PathBuf> + '_ {
        self.spawns.shells().flat_map(|claim| {
            std::iter::once(claim.key.root.clone())
                .chain(claim.shell.as_ref().map(|hold| hold.raw_root.clone()))
        })
    }

    pub(in crate::app) fn starting_agent_tabs(&self) -> impl Iterator<Item = String> + '_ {
        self.spawns.agents().map(|claim| claim.key.tab_id.clone())
    }

    pub(in crate::app) fn pending_agent_within(&self, root: &Path) -> bool {
        self.spawns
            .agents()
            .any(|claim| claim.key.root.starts_with(root))
    }

    pub(in crate::app) fn pending_agent_roots(
        &self,
    ) -> impl Iterator<Item = std::path::PathBuf> + '_ {
        self.spawns.agents().map(|claim| claim.key.root.clone())
    }

    pub(in crate::app) fn shell_tab_roots(&self) -> impl Iterator<Item = &Path> {
        self.tabs
            .keys()
            .filter(|key| !key.is_agent())
            .map(|key| key.root.as_path())
    }

    pub(in crate::app) fn pending_shell_at(&self, root: &Path) -> bool {
        self.spawns.shells().any(|claim| {
            claim.key.root == root
                || claim
                    .shell
                    .as_ref()
                    .is_some_and(|hold| hold.raw_root == root)
        })
    }

    pub(in crate::app) fn pending_shell_count(&self) -> usize {
        self.spawns.shells().count()
    }

    pub(in crate::app) fn shell_holds_at(&self, root: &Path) -> Vec<String> {
        self.tabs
            .iter()
            .filter(|(key, tab)| key.root.starts_with(root) && tab.role == TabRole::Shell)
            .map(|(key, _)| key.tab_id.clone())
            .chain(
                self.spawns
                    .shells()
                    .filter(|claim| claim.key.root.starts_with(root))
                    .map(|claim| claim.key.tab_id.clone()),
            )
            .collect()
    }

    pub(in crate::app) fn shell_count(&self) -> usize {
        self.tabs
            .values()
            .filter(|tab| tab.role == TabRole::Shell)
            .count()
    }

    pub(in crate::app) fn contains(&self, key: &TabKey) -> bool {
        self.tabs.contains_key(key)
    }

    pub(in crate::app) fn key_for_wire_id(&self, wire_id: &str) -> Result<TabKey, String> {
        self.tabs
            .iter()
            .find(|(_, tab)| tab.wire_id() == wire_id)
            .map(|(key, _)| key.clone())
            .ok_or_else(|| "unknown term_id".to_string())
    }

    pub(in crate::app) fn agent_is_live(&self, key: &TabKey) -> bool {
        self.tabs.get(key).is_some_and(Tab::session_is_live)
    }

    pub(in crate::app) fn has_live_agent_session(
        &self,
        key: &TabKey,
        owner: &str,
        agent: &str,
    ) -> bool {
        self.tabs
            .get(key)
            .is_some_and(|tab| tab.role.agent() == Some((owner, agent)) && tab.session_is_live())
    }

    pub(in crate::app) fn agent_stream_is_open(&self, key: &TabKey) -> bool {
        self.tabs.get(key).is_some_and(|tab| tab.live)
    }

    fn agent_tabs(&self) -> impl Iterator<Item = &Tab> {
        self.tabs.values().filter(|tab| tab.role.agent().is_some())
    }

    /// Maintenance only needs membership. Polling status here can wait for
    /// another thread reaping a PTY child while holding its process lock.
    pub(in crate::app) fn agent_tab_roots(&self) -> impl Iterator<Item = std::path::PathBuf> + '_ {
        self.agent_tabs().map(|tab| tab.root.clone())
    }

    /// Where an agent's session is up, in whatever state its turn is.
    pub(in crate::app) fn live_agent_roots(&self) -> impl Iterator<Item = &std::path::Path> {
        self.agent_tabs()
            .filter(|tab| tab.live)
            .map(|tab| tab.root.as_path())
    }

    /// Capture handles without polling session status under AppState.
    pub(in crate::app) fn live_agent_status_inputs(
        &self,
    ) -> Vec<(std::path::PathBuf, Arc<dyn AgentSession>)> {
        self.agent_tabs()
            .filter(|tab| tab.live)
            .map(|tab| (tab.root.clone(), Arc::clone(&tab.session)))
            .collect()
    }

    pub(in crate::app) fn agent_working_roots(&self) -> Vec<(std::path::PathBuf, bool)> {
        self.agent_tabs()
            .map(|tab| {
                #[cfg(test)]
                crate::app::snapshot_projection::summary_counts::status_visit();
                (
                    tab.root.clone(),
                    tab.live && matches!(tab.session.status(), AgentStatus::Working),
                )
            })
            .collect()
    }

    pub(in crate::app) fn insert_shell(
        &mut self,
        key: TabKey,
        tab: Tab,
        output: SessionOutput,
    ) -> TabPumps {
        let pumps = self.pumps_of(&tab, output);
        self.insert_tab(key, tab);
        pumps
    }

    /// Only a cold open can retire the previous session or clean up a
    /// different owner's stale tabs. Either can require more than one save.
    pub(in crate::app) fn spawn_may_retire_tabs(&self, key: &TabKey, owner: &str) -> bool {
        self.tabs.contains_key(key)
            || self.tabs.iter().any(|(other, tab)| {
                other.root == key.root && tab.role.agent().is_some_and(|(id, _)| id != owner)
            })
    }

    /// The unbound waiting screen belongs to the checkout until its first
    /// agent opens. Its transfer remains a device-wide operation.
    pub(in crate::app) fn has_other_waiting_screen(&self, key: &TabKey) -> bool {
        self.waiting_screens
            .keys()
            .any(|other| other != key && other.root == key.root)
    }

    /// Current live reuse semantics include owner and agent identity because
    /// TabKey does not contain owner identity. Live means the stream is
    /// open. The caller polls the process outside the guard and checks this
    /// exact registration again before returning a warm tab.
    pub(in crate::app) fn spawn_availability(
        &self,
        key: &TabKey,
        expected_owner: &str,
        expected_agent: &str,
        force_fresh: bool,
    ) -> SpawnAvailability {
        if let Some(tab) = self.tabs.get(key) {
            let same_target = tab
                .role
                .agent()
                .is_some_and(|(owner, agent)| owner == expected_owner && agent == expected_agent);
            if same_target && tab.live && !force_fresh {
                return SpawnAvailability::Live(tab.wire_id());
            }
        }
        self.spawn_claim_completion(key)
            .map_or(SpawnAvailability::Available, SpawnAvailability::Claimed)
    }

    /// Admission and insertion use the same uninterrupted registry guard.
    pub(in crate::app) fn take_spawn_claim(&mut self, key: TabKey) -> SpawnClaimToken {
        self.spawns.take(key, None)
    }

    pub(in crate::app) fn spawn_claim_completion(
        &self,
        key: &TabKey,
    ) -> Option<Arc<SpawnCompletion>> {
        self.spawns
            .find(key)
            .map(|claim| Arc::clone(&claim.completion))
    }

    /// Status and checkout writers still match the launch's actual location.
    pub(in crate::app) fn claim_is_held(&self, key: &TabKey) -> bool {
        self.spawns.find(key).is_some_and(|claim| claim.key == *key)
    }

    /// An unadopted spawn can still publish at a previous checkout.
    pub(in crate::app) fn agent_spawn_claim_is_held(&self, key: &TabKey) -> bool {
        key.is_agent() && self.spawns.find(key).is_some()
    }

    pub(in crate::app) fn settle_spawn_claim(&mut self, token: SpawnClaimToken) {
        if let Some(claim) = self.spawns.remove(&token) {
            if let Some(hold) = claim
                .shell
                .as_ref()
                .filter(|_| self.tab_is_shell(&claim.key))
            {
                self.tab_projects
                    .insert(claim.key.clone(), hold.project_id.clone());
            }
        }
        // Dropping the token wakes its waiters after shell attribution.
    }

    pub(in crate::app) fn install_mcp_token(
        &mut self,
        agent_id: String,
        token: String,
        issuer: super::McpIssuer,
    ) -> McpTokenLease {
        self.mcp_tokens.insert(agent_id.clone(), token.clone());
        self.mcp_read_authority
            .install(agent_id.clone(), &token, issuer);
        McpTokenLease { agent_id, token }
    }

    pub(in crate::app) fn configure_secret_context(
        &mut self,
        context: &crate::harness::HarnessContext,
    ) {
        self.secret_authority.clear();
        self.secret_launch = Some(SecretLaunchContext {
            device: None,
            channel: context.channel.as_str().into(),
            socket: format!("{}.secrets", context.mcp_socket.display()),
            stage_socket: crate::app::secret_release::stage_socket_path(
                &context.mcp_socket.to_string_lossy(),
            ),
        });
    }

    pub(in crate::app) fn set_secret_device(&mut self, device: &str) {
        if let Some(context) = &mut self.secret_launch {
            let device = (!device.is_empty()).then_some(device);
            if context.device.as_deref() != device {
                self.secret_authority.clear();
            }
            context.device = device.map(str::to_owned);
        }
    }

    pub(in crate::app) fn secret_launch_context(&self) -> Option<(&str, &str, &str)> {
        let context = self.secret_launch.as_ref()?;
        Some((
            context.device.as_deref()?,
            &context.channel,
            &context.socket,
        ))
    }

    pub(super) fn secret_stage_socket(&self) -> Option<&str> {
        Some(&self.secret_launch.as_ref()?.stage_socket)
    }

    pub(in crate::app) fn install_secret_token(
        &mut self,
        token: String,
        stage_token: Option<String>,
        caller: crate::secrets::SecretCaller,
    ) {
        self.secret_authority.install(token, stage_token, caller);
    }

    pub(in crate::app) fn secret_authority(&self) -> super::SecretSessionAuthority {
        self.secret_authority.clone()
    }

    pub(in crate::app) fn token_matches(&self, agent_id: &str, supplied: &str) -> bool {
        self.mcp_tokens
            .get(agent_id)
            .is_some_and(|expected| constant_time_token_eq(supplied, expected))
    }

    pub(in crate::app) fn revoke_mcp_token(&mut self, agent_id: &str) {
        self.mcp_tokens.remove(agent_id);
        self.mcp_read_authority.revoke(agent_id);
        self.secret_authority.revoke(agent_id);
    }

    pub(in crate::app) fn mcp_read_authority(&self) -> super::McpReadAuthority {
        self.mcp_read_authority.clone()
    }

    pub(in crate::app) fn register_mcp_router(
        &mut self,
        capture: String,
        agent: String,
    ) -> super::RouterAuthority {
        self.mcp_read_authority.register_router(capture, agent)
    }

    pub(in crate::app) fn remove_mcp_router(&mut self, capture: &str, agent: &str) {
        self.mcp_read_authority.remove_router(capture, agent);
    }

    /// Fence `conversation` for one reset, until the returned fence drops.
    pub(in crate::app) fn fence_reset(&mut self, conversation: &str) -> super::ResetFence {
        super::ResetFence::raise(&self.mcp_read_authority, conversation)
    }

    pub(in crate::app) fn reset_fenced(&self, conversation: &str) -> bool {
        self.mcp_read_authority.load().is_resetting(conversation)
    }

    #[cfg(test)]
    pub(in crate::app) fn set_mcp_resetting(&mut self, conversation: &str, resetting: bool) {
        self.mcp_read_authority
            .set_resetting(conversation, resetting);
    }

    pub(in crate::app) fn retire_agent_binding(&mut self, owner: &str, agent: &str) {
        self.retired_bindings.insert(agent.into(), owner.into());
    }

    pub(in crate::app) fn agent_binding_retired(&self, agent: &str) -> bool {
        self.retired_bindings.contains_key(agent)
    }

    pub(in crate::app) fn forget_retired_agent(&mut self, agent: &str) {
        self.retired_bindings.remove(agent);
    }

    pub(in crate::app) fn forget_retired_owner(&mut self, owner: &str) {
        self.retired_bindings.retain(|_, saved| saved != owner);
    }

    pub(in crate::app) fn revoke_mcp_token_if_current(&mut self, lease: &McpTokenLease) {
        if self
            .mcp_tokens
            .get(&lease.agent_id)
            .is_some_and(|current| constant_time_token_eq(current, &lease.token))
        {
            self.revoke_mcp_token(&lease.agent_id);
        }
    }

    /// Preserve native registry order, including the first root status match.
    pub(in crate::app) fn projection_layout(&self) -> Vec<ProjectionRegistration> {
        self.tabs
            .iter()
            // Shells publish only terminal facts. Their membership never
            // changes board/workspace/history projection structure.
            .filter(|(_, tab)| tab.role.agent().is_some())
            .map(|(key, tab)| ProjectionRegistration::Tab {
                key: key.clone(),
                role: tab.role.clone(),
                session: Arc::downgrade(&tab.session),
                instance: tab.session_instance.clone(),
            })
            .chain(self.waiting_screens.iter().map(|(key, screen)| {
                ProjectionRegistration::WaitingScreen {
                    key: key.clone(),
                    screen: screen.identity(),
                }
            }))
            .collect()
    }

    /// Retained sessions can change their status and surfaces independently of
    /// a producer's owner. Refresh all of them on incremental publications.
    pub(in crate::app) fn projection_agent_owners(&self) -> std::collections::BTreeSet<String> {
        self.tabs
            .values()
            .filter_map(|tab| {
                #[cfg(test)]
                crate::app::snapshot_projection::work_counts::owner_closure::registry_tab();
                tab.role.agent().map(|(owner, _)| owner.to_owned())
            })
            .collect()
    }

    pub(in crate::app) fn agent_tabs_at(&self, root: &Path) -> Vec<AgentTabFact> {
        self.tabs
            .iter()
            .filter(|(key, _)| key.root == root)
            .filter_map(|(key, tab)| {
                let (owner, agent_id) = tab.role.agent()?;
                Some(AgentTabFact {
                    key: key.clone(),
                    owner: owner.to_string(),
                    agent_id: agent_id.to_string(),
                    instance: tab.session_instance.clone(),
                })
            })
            .collect()
    }

    /// Owned keys let filesystem adapters decide which roots vanished without
    /// borrowing registry storage across that work.
    pub(in crate::app) fn tab_keys(&self) -> Vec<TabKey> {
        self.tabs.keys().cloned().collect()
    }

    pub(in crate::app) fn session_instance(&self, key: &TabKey) -> Option<SessionInstance> {
        self.tabs.get(key)?.session_instance.clone()
    }

    /// Whether this key holds one of the human's shells — a row `term.list`
    /// carries — rather than a worktree's agent.
    pub(in crate::app) fn tab_is_shell(&self, key: &TabKey) -> bool {
        self.tabs
            .get(key)
            .is_some_and(|tab| tab.role == TabRole::Shell)
    }

    pub(in crate::app) fn shell_source(
        &self,
        key: &TabKey,
    ) -> Option<&crate::changes::ProjectSourceScope> {
        self.tabs.get(key)?.project_source.as_ref()
    }

    pub(in crate::app) fn shell_generation(&self) -> u64 {
        self.shell_generation
    }

    pub(in crate::app) fn shell_tabs(&self) -> Vec<ShellTabFact> {
        self.tabs
            .iter()
            .filter(|(_, tab)| tab.role == TabRole::Shell)
            .map(|(key, tab)| ShellTabFact {
                project_source: tab.project_source.clone(),
                key: key.clone(),
                tab_id: tab.tab_id.clone(),
                created_at: tab.created_at.clone(),
                screen: tab.screen.clone(),
            })
            .collect()
    }

    #[cfg(test)]
    pub(in crate::app) fn waiting_screen_keys(&self) -> Vec<TabKey> {
        self.waiting_screens.keys().cloned().collect()
    }

    pub(in crate::app) fn terminal_cleanup_candidates(&self) -> Vec<TerminalCleanupCandidate> {
        self.tabs
            .iter()
            .map(|(key, tab)| TerminalCleanupCandidate::Tab {
                key: key.clone(),
                role: tab.role.clone(),
                session: Arc::clone(&tab.session),
                instance: tab.session_instance.clone(),
            })
            .chain(self.waiting_screens.iter().map(|(key, screen)| {
                TerminalCleanupCandidate::WaitingScreen {
                    key: key.clone(),
                    screen: screen.clone(),
                }
            }))
            .collect()
    }

    pub(in crate::app) fn cleanup_candidate_is_current(
        &self,
        candidate: &TerminalCleanupCandidate,
    ) -> bool {
        match candidate {
            TerminalCleanupCandidate::Tab {
                key,
                role,
                session,
                instance,
            } => self.tabs.get(key).is_some_and(|tab| {
                tab.role == *role
                    && Arc::ptr_eq(&tab.session, session)
                    && tab.session_instance == *instance
            }),
            TerminalCleanupCandidate::WaitingScreen { key, screen } => self
                .waiting_screens
                .get(key)
                .is_some_and(|current| current.same_screen(screen)),
        }
    }

    /// Session detach needs every live and waiting screen, but no map identity.
    pub(in crate::app) fn screen_handles(&self) -> Vec<ScreenHandle> {
        self.tabs
            .values()
            .filter_map(|tab| tab.screen.clone())
            .chain(self.waiting_screens.values().cloned())
            .collect()
    }

    pub(in crate::app) fn attachment(&self, key: &TabKey) -> Result<TabAttachment, String> {
        let tab = self.tabs.get(key).ok_or("unknown term_id")?;
        Ok(TabAttachment {
            facts: TabFacts {
                term_id: tab.wire_id(),
                live: tab.live,
                provider: match tab.role {
                    TabRole::Agent { provider, .. } => Some(provider),
                    TabRole::Shell => None,
                },
            },
            terminal: tab.terminal_handle()?,
        })
    }

    /// The exact entry-or-existing operation used by `agent_attach`. Returning
    /// a clone preserves a concurrent spawn's client-carry behavior after the
    /// app guard is released.
    pub(in crate::app) fn waiting_screen_for_attach(
        &mut self,
        key: TabKey,
        term_id: &str,
        cols: u16,
        rows: u16,
    ) -> ScreenHandle {
        let screen = self
            .waiting_screens
            .entry(key)
            .or_insert_with(|| ScreenHandle::new(term_id, cols, rows))
            .clone();
        self.publish_waiting();
        screen
    }

    /// The published tab index, read by terminal verbs without the app mutex.
    pub(in crate::app) fn tab_index(&self) -> TabIndex {
        self.tabs.index().clone()
    }

    fn publish_waiting(&self) {
        self.tabs.index().publish_waiting(&self.waiting_screens);
    }

    pub(in crate::app) fn first_agent_id_at(&self, root: &Path) -> Option<String> {
        self.tabs
            .keys()
            .find(|key| key.is_agent() && key.root == root)
            .and_then(|key| key.tab_id.strip_prefix("agent:").map(str::to_string))
    }

    /// Input and resize both acquire the terminal capability before consulting
    /// liveness. The adapter performs the potentially blocking operation after
    /// releasing the app guard.
    pub(in crate::app) fn terminal_access(
        &self,
        key: &TabKey,
    ) -> Result<(bool, TerminalHandle), String> {
        let tab = self.tabs.get(key).ok_or("unknown term_id")?;
        let terminal = tab.terminal_handle()?;
        Ok((tab.session_is_live(), terminal))
    }

    pub(in crate::app) fn terminal_screen(&self, key: &TabKey) -> Result<ScreenHandle, String> {
        let tab = self.tabs.get(key).ok_or("unknown term_id")?;
        Ok(tab.terminal_handle()?.screen().clone())
    }

    pub(in crate::app) fn agent_snapshot(&self, key: &TabKey) -> Option<AgentSessionSnapshot> {
        let tab = self.tabs.get(key)?;
        tab.role.agent()?;
        Some(AgentSessionSnapshot {
            key: key.clone(),
            role: tab.role.clone(),
            session: Arc::clone(&tab.session),
            instance: tab.session_instance.clone(),
            live: tab.live,
            end: tab.end.clone(),
        })
    }

    /// EOF retains the registration for the last screen and for the pump's
    /// final self-report. A checkout change can leave several for one agent.
    pub(in crate::app) fn agent_snapshots_for(
        &self,
        agent_id: &str,
    ) -> impl Iterator<Item = AgentSessionSnapshot> + '_ {
        let tab_id = super::agent_tab_id(agent_id);
        self.tabs
            .keys()
            .filter(move |key| key.tab_id == tab_id)
            .filter_map(move |key| self.agent_snapshot(key))
    }

    pub(in crate::app) fn log_if_agent_current(
        &self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        instance: &SessionInstance,
        diagnostic: LifecycleDiagnostic<'_>,
    ) -> bool {
        let Some(tab) = self.tabs.get(key) else {
            return false;
        };
        if !Arc::ptr_eq(&tab.session, session)
            || tab.session_instance.as_ref() != Some(instance)
            || tab.role.agent() != Some((instance.entity_id.as_str(), instance.agent_id.as_str()))
        {
            return false;
        }
        tab.log_lifecycle(diagnostic);
        true
    }

    pub(in crate::app) fn agent_digest_facts(
        &self,
        key: &TabKey,
        include_surfaces: bool,
    ) -> Option<AgentDigestFacts> {
        let tab = self.tabs.get(key)?;
        tab.role.agent()?;
        let (status, turn_open) = tab.session.work_state();
        let live = tab.live && !matches!(status, AgentStatus::Ended { .. });
        let working = live && matches!(status, AgentStatus::Working);
        Some(AgentDigestFacts {
            rejected_model: live.then(|| tab.session.rejected_model()).flatten(),
            compaction: tab.session.compaction_policy().cloned(),
            admitted_between_turn_compaction: tab
                .session
                .admitted_compaction_policy()
                .filter(|policy| {
                    policy.enforcement
                        == crate::harness::compaction::CompactionEnforcement::BetweenTurn
                })
                .cloned(),
            live,
            working,
            turn_open: working && turn_open,
            has_terminal: tab.session.terminal().is_some(),
            can_interrupt: tab.session.can_interrupt(),
            surface_session_generation: tab
                .session_instance
                .as_ref()
                .map(|instance| instance.id.clone()),
            surfaces: capture_agent_surfaces(tab, live, include_surfaces),
        })
    }

    /// Evaluate the current idle closure's tab-local half. Missing-tab and
    /// undelivered-turn handling remain with the application adapter.
    pub(in crate::app) fn idle_observation(
        &self,
        key: &TabKey,
        quiet_threshold: std::time::Duration,
    ) -> Option<IdleObservation> {
        let tab = self.tabs.get(key)?;
        let status = tab.session.status();
        if let AgentStatus::Ended { code } = status {
            if tab.live && tab.session_instance.is_some() && tab.session.may_report_after_exit() {
                return Some(IdleObservation::Active);
            }
            return Some(IdleObservation::Idle {
                exit_code: Some(code.unwrap_or(-1)),
                epitaph: tab
                    .screen
                    .as_ref()
                    .and_then(ScreenHandle::epitaph)
                    .or_else(|| tab.session.epitaph()),
            });
        }
        if matches!(status, AgentStatus::Working) {
            return Some(IdleObservation::Active);
        }
        let heard_from_recently = tab.session.quiet_for() < quiet_threshold;
        let spoken_to_recently = tab
            .last_delivered_at
            .is_some_and(|at| at.elapsed() < quiet_threshold);
        Some(if heard_from_recently || spoken_to_recently {
            IdleObservation::Active
        } else {
            IdleObservation::Idle {
                exit_code: None,
                epitaph: None,
            }
        })
    }

    pub(in crate::app) fn live_agent_snapshots(&self) -> Vec<AgentSessionSnapshot> {
        self.tabs
            .iter()
            .filter(|(_, tab)| tab.live && tab.role.agent().is_some())
            .map(|(key, tab)| AgentSessionSnapshot {
                key: key.clone(),
                role: tab.role.clone(),
                session: Arc::clone(&tab.session),
                instance: tab.session_instance.clone(),
                live: tab.live,
                end: tab.end.clone(),
            })
            .collect()
    }

    pub(in crate::app) fn select_execution(&mut self, key: &TabKey, instance: &SessionInstance) {
        if !self.owns_execution(instance) {
            self.executions.insert(
                instance.agent_id.clone(),
                SelectedExecution {
                    key: key.clone(),
                    instance: instance.clone(),
                    released: false,
                },
            );
        }
    }

    fn active_execution(&self, agent: &str) -> Option<&SelectedExecution> {
        self.executions.get(agent).filter(|entry| !entry.released)
    }

    pub(in crate::app) fn owns_execution(&self, instance: &SessionInstance) -> bool {
        self.active_execution(&instance.agent_id)
            .is_some_and(|entry| &entry.instance == instance)
    }

    pub(in crate::app) fn has_execution(&self, agent: &str) -> bool {
        self.active_execution(agent).is_some()
    }

    /// EOF can release the execution before its status watch delivers Ended.
    /// The most recently selected instance still owns that final observation.
    pub(in crate::app) fn accepts_status_from(
        &self,
        instance: &SessionInstance,
        ended: bool,
    ) -> bool {
        self.executions
            .get(&instance.agent_id)
            .is_some_and(|entry| &entry.instance == instance && (ended || !entry.released))
    }

    pub(in crate::app) fn release_execution(&mut self, instance: &SessionInstance) {
        let Some(entry) = self
            .executions
            .get_mut(&instance.agent_id)
            .filter(|entry| &entry.instance == instance)
        else {
            return;
        };
        if self
            .tabs
            .get(&entry.key)
            .is_some_and(|tab| tab.session_instance.as_ref() == Some(instance))
        {
            entry.released = true;
        } else {
            self.executions.remove(&instance.agent_id);
        }
    }

    fn forget_released_execution(&mut self, tab: &Tab) {
        let Some(instance) = tab.session_instance.as_ref() else {
            return;
        };
        if self
            .executions
            .get(&instance.agent_id)
            .is_some_and(|entry| entry.released && &entry.instance == instance)
        {
            self.executions.remove(&instance.agent_id);
        }
    }

    pub(in crate::app) fn execution_instance(
        &self,
        owner: &str,
        agent: &str,
    ) -> Option<&SessionInstance> {
        let entry = self.active_execution(agent)?;
        (entry.instance.entity_id == owner).then_some(&entry.instance)
    }

    pub(in crate::app) fn live_execution(
        &self,
        owner: &str,
        agent: &str,
    ) -> Option<AgentSessionSnapshot> {
        let entry = self.active_execution(agent)?;
        let instance = &entry.instance;
        self.agent_snapshot(&entry.key).filter(|tab| {
            tab.live && instance.entity_id == owner && tab.instance.as_ref() == Some(instance)
        })
    }

    /// The caller polls this exact session after the send without holding
    /// state. EOF, replacement or a changed binding invalidates that poll.
    pub(in crate::app) fn mark_delivered_if_current(
        &mut self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        instance: &SessionInstance,
        status: AgentStatus,
        at: Instant,
    ) -> bool {
        if !self.owns_execution(instance) {
            return false;
        }
        let Some(mut tab) = self.tabs.get_mut(key) else {
            return false;
        };
        if !tab.live
            || matches!(status, AgentStatus::Ended { .. })
            || !Arc::ptr_eq(&tab.session, session)
            || tab.session_instance.as_ref() != Some(instance)
            || tab.role.agent() != Some((instance.entity_id.as_str(), instance.agent_id.as_str()))
        {
            return false;
        }
        tab.last_delivered_at = Some(at);
        true
    }

    /// Routers have no conversation lineage, so fence their delivery by the
    /// live process and exact router role instead of a session instance.
    pub(in crate::app) fn mark_router_delivered_if_current(
        &mut self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        owner: &str,
        agent_id: &str,
        at: Instant,
    ) -> bool {
        let Some(mut tab) = self.tabs.get_mut(key) else {
            return false;
        };
        if !crate::router::is_router_agent(agent_id)
            || !Arc::ptr_eq(&tab.session, session)
            || tab.session_instance.is_some()
            || tab.role.agent() != Some((owner, agent_id))
        {
            return false;
        }
        tab.last_delivered_at = Some(at);
        true
    }

    pub(in crate::app) fn parent_call_sequence(&self, key: &TabKey, call_id: &str) -> Option<u64> {
        Some(self.tabs.get(key)?.call_sequences.get(call_id)?.sequence)
    }

    pub(in crate::app) fn insert_call_sequence(
        &mut self,
        key: &TabKey,
        call_id: String,
        sequence: u64,
    ) -> bool {
        let Some(mut tab) = self.tabs.get_mut(key) else {
            return false;
        };
        tab.call_sequences.insert(
            call_id,
            MintedCallRow {
                sequence,
                answered: false,
            },
        );
        true
    }

    pub(in crate::app) fn mark_call_answered(
        &mut self,
        key: &TabKey,
        call_id: &str,
    ) -> Option<u64> {
        let mut tab = self.tabs.get_mut(key)?;
        let row = tab.call_sequences.get_mut(call_id)?;
        row.answered = true;
        Some(row.sequence)
    }

    /// Activity EOF's single guarded registry mutation: mark the exact session
    /// dead and drain its open call rows before the adapter records their
    /// answers and lineage in application-owned stores.
    pub(in crate::app) fn end_agent_stream_if_current(
        &mut self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        instance: &SessionInstance,
        reason: SessionEndReason,
    ) -> Option<Vec<u64>> {
        let mut tab = self.tabs.get_mut(key)?;
        if !Arc::ptr_eq(&tab.session, session)
            || tab.session_instance.as_ref() != Some(instance)
            || tab.role.agent() != Some((instance.entity_id.as_str(), instance.agent_id.as_str()))
        {
            return None;
        }
        tab.end.record(reason);
        tab.live = false;
        let mut unanswered: Vec<u64> = std::mem::take(&mut tab.call_sequences)
            .into_values()
            .filter(|row| !row.answered)
            .map(|row| row.sequence)
            .collect();
        unanswered.sort_unstable();
        self.secret_authority.revoke(&instance.agent_id);
        Some(unanswered)
    }

    pub(in crate::app) fn shell_pump_matches(
        &self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
    ) -> bool {
        self.tabs
            .get(key)
            .is_some_and(|tab| Arc::ptr_eq(&tab.session, session))
    }

    pub(in crate::app) fn agent_pump_matches(
        &self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        instance: &SessionInstance,
    ) -> bool {
        self.tabs.get(key).is_some_and(|tab| {
            Arc::ptr_eq(&tab.session, session)
                && tab.session_instance.as_ref() == Some(instance)
                && tab.role.agent()
                    == Some((instance.entity_id.as_str(), instance.agent_id.as_str()))
        })
    }

    pub(in crate::app) fn mark_agent_ended_if_current(
        &mut self,
        key: &TabKey,
        session: &Arc<dyn AgentSession>,
        instance: &SessionInstance,
        reason: SessionEndReason,
        diagnostic: LifecycleDiagnostic<'_>,
    ) -> bool {
        let Some(mut tab) = self.tabs.get_mut(key) else {
            return false;
        };
        if !Arc::ptr_eq(&tab.session, session)
            || tab.session_instance.as_ref() != Some(instance)
            || tab.role.agent() != Some((instance.entity_id.as_str(), instance.agent_id.as_str()))
        {
            return false;
        }
        tab.log_lifecycle(diagnostic);
        tab.end.record(reason);
        tab.live = false;
        self.secret_authority.revoke(&instance.agent_id);
        true
    }

    /// Publication step 2. It runs under the same app acquisition as all other
    /// publication steps; fitting the returned terminal runs after release.
    pub(in crate::app) fn inherit_waiting_clients(
        &mut self,
        key: &TabKey,
        tab: &Tab,
        fallback_key: &TabKey,
        no_terminal_reason: &str,
    ) -> Option<TerminalHandle> {
        let first_agent_at_root = !self
            .tabs
            .keys()
            .any(|other| other.is_agent() && other.root == key.root);
        let waiting = self.waiting_screens.remove(key).or_else(|| {
            first_agent_at_root
                .then(|| self.waiting_screens.remove(fallback_key))
                .flatten()
        });
        self.publish_waiting();
        let waiting = waiting?;
        match tab.terminal_handle() {
            Ok(terminal) => terminal
                .screen()
                .carry_clients_from(&waiting)
                .then_some(terminal),
            Err(_) => {
                waiting.close(no_terminal_reason);
                None
            }
        }
    }

    /// Publication step 3. Existing insertion is intentionally infallible.
    pub(in crate::app) fn insert_opened(&mut self, key: TabKey, tab: Tab, project: Option<String>) {
        if let Some((_, agent)) = tab.role.agent() {
            self.forget_retired_agent(agent);
        }
        self.insert_tab(key.clone(), tab);
        if let Some(project) = project {
            self.tab_projects.insert(key, project);
        }
    }

    /// Publication step 7, after the app adapter records lineage.
    pub(in crate::app) fn set_instance_and_take_pumps(
        &mut self,
        key: &TabKey,
        instance: Option<SessionInstance>,
        output: SessionOutput,
    ) -> TabPumps {
        if let Some(instance) = instance.as_ref() {
            self.select_execution(key, instance);
        }
        let mut tab = self
            .tabs
            .get_mut(key)
            .expect("the published tab remains present during one app acquisition");
        tab.session_instance = instance;
        drop(tab);
        let tab = &self.tabs[key];
        self.pumps_of(tab, output)
    }

    pub(in crate::app) fn retain_screen_for_replacement(
        &mut self,
        key: &TabKey,
        diagnostic: LifecycleDiagnostic<'_>,
    ) -> Option<RetainedTab> {
        let (tab, project) = self.remove_tab(key)?;
        tab.log_lifecycle(diagnostic);
        let retirement = self.begin_retirement(&tab, project);
        Some(RetainedTab {
            retirement,
            screen: tab.screen,
        })
    }

    /// Log and remove one tab at the same per-tab boundary as the source.
    pub(in crate::app) fn retire_tab(
        &mut self,
        key: &TabKey,
        reason: &str,
        diagnostic: LifecycleDiagnostic<'_>,
    ) -> Option<RetiredAgent> {
        let (tab, project) = self.remove_tab(key)?;
        tab.log_lifecycle(diagnostic);
        let retirement = self.begin_retirement(&tab, project);
        let wire_id = tab.wire_id();
        if let Some(screen) = &tab.screen {
            screen.close(reason);
        }
        Some(RetiredAgent {
            wire_id,
            instance: tab.session_instance,
            retirement,
        })
    }

    /// Called only after the adapter has recorded every killed tab instance and
    /// then performed the source's delayed waiting-key discovery.
    pub(in crate::app) fn remove_waiting_screen(
        &mut self,
        key: &TabKey,
        reason: &str,
    ) -> Option<String> {
        let screen = self.waiting_screens.remove(key)?;
        self.publish_waiting();
        screen.close(reason);
        Some(key.tab_id.clone())
    }

    #[cfg(test)]
    pub(in crate::app) fn test_insert_tab(&mut self, key: TabKey, tab: Tab) -> Option<Tab> {
        if let Some(instance) = tab.session_instance.as_ref().filter(|_| tab.live) {
            self.select_execution(&key, instance);
        }
        self.insert_tab(key, tab)
    }

    #[cfg(test)]
    pub(in crate::app) fn test_tab(&self, key: &TabKey) -> Option<&Tab> {
        self.tabs.get(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn test_tab_mut(&mut self, key: &TabKey) -> Option<TabMut<'_>> {
        self.tabs.get_mut(key)
    }

    #[cfg(test)]
    pub(in crate::app) fn test_remove_tab(&mut self, key: &TabKey) -> Option<Tab> {
        self.remove_tab(key).map(|(tab, _)| tab)
    }

    #[cfg(test)]
    pub(in crate::app) fn test_retirements(&self) -> Vec<Retirement> {
        self.retiring
            .iter()
            .map(|entry| entry.receipt.clone())
            .collect()
    }

    #[cfg(test)]
    pub(in crate::app) fn test_tabs(&self) -> impl Iterator<Item = (&TabKey, &Tab)> {
        self.tabs.iter()
    }

    #[cfg(test)]
    pub(in crate::app) fn test_token(&self, agent_id: &str) -> Option<&str> {
        self.mcp_tokens.get(agent_id).map(String::as_str)
    }

    #[cfg(test)]
    pub(in crate::app) fn test_tokens(&self) -> impl Iterator<Item = (&str, &str)> {
        self.mcp_tokens
            .iter()
            .map(|(agent, token)| (agent.as_str(), token.as_str()))
    }

    #[cfg(test)]
    pub(in crate::app) fn test_install_token(
        &mut self,
        agent_id: String,
        token: String,
        issuer: super::McpIssuer,
    ) {
        self.install_mcp_token(agent_id, token, issuer);
    }

    #[cfg(test)]
    pub(in crate::app) fn test_waiting_screens(&self) -> impl Iterator<Item = &ScreenHandle> {
        self.waiting_screens.values()
    }

    #[cfg(test)]
    pub(in crate::app) fn test_remember_waiting_screen(
        &mut self,
        key: TabKey,
        screen: ScreenHandle,
    ) {
        self.waiting_screens.insert(key, screen);
        self.publish_waiting();
    }

    #[cfg(test)]
    pub(in crate::app) fn test_counts(&self) -> SessionRegistryCounts {
        SessionRegistryCounts {
            tabs: self.tabs.len(),
            claims: self.spawns.agents().count() + self.spawns.shells().count(),
            waiting_screens: self.waiting_screens.len(),
            tokens: self.mcp_tokens.len(),
        }
    }
}

#[cfg(test)]
pub(in crate::app) struct SessionRegistryCounts {
    pub tabs: usize,
    pub claims: usize,
    pub waiting_screens: usize,
    pub tokens: usize,
}
