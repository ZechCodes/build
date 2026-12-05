//! Receipt and tracker activity commit together on the existing FULL writer.
use super::{secrets, ReadConnection, ReadTransaction, Store, StoreError, TrackerTaskPublication};
use crate::execution::CallContext;
use crate::secrets::{TaskStageContext, TaskStageTarget};
use crate::thread::{MessageSecret, MessageSecretScope};
use crate::tracker::{Actor, Task, TaskComment, TaskEvent};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use secrets::{
    task_claim_store_error, TaskSecretClaim, TaskSecretCreator, TaskSecretOwner, TaskSecretRecord,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::collections::HashSet;

const MAX_REFS: usize = secrets::MAX_TASK_SECRET_REFS;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS task_secret_receipts (
    device_id           TEXT NOT NULL,
    creator             TEXT NOT NULL,
    operation_id        TEXT NOT NULL,
    method              TEXT NOT NULL,
    project_id          TEXT NOT NULL,
    draft_id            TEXT NOT NULL,
    destination_task_id TEXT,
    request_digest      BLOB NOT NULL CHECK(length(request_digest)=32),
    task_id             TEXT NOT NULL,
    task_number         INTEGER NOT NULL CHECK(task_number>0),
    comment_id          TEXT,
    descriptors         TEXT CHECK(length(CAST(descriptors AS BLOB))<=8192),
    PRIMARY KEY (device_id,creator,operation_id),
    CHECK((method='tasks.create')=(destination_task_id IS NULL)),
    CHECK((method='tasks.comment')=(comment_id IS NOT NULL)),
    CHECK(destination_task_id IS NULL OR destination_task_id=task_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS task_secret_receipts_by_task ON task_secret_receipts(task_id)
    WHERE descriptors IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_secret_receipts_by_comment ON task_secret_receipts(comment_id)
    WHERE comment_id IS NOT NULL AND descriptors IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_secret_receipts_by_project ON task_secret_receipts(project_id)
    WHERE descriptors IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS task_secret_receipt_deleted_task AFTER DELETE ON tracker_tasks
BEGIN
    UPDATE task_secret_receipts SET descriptors=NULL WHERE task_id=OLD.id AND descriptors IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS task_secret_receipt_deleted_comment AFTER DELETE ON tracker_comments
BEGIN
    UPDATE task_secret_receipts SET descriptors=NULL WHERE comment_id=OLD.id AND descriptors IS NOT NULL;
END;
";

pub(super) fn initialize_schema_28(conn: &mut Connection) -> Result<(), StoreError> {
    let tx = conn.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute("UPDATE meta SET value='28' WHERE key='schema_version'", [])?;
    tx.commit()?;
    Ok(())
}

pub(super) fn retire_project_in(tx: &Transaction<'_>, project_id: &str) -> Result<(), StoreError> {
    tx.execute(
        "UPDATE task_secret_receipts SET descriptors=NULL WHERE project_id=?1 AND descriptors IS NOT NULL",
        [project_id],
    )?;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TaskSecretMethod {
    Create,
    Update,
    Comment,
    Attach,
}

impl TaskSecretMethod {
    fn as_str(self) -> &'static str {
        match self {
            Self::Create => "tasks.create",
            Self::Update => "tasks.update",
            Self::Comment => "tasks.comment",
            Self::Attach => "attach_task_secrets",
        }
    }
}

enum TaskSecretCaller {
    DeviceUser(Box<CallContext>),
    Agent(Box<AgentTaskSecretCaller>),
}

struct AgentTaskSecretCaller {
    principal: crate::secrets::SecretCaller,
    current: Box<dyn Fn() -> bool + Send + Sync>,
}

/// Server-resolved scope and a digest of the complete normalized, reference-only
/// mutation. This handle lives only for the initiating call, including deferral.
pub struct TaskSecretRequest {
    caller: TaskSecretCaller,
    device_id: String,
    creator: TaskSecretCreator,
    project_id: String,
    project_key: String,
    operation_id: String,
    draft_id: String,
    method: TaskSecretMethod,
    task_id: Option<String>,
    digest: [u8; 32],
    secret_ids: Vec<String>,
    expected_secret_ids: Vec<String>,
}

/// The immutable acceptance. Replay needs only row identities and the
/// descriptors frozen by the writer, without retaining task text or a thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSecretAcceptance {
    pub task_id: String,
    pub task_number: u64,
    pub comment_id: Option<String>,
    pub secrets: Vec<MessageSecret>,
}

pub(crate) struct ObservedTaskCreate<'a> {
    pub draft: Task,
    pub events: Cow<'a, [TaskEvent]>,
    pub waiting_on: Cow<'a, [String]>,
}

pub(crate) struct ObservedTaskActivity<'a> {
    pub task: Cow<'a, Task>,
    pub comments: Cow<'a, [TaskComment]>,
    pub events: Cow<'a, [TaskEvent]>,
    pub actor: &'a Actor,
    pub expected_review_version: Option<u64>,
    pub now: &'a str,
}

/// Only Applied carries a publication or permits post-commit effects.
pub(crate) enum TaskSecretMutation<T> {
    Applied {
        observed: T,
        acceptance: Option<TaskSecretAcceptance>,
    },
    Replayed(TaskSecretAcceptance),
}

impl<T> TaskSecretMutation<T> {
    pub(super) fn into_ordinary(self) -> T {
        match self {
            Self::Applied {
                observed,
                acceptance: None,
            } => observed,
            Self::Applied { .. } => unreachable!("ordinary task writes have no receipt"),
            Self::Replayed(acceptance) => {
                unreachable!("ordinary task write replayed task {}", acceptance.task_id)
            }
        }
    }
}

impl TaskSecretRequest {
    pub(crate) fn new(
        caller: CallContext,
        device_id: String,
        creator: TaskSecretCreator,
        project_id: String,
        project_key: String,
        method: TaskSecretMethod,
        normalized_request: Value,
    ) -> Result<Self, StoreError> {
        if method == TaskSecretMethod::Attach {
            return Err(StoreError::TaskSecretUnauthorized);
        }
        Self::for_caller(
            TaskSecretCaller::DeviceUser(Box::new(caller)),
            device_id,
            creator,
            project_id,
            project_key,
            method,
            normalized_request,
        )
    }

    pub(crate) fn new_agent(
        principal: crate::secrets::SecretCaller,
        current: impl Fn() -> bool + Send + Sync + 'static,
        project_key: String,
        method: TaskSecretMethod,
        normalized_request: Value,
    ) -> Result<Self, StoreError> {
        let creator = TaskSecretCreator::from_agent(&principal);
        let (device_id, project_id) = (principal.device_id.clone(), principal.project_id.clone());
        let caller = TaskSecretCaller::Agent(Box::new(AgentTaskSecretCaller {
            principal,
            current: Box::new(current),
        }));
        Self::for_caller(
            caller,
            device_id,
            creator,
            project_id,
            project_key,
            method,
            normalized_request,
        )
    }

    fn for_caller(
        caller: TaskSecretCaller,
        device_id: String,
        creator: TaskSecretCreator,
        project_id: String,
        project_key: String,
        method: TaskSecretMethod,
        mut normalized_request: Value,
    ) -> Result<Self, StoreError> {
        let operation_id = canonical_uuid(&normalized_request, "operation_id")?;
        let draft_id = canonical_uuid(&normalized_request, "draft_id")?;
        let task_id = if method == TaskSecretMethod::Create {
            None
        } else {
            Some(
                normalized_request["task_id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or(StoreError::TaskSecretInvalid)?
                    .to_owned(),
            )
        };
        let secret_ids = reference_ids(&normalized_request, method)?;
        let expected_secret_ids = expected_append_refs(&normalized_request, method)?;
        normalized_request.sort_all_objects();
        let digest = Sha256::digest(normalized_request.to_string()).into();
        if !matches!(
            (&caller, &creator),
            (
                TaskSecretCaller::DeviceUser(_),
                TaskSecretCreator::DeviceUser { .. }
            ) | (TaskSecretCaller::Agent(_), TaskSecretCreator::Agent { .. })
        ) {
            return Err(StoreError::TaskSecretUnauthorized);
        }
        Ok(Self {
            caller,
            device_id,
            creator,
            project_id,
            project_key,
            operation_id,
            draft_id,
            method,
            task_id,
            digest,
            secret_ids,
            expected_secret_ids,
        })
    }

    pub(super) fn require_create(&self) -> Result<(), StoreError> {
        if self.method != TaskSecretMethod::Create {
            return Err(StoreError::TaskSecretInvalid);
        }
        Ok(())
    }

    pub(super) fn activity_comment<'a>(
        &self,
        comments: &'a [TaskComment],
    ) -> Result<Option<&'a TaskComment>, StoreError> {
        match (self.method, comments) {
            (TaskSecretMethod::Update, []) => Ok(None),
            (TaskSecretMethod::Comment, [comment])
                if self.task_id.as_deref() == Some(&comment.task_id) =>
            {
                Ok(Some(comment))
            }
            _ => Err(StoreError::TaskSecretInvalid),
        }
    }

    pub(super) fn check_write_target(&self, task: &Task) -> Result<(), StoreError> {
        if self.project_key != task.project_path
            || self.task_id.as_ref().is_some_and(|id| *id != task.id)
        {
            return Err(StoreError::TaskSecretUnavailable);
        }
        Ok(())
    }

    pub(crate) fn check_caller(&self) -> Result<(), StoreError> {
        let live = match &self.caller {
            TaskSecretCaller::DeviceUser(context) => context.execution_is_live(),
            TaskSecretCaller::Agent(agent) => (agent.current)(),
        };
        if !live {
            return Err(StoreError::TaskSecretUnauthorized);
        }
        Ok(())
    }

    pub(crate) fn device_user_context(&self) -> Option<&CallContext> {
        match &self.caller {
            TaskSecretCaller::DeviceUser(context) => Some(context),
            TaskSecretCaller::Agent(_) => None,
        }
    }

    pub(crate) fn matches_device_user(&self, device_id: &str, creator: &str) -> bool {
        self.device_id == device_id
            && matches!(&self.creator, TaskSecretCreator::DeviceUser { id } if id == creator)
    }

    pub(crate) fn project_id(&self) -> &str {
        &self.project_id
    }

    fn check_scope(&self, connection: &Connection) -> Result<(), StoreError> {
        self.check_caller()?;
        if let TaskSecretCaller::Agent(caller) = &self.caller {
            if !secrets::committed_member(connection, &caller.principal)
                .map_err(task_claim_store_error)?
            {
                return Err(StoreError::TaskSecretUnauthorized);
            }
            secrets::authorize_current_task_project(connection, &self.project_id)
                .map_err(task_claim_store_error)?;
        }
        secrets::authorize_task_destination(
            connection,
            &self.project_id,
            &self.project_key,
            self.task_id.as_deref(),
        )
    }

    fn lookup(&self, connection: &Connection) -> Result<Option<TaskSecretAcceptance>, StoreError> {
        self.check_scope(connection)?;
        let row = connection
            .prepare_cached(
                "SELECT project_id=?4 AND method=?5 AND draft_id=?6 AND destination_task_id IS ?7
                    AND request_digest=?8, task_id, task_number, comment_id, descriptors
             FROM task_secret_receipts WHERE device_id=?1 AND creator=?2 AND operation_id=?3",
            )?
            .query_row(
                params![
                    self.device_id,
                    self.creator.key(),
                    self.operation_id,
                    self.project_id,
                    self.method.as_str(),
                    self.draft_id,
                    self.task_id,
                    self.digest.as_slice()
                ],
                |row| {
                    Ok((
                        row.get::<_, bool>(0)?,
                        row.get(1)?,
                        row.get::<_, i64>(2)?,
                        row.get(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()?;
        let Some((matches, task_id, task_number, comment_id, descriptors)) = row else {
            return Ok(None);
        };
        if !matches {
            return Err(StoreError::OperationConflict {
                operation_id: self.operation_id.clone(),
            });
        }
        let descriptors = descriptors.ok_or(StoreError::TaskSecretUnavailable)?;
        let secrets =
            serde_json::from_str(&descriptors).map_err(|_| StoreError::TaskSecretUnavailable)?;
        let task_number =
            u64::try_from(task_number).map_err(|_| StoreError::TaskSecretUnavailable)?;
        Ok(Some(TaskSecretAcceptance {
            task_id,
            task_number,
            comment_id,
            secrets,
        }))
    }

    /// The receipt has already revalidated this opening and project's
    /// registration on this same writer. Claim the exact new-body stage.
    pub(crate) fn claim_new_body(
        &self,
        tx: &Transaction<'_>,
        task: &Task,
    ) -> Result<Vec<TaskSecretRecord>, StoreError> {
        self.require_create()?;
        self.claim(
            tx,
            task,
            None,
            TaskStageTarget::NewBody {
                project_id: self.project_id.clone(),
                draft_id: self.draft_id.clone(),
            },
        )
    }

    pub(crate) fn claim_comment(
        &self,
        tx: &Transaction<'_>,
        task: &Task,
        comment: &TaskComment,
    ) -> Result<Vec<TaskSecretRecord>, StoreError> {
        self.check_write_target(task)?;
        self.activity_comment(std::slice::from_ref(comment))?
            .ok_or(StoreError::TaskSecretInvalid)?;
        self.claim(
            tx,
            task,
            Some(&comment.id),
            TaskStageTarget::Comment {
                project_id: self.project_id.clone(),
                task_id: task.id.clone(),
                draft_id: self.draft_id.clone(),
            },
        )
    }

    fn claim(
        &self,
        tx: &Transaction<'_>,
        task: &Task,
        comment_id: Option<&str>,
        stage: TaskStageTarget,
    ) -> Result<Vec<TaskSecretRecord>, StoreError> {
        let claim = TaskSecretClaim {
            device_id: &self.device_id,
            creator: &self.creator,
            operation_id: &self.operation_id,
            owner: TaskSecretOwner {
                project_id: &self.project_id,
                task_id: &task.id,
                comment_id,
            },
            stage: TaskStageContext::Task(stage),
            first_ordinal: 0,
        };
        secrets::attach_task_secrets_in(
            tx,
            &self.secret_ids,
            &claim,
            time::OffsetDateTime::now_utc().unix_timestamp(),
        )
        .map_err(task_claim_store_error)
    }

    pub(crate) fn replace_body_secrets(
        &self,
        tx: &Transaction<'_>,
        task: &Task,
        expected: &[String],
    ) -> Result<secrets::BodySecretChanges, StoreError> {
        if self.method != TaskSecretMethod::Update {
            return Err(StoreError::TaskSecretInvalid);
        }
        self.edit_body_secrets(
            tx,
            task,
            expected,
            secrets::BodySecretEdit::Replace(&self.secret_ids),
        )
    }

    fn edit_body_secrets(
        &self,
        tx: &Transaction<'_>,
        task: &Task,
        expected: &[String],
        edit: secrets::BodySecretEdit<'_>,
    ) -> Result<secrets::BodySecretChanges, StoreError> {
        self.check_write_target(task)?;
        let claim = TaskSecretClaim {
            device_id: &self.device_id,
            creator: &self.creator,
            operation_id: &self.operation_id,
            owner: TaskSecretOwner {
                project_id: &self.project_id,
                task_id: &task.id,
                comment_id: None,
            },
            stage: TaskStageContext::Task(TaskStageTarget::Body {
                project_id: self.project_id.clone(),
                draft_id: self.draft_id.clone(),
                task_id: task.id.clone(),
            }),
            first_ordinal: 0,
        };
        secrets::edit_task_body_secrets_in(
            tx,
            expected,
            edit,
            &claim,
            time::OffsetDateTime::now_utc().unix_timestamp(),
        )
    }

    fn insert(
        &self,
        tx: &Transaction<'_>,
        acceptance: &TaskSecretAcceptance,
    ) -> Result<(), StoreError> {
        self.check_caller()?;
        if !acceptance
            .secrets
            .iter()
            .map(|descriptor| (&descriptor.secret_id, descriptor.scope))
            .eq(self
                .expected_secret_ids
                .iter()
                .chain(&self.secret_ids)
                .map(|id| (id, MessageSecretScope::Project)))
        {
            return Err(StoreError::TaskSecretInvalid);
        }
        let descriptors =
            serde_json::to_string(&acceptance.secrets).expect("descriptors serialize");
        let task_number =
            i64::try_from(acceptance.task_number).map_err(|_| StoreError::TaskSecretInvalid)?;
        tx.execute(
            "INSERT INTO task_secret_receipts
             (device_id,creator,operation_id,method,project_id,draft_id,destination_task_id,request_digest,
              task_id,task_number,comment_id,descriptors)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![self.device_id, self.creator.key(), self.operation_id, self.method.as_str(), self.project_id,
                    self.draft_id, self.task_id, self.digest.as_slice(), acceptance.task_id,
                    task_number, acceptance.comment_id, descriptors],
        )?;
        Ok(())
    }
}

fn canonical_uuid(request: &Value, key: &str) -> Result<String, StoreError> {
    let input = request[key].as_str().ok_or(StoreError::TaskSecretInvalid)?;
    let parsed = uuid::Uuid::parse_str(input).map_err(|_| StoreError::TaskSecretInvalid)?;
    if parsed.hyphenated().to_string() != input {
        return Err(StoreError::TaskSecretInvalid);
    }
    Ok(input.to_owned())
}

fn reference_ids(request: &Value, method: TaskSecretMethod) -> Result<Vec<String>, StoreError> {
    let ids = request["secret_ids"]
        .as_array()
        .ok_or(StoreError::TaskSecretInvalid)?;
    if ids.len() > MAX_REFS || (ids.is_empty() && method != TaskSecretMethod::Update) {
        return Err(StoreError::TaskSecretInvalid);
    }
    let mut unique = HashSet::with_capacity(ids.len());
    ids.iter()
        .map(|value| {
            value
                .as_str()
                .filter(|id| !id.is_empty() && id.len() <= 128 && unique.insert(*id))
                .map(str::to_owned)
                .ok_or(StoreError::TaskSecretInvalid)
        })
        .collect()
}

fn expected_append_refs(
    request: &Value,
    method: TaskSecretMethod,
) -> Result<Vec<String>, StoreError> {
    if method != TaskSecretMethod::Attach {
        return Ok(Vec::new());
    }
    let ids = serde_json::from_value::<Vec<String>>(request["expected_secret_ids"].clone())
        .map_err(|_| StoreError::TaskSecretInvalid)?;
    secrets::validate_body_ref_ids(&ids)?;
    Ok(ids)
}

impl ReadTransaction<'_> {
    pub(crate) fn replay_task_secret_write(
        &self,
        request: &TaskSecretRequest,
    ) -> Result<Option<TaskSecretAcceptance>, StoreError> {
        request.lookup(self.connection())
    }
}

impl Store {
    /// Attach to the task as it exists on the writer. The receipt is checked
    /// before the ordered precondition, and the append forces publication
    /// without rewriting the canonical task row.
    pub(crate) fn append_task_body_secrets(
        &self,
        request: &TaskSecretRequest,
    ) -> Result<TaskSecretMutation<(TrackerTaskPublication, Vec<TaskSecretRecord>)>, StoreError>
    {
        if request.method != TaskSecretMethod::Attach {
            return Err(StoreError::TaskSecretInvalid);
        }
        let task_id = request
            .task_id
            .as_deref()
            .ok_or(StoreError::TaskSecretInvalid)?;
        self.observe_task_mutation(Some(request), |tx| {
            let snapshot = ReadTransaction::new(tx);
            let task = snapshot
                .load_tracker_task_bounded(task_id)?
                .ok_or(StoreError::TaskSecretUnavailable)?;
            let changes = request.edit_body_secrets(
                tx,
                &task,
                &request.expected_secret_ids,
                secrets::BodySecretEdit::Append(&request.secret_ids),
            )?;
            let acceptance = TaskSecretAcceptance {
                task_id: task.id.clone(),
                task_number: task.number,
                comment_id: None,
                secrets: changes.descriptors,
            };
            let publication = snapshot.tracker_task_publication(task, &[])?;
            Ok(((publication, changes.attached), Some(acceptance)))
        })
    }

    /// Preflight before preparing a tracker write or starting deferred work.
    /// The writer repeats the lookup because another caller can win meanwhile.
    pub fn replay_task_secret_write(
        &self,
        request: &TaskSecretRequest,
    ) -> Result<Option<TaskSecretAcceptance>, StoreError> {
        self.task_secret_reader()?
            .read(|snapshot| snapshot.replay_task_secret_write(request))?
    }

    pub(crate) fn task_secret_reader(&self) -> Result<ReadConnection, StoreError> {
        self.read_pool()
            .try_acquire()
            .ok_or(StoreError::MutationBusy)
    }

    /// Run the observed write and freeze its acceptance in the same transaction.
    /// The prepare and binding closures run only for a fresh request.
    pub(super) fn observe_task_mutation<T>(
        &self,
        request: Option<&TaskSecretRequest>,
        work: impl FnOnce(&Transaction<'_>) -> Result<(T, Option<TaskSecretAcceptance>), StoreError>,
    ) -> Result<TaskSecretMutation<T>, StoreError> {
        self.in_waiting_on_transaction_with_durability(request.is_some(), |tx| {
            if let Some(request) = request {
                if let Some(acceptance) = request.lookup(tx)? {
                    return Ok(TaskSecretMutation::Replayed(acceptance));
                }
            }
            let (observed, acceptance) = work(tx)?;
            if let Some(request) = request {
                request.insert(
                    tx,
                    acceptance.as_ref().ok_or(StoreError::TaskSecretInvalid)?,
                )?;
            }
            Ok(TaskSecretMutation::Applied {
                observed,
                acceptance,
            })
        })
    }
}
