//! Durable names for agents a task mentions. A Done workspace loses its
//! conversation, so these facts live on the task before that happens.

use super::StoredAnswer;
use crate::app::AppState;
use crate::store::{PersistedPlan, PersistedRun};
use crate::tracker::{Actor, Task, TaskAgentIdentity, TimelineEntry};
use std::cell::OnceCell;
use std::collections::{BTreeSet, HashMap};

/// The store's word on agents no live roster holds, read at most once however
/// many tasks one call resolves identities for.
///
/// Telling who a departed agent was reads every run and every plan, each with
/// its agents' conversation tails. Done again for every agent every task
/// names, that read held the app lock for seconds at a time under
/// `tasks.list` (#128); looking each agent up by restoring every stored
/// roster — each a copy of those tails — held it for another 450 ms on a real
/// store (#131). So the records are read once, without their conversations,
/// into an index of who every stored agent was. Nothing a call does
/// between two tasks changes those records — a backfill writes the task,
/// never a run — so the index stands for the rest of the call. Build one per
/// call, never keep one.
#[derive(Default)]
pub(super) struct StoredRosters {
    known: OnceCell<Option<HashMap<String, TaskAgentIdentity>>>,
}

pub(super) fn mentioned(task: &Task, timeline: &[TimelineEntry]) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    add_actor(&mut ids, &task.created_by);
    collect_written_agent_ids(&task.title, &mut ids);
    collect_written_agent_ids(&task.body, &mut ids);
    if let Some(id) = task
        .assignee
        .as_ref()
        .and_then(|assignee| assignee.agent_id())
    {
        ids.insert(id.to_string());
    }
    ids.extend(task.trackers.iter().cloned());
    for entry in timeline {
        match entry {
            TimelineEntry::Comment(comment) => {
                add_actor(&mut ids, &comment.author);
                collect_written_agent_ids(&comment.body, &mut ids);
            }
            TimelineEntry::Event(event) => {
                add_actor(&mut ids, &event.actor);
                collect_payload_agent_ids(&event.payload, &mut ids);
            }
        }
    }
    ids
}

/// Explicit `@agent:<id>` references in task prose name agents even when
/// they never acted on that task. Agent ids contain letters, digits, `-` and
/// `_`; stopping there also excludes sentence punctuation from the id.
fn collect_written_agent_ids(text: &str, ids: &mut BTreeSet<String>) {
    for part in text.split("@agent:").skip(1) {
        let id: String = part
            .chars()
            .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .collect();
        if id.starts_with("agent-") || id.starts_with("project-") {
            ids.insert(id);
        }
    }
}

/// An explicit address in prose can wake its agent. Code examples and quoted
/// snippets with literal references do not request a wake.
pub(super) fn comment_mentions(body: &str) -> BTreeSet<String> {
    let mut mentioned = BTreeSet::new();
    let mut fence: Option<(u8, usize)> = None;
    let mut inline = None;
    for line in body.lines() {
        if inline.is_none() && advance_comment_fence(line.trim_start(), &mut fence) {
            continue;
        }
        if fence.is_none() {
            collect_comment_line(line, &mut inline, &mut mentioned);
        }
    }
    mentioned
}

fn advance_comment_fence(line: &str, fence: &mut Option<(u8, usize)>) -> bool {
    let Some(delimiter) = line
        .bytes()
        .next()
        .filter(|byte| matches!(byte, b'`' | b'~'))
    else {
        return false;
    };
    let count = line.bytes().take_while(|byte| *byte == delimiter).count();
    if count < 3 {
        return false;
    }
    match *fence {
        None => *fence = Some((delimiter, count)),
        Some((marker, width))
            if marker == delimiter && count >= width && line[count..].trim().is_empty() =>
        {
            *fence = None;
        }
        _ => {}
    }
    true
}

fn collect_comment_line(
    mut line: &str,
    inline: &mut Option<usize>,
    mentioned: &mut BTreeSet<String>,
) {
    while let Some((text, tail)) = line.split_once('`') {
        if inline.is_none() {
            collect_written_agent_ids(text, mentioned);
        }
        let width = 1 + tail.bytes().take_while(|byte| *byte == b'`').count();
        if *inline == Some(width) {
            *inline = None;
        } else if inline.is_none() {
            *inline = Some(width);
        }
        line = &tail[width - 1..];
    }
    if inline.is_none() {
        collect_written_agent_ids(line, mentioned);
    }
}

/// Assignment history uses two payload shapes: `assignee.agent_id` and
/// `dispatched.agent_id`. Walking object keys keeps both, including future
/// event kinds that carry the same explicit agent reference.
fn collect_payload_agent_ids(value: &serde_json::Value, ids: &mut BTreeSet<String>) {
    match value {
        serde_json::Value::Object(fields) => {
            if let Some(id) = fields.get("agent_id").and_then(serde_json::Value::as_str) {
                ids.insert(id.to_string());
            }
            for child in fields.values() {
                collect_payload_agent_ids(child, ids);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                collect_payload_agent_ids(child, ids);
            }
        }
        _ => {}
    }
}

fn add_actor(ids: &mut BTreeSet<String>, actor: &Actor) {
    if let Some(id) = actor.agent_id() {
        ids.insert(id.to_string());
    }
}

pub(super) fn retain_known_fields(
    prior: &TaskAgentIdentity,
    mut current: TaskAgentIdentity,
) -> TaskAgentIdentity {
    current.project_role = current.project_role.or(prior.project_role);
    if !current.available {
        current.name = current.name.or_else(|| prior.name.clone());
        current.ordinal = current.ordinal.or(prior.ordinal);
        current.workspace_id = current.workspace_id.or_else(|| prior.workspace_id.clone());
        current.workspace_name = current
            .workspace_name
            .or_else(|| prior.workspace_name.clone());
        current.provider = current.provider.or_else(|| prior.provider.clone());
    }
    // Older snapshots mistook the project owner's scratch folder for a
    // workspace. Durable project purpose supersedes those legacy fields.
    if current.project_role.is_some() {
        current.workspace_id = None;
        current.workspace_name = None;
    }
    current
}

/// Every agent the stored plans name, as the identity a task shows.
pub(super) fn plan_identities(
    plans: &[PersistedPlan],
) -> impl Iterator<Item = TaskAgentIdentity> + '_ {
    plans.iter().flat_map(|plan| {
        plan.members().into_iter().map(|member| TaskAgentIdentity {
            agent_id: member.id,
            name: member.name,
            project_role: member.project_role,
            ordinal: Some(member.ordinal),
            workspace_id: None,
            workspace_name: None,
            provider: Some(member.provider.wire_id().to_string()),
            available: false,
        })
    })
}

impl AppState {
    /// Startup migration, also run before a roster is removed. Read handlers
    /// retain pure derived fields while an older store still needs this work.
    pub(in crate::app) fn migrate_task_read_fields(&self) -> Result<(), String> {
        for project in self.projects.iter() {
            self.preserve_project_task_identities(&project.id)?;
        }
        Ok(())
    }

    /// Migrate every task before a roster can disappear. An old author's
    /// only reference may be in a closed, unlinked task's timeline; reads
    /// and the workspace's automatic close operation cannot cover that case.
    /// A failed save refuses removal while the source records still exist.
    pub(in crate::app) fn preserve_project_task_identities(
        &self,
        project_id: &str,
    ) -> Result<(), String> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        let project_path = self.tracker_project_path(project_id)?;
        let tasks = store
            .list_tracker_tasks(&project_path, crate::store::TaskFilter::default())
            .stored()?;
        let ids: Vec<String> = tasks.iter().map(|task| task.id.clone()).collect();
        let mut timelines = store.load_tracker_timelines(&ids).stored()?;
        let rosters = StoredRosters::default();
        for task in tasks {
            let timeline = timelines.remove(&task.id).unwrap_or_default();
            let task = self.backfill_task_identities(task, &timeline, &rosters)?;
            self.backfill_done_at(task, &timeline)?;
        }
        Ok(())
    }

    pub(in crate::app) fn preserve_entity_task_identities(
        &self,
        entity_id: &str,
    ) -> Result<(), String> {
        if let Some(project_id) = self.projects.project_id_of(entity_id) {
            self.preserve_project_task_identities(project_id)?;
        }
        Ok(())
    }

    /// Resolve the invalidation before changing the roster: a store failure
    /// must not remove an agent and then leave other clients' task caches
    /// pointing at it. Preservation has already filled historical identities,
    /// including those on closed tasks with no workspace link.
    pub(in crate::app) fn tasks_with_agent_identity(
        &self,
        entity_id: &str,
        agent_id: &str,
    ) -> Result<Option<(String, Vec<String>)>, String> {
        let Some(project_id) = self.projects.project_id_of(entity_id) else {
            return Ok(None);
        };
        let Some(store) = &self.store else {
            return Ok(None);
        };
        let project_path = self.tracker_project_path(project_id)?;
        let task_ids: Vec<_> = store
            .list_tracker_tasks(&project_path, crate::store::TaskFilter::default())
            .stored()?
            .into_iter()
            .filter(|task| task.identities.contains_key(agent_id))
            .map(|task| task.id)
            .collect();
        Ok((!task_ids.is_empty()).then(|| (project_id.to_string(), task_ids)))
    }

    pub(super) fn task_json_with_live_identities(
        &self,
        project_id: &str,
        task: &Task,
    ) -> Result<serde_json::Value, String> {
        let timeline = self
            .tracker_store()?
            .load_tracker_timeline(&task.id)
            .stored()?;
        let task =
            self.task_with_read_identities(task.clone(), &timeline, &StoredRosters::default());
        let open_alerts = self
            .tracker_store()?
            .users_alerts_on_task(&task.id)
            .stored()?;
        let mut answer = super::views::read_task_json(project_id, &task, &timeline, open_alerts);
        if let Some(resolution) = self
            .tracker_store()?
            .task_ask_resolution(&task.id)
            .stored()?
        {
            answer["ask_resolution"] = serde_json::json!(resolution);
        }
        self.extend_task_waiting_summary(&task, &mut answer)?;
        Ok(answer)
    }

    pub(super) fn live_task_identity(&self, agent_id: &str) -> Option<TaskAgentIdentity> {
        let entity_id = self.entity_of_agent(agent_id)?;
        let agent = self.entity_agents(&entity_id).ok()?.by_id(agent_id)?;
        let workspace = if crate::agent::is_project_agent(agent_id) {
            None
        } else {
            let root = self.runs.get(&entity_id)?.worktree.path.clone();
            let project_id = self.projects.project_id_of(&entity_id)?;
            self.workspaces
                .list(Some(project_id))
                .into_iter()
                .find(|workspace| {
                    crate::app::workspaces::same_path(&workspace.root, &root)
                        && self.workspace_conversation_owner(workspace).as_deref()
                            == Some(&entity_id)
                        && self.projects.get(project_id).is_some_and(|project| {
                            !crate::app::workspaces::same_path(&workspace.root, &project.home_path)
                        })
                })
        };
        let available = !self.session_registry.agent_binding_retired(agent_id)
            && (workspace.is_some_and(|workspace| {
                workspace.status == crate::workspace::WorkspaceStatus::Ready
            }) || crate::agent::is_project_agent(agent_id));
        Some(TaskAgentIdentity {
            agent_id: agent_id.to_string(),
            name: agent.name.clone(),
            project_role: agent.project_role,
            ordinal: Some(agent.ordinal),
            workspace_id: workspace.map(|workspace| workspace.id.clone()),
            workspace_name: workspace.map(|workspace| workspace.name.clone()),
            provider: Some(agent.choice.provider.wire_id().to_string()),
            available,
        })
    }

    /// A run can have left the active roster while its agent row still lives
    /// in the store. Read that row before calling an older actor unknown.
    fn stored_task_identity(
        &self,
        agent_id: &str,
        rosters: &StoredRosters,
    ) -> Option<TaskAgentIdentity> {
        rosters
            .known
            .get_or_init(|| self.stored_identities())
            .as_ref()?
            .get(agent_id)
            .cloned()
    }

    /// Who every stored agent was: runs first, then plans, the first record
    /// naming an agent answering for it. A store whose runs cannot be read
    /// knows nobody.
    fn stored_identities(&self) -> Option<HashMap<String, TaskAgentIdentity>> {
        let store = self.tracker_store().ok()?;
        let runs = store.load_all_run_rosters().ok()?;
        let plans = store.load_all_plan_rosters().unwrap_or_default();
        Some(self.index_task_identities(&runs, &plans))
    }

    fn index_task_identities(
        &self,
        runs: &[PersistedRun],
        plans: &[PersistedPlan],
    ) -> HashMap<String, TaskAgentIdentity> {
        let mut known = HashMap::new();
        for identity in self.run_identities(runs).chain(plan_identities(plans)) {
            known.entry(identity.agent_id.clone()).or_insert(identity);
        }
        known
    }

    /// Every agent the stored runs name, with the workspace each run's
    /// checkout still is, if it is one.
    fn run_identities<'a>(
        &'a self,
        runs: &'a [PersistedRun],
    ) -> impl Iterator<Item = TaskAgentIdentity> + 'a {
        runs.iter().flat_map(|run| {
            let workspace = self.workspaces.list(None).into_iter().find(|workspace| {
                crate::app::workspaces::same_path(
                    &workspace.root,
                    std::path::Path::new(&run.worktree_path),
                )
            });
            let workspace_id = workspace.map(|workspace| workspace.id.clone());
            run.members()
                .into_iter()
                .map(move |member| TaskAgentIdentity {
                    agent_id: member.id,
                    name: member.name,
                    project_role: member.project_role,
                    ordinal: Some(member.ordinal),
                    // A project owner's scratch folder is not a workspace.
                    // Persisted purpose distinguishes it from genuine members.
                    workspace_id: workspace_id
                        .clone()
                        .filter(|_| member.project_role.is_none()),
                    workspace_name: member
                        .project_role
                        .is_none()
                        .then(|| run.worktree_name.clone()),
                    provider: Some(member.provider.wire_id().to_string()),
                    available: false,
                })
        })
    }

    fn resolved_task_identity(
        &self,
        agent_id: &str,
        rosters: &StoredRosters,
    ) -> Option<TaskAgentIdentity> {
        self.live_task_identity(agent_id)
            .or_else(|| self.stored_task_identity(agent_id, rosters))
    }

    /// Add the identities this write can still inspect before a workspace is
    /// removed. Existing snapshots stay when an agent is no longer present.
    pub(super) fn capture_task_identities(&self, task: &mut Task, timeline: &[TimelineEntry]) {
        self.capture_identities_with(task, timeline, &StoredRosters::default());
    }

    /// Keep history attribution on the writer's snapshot when preparing a
    /// task inside its transaction. The ordinary store reader takes the writer lock.
    pub(super) fn capture_task_identities_in(
        &self,
        snapshot: &crate::store::ReadTransaction<'_>,
        task: &mut Task,
        timeline: &[TimelineEntry],
    ) {
        let ids = mentioned(task, timeline);
        let known = OnceCell::new();
        Self::capture_identity_ids_with(task, ids, |id| {
            self.live_task_identity(id).or_else(|| {
                known
                    .get_or_init(|| {
                        let runs = snapshot.load_all_run_rosters().ok()?;
                        let plans = snapshot.load_all_plan_rosters().unwrap_or_default();
                        Some(self.index_task_identities(&runs, &plans))
                    })
                    .as_ref()?
                    .get(id)
                    .cloned()
            })
        });
    }

    pub(super) fn capture_task_identities_and_actor(
        &self,
        task: &mut Task,
        timeline: &[TimelineEntry],
        actor: &Actor,
    ) {
        let mut ids = mentioned(task, timeline);
        add_actor(&mut ids, actor);
        self.capture_identity_ids(task, ids, &StoredRosters::default());
    }

    fn capture_identities_with(
        &self,
        task: &mut Task,
        timeline: &[TimelineEntry],
        rosters: &StoredRosters,
    ) {
        let ids = mentioned(task, timeline);
        self.capture_identity_ids(task, ids, rosters);
    }

    fn capture_identity_ids(
        &self,
        task: &mut Task,
        ids: BTreeSet<String>,
        rosters: &StoredRosters,
    ) {
        Self::capture_identity_ids_with(task, ids, |id| self.resolved_task_identity(id, rosters));
    }

    pub(super) fn capture_identity_ids_with(
        task: &mut Task,
        ids: BTreeSet<String>,
        mut resolve: impl FnMut(&str) -> Option<TaskAgentIdentity>,
    ) {
        for id in ids {
            if let Some(identity) = resolve(&id) {
                task.identities
                    .entry(id)
                    .and_modify(|saved| {
                        *saved = retain_known_fields(saved, identity.clone());
                    })
                    .or_insert(identity);
            }
        }
    }

    /// Backfill all historical actors while their records can still be read.
    /// Startup and removal preparation perform this durable migration; reads
    /// derive the same fields without writing their result back.
    pub(super) fn backfill_task_identities(
        &self,
        mut task: Task,
        timeline: &[TimelineEntry],
        rosters: &StoredRosters,
    ) -> Result<Task, String> {
        let before = task.identities.clone();
        self.capture_identities_with(&mut task, timeline, rosters);
        if task.identities != before {
            task = self
                .tracker_store()?
                .backfill_tracker_task(&task)
                .stored()?;
        }
        Ok(task)
    }

    /// Fill old tasks from living agents and mark departed ones unavailable.
    /// Missing agents still get a row, so the client has an honest fallback.
    pub(super) fn task_with_read_identities(
        &self,
        mut task: Task,
        timeline: &[TimelineEntry],
        rosters: &StoredRosters,
    ) -> Task {
        let ids = mentioned(&task, timeline);
        for id in ids {
            if let Some(identity) = self.resolved_task_identity(&id, rosters) {
                task.identities
                    .entry(id)
                    .and_modify(|saved| {
                        *saved = retain_known_fields(saved, identity.clone());
                    })
                    .or_insert(identity);
            } else {
                task.identities
                    .entry(id.clone())
                    .or_insert_with(|| TaskAgentIdentity {
                        agent_id: id,
                        name: None,
                        project_role: None,
                        ordinal: None,
                        workspace_id: None,
                        workspace_name: None,
                        provider: None,
                        available: false,
                    });
            }
        }
        for identity in task.identities.values_mut() {
            if identity.name.is_none() && crate::agent::is_project_agent(&identity.agent_id) {
                identity.name = self
                    .entity_of_agent(&identity.agent_id)
                    .and_then(|owner| self.coordinator_default(&owner, &identity.agent_id));
            }
            identity.available = self
                .live_task_identity(&identity.agent_id)
                .is_some_and(|live| live.available);
        }
        task
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retained_purpose_is_independent_of_name_and_current_availability() {
        let prior = TaskAgentIdentity {
            agent_id: "project-worker".into(),
            name: None,
            project_role: Some(crate::project_roster::ProjectRole::Worker),
            ordinal: Some(2),
            workspace_id: None,
            workspace_name: None,
            provider: Some("codex".into()),
            available: true,
        };
        for available in [true, false] {
            let mut current = prior.clone();
            current.project_role = None;
            current.available = available;
            let retained = retain_known_fields(&prior, current);
            assert_eq!(retained.project_role, prior.project_role);
            assert_eq!(retained.name, None);
            assert_eq!(retained.available, available);
        }
    }

    #[test]
    fn older_identity_records_deserialize_without_inventing_purpose() {
        let old = json!({
            "agent_id": "project-unknown", "name": null, "ordinal": 2,
            "workspace_id": null, "workspace_name": null,
            "provider": "codex", "available": false
        });
        let identity: TaskAgentIdentity = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(identity.project_role, None);
        assert_eq!(json!(identity), old);
    }

    #[test]
    fn assignment_history_keeps_agent_ids_after_reassignment() {
        let mut task = Task::drafted("/repo", "one", Actor::User, "2026-01-01T00:00:00Z");
        task.assignee = Some(crate::tracker::Assignee::User);
        let assigned = crate::tracker::TaskEvent::new(
            &task.id,
            Actor::User,
            crate::tracker::TaskEventKind::Assigned,
            json!({ "assignee": { "kind": "agent", "agent_id": "agent-before" } }),
            "2026-01-01T00:00:00Z",
        );
        let dispatched = crate::tracker::TaskEvent::new(
            &task.id,
            Actor::User,
            crate::tracker::TaskEventKind::Dispatched,
            json!({ "agent_id": "agent-after" }),
            "2026-01-01T00:00:01Z",
        );
        let ids = mentioned(
            &task,
            &[
                TimelineEntry::Event(assigned),
                TimelineEntry::Event(dispatched),
            ],
        );
        assert_eq!(
            ids,
            BTreeSet::from(["agent-before".to_string(), "agent-after".to_string()])
        );
    }

    #[test]
    fn prose_reference_keeps_an_agent_who_never_acted() {
        let mut task = Task::drafted("/repo", "one", Actor::User, "2026-01-01T00:00:00Z");
        task.body = "Ask @agent:agent-4. Then check @agent:project-7".into();
        assert_eq!(
            mentioned(&task, &[]),
            BTreeSet::from(["agent-4".to_string(), "project-7".to_string()])
        );
    }
}
