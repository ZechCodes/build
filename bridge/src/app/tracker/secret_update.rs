//! Task-body receipts for device-user replacement and agent append.
use super::secret_receipts::{task_secret_store_error, task_secret_store_message};
use super::{read, views, AppState, TaskWrite};
use crate::api::ApiError;
use crate::app::DeferredWork;
use crate::app::VerbReply;
use crate::execution::CallContext;
use crate::store::secrets::{validate_body_ref_ids, BodySecretChanges};
use crate::store::task_secret_receipts::{ObservedTaskActivity, TaskSecretMutation};
use crate::store::{ReadTransaction, StoreError, TaskSecretMethod, TaskSecretRequest};
use crate::tracker::Actor;
use serde_json::{json, Value};

impl AppState {
    pub(super) fn attach_task_secrets_as_agent(
        &mut self,
        request: &TaskSecretRequest,
    ) -> Result<Value, String> {
        let result = self
            .tracker_store()?
            .append_task_body_secrets(request)
            .map_err(task_secret_store_message)?;
        let accepted = match result {
            TaskSecretMutation::Applied {
                observed: (publication, attached),
                acceptance,
            } => {
                let project = request.project_id();
                self.note_observed_tasks_changed(project, &publication);
                self.publish_task_secret_claims(project, attached);
                acceptance.expect("fresh append receipt")
            }
            TaskSecretMutation::Replayed(acceptance) => acceptance,
        };
        Ok(json!({
            "task_id": accepted.task_id,
            "task_number": accepted.task_number,
            "secrets": accepted.secrets,
        }))
    }

    pub(crate) fn tasks_update_with_secrets(
        &mut self,
        context: Option<&CallContext>,
        params: Value,
        now: &str,
    ) -> Result<VerbReply, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let request =
            self.prepare_task_secret_write(caller, TaskSecretMethod::Update, params.clone())?;
        let task_id = params["task_id"].as_str().expect("validated task id");
        let expected = body_edit_refs(&params)?;
        let store = self.tracker_store().map_err(ApiError::classify)?.clone();
        let mut write = None;
        let mut changes = None;
        let result = store
            .save_review_task_activity_with_receipt(
                Some(&request),
                |snapshot| {
                    let prepared = self.prepare_secret_update(snapshot, task_id, &params, now)?;
                    let activity = ObservedTaskActivity {
                        coordinator: None,
                        task: std::borrow::Cow::Owned(prepared.task.clone()),
                        comments: Vec::new().into(),
                        events: prepared.events.clone().into(),
                        actor: &Actor::User,
                        expected_review_version: None,
                        now,
                    };
                    write = Some(prepared);
                    Ok(activity)
                },
                |tx, task, _| {
                    let BodySecretChanges {
                        descriptors,
                        attached,
                        retired,
                    } = request.replace_body_secrets(tx, task, &expected)?;
                    changes = Some((attached, retired));
                    Ok(descriptors)
                },
            )
            .map_err(task_secret_store_error)?;
        let project = request.project_id();
        match result {
            TaskSecretMutation::Applied {
                observed: (observation, additional),
                acceptance,
            } => {
                let mut reply = self.finish_task_write(
                    project,
                    write.expect("fresh task write"),
                    observation,
                    additional,
                );
                reply["task"]["secrets"] = json!(acceptance.expect("fresh receipt").secrets);
                let (attached, retired) = changes.expect("fresh attachment changes");
                for item in attached.iter().chain(&retired) {
                    self.changes.note_task_secret_change(
                        project,
                        &item.record.context.id,
                        item.record.revision,
                    );
                }
                if retired.is_empty() {
                    return Ok(reply.into());
                }
                let service = self
                    .secret_service
                    .clone()
                    .expect("authenticated device vault");
                let work = DeferredWork::External(Box::new(move || {
                    service.delete_retired_task_blobs(&retired);
                    Ok(reply)
                }));
                Ok(VerbReply::deferred(work))
            }
            TaskSecretMutation::Replayed(_) => {
                let mut reader = store
                    .task_secret_reader()
                    .map_err(task_secret_store_error)?;
                reader
                    .read(|snapshot| Self::replay_secret_update(snapshot, &request))
                    .map_err(task_secret_store_error)?
                    .map(VerbReply::from)
                    .map_err(task_secret_store_error)
            }
        }
    }

    fn prepare_secret_update(
        &self,
        snapshot: &ReadTransaction<'_>,
        task_id: &str,
        params: &Value,
        now: &str,
    ) -> Result<TaskWrite, StoreError> {
        let task = snapshot
            .load_tracker_task_bounded(task_id)?
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let mut write = Self::prepare_task_update(task, params, now, |id| {
            snapshot
                .load_tracker_task(id)
                .map_err(task_secret_store_message)
        })
        .map_err(StoreError::TaskEditRejected)?;
        let mut timeline = snapshot.load_tracker_timeline(task_id)?;
        Self::prepare_task_activity(&mut write, &mut timeline, now);
        self.capture_task_identities_in(snapshot, &mut write.task, &timeline);
        Ok(write)
    }

    fn replay_secret_update(
        snapshot: &ReadTransaction<'_>,
        request: &TaskSecretRequest,
    ) -> Result<Value, StoreError> {
        let acceptance = snapshot
            .replay_task_secret_write(request)?
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let task = snapshot
            .load_tracker_task_bounded(&acceptance.task_id)?
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let mut row = views::task_json(request.project_id(), &task);
        read::extend_assignment(snapshot, &task.id, &mut row)
            .map_err(|_| StoreError::TaskSecretUnavailable)?;
        row["secrets"] = json!(acceptance.secrets);
        Ok(json!({ "task": row }))
    }
}

fn body_edit_refs(params: &Value) -> Result<Vec<String>, ApiError> {
    let invalid = || ApiError::invalid_params("secret_invalid");
    if !params["body"].is_string() || !params["expected_body_hash"].is_string() {
        return Err(invalid());
    }
    let expected = serde_json::from_value::<Vec<String>>(params["expected_secret_ids"].clone())
        .map_err(|_| invalid())?;
    validate_body_ref_ids(&expected).map_err(task_secret_store_error)?;
    Ok(expected)
}
