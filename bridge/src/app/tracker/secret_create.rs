//! Device-user create admission, receipt preflight and atomic task-stage claim.
use super::{create::PreparedTaskCreate, read, views};
use crate::api::ApiError;
use crate::app::{git::deferred::DeferredGitWork, AppState, DeferredGit, DeferredWork};
use crate::execution::CallContext;
use crate::store::{
    task_secret_receipts::TaskSecretMutation, ReadTransaction, Store, StoreError,
    TaskSecretAcceptance, TaskSecretMethod, TaskSecretRequest,
};
use crate::thread::MessageSecret;
use serde_json::{json, Value};

impl AppState {
    pub(crate) fn defer_task_secret_create(
        &mut self,
        context: Option<&CallContext>,
        params: Value,
    ) -> Result<Value, ApiError> {
        let caller = context.ok_or_else(|| ApiError::unavailable("unauthorized"))?;
        let request =
            self.prepare_task_secret_write(caller, TaskSecretMethod::Create, params.clone())?;
        let store = self.tracker_store().map_err(ApiError::classify)?.clone();
        // The shared carrier guard withholds this path from shipping openings.
        // Run the receipt read off-lock before preparing the filing.
        self.deferred_work = Some(DeferredWork::Git(Box::new(DeferredGit {
            call: Box::new(SecretTaskCreate {
                store,
                request,
                params,
            }),
            params: Value::Null,
            invalidates: false,
            registry_change: false,
            #[cfg(test)]
            gate: None,
        })));
        Ok(Value::Null)
    }
}

struct SecretTaskCreate {
    store: Store,
    request: TaskSecretRequest,
    params: Value,
}

impl SecretTaskCreate {
    fn project(&self) -> &str {
        self.params["project_id"]
            .as_str()
            .expect("validated project")
    }

    fn replay(&self) -> Result<Value, String> {
        self.store
            .task_secret_reader()
            .and_then(|mut reader| {
                reader.read(|snapshot| {
                    let Some(accepted) = snapshot.replay_task_secret_write(&self.request)? else {
                        return Ok(Value::Null);
                    };
                    self.replay_reply(snapshot, accepted)
                })?
            })
            .map_err(task_secret_store_message)
    }

    fn replay_reply(
        &self,
        snapshot: &ReadTransaction<'_>,
        accepted: TaskSecretAcceptance,
    ) -> Result<Value, StoreError> {
        let task = snapshot
            .load_tracker_task_bounded(&accepted.task_id)?
            .ok_or(StoreError::TaskSecretUnavailable)?;
        let mut row = views::task_json(self.project(), &task);
        read::extend_assignment(snapshot, &accepted.task_id, &mut row)
            .map_err(|_| StoreError::TaskSecretUnavailable)?;
        row["secrets"] = json!(accepted.secrets);
        Ok(json!({"task":row, "dispatch":null}))
    }

    fn file(&self, app: &mut AppState) -> Result<Value, String> {
        let project = self.project();
        let PreparedTaskCreate {
            draft,
            target,
            note,
        } = app.prepare_task_create(project, &self.params)?;
        let mut records = Vec::new();
        let result = self
            .store
            .create_tracker_task_waiting_on_with_receipt(
                Some(&self.request),
                |_| Ok(draft),
                |tx, task| {
                    records = self.request.claim_new_body(tx, task)?;
                    records
                        .iter()
                        .map(|record| {
                            MessageSecret::from_record(&record.record)
                                .map_err(|_| StoreError::TaskSecretInvalid)
                        })
                        .collect()
                },
            )
            .map_err(task_secret_store_message)?;
        let TaskSecretMutation::Applied {
            observed,
            acceptance,
        } = result
        else {
            return self.replay();
        };
        let acceptance = acceptance.expect("secret-bearing create has a receipt");
        for attached in records {
            app.changes.note_secret_change(json!({
                "type":crate::changes::SECRETS_CHANGED_EVENT, "scope":"project",
                "project_id":project, "revision":attached.record.revision,
                "secret_ids":[attached.record.context.id],
            }));
        }
        let reply = app.finish_task_create(project, observed, target, note)?;
        Ok(with_create_secrets(app, reply, acceptance.secrets))
    }
}

impl DeferredGitWork for SecretTaskCreate {
    fn blocks_unrelated_filesystem(&self) -> bool {
        false
    }

    fn run(&self, _params: &Value) -> Result<Value, String> {
        self.replay()
    }

    fn invalidate(&self, _app: &mut AppState) {}

    fn settle(&self, app: &mut AppState, result: Value) -> Result<Value, String> {
        self.request
            .check_caller()
            .map_err(task_secret_store_message)?;
        if result.is_null() {
            return self.file(app);
        }
        Ok(result)
    }
}

fn with_create_secrets(app: &mut AppState, mut reply: Value, secrets: Vec<MessageSecret>) -> Value {
    match app.deferred_work.take() {
        Some(DeferredWork::Git(mut git)) => {
            // Preserve the ordinary assignment job and extend only its reply.
            git.call = Box::new(SecretCreateDelivery {
                call: git.call,
                secrets,
            });
            app.deferred_work = Some(DeferredWork::Git(git));
        }
        other => {
            app.deferred_work = other;
            reply["task"]["secrets"] = json!(secrets);
        }
    }
    reply
}

struct SecretCreateDelivery {
    call: Box<dyn DeferredGitWork>,
    secrets: Vec<MessageSecret>,
}

impl DeferredGitWork for SecretCreateDelivery {
    fn blocks_unrelated_filesystem(&self) -> bool {
        self.call.blocks_unrelated_filesystem()
    }

    fn run(&self, params: &Value) -> Result<Value, String> {
        self.call.run(params)
    }

    fn invalidate(&self, app: &mut AppState) {
        self.call.invalidate(app);
    }

    fn settle(&self, app: &mut AppState, result: Value) -> Result<Value, String> {
        let mut reply = self.call.settle(app, result)?;
        reply["task"]["secrets"] = json!(self.secrets);
        Ok(reply)
    }

    fn invalidates_on_error(&self) -> bool {
        self.call.invalidates_on_error()
    }
}

pub(super) fn task_secret_store_error(error: StoreError) -> ApiError {
    ApiError::classify(task_secret_store_message(error))
}

pub(super) fn task_secret_store_message(error: StoreError) -> String {
    match error {
        StoreError::Db(_) => "secret_database".into(),
        StoreError::Io(error) => error.to_string(),
        StoreError::OperationConflict { .. } => "secret_conflict".into(),
        error => error.to_string(),
    }
}
