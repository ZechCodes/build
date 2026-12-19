//! What an agent still holds when it says it is done (spec: Tasks → The
//! Complete reminder).
//!
//! An agent reports Complete and walks away from three open tasks assigned to
//! it. Nobody is told, the tasks sit in In progress forever, and whoever
//! assigned them finds out by going to look. So on Complete — and only on
//! Complete — Build says what is still open.
//!
//! Not on Blocked and not on Waiting. Both of those are the agent saying it
//! cannot finish, which is already an answer about the work; adding a list of
//! what it has not finished would be telling it what it just told us.
//!
//! It does not start a turn of its own (#67). The agent has just ended one, and
//! every turn re-reads its whole context; the list waits on the thread and
//! rides the agent's next delivery, whatever wakes it.
//!
//! Said once per set, not once per Complete. The reminder used to be a TURN
//! of its own, so an agent that answered it reported Complete again — which
//! was another reminder, which was another answer. That loop ran five times on
//! #27 in three minutes before the agent worked out what was happening and
//! stopped replying. So the same list is not sent twice: a Complete holding
//! what the agent was last told about says nothing, and a set that has changed
//! is news again.
//!
//! The way out is to finish them, say something on them, or hand them back,
//! and all three are one tool call.

use super::{waiting_on::holder_has_actionable_work, StoredAnswer};
use crate::app::{AppState, PendingAgentTurn, TurnText};
use crate::store::{ReadTransaction, TaskFilter};
use crate::tracker::{Task, TaskState, STILL_TO_FINISH};

#[cfg(test)]
thread_local! {
    static AFTER_REMINDER_TASK_LIST: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

impl AppState {
    #[cfg(test)]
    pub(in crate::app) fn after_reminder_task_list_for_test(
        run: impl FnOnce() + 'static,
    ) -> impl Drop {
        struct Probe;
        impl Drop for Probe {
            fn drop(&mut self) {
                AFTER_REMINDER_TASK_LIST.with_borrow_mut(|callback| *callback = None);
            }
        }

        AFTER_REMINDER_TASK_LIST.with_borrow_mut(|callback| *callback = Some(Box::new(run)));
        Probe
    }

    /// An agent reported Complete: tell it what it still holds.
    ///
    /// Quiet about its own failure, for the reason every other automatic
    /// write here is: the report is the agent's and the turn is over, and a
    /// conversation that could not be written must not turn a finished piece
    /// of work into a failed one.
    pub(in crate::app) fn remind_of_open_tasks(&mut self, entity_id: &str, agent_id: &str) {
        self.assert_task_agent_scope(agent_id);
        let held = self.open_tasks_held_by(entity_id, agent_id);
        if held.is_empty() {
            // Nothing held is also nothing to remember: an agent that finishes
            // everything and is later handed one more should hear about it.
            self.reminded_holdings.remove(agent_id);
            return;
        }
        let holding: Vec<String> = held.iter().map(|task| task.id.clone()).collect();
        if self.reminded_holdings.get(agent_id) == Some(&holding) {
            return;
        }
        self.reminded_holdings.insert(agent_id.to_string(), holding);
        if let Err(why) = self.deliver_reminder(entity_id, agent_id, &held) {
            eprintln!("remind {agent_id} of its open tasks: {why}");
        }
    }

    /// The tasks assigned to this agent that are still ITS to finish.
    ///
    /// [`STILL_TO_FINISH`] is the test rather than "open and not closed": a
    /// task in In review has been handed on — the agent said so by reporting
    /// Complete — and one parked in Done is finished with whether or not
    /// anybody closed it. Naming either would make the reminder noise, and a
    /// reminder that is noise is one an agent learns to answer without
    /// reading.
    fn open_tasks_held_by(&self, entity_id: &str, agent_id: &str) -> Vec<Task> {
        let Some(project_id) = self.projects.project_id_of(entity_id) else {
            return Vec::new();
        };
        let Ok(project_path) = self.tracker_project_path(project_id) else {
            return Vec::new();
        };
        let Ok(store) = self.tracker_store() else {
            return Vec::new();
        };
        let read =
            |snapshot: &ReadTransaction<'_>| reminder_holdings(snapshot, &project_path, agent_id);
        let holding = match store.read_pool().try_acquire() {
            Some(mut reader) => reader.read(read).stored().and_then(std::convert::identity),
            // A saturated pool must still serve this one-shot reminder.
            None => store.read_task_projection(read),
        };
        holding.unwrap_or_default()
    }

    fn deliver_reminder(
        &mut self,
        entity_id: &str,
        agent_id: &str,
        held: &[Task],
    ) -> Result<(), String> {
        let addressed = self.current_service_agent(entity_id, agent_id)?;
        let body = reminder_body(held);
        let now = crate::store::now_rfc3339();
        self.edit_agent_conversation(entity_id, agent_id, |thread, _| {
            thread.post_user_from_build(body, &now);
            Ok(serde_json::Value::Null)
        })?;
        self.delivery_queue
            .enqueue_with_next_delivery(PendingAgentTurn {
                operation_id: None,
                root: addressed.root.clone(),
                owner: addressed.entity_id.clone(),
                agent_id: addressed.agent_id.clone(),
                conversation_id: addressed.conversation_id.clone(),
                model_choice: addressed.model_choice.clone(),
                choice_revision: addressed.choice_revision,
                interrupt: false,
                say: Some(TurnText::reading_unread(addressed.model_choice.provider)),
                phase: "task_reminder",
                wants_catch_up: true,
                survives_refusal: false,
            });
        Ok(())
    }
}

fn reminder_holdings(
    snapshot: &ReadTransaction<'_>,
    project: &str,
    agent_id: &str,
) -> Result<Vec<Task>, String> {
    let open = snapshot
        .list_tracker_tasks(
            project,
            TaskFilter {
                state: Some(TaskState::Open),
                status: None,
            },
        )
        .stored()?;
    #[cfg(test)]
    if let Some(run) = AFTER_REMINDER_TASK_LIST.with_borrow_mut(Option::take) {
        run();
    }
    Ok(open
        .into_iter()
        .filter(|task| {
            STILL_TO_FINISH.contains(&task.status.as_str())
                && task
                    .assignee
                    .as_ref()
                    .and_then(crate::tracker::Assignee::agent_id)
                    == Some(agent_id)
                && holder_has_actionable_work(snapshot, task).unwrap_or(false)
        })
        .collect())
}

/// What the reminder says.
///
/// It names every task rather than counting them, because "you still hold 3
/// tasks" makes the agent go and look and the looking is the part Build can
/// do. And it says the three ways out, because an agent told only that
/// something is unfinished will pick one of them at random — most often
/// reporting Complete again.
fn reminder_body(held: &[Task]) -> String {
    use crate::templates::{
        fill, MESSAGE_REMINDER, MESSAGE_REMINDER_HELD_MANY, MESSAGE_REMINDER_HELD_ONE,
        MESSAGE_REMINDER_TASK,
    };
    let listed: Vec<String> = held
        .iter()
        .map(|task| {
            let number = task.number.to_string();
            fill(
                MESSAGE_REMINDER_TASK,
                &[
                    ("number", number.as_str()),
                    ("title", task.title.as_str()),
                    ("column", column_name(&task.status)),
                ],
            )
        })
        .collect();
    let count = held.len().to_string();
    let held_phrase = if held.len() == 1 {
        MESSAGE_REMINDER_HELD_ONE
    } else {
        MESSAGE_REMINDER_HELD_MANY
    };
    let still_held = fill(held_phrase, &[("count", count.as_str())]);
    fill(
        MESSAGE_REMINDER,
        &[
            ("still_held", still_held.as_str()),
            ("tasks", listed.join("\n").as_str()),
        ],
    )
}

fn column_name(slug: &str) -> &str {
    crate::tracker::COLUMNS
        .iter()
        .find(|column| column.id == slug)
        .map(|column| column.name)
        .unwrap_or(slug)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracker::Actor;

    fn task(number: u64, title: &str, status: &str) -> Task {
        let mut task = Task::drafted("/repo", title, Actor::User, "2026-09-20T15:00:00Z");
        task.number = number;
        task.status = status.to_string();
        task
    }

    /// It names every task, with the column each is in, and says the three
    /// ways out.
    #[test]
    fn the_reminder_names_each_task_and_what_to_do_about_it() {
        let body = reminder_body(&[
            task(13, "Task tracking", "in_progress"),
            task(15, "The Complete reminder", "in_review"),
        ]);
        assert!(
            body.contains("2 Build tasks assigned to you are still open"),
            "{body}"
        );
        assert!(body.contains("- #13 Task tracking (In progress)"), "{body}");
        assert!(
            body.contains("- #15 The Complete reminder (In review)"),
            "{body}"
        );
        assert!(body.contains("from Build, not from the user"), "{body}");
        assert!(body.contains("handing back"), "{body}");
    }

    /// One task reads as one task, not "1 tasks".
    #[test]
    fn one_task_reads_as_one() {
        let body = reminder_body(&[task(13, "Task tracking", "in_progress")]);
        assert!(
            body.contains("1 Build task assigned to you is still open"),
            "one reads as one: {body}"
        );
    }

    #[test]
    fn the_reminder_is_said_exactly() {
        let open = "Each one needs finishing, or a comment saying where it got to, or — if you \
                    cannot do it — handing back with a comment saying why, so whoever assigned \
                    it knows. Move a task to In review when it is ready to be looked at, and \
                    close it only when it is done with.";
        assert_eq!(
            reminder_body(&[task(13, "Task tracking", "in_progress")]),
            format!(
                "You reported Complete, but 1 Build task assigned to you is still open. This \
                 message is from Build, not from the user — nobody is waiting on an answer to \
                 it.\n\n- #13 Task tracking (In progress)\n\n{open}"
            )
        );
        assert_eq!(
            reminder_body(&[
                task(13, "Task tracking", "in_progress"),
                task(15, "{count}", "in_review"),
            ]),
            format!(
                "You reported Complete, but 2 Build tasks assigned to you are still open. This \
                 message is from Build, not from the user — nobody is waiting on an answer to \
                 it.\n\n- #13 Task tracking (In progress)\n- #15 {{count}} (In review)\n\n{open}"
            )
        );
    }
}
