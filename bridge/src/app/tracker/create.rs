//! Prepare and publish a filing through the same tracker path on both writes.
use super::{edits, handoff::Handoff, waiting_on_api, AssignTarget, StoredAnswer};
use crate::alert::{AttentionLevel, LevelSetBy};
use crate::app::conversations::AttachmentAuthor;
use crate::app::{require_str, AppState, VerbReply};
use crate::store::{task_secret_receipts::ObservedTaskCreate, TrackerTaskPublication};
use crate::tracker::{Actor, Placement, TaskEvent, TaskEventKind};
use serde_json::{json, Value};

pub(super) struct PreparedTaskCreate {
    pub draft: ObservedTaskCreate<'static>,
    pub target: Option<AssignTarget>,
    pub note: Option<String>,
}

impl AppState {
    /// File and publish the task before handing it to the ordinary assignment path.
    pub(crate) fn tasks_create(&mut self, params: &Value) -> Result<VerbReply, String> {
        let project = require_str(params, "project_id")?;
        let PreparedTaskCreate {
            draft,
            target,
            note,
        } = self.prepare_task_create(&project, params)?;
        let publication = self
            .tracker_store()?
            .create_tracker_task_waiting_on_observed(draft.draft, &draft.events, &draft.waiting_on)
            .stored()?;
        self.finish_task_create(&project, publication, target, note)
    }

    pub(super) fn prepare_task_create(
        &mut self,
        project: &str,
        params: &Value,
    ) -> Result<PreparedTaskCreate, String> {
        let project_key = self.tracker_project_path(project)?;
        let now = crate::store::now_rfc3339();
        let mut draft = edits::drafted_task(params, &project_key, Actor::User, &now)?;
        // Validate files and the delivery target before filing any row.
        draft.attachments = self.parse_task_attachments(params, AttachmentAuthor::User)?;
        let level = params
            .get("level")
            .and_then(|level| serde_json::from_value(level.clone()).ok());
        draft.set_level(level.unwrap_or(AttentionLevel::Messages), LevelSetBy::User);
        let target = match params.get("assignee") {
            None | Some(Value::Null) => None,
            Some(assignee) => Some(AssignTarget::parse(Some(assignee))?),
        };
        if let Some(target) = &target {
            self.validate_task_delivery_target(project, target)?;
        }
        let note = crate::app::optional_nonempty_string(params, "note")?.map(str::to_string);
        let waiting_on = waiting_on_api::waiting_edges(params)?;
        self.validate_task_waiting_ids(
            &project_key,
            waiting_on.iter().map(crate::store::WaitingOnEdge::task_id),
        )?;
        let placement = Placement::from_params(params)?;
        let created = TaskEvent::new(
            &draft.id,
            Actor::User,
            TaskEventKind::Created,
            json!({"title": draft.title}),
            &now,
        );
        let (draft, events) = self.placed_draft(draft, created, &placement, &now)?;
        Ok(PreparedTaskCreate {
            draft: ObservedTaskCreate {
                draft,
                events: events.into(),
                waiting_on: waiting_on.into(),
            },
            target,
            note,
        })
    }

    pub(super) fn finish_task_create(
        &mut self,
        project: &str,
        publication: TrackerTaskPublication,
        target: Option<AssignTarget>,
        note: Option<String>,
    ) -> Result<VerbReply, String> {
        self.note_observed_tasks_changed(project, &publication);
        let Some(target) = target else {
            return Ok(json!({
                "task": self.observed_task_json(project, &publication.current),
                "dispatch": Value::Null,
            })
            .into());
        };
        self.assign_task_to(
            project,
            publication.current.task,
            target,
            Handoff::noted(note),
            Actor::User,
            None,
        )
        .map(|accepted| accepted.reply)
    }
}
