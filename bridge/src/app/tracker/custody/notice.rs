use super::policy::Watch;
use crate::agent::AgentRoster;
use crate::agent_message::MessageKind;
use crate::app::locate_conversations;
use crate::app::runtime::agents::endpoints::AddressedAgent;
use crate::app::scopes::{OwnerChain, ScopeKey, ScopeLevel, ScopeSet, ScopeSetBuilder};
use crate::app::transactions::AgentWrite;
use crate::orchestrator::ActiveRun;
use crate::store::task_custody::{CustodyDelivery, CustodyFacts};
use crate::templates::{fill, CUSTODY_MESSAGE_FOOTER, MESSAGE_CUSTODY};
use crate::thread::NoticeWake;
use crate::tracker::COLUMNS;
use std::path::PathBuf;

impl AgentWrite<'_> {
    pub(super) fn deliver_custody(
        &mut self,
        owner: &str,
        agent: &str,
        body: String,
        delivery: &CustodyDelivery<'_>,
    ) -> Result<(), String> {
        self.refuse_run_recovery(owner)?;
        let addressed = self.current_service_agent(owner, agent)?;
        let address = self.resolve_conversation_address(owner, Some(agent))?;
        self.guard_conversation_reservation(&address)?;
        let owner = address.conversation_entity_id;
        let agent = address.conversation_id;
        if self.uses_candidate() {
            let mut roster = self.roster_copy(&owner)?;
            post_custody(&mut roster, &agent, &addressed.agent_id, body)?;
            self.save_custody_roster(&owner, &agent, roster, delivery)?;
        } else {
            let mut run = self.take_run(&owner)?;
            if let Err(error) = post_custody(&mut run.agents, &agent, &addressed.agent_id, body) {
                self.runs.insert(owner, run);
                return Err(error);
            }
            self.finish_task_custody_notice(owner, run, delivery)?;
        }
        self.enqueue_build_notice(addressed, "task_custody", Some(MessageKind::TaskCustody));
        Ok(())
    }
}

pub(super) struct NewOwner {
    run: ActiveRun,
    addressed: AddressedAgent,
}

impl NewOwner {
    pub(super) fn prepare(mut run: ActiveRun, root: PathBuf, body: String) -> Result<Self, String> {
        let pin = run.pinned_agent_id.as_deref().expect("new coordinator");
        locate_conversations(&mut run.agents, &run.worktree.path);
        post_custody(&mut run.agents, pin, pin, body)?;
        let agent = run.agents.by_id(pin).expect("new coordinator");
        let addressed = AddressedAgent {
            entity_id: run.run.id.0.clone(),
            agent_id: agent.id.clone(),
            conversation_id: agent.conversation_id().to_owned(),
            root,
            model_choice: agent.choice.clone(),
            choice_revision: agent.choice_revision,
            has_unread: agent.thread.has_unread(),
        };
        Ok(Self { run, addressed })
    }

    pub(super) fn claims(&self, base: ScopeSetBuilder, project: &str) -> ScopeSet {
        let owner = OwnerChain {
            record: Some(ScopeKey::Run(self.addressed.entity_id.clone())),
            conversation: Some(self.addressed.conversation_id.clone()),
            agent: Some(self.addressed.agent_id.clone()),
            ..OwnerChain::project(project)
        };
        base.exclusive(&owner, ScopeLevel::Record)
            .exclusive(&owner, ScopeLevel::Conversation)
            .exclusive(&owner, ScopeLevel::Agent)
            .build()
    }

    pub(super) fn save_and_wake(
        self,
        app: &mut AgentWrite<'_>,
        project: &str,
        delivery: &CustodyDelivery<'_>,
    ) -> Result<(), String> {
        app.save_new_project_run(project, self.run, &self.addressed.root, Some(delivery))?;
        app.enqueue_build_notice(
            self.addressed,
            "task_custody",
            Some(MessageKind::TaskCustody),
        );
        Ok(())
    }
}

/// Put `body` on `conversation`, to wake `agent`.
fn post_custody(
    roster: &mut AgentRoster,
    conversation: &str,
    agent: &str,
    body: String,
) -> Result<(), String> {
    let thread = &mut roster.resolve_mut(Some(conversation))?.thread;
    thread.post_user_from_build(body, crate::store::now_rfc3339());
    thread.wake_for_last_message(NoticeWake::settled(agent));
    Ok(())
}

pub(super) fn body(facts: &CustodyFacts, watch: &Watch<'_>, now: i64) -> String {
    let task = &facts.task;
    let elapsed = super::super::stall_service::idle_duration(
        now.saturating_sub(watch.since).max(0) as u64 / 1_000,
    );
    let work = if watch.work.id == task.id {
        String::new()
    } else {
        format!("Work task #{} {}. ", watch.work.number, watch.work.title)
    };
    // Without a review author, the assignee in the headline holds the work task.
    let headline_task = if watch.merge || watch.review_author {
        task
    } else {
        watch.work
    };
    let holder = if watch.review_author {
        "Author of review"
    } else {
        "Agent assigned to"
    };
    let headline = fill(
        watch.reason.headline_template(),
        &[
            ("number", &headline_task.number.to_string()),
            ("status", column_name(&headline_task.status)),
            ("holder", holder),
        ],
    );
    fill(
        MESSAGE_CUSTODY,
        &[
            ("headline", &headline),
            ("number", &task.number.to_string()),
            ("title", &task.title),
            ("status", column_name(&task.status)),
            ("work", &work),
            ("assignee", &watch.assignee),
            ("elapsed", &elapsed),
            ("reason", watch.reason.description()),
            ("dependents", &downstream(facts)),
            ("note", &holder_note(watch)),
            ("action", watch.action),
            ("footer", CUSTODY_MESSAGE_FOOTER),
        ],
    )
}

fn column_name(status: &str) -> &str {
    COLUMNS
        .iter()
        .find(|column| column.id == status)
        .map_or(status, |column| column.name)
}

/// Only the named holder's own words: a merge or an unassigned task has no
/// holder whose comment explains it.
fn holder_note(watch: &Watch<'_>) -> String {
    watch.note.as_deref().map_or_else(String::new, |note| {
        format!("Assignee's latest comment on the task: {}\n\n", note.trim())
    })
}

fn downstream(facts: &CustodyFacts) -> String {
    if facts.dependents.is_empty() && !facts.more_dependents {
        return "none".into();
    }
    let mut names = facts
        .dependents
        .iter()
        .map(|(number, title)| format!("#{number} {title}"))
        .collect::<Vec<_>>();
    if facts.more_dependents {
        names.push("see the task for additional dependencies".into());
    }
    names.join(", ")
}
