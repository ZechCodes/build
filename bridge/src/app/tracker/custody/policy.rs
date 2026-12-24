use crate::app::tracker::StoredAnswer;
use crate::app::AppState;
use crate::store::task_custody::{CustodyFacts, CustodyReceipt, CustodyTask};
use crate::templates::{
    MESSAGE_CUSTODY_IDLE, MESSAGE_CUSTODY_NO_AGENT, MESSAGE_CUSTODY_PARKED,
    MESSAGE_CUSTODY_TO_MERGE, MESSAGE_CUSTODY_UNAVAILABLE,
};
use crate::tracker::Assignee;
use serde_json::json;

const MINUTE: i64 = 60_000;
const QUIET_MS: i64 = 5 * MINUTE;

pub(super) enum Reason {
    ToMerge,
    NoAgent,
    Unavailable,
    Idle,
    Parked,
}

impl Reason {
    /// The idle variants also use this value in existing persisted episode keys.
    pub(super) fn description(&self) -> &'static str {
        match self {
            Self::ToMerge => "approved, yours to merge",
            Self::NoAgent => "no agent assigned",
            Self::Unavailable => "assigned agent unavailable",
            Self::Idle => "assigned agent idle",
            Self::Parked => "a prerequisite nobody holds",
        }
    }

    pub(super) fn headline_template(&self) -> &'static str {
        match self {
            Self::ToMerge => MESSAGE_CUSTODY_TO_MERGE,
            Self::NoAgent => MESSAGE_CUSTODY_NO_AGENT,
            Self::Unavailable => MESSAGE_CUSTODY_UNAVAILABLE,
            Self::Idle => MESSAGE_CUSTODY_IDLE,
            Self::Parked => MESSAGE_CUSTODY_PARKED,
        }
    }
}

pub(super) struct Watch<'a> {
    pub work: &'a CustodyTask,
    pub merge: bool,
    pub since: i64,
    pub assignee: String,
    pub reason: Reason,
    /// For requested changes, the review author is the agent the policy observed.
    pub review_author: bool,
    pub action: &'static str,
    /// The named assignee's latest comment on the work: why it stopped.
    /// Read only once a notice is due.
    pub note: Option<String>,
    /// The agent whose comment becomes `note`.
    holder: Option<String>,
    episode: String,
}

impl Watch<'_> {
    pub(super) fn activity_agent<'a>(&'a self, facts: &'a CustodyFacts) -> Option<&'a str> {
        if !matches!(self.reason, Reason::Idle) {
            return None;
        }
        if self.review_author {
            facts.task.review.as_ref()?.author.as_deref()
        } else {
            self.holder.as_deref()
        }
    }

    pub(super) fn addressed_to(mut self, agent: &str) -> Self {
        self.episode = json!([self.episode, agent]).to_string();
        self
    }

    /// Quotes the holder's latest comment, read once the notice is due.
    pub(super) fn quote_holder(mut self, store: &crate::store::Store) -> Result<Self, String> {
        if let Some(agent) = self.holder.as_deref() {
            self.note = store.custody_holder_note(&self.work.id, agent).stored()?;
        }
        Ok(self)
    }

    pub(super) fn next_receipt(
        &self,
        last: Option<&CustodyReceipt>,
        now: i64,
    ) -> Option<CustodyReceipt> {
        let count = match last.filter(|last| last.episode == self.episode) {
            None => 1,
            Some(last) => {
                let delay = match last.count {
                    1 => 15 * MINUTE,
                    2 => 30 * MINUTE,
                    _ => 60 * MINUTE,
                };
                if now.saturating_sub(last.sent_ms) < delay {
                    return None;
                }
                last.count.saturating_add(1).min(3)
            }
        };
        Some(CustodyReceipt {
            episode: self.episode.clone(),
            sent_ms: now,
            count,
        })
    }
}

impl AppState {
    pub(super) fn custody_watch<'a>(
        &self,
        project: &str,
        facts: &'a CustodyFacts,
        now: i64,
    ) -> Option<Watch<'a>> {
        let task = &facts.task;
        if user_held(task) {
            return None;
        }
        if matches!(task.status.as_str(), "backlog" | "ready") {
            return parked_prerequisite_watch(task);
        }
        if !matches!(task.status.as_str(), "in_progress" | "in_review") {
            return None;
        }
        // Still since before custody notices arrived (#476). A review speaks
        // for its work task too, so picking up either one counts.
        if !task.touched && !facts.parent.as_ref().is_some_and(|work| work.touched) {
            return None;
        }
        if let Some(review) = &task.review {
            match review.status.as_str() {
                "approved" => return self.merge_watch(project, facts),
                "open" | "changes_requested" => {}
                _ => return None,
            }
        }
        self.idle_watch(project, facts, now)
    }

    fn merge_watch<'a>(&self, project: &str, facts: &'a CustodyFacts) -> Option<Watch<'a>> {
        let task = &facts.task;
        let work = facts.parent.as_ref().unwrap_or(task);
        let review = task.review.as_ref()?;
        let snapshot = review.snapshot.as_deref()?;
        if review.merging || user_held(work) || matches!(work.status.as_str(), "done" | "closed") {
            return None;
        }
        Some(Watch {
            work,
            merge: true,
            since: review.approved_ms.unwrap_or(task.entered_ms),
            assignee: self
                .custody_assignee(project, work)
                .map_or_else(|| "unassigned".into(), |id| format!("@agent:{id}")),
            reason: Reason::ToMerge,
            review_author: false,
            action: "Check the current review and move the merge forward.",
            note: None,
            holder: None,
            episode: json!([
                "merge",
                snapshot,
                review.approval_id,
                task.transition,
                task.assignment_generation,
                work.id,
                work.transition,
                work.assignment_generation
            ])
            .to_string(),
        })
    }

    fn idle_watch<'a>(
        &self,
        project: &str,
        facts: &'a CustodyFacts,
        now: i64,
    ) -> Option<Watch<'a>> {
        let task = &facts.task;
        if matches!(
            task.assignment_state.as_deref(),
            Some("queued" | "provisioning")
        ) {
            return None;
        }
        let requested = task
            .review
            .as_ref()
            .filter(|review| review.status == "changes_requested");
        // The review owns the changes-requested reminder. The work task
        // supplies its current custodian and stays quiet while the PR is active.
        let work = requested.and(facts.parent.as_ref()).unwrap_or(task);
        if user_held(work) || matches!(work.status.as_str(), "done" | "closed") {
            return None;
        }
        let assignee = self.custody_assignee(project, work);
        let review_author = requested.and_then(|review| review.author.as_deref());
        let holder = review_author.or(assignee.as_deref());
        let (since, reason) = self.custody_idle_since(project, task, holder, now)?;
        let episode_reason = reason.description();
        Some(Watch {
            work,
            merge: false,
            since,
            reason,
            review_author: review_author.is_some(),
            action: ARRANGE,
            note: None,
            holder: assignee.clone(),
            assignee: assignee.map_or_else(|| "unassigned".into(), |id| format!("@agent:{id}")),
            episode: json!([
                task.status,
                task.transition,
                task.assignment_generation,
                task.assignee,
                task.review
                    .as_ref()
                    .and_then(|review| review.snapshot.as_deref()),
                work.id,
                work.transition,
                work.assignment_generation,
                episode_reason
            ])
            .to_string(),
        })
    }

    fn custody_idle_since(
        &self,
        project: &str,
        task: &CustodyTask,
        id: Option<&str>,
        now: i64,
    ) -> Option<(i64, Reason)> {
        let Some(agent) = id else {
            return Some((task.entered_ms, Reason::NoAgent));
        };
        if task.waiting_on_review {
            return None;
        }
        let Ok(owner) = self.live_task_delivery_agent(project, agent) else {
            return Some((task.entered_ms, Reason::Unavailable));
        };
        if task.blocked || task.pending_ask || task.required_children {
            return None;
        }
        let evidence = self.custody_agent_activity(&owner, agent)?;
        if evidence.active {
            return None;
        }
        let since = task
            .activity_ms
            .max(task.entered_ms)
            .max(evidence.last_activity_ms.unwrap_or_default());
        (now.saturating_sub(since) >= QUIET_MS).then_some((since, Reason::Idle))
    }

    fn custody_assignee(&self, project: &str, task: &CustodyTask) -> Option<String> {
        match task.assignee.as_ref()? {
            Assignee::Agent { agent_id } => Some(agent_id.clone()),
            Assignee::ProjectAgent => self.custody_pin(project).map(|(_, agent)| agent),
            Assignee::User => None,
        }
    }

    fn custody_pin(&self, project: &str) -> Option<(String, String)> {
        let owner = self.project_snapshot_conversation_run(project)?;
        let agent = self.project_pin(&owner)?.to_owned();
        let live_owner = self.live_task_delivery_agent(project, &agent).ok()?;
        (live_owner == owner).then_some((owner, agent))
    }

    pub(super) fn custody_recipient(
        &mut self,
        project: &str,
        work: &CustodyTask,
        merge: bool,
    ) -> Result<Option<(String, String)>, String> {
        if let Some(target) = self.existing_custody_recipient(project, work, merge) {
            return Ok(Some(target));
        }
        self.project_ensure_conversation(&json!({"project_id":project}))?;
        Ok(self.existing_custody_recipient(project, work, merge))
    }

    pub(super) fn existing_custody_recipient(
        &self,
        project: &str,
        work: &CustodyTask,
        merge: bool,
    ) -> Option<(String, String)> {
        work.assignment_agent
            .as_deref()
            .and_then(|agent| self.custody_route(project, agent, merge))
            .or_else(|| {
                work.filing_agent
                    .as_deref()
                    .and_then(|agent| self.custody_route(project, agent, false))
            })
            .or_else(|| self.custody_pin(project))
    }

    fn custody_route(
        &self,
        project: &str,
        agent: &str,
        workspace_allowed: bool,
    ) -> Option<(String, String)> {
        let owner = self.live_task_delivery_agent(project, agent).ok()?;
        (workspace_allowed || self.is_project_snapshot_conversation_owner(&owner))
            .then(|| (owner, agent.into()))
    }
}

const ARRANGE: &str = "Check the task and arrange its next step.";

/// A prerequisite outside the active columns that held work waits on, with
/// nobody assigned or being assigned: the waiting task recorded its blocker,
/// and only a project agent can move it (#1571).
fn parked_prerequisite_watch(task: &CustodyTask) -> Option<Watch<'_>> {
    let handed = matches!(
        task.assignment_state.as_deref(),
        Some("queued" | "provisioning")
    );
    if task.assignee.is_some() || task.pending_held || handed {
        return None;
    }
    // Waiters joining or leaving do not change the episode. A sweep that
    // finds no qualifying wait ends it (`end_parked_custody`), so the next
    // wait gets its own first notice rather than the old backoff.
    task.held_wait.as_ref()?;
    Some(Watch {
        work: task,
        merge: false,
        since: task.entered_ms,
        assignee: "unassigned".into(),
        reason: Reason::Parked,
        review_author: false,
        action: "Assign it, or remove the wait if the downstream work no longer needs it.",
        episode: json!([
            "parked",
            task.status,
            task.transition,
            task.assignment_generation
        ])
        .to_string(),
        note: None,
        holder: None,
    })
}

fn user_held(task: &CustodyTask) -> bool {
    task.assignee == Some(Assignee::User) || task.target_user
}
