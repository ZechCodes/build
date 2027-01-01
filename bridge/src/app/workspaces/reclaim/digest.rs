//! The daily idle-workspace digest (#958).
//!
//! Each project agent hears about its quiet workspaces once a day: one
//! digest listing every workspace at or past the idle threshold, the ones it
//! heard about on earlier days included. A workspace going quiet sends
//! nothing by itself, and a day with nothing quiet sends nothing at all. The
//! digest goes out at the first sweep at or after the scan time, so a bridge
//! that was down then sends it at its first sweep after starting. The day
//! each project was sent is kept in the store, so a restart never sends it
//! twice.

use super::automatic::{AutomaticOutcome, AutomaticOutcomes};
use super::{
    link_workspace_tasks, notice, subject_from_workspace, tasks_of, Quiet, ReportedSuspension,
};
use crate::agent_message::MessageKind;
use crate::app::AppState;
use crate::reclaim::{LifecycleRecord, ReclaimPolicy};
use crate::tracker::TaskEventKind;
use jiff::civil::Date;
use serde_json::json;
use std::collections::BTreeMap;

/// A project still owed today's digest, with the quiet workspaces it lists.
pub(super) type OwedDigest = (String, Vec<Quiet>);

impl AppState {
    /// Send today's digest to every project that has not had it, once the
    /// scan time has come. A project with nothing quiet has had it. A digest
    /// that failed to land is tried again next sweep. True when one landed.
    pub(super) fn send_idle_digests(
        &mut self,
        now_ms: i64,
        policy: &ReclaimPolicy,
        outcomes: &AutomaticOutcomes,
    ) -> bool {
        let Some((day, owed)) = self.owed_idle_digests(now_ms, policy, outcomes) else {
            return false;
        };
        let mut landed = false;
        for (project_id, workspaces) in owed {
            let sent = !workspaces.is_empty()
                && self.send_idle_digest(&project_id, &workspaces, now_ms, policy, (day, outcomes));
            if workspaces.is_empty() || sent {
                self.idle_digest_sent.insert(project_id, day.to_string());
            }
            landed |= sent;
        }
        let projects = &self.projects;
        self.idle_digest_sent
            .retain(|project_id, _| projects.iter().any(|project| &project.id == project_id));
        self.persist_idle_digests_sent();
        landed
    }

    /// The day due, and each project still owed its digest with the quiet
    /// workspaces it would list. None before the scan time, or when every
    /// project has had the day.
    pub(super) fn owed_idle_digests(
        &self,
        now_ms: i64,
        policy: &ReclaimPolicy,
        outcomes: &AutomaticOutcomes,
    ) -> Option<(Date, Vec<OwedDigest>)> {
        let day = policy.digest.due_day(now_ms)?;
        let owed: Vec<String> = self
            .projects
            .iter()
            .filter(|project| project.archived_at.is_none())
            .map(|project| project.id.clone())
            .filter(|project_id| {
                self.idle_digest_sent
                    .get(project_id)
                    .is_none_or(|sent| owed_after(sent, day))
            })
            .collect();
        if owed.is_empty() {
            return None;
        }
        let mut quiet = self.quiet_workspaces_by_project(day, now_ms, policy, outcomes);
        let owed = owed
            .into_iter()
            .map(|project_id| {
                let workspaces = quiet.remove(&project_id).unwrap_or_default();
                (project_id, workspaces)
            })
            .collect();
        Some((day, owed))
    }

    /// Every quiet workspace the service measures, by project, as its last
    /// verdict stands.
    fn quiet_workspaces_by_project(
        &self,
        day: Date,
        now_ms: i64,
        policy: &ReclaimPolicy,
        outcomes: &AutomaticOutcomes,
    ) -> BTreeMap<String, Vec<Quiet>> {
        let workspaces: Vec<_> = self
            .measured_workspaces(None)
            .filter(|workspace| self.refuse_archived_project(&workspace.project_id).is_ok())
            .filter_map(|workspace| {
                let last = self.idle_digest_sent.get(&workspace.project_id);
                if let Some(reported) = automatic_report(workspace, day, last.map(String::as_str)) {
                    return Some((workspace, LifecycleRecord::default(), Some(reported)));
                }
                let last_quiet = match outcomes.get(&workspace.id) {
                    Some(AutomaticOutcome::Active) => return None,
                    Some(AutomaticOutcome::Failed { last_quiet, .. }) => {
                        if workspace.suspension.is_none()
                            && self
                                .conversation_activity_of(workspace)
                                .is_some_and(|activity| {
                                    now_ms.saturating_sub(activity) < policy.idle_after_ms()
                                })
                        {
                            return None;
                        }
                        Some(last_quiet.as_ref())
                    }
                    None if workspace.suspension.is_some() => return None,
                    None => None,
                };
                // A size walk can repopulate the lifecycle cache after
                // rollback without measuring whether the workspace is quiet.
                let record = self
                    .workspace_lifecycle
                    .get(&workspace.id)
                    .filter(|record| record.idle)
                    .or(last_quiet)?;
                Some((workspace, record.clone(), None))
            })
            .collect();
        if workspaces.is_empty() {
            return BTreeMap::new();
        }
        let ids: Vec<_> = workspaces
            .iter()
            .map(|(workspace, _, _)| workspace.id.as_str())
            .collect();
        let linked = self.store.as_ref().map_or_else(
            || Ok(Default::default()),
            |store| {
                link_workspace_tasks(self.projects.iter().map(|project| {
                    store
                        .workspace_digest_tasks(&project.project_key, &ids)
                        .map_err(|error| format!("read the tasks of {}: {error}", project.id))
                }))
            },
        );
        let mut quiet: BTreeMap<String, Vec<Quiet>> = BTreeMap::new();
        for (workspace, record, suspended) in workspaces {
            quiet
                .entry(workspace.project_id.clone())
                .or_default()
                .push(Quiet {
                    // The digest formats the last verdict. It does not
                    // need a fresh eligibility check or storage boundary.
                    subject: subject_from_workspace(
                        workspace,
                        tasks_of(&linked, &workspace.id),
                        Vec::new(),
                        None,
                        None,
                        None,
                    ),
                    first: !record.listed_since_quiet(),
                    record,
                    suspended,
                    opted_out: workspace.auto_suspend_disabled(),
                });
        }
        quiet
    }

    /// One digest for the project agent naming every quiet workspace in its
    /// project. Only a digest that landed counts as sent.
    fn send_idle_digest(
        &mut self,
        project_id: &str,
        workspaces: &[Quiet],
        now_ms: i64,
        policy: &ReclaimPolicy,
        (day, outcomes): (Date, &AutomaticOutcomes),
    ) -> bool {
        let body = notice::digest_with_outcomes(workspaces, policy, outcomes);
        if let Err(error) = self.tell_project_agent(project_id, body, day) {
            eprintln!(
                "workspace reclaim: tell project {project_id} about quiet workspaces: {error}"
            );
            return false;
        }
        // A workspace is recorded on its tasks the first time a digest
        // that lists it lands, not every day after.
        let events: Vec<_> = workspaces
            .iter()
            .filter(|quiet| quiet.first)
            .flat_map(|quiet| {
                Self::workspace_task_events(
                    &quiet.subject,
                    TaskEventKind::WorkspaceIdle,
                    &quiet.record,
                    policy,
                )
            })
            .collect();
        self.note_workspace_events(&events);
        for quiet in workspaces {
            let id = &quiet.subject.workspace_id;
            if let Some(record) = self.workspace_lifecycle.get_mut(id) {
                record.noticed_at_ms = Some(now_ms);
            } else if quiet.suspended.is_none()
                && matches!(outcomes.get(id), Some(AutomaticOutcome::Failed { .. }))
                && self
                    .workspaces
                    .get(id)
                    .is_some_and(|workspace| workspace.suspension.is_none())
            {
                // Keep quiet-period notice history without reviving a stale
                // checkout measurement after a rollback.
                self.workspace_lifecycle.insert(
                    id.clone(),
                    LifecycleRecord {
                        noticed_at_ms: Some(now_ms),
                        ..LifecycleRecord::default()
                    },
                );
            }
        }
        true
    }

    fn tell_project_agent(
        &mut self,
        project_id: &str,
        body: String,
        day: Date,
    ) -> Result<(), String> {
        let (entity_id, agent_id) = self.digest_recipient(project_id)?;
        let addressed = self.current_service_agent(&entity_id, &agent_id)?;
        let address = self.resolve_conversation_address(&entity_id, Some(&agent_id))?;
        self.guard_conversation_reservation(&address)?;
        let owner = address.conversation_entity_id;
        let mut run = self.take_run(&owner)?;
        let write = run
            .agents
            .resolve_mut(Some(&address.conversation_id))
            .map(|agent| {
                agent
                    .thread
                    .post_user_from_build(body, crate::store::now_rfc3339());
                agent
                    .thread
                    .wake_for_last_message(crate::thread::NoticeWake::settled(&agent_id));
            });
        if let Err(error) = write {
            self.finish_run_mutation(owner, run)?;
            return Err(error);
        }
        let mut days = self.idle_digest_sent.clone();
        days.insert(project_id.to_owned(), day.to_string());
        self.finish_idle_workspace_digest(owner, run, &days)?;
        self.enqueue_build_notice(addressed, notice::PHASE, Some(MessageKind::IdleWorkspaces));
        Ok(())
    }

    /// The project agent a digest goes to. Under exclusive Device it is made
    /// or bound when it has to be. A section scoped to the project agent it
    /// planned for posts only to that one: anything else waits a sweep.
    fn digest_recipient(&mut self, project_id: &str) -> Result<(String, String), String> {
        if !super::scopes::holds_device() {
            return self
                .ready_project_agent(project_id)
                .ok_or_else(|| "the project agent changed during the digest".to_string());
        }
        let conversation =
            self.project_ensure_conversation(&json!({ "project_id": project_id }))?;
        let entity_id = conversation["run_id"]
            .as_str()
            .ok_or("the project conversation has no owner")?
            .to_string();
        let agent_id = self.ensure_primary_agent(&entity_id)?;
        Ok((entity_id, agent_id))
    }

    pub(in crate::app) fn restore_idle_digests_sent(&mut self) -> Result<(), String> {
        if let Some(store) = self.store.as_ref() {
            self.idle_digest_sent = store
                .load_idle_digests_sent()
                .map_err(|error| format!("idle digest restore: {error}"))?;
        }
        Ok(())
    }

    fn persist_idle_digests_sent(&self) {
        if let Some(store) = self.store.as_ref() {
            if let Err(error) = store.save_idle_digests_sent(&self.idle_digest_sent) {
                eprintln!("workspace reclaim: persist idle digest days: {error}");
            }
        }
    }
}

fn automatic_report(
    workspace: &crate::workspace::Workspace,
    day: Date,
    last: Option<&str>,
) -> Option<ReportedSuspension> {
    let (day_text, space, since_resumed) = match &workspace.suspension {
        Some(suspension)
            if suspension.wire_status() == "suspended" && suspension.automatic_day.is_some() =>
        {
            (
                suspension.automatic_day.as_deref()?,
                suspension.space,
                false,
            )
        }
        _ => {
            let report = workspace
                .quiet_state
                .as_ref()?
                .last_automatic_suspension
                .as_ref()?;
            (
                report.day.as_str(),
                report.space,
                workspace.suspension.is_none(),
            )
        }
    };
    let suspended_on = day_text.parse::<Date>().ok()?;
    (suspended_on <= day && last.is_none_or(|sent| owed_after(sent, suspended_on))).then_some(
        ReportedSuspension {
            space,
            since_resumed,
        },
    )
}

/// Whether a project whose digest last went out for `sent` is owed `day`'s.
/// A day already had is not owed again, nor one a zone ahead has had. A day
/// more than two days ahead was written by a clock that was wrong, and is
/// forgotten, so correcting the clock does not silence the digest until the
/// date catches up.
fn owed_after(sent: &str, day: Date) -> bool {
    sent.parse::<Date>()
        .ok()
        .and_then(|sent| day.until(sent).ok())
        .is_none_or(|ahead| !(0..=2).contains(&ahead.get_days()))
}
