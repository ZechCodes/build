use super::policy::{assignee_id, Decision};
use crate::agent_message::MessageKind;
use crate::app::runtime::stall_activity::StallAgentActivity;
use crate::app::AppState;
use crate::store::{TaskStallFact, TaskStallReports};
use crate::templates::{fill, MESSAGE_STALLED_TASKS};
use crate::tracker::Assignee;
use jiff::civil::Date;
use serde_json::json;
use std::collections::HashMap;

pub(super) struct Report {
    body: String,
    receipt: TaskStallReports,
}

impl AppState {
    pub(super) fn deliver_stall_report(
        &mut self,
        project_id: &str,
        project_key: &str,
        report: Report,
        at: &str,
    ) -> Result<(), String> {
        let conversation =
            self.project_ensure_conversation(&json!({ "project_id": project_id }))?;
        let owner = conversation["run_id"]
            .as_str()
            .ok_or("the project conversation has no owner")?;
        let agent_id = self.ensure_primary_agent(owner)?;
        let addressed = self.current_service_agent(owner, &agent_id)?;
        let address = self.resolve_conversation_address(owner, Some(&agent_id))?;
        self.guard_conversation_reservation(&address)?;
        let owner = address.conversation_entity_id;
        let mut run = self.take_run(&owner)?;
        let write = run
            .agents
            .resolve_mut(Some(&address.conversation_id))
            .map(|agent| {
                agent.thread.post_user_from_build(report.body, at);
            });
        if let Err(error) = write {
            self.finish_run_mutation(owner, run)?;
            return Err(error);
        }
        self.finish_task_stall_report(owner, run, project_key, &report.receipt)?;

        self.enqueue_build_notice(addressed, "stalled_tasks", Some(MessageKind::StalledTasks));
        Ok(())
    }
}

pub(super) fn prepare_report(
    facts: &[TaskStallFact],
    decision: &Decision<'_>,
    (agents, coordinator): (&HashMap<String, StallAgentActivity>, Option<&str>),
    mut receipt: TaskStallReports,
    at: &str,
    day: Option<Date>,
) -> Option<Report> {
    let daily = day.filter(|day| {
        receipt
            .daily
            .as_deref()
            .and_then(|day| day.parse::<Date>().ok())
            .is_none_or(|sent| sent < *day)
    });
    let mut lines = Vec::new();
    for (fact, idle) in &decision.deepest {
        let generation = fact.stalled.as_deref().unwrap_or(at);
        if daily.is_none()
            && receipt
                .reported
                .get(&fact.id)
                .is_some_and(|last| last == generation)
        {
            continue;
        }
        lines.push(report_line(fact, *idle, agents, coordinator));
        receipt
            .reported
            .insert(fact.id.clone(), generation.to_owned());
    }
    if lines.is_empty() {
        return None;
    }
    // Keep current generations, including marked parents temporarily
    // suppressed from the digest by a stalled child.
    let current: HashMap<_, _> = facts
        .iter()
        .filter_map(|fact| Some((fact.id.as_str(), fact.stalled.as_deref()?)))
        .collect();
    receipt.reported.retain(|id, generation| {
        generation == at || current.get(id.as_str()) == Some(&generation.as_str())
    });
    if let Some(day) = daily {
        receipt.daily = Some(day.to_string());
    }
    let heading = if daily.is_some() {
        "Daily stalled task digest"
    } else {
        "Newly stalled tasks"
    };
    let body = fill(
        MESSAGE_STALLED_TASKS,
        &[("heading", heading), ("tasks", &lines.join("\n"))],
    );
    Some(Report { body, receipt })
}

fn report_line(
    fact: &TaskStallFact,
    idle_secs: u64,
    agents: &HashMap<String, StallAgentActivity>,
    coordinator: Option<&str>,
) -> String {
    let title = fact.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let (assignee, state) = match assignee_id(fact, coordinator) {
        Some(id) => agents.get(id).map_or((id, "unavailable"), |agent| {
            (agent.name.as_deref().unwrap_or(id), agent.state)
        }),
        None if fact.assignee == Some(Assignee::ProjectAgent) => {
            ("project coordinator", "unavailable")
        }
        None => ("unassigned", "no agent"),
    };
    let assignee = assignee.split_whitespace().collect::<Vec<_>>().join(" ");
    let duration = idle_duration(idle_secs);
    format!(
        "- #{} {title:?} · {assignee} · {duration} idle · {state}",
        fact.number
    )
}

pub(in crate::app::tracker) fn idle_duration(seconds: u64) -> String {
    [(3600, "h"), (60, "m"), (1, "s")]
        .into_iter()
        .scan(seconds, |remaining, (unit, suffix)| {
            let count = *remaining / unit;
            *remaining %= unit;
            Some((count, suffix))
        })
        .filter(|(count, _)| *count != 0)
        .map(|(count, suffix)| format!("{count}{suffix}"))
        .reduce(|value, part| format!("{value} {part}"))
        .unwrap_or_else(|| "0s".into())
}
