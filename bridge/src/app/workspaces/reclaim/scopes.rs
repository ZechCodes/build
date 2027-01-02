//! The scopes a service sweep settles under (#131).
//!
//! Capture reads every workspace under shared Device. A prune claims what
//! explicit reclaim's probe claims: every workspace overlapping the pruned
//! one, exclusively. Settling the verdicts shares each measured workspace and
//! takes each task a prune is noted on. The digest takes the project agent's
//! roster and conversation, shares each quiet workspace it lists and takes
//! each task it notes. An unsettled registry, an unresolved owner or a
//! project agent that would have to be made or bound falls back to exclusive
//! Device, where the digest provisions as it always has. So does a section
//! that would reconcile device-wide state: settlement dropping the record of a
//! removed workspace, or a digest forgetting the day of a removed project.

use super::automatic::AutomaticOutcomes;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet, ScopeSetBuilder};
use crate::app::{AppGuard, AppMutex, AppState};
use crate::reclaim::{LifecycleRecord, LinkedTask, ReclaimPolicy, Subject};
use crate::timing::LoggedAppLock;

impl AppState {
    /// A prune section, under the claims an explicit reclaim of the same
    /// workspace would hold.
    pub(super) fn lock_prune<'a>(
        state: &'a AppMutex,
        callsite: &'static str,
        workspace_id: &str,
    ) -> AppGuard<'a> {
        LoggedAppLock::lock_planned(state, callsite, |app| {
            app.current_reclaim_probe_claims(workspace_id)
        })
    }

    pub(super) fn sweep_settlement_claims(
        &self,
        measured: &[(Subject, LifecycleRecord)],
        now_ms: i64,
    ) -> Option<ScopeSet> {
        if self.holds_removed_workspace_records() {
            return None;
        }
        let mut claims = device_read();
        for (subject, record) in measured {
            if self.workspaces.get(&subject.workspace_id).is_none() {
                continue;
            }
            claims = claims.shared(&workspace_owner(subject), ScopeLevel::Workspace);
            if record.pruned_at_ms == Some(now_ms) {
                claims = self.task_claims(claims, &subject.tasks)?;
            }
        }
        Some(claims.build())
    }

    pub(super) fn idle_digest_claims(
        &self,
        now_ms: i64,
        policy: &ReclaimPolicy,
        outcomes: &AutomaticOutcomes,
    ) -> Option<ScopeSet> {
        let mut claims = device_read();
        let Some((_, owed)) = self.owed_idle_digests(now_ms, policy, outcomes) else {
            return Some(claims.build());
        };
        if self.remembers_removed_project_digests() {
            return None;
        }
        for (project_id, quiet) in owed.iter().filter(|(_, quiet)| !quiet.is_empty()) {
            claims = self.project_agent_claims(claims, project_id)?;
            for listed in quiet {
                claims = claims.shared(&workspace_owner(&listed.subject), ScopeLevel::Workspace);
                if listed.first {
                    claims = self.task_claims(claims, &listed.subject.tasks)?;
                }
            }
        }
        Some(claims.build())
    }

    /// Settlement drops these records: a device-wide reconcile, which needs
    /// exclusive Device.
    fn holds_removed_workspace_records(&self) -> bool {
        self.workspace_lifecycle
            .keys()
            .any(|workspace_id| self.workspaces.get(workspace_id).is_none())
    }

    /// A due digest forgets these days: a device-wide reconcile, which needs
    /// exclusive Device.
    fn remembers_removed_project_digests(&self) -> bool {
        self.idle_digest_sent.keys().any(|project_id| {
            !self
                .projects
                .iter()
                .any(|project| &project.id == project_id)
        })
    }

    /// The project agent a digest goes to, when it needs neither making nor
    /// binding: the project's live conversation owner and its pinned
    /// coordinator.
    pub(super) fn ready_project_agent(&self, project_id: &str) -> Option<(String, String)> {
        let owner = self.project_conversation_run(project_id)?;
        if self.projects.project_id_of(&owner) != Some(project_id) {
            return None;
        }
        let agent = self.project_pin(&owner)?.to_owned();
        Some((owner, agent))
    }

    fn project_agent_claims(
        &self,
        mut claims: ScopeSetBuilder,
        project_id: &str,
    ) -> Option<ScopeSetBuilder> {
        let (owner, agent) = self.ready_project_agent(project_id)?;
        for chain in self.task_notice_owners(&owner, &agent)? {
            claims = claims
                .exclusive(&chain, ScopeLevel::Record)
                .exclusive(&chain, ScopeLevel::Conversation)
                .exclusive(&chain, ScopeLevel::Agent);
        }
        Some(claims)
    }

    fn task_claims(
        &self,
        mut claims: ScopeSetBuilder,
        tasks: &[LinkedTask],
    ) -> Option<ScopeSetBuilder> {
        for task in tasks {
            let key = ScopeKey::Task(task.task_id.clone());
            let chain = self.resolve_scope_owner(Some(&key), None).ok()?;
            claims = claims.exclusive(&chain, ScopeLevel::Task);
        }
        Some(claims)
    }
}

/// Whether this section holds the whole device: a legacy caller, or a
/// planned section that fell back.
pub(super) fn holds_device() -> bool {
    crate::app::scopes::entered_set().is_none_or(|set| set.includes(&ScopeSet::legacy_exclusive()))
}

fn device_read() -> ScopeSetBuilder {
    ScopeSet::builder().shared(&OwnerChain::default(), ScopeLevel::Device)
}

fn workspace_owner(subject: &Subject) -> OwnerChain {
    OwnerChain {
        workspaces: vec![subject.workspace_id.clone()],
        ..OwnerChain::project(&subject.project_id)
    }
}
