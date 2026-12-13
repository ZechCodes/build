//! Narrow transport adapters over the durable dependency and delivery services.
use super::{StoredAnswer, TaskWrite};
use crate::app::{require_str, AppState};
use crate::store::WaitingOnEdge;
use crate::tracker::Actor;
use serde_json::{json, Value};

pub(super) fn waiting_edges(params: &Value) -> Result<Vec<WaitingOnEdge>, String> {
    params
        .get("waiting_on")
        .map(crate::store::parse_edges)
        .transpose()
        .map(Option::unwrap_or_default)
}

impl AppState {
    pub(crate) fn proposed_waiting_blocker(
        &self,
        project: &str,
        edge: &WaitingOnEdge,
    ) -> Option<crate::store::DependencyDigest> {
        let key = self.tracker_project_path(project).ok()?;
        self.tracker_store()
            .ok()?
            .proposed_dependency(&key, edge)
            .ok()?
            .filter(|digest| !digest.resolved)
    }

    pub(crate) fn tasks_waiting_on_edit(
        &mut self,
        params: &Value,
        add: bool,
    ) -> Result<Value, String> {
        let task_id = require_str(params, "task_id")?;
        let (project, task) = self.tracker_task(&task_id)?;
        let edges = waiting_edges(params)?;
        if edges.is_empty() {
            return Err("waiting_on needs one to 20 ids".into());
        }
        let ids = edges.iter().map(WaitingOnEdge::task_id).collect::<Vec<_>>();
        self.validate_task_waiting_ids(&task.project_path, ids.iter().copied())?;
        let removed = if add {
            Vec::new()
        } else {
            ids.into_iter().map(str::to_owned).collect()
        };
        self.edit_task_waiting_on(
            &project,
            &task,
            if add { &edges } else { &[] },
            &removed,
            &Actor::User,
        )
    }

    pub(super) fn validate_task_waiting_ids<'a>(
        &mut self,
        path: &str,
        ids: impl IntoIterator<Item = &'a str>,
    ) -> Result<(), String> {
        for id in ids {
            let (_, task) = self.tracker_task(id)?;
            if task.project_path != path {
                return Err(format!("unknown task_id: {id}"));
            }
        }
        Ok(())
    }

    pub(super) fn edit_task_waiting_on(
        &mut self,
        project: &str,
        task: &crate::tracker::Task,
        add: &[WaitingOnEdge],
        remove: &[String],
        actor: &Actor,
    ) -> Result<Value, String> {
        let timeline = self
            .tracker_store()?
            .load_tracker_timeline(&task.id)
            .stored()?;
        let mut prepared = task.clone();
        self.capture_task_identities_and_actor(&mut prepared, &timeline, actor);
        let publication = self
            .tracker_store()?
            .edit_waiting_on_observed(&prepared, add, remove, actor, &crate::store::now_rfc3339())
            .stored()?;
        self.note_observed_tasks_changed(project, &publication);
        Ok(json!({"task":self.observed_task_json(project, &publication.current)}))
    }

    pub(super) fn task_dependency_answer(&mut self, id: &str) -> Result<Value, String> {
        let read = self.tasks_get(&json!({"task_id":id}))?;
        Ok(json!({"task":read["task"]}))
    }

    pub(crate) fn tasks_waiting_on_blocks(&self, params: &Value) -> Result<Value, String> {
        self.task_read_context()
            .tasks_waiting_on_blocks(self.tracker_store()?, params)
    }

    pub(super) fn commit_task_dependency_write(
        &mut self,
        project: &str,
        mut write: TaskWrite,
        ids: &[WaitingOnEdge],
        now: &str,
    ) -> Result<Value, String> {
        write.task.updated_at = now.to_string();
        let mut timeline = self
            .tracker_store()?
            .load_tracker_timeline(&write.task.id)
            .stored()?;
        timeline.extend(
            write
                .events
                .iter()
                .cloned()
                .map(crate::tracker::TimelineEntry::Event),
        );
        self.capture_task_identities_and_actor(&mut write.task, &timeline, &write.actor);
        let (publication, additional) = self
            .tracker_store()?
            .save_tracker_task_waiting_on_observed(
                &write.task,
                &write.comments,
                &write.events,
                ids,
                &[],
                &write.actor,
            )
            .stored()?;
        write.task = publication.current.task.clone();
        write.events.extend(additional);
        self.publish_observed_task_write(project, &write, &publication);
        Ok(json!({"task":self.observed_task_json(project, &publication.current)}))
    }

    pub(super) fn retry_task_delivery_as(
        &mut self,
        task_id: &str,
        id: &str,
    ) -> Result<Value, String> {
        let (project, task) = self.tracker_task(task_id)?;
        let saved = self
            .tracker_store()?
            .load_delivery_intent(id)
            .stored()?
            .ok_or("retry_deferred_id: unknown delivery intent")?;
        if saved.task_id != task.id || saved.project_path != task.project_path {
            return Err("retry_deferred_id does not belong to this task".into());
        }
        let target = super::AssignTarget::parse(Some(&saved.target))?;
        self.validate_task_delivery_target(&project, &target)?;
        let intent = self.tracker_store()?.retry_delivery_intent(id).stored()?;
        self.note_tasks_changed(&project, task_id);
        self.task_delivery_answer(&intent)
    }
}
