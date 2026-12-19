use super::policy::Watch;
use crate::agent::AgentRoster;
use crate::agent_message::MessageKind;
use crate::app::transactions::AgentWrite;
use crate::store::task_custody::{CustodyDelivery, CustodyFacts};
use crate::templates::{fill, CUSTODY_MESSAGE_FOOTER, MESSAGE_CUSTODY};
use crate::tracker::COLUMNS;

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
            post_custody(&mut roster, &agent, body)?;
            self.save_custody_roster(&owner, &agent, roster, delivery)?;
        } else {
            let mut run = self.take_run(&owner)?;
            if let Err(error) = post_custody(&mut run.agents, &agent, body) {
                self.runs.insert(owner, run);
                return Err(error);
            }
            self.finish_task_custody_notice(owner, run, delivery)?;
        }
        self.enqueue_build_notice(addressed, "task_custody", Some(MessageKind::TaskCustody));
        Ok(())
    }
}

fn post_custody(roster: &mut AgentRoster, agent: &str, body: String) -> Result<(), String> {
    roster
        .resolve_mut(Some(agent))?
        .thread
        .post_user_from_build(body, crate::store::now_rfc3339());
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
