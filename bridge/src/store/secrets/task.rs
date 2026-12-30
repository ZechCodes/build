//! Task-stage persistence. Callers own authentication and the enclosing write.
use super::{attach, membership, records, writes};
use crate::secrets::{
    GrantScope, Result, SecretError, SecretRecord, TaskStageContext, TaskStageTarget,
};
use crate::store::{ReadTransaction, StoreError};
use crate::thread::MessageSecret;
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction};
use std::collections::HashSet;

/// Canonical authenticated identity supplied by the task writer.
#[derive(Clone, PartialEq, Eq)]
pub enum TaskSecretCreator {
    DeviceUser {
        id: String,
    },
    Agent {
        id: String,
        generation: String,
        incarnation: String,
    },
}

impl TaskSecretCreator {
    pub(crate) fn from_agent(caller: &crate::secrets::SecretCaller) -> Self {
        Self::Agent {
            id: caller.agent_id.clone(),
            generation: caller.generation.clone(),
            incarnation: caller.session_incarnation.clone(),
        }
    }

    /// This is also the immutable creator field authenticated by the vault.
    /// Incarnation is retained for audit. A fresh session in the same generation
    /// can reconcile using the same creator key.
    pub fn key(&self) -> String {
        match self {
            Self::DeviceUser { id } => id.clone(),
            Self::Agent { id, generation, .. } => format!("agent:v1:{}:{id}{generation}", id.len()),
        }
    }

    fn columns(&self) -> ActorColumns<'_> {
        match self {
            Self::DeviceUser { id } => ActorColumns {
                kind: "device_user",
                id,
                generation: None,
                incarnation: None,
            },
            Self::Agent {
                id,
                generation,
                incarnation,
            } => ActorColumns {
                kind: "agent",
                id,
                generation: Some(generation),
                incarnation: Some(incarnation),
            },
        }
    }

    fn origin(&self) -> &'static str {
        match self {
            Self::DeviceUser { .. } => "browser",
            Self::Agent { .. } => "private",
        }
    }

    fn validate(&self) -> Result<()> {
        let actor = self.columns();
        for text in [Some(actor.id), actor.generation, actor.incarnation]
            .into_iter()
            .flatten()
        {
            crate::secrets::validate_text(text)?;
        }
        Ok(())
    }
}

struct ActorColumns<'a> {
    kind: &'static str,
    id: &'a str,
    generation: Option<&'a str>,
    incarnation: Option<&'a str>,
}

#[derive(Clone)]
pub struct TaskSecretRecord {
    pub record: SecretRecord<TaskStageContext, Option<String>>,
    pub creator: TaskSecretCreator,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct TaskSecretOwner<'a> {
    pub project_id: &'a str,
    pub task_id: &'a str,
    pub comment_id: Option<&'a str>,
}

pub struct TaskSecretClaim<'a> {
    pub device_id: &'a str,
    pub creator: &'a TaskSecretCreator,
    pub operation_id: &'a str,
    pub owner: TaskSecretOwner<'a>,
    pub stage: TaskStageContext,
    pub first_ordinal: usize,
}

impl TaskSecretRecord {
    fn validate_origin(&self) -> Result<()> {
        self.creator.validate()?;
        let matches_origin = match (&self.creator, &self.record.upload_digest) {
            (TaskSecretCreator::DeviceUser { .. }, Some(digest)) => writes::valid_digest(digest),
            (TaskSecretCreator::Agent { .. }, None) => true,
            _ => false,
        };
        if !matches_origin || self.record.context.creator != self.creator.key() {
            return Err(SecretError::Invalid);
        }
        Ok(())
    }
}

pub(super) struct StageColumns<'a> {
    pub(super) target: &'static str,
    pub(super) project: &'a str,
    pub(super) draft: &'a str,
    pub(super) task: Option<&'a str>,
}

impl<'a> From<&'a TaskStageContext> for StageColumns<'a> {
    fn from(stage: &'a TaskStageContext) -> Self {
        let TaskStageContext::Task(target) = stage;
        match target {
            TaskStageTarget::NewBody {
                project_id,
                draft_id,
            } => Self {
                target: "new_body",
                project: project_id,
                draft: draft_id,
                task: None,
            },
            TaskStageTarget::Body {
                project_id,
                draft_id,
                task_id,
            } => Self {
                target: "body",
                project: project_id,
                draft: draft_id,
                task: Some(task_id),
            },
            TaskStageTarget::Comment {
                project_id,
                draft_id,
                task_id,
            } => Self {
                target: "comment",
                project: project_id,
                draft: draft_id,
                task: Some(task_id),
            },
        }
    }
}

/// Check the registered project and task identity against the same connection
/// used by the upload or acceptance writer.
pub(in crate::store) fn authorize_task_destination(
    connection: &Connection,
    project_id: &str,
    project_key: &str,
    task_id: Option<&str>,
) -> std::result::Result<(), StoreError> {
    let registered: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM device_project_ids WHERE path=?1 AND project_id=?2)",
        (project_key, project_id),
        |row| row.get(0),
    )?;
    if !registered || ReadTransaction::new(connection).project_deletion_pending(project_id)? {
        return Err(StoreError::TaskSecretUnavailable);
    }
    super::membership::authorize_active_project(connection, project_id).map_err(
        |error| match error {
            SecretError::ProjectArchived => StoreError::TaskSecretUnavailable,
            error => super::store_error(error),
        },
    )?;
    if let Some(task_id) = task_id {
        let owns_task: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM tracker_tasks WHERE id=?1 AND project_key=?2)",
            (task_id, project_key),
            |row| row.get(0),
        )?;
        if !owns_task {
            return Err(StoreError::TaskSecretUnavailable);
        }
    }
    Ok(())
}

impl crate::store::StoreWriter {
    pub fn task_secret_record(&self, id: &str) -> Result<Option<TaskSecretRecord>> {
        self.with_read(|snapshot| {
            crate::secrets::validate_id(id)?;
            load(snapshot, id)
        })?
    }
}

/// Insert metadata only, after the caller has durably encrypted the value.
pub fn stage_task_secret_in(tx: &Transaction<'_>, task: &TaskSecretRecord) -> Result<()> {
    attach::require_full(tx)?;
    task.validate_origin()?;
    let record = &task.record;
    writes::validate_new_record(record)?;
    let context = &record.context;
    let origin = task.creator.origin();
    writes::check_conflict(tx, context, &record.upload_request_id, origin)?;
    writes::check_quota(tx, context, origin)?;
    let stage = StageColumns::from(&context.stage);
    let actor = task.creator.columns();
    if actor.kind == "agent" {
        super::agent_stage::check_quota(tx, &context.device_id, actor.id, Some(&context.id))?;
    }
    let staged = tx.execute(
        "INSERT INTO secret_records (
            id, device_id, creator, name, ttl_seconds, grant_scope, grant_project_id,
            stage_kind, stage_project_id, stage_target, stage_task_id, stage_draft_id,
            origin, creator_kind, creator_agent_id, creator_generation, creator_incarnation,
            created_at, revision, upload_request_id, upload_digest, blob_present
        ) VALUES (?1,?2,?3,?4,?5,'project',?6,'task',?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,1,?16,?17,1)",
        params![context.id, context.device_id, context.creator, context.name, context.ttl_seconds,
            stage.project, stage.target, stage.task, stage.draft, origin, actor.kind,
            actor.generation.map(|_| actor.id), actor.generation, actor.incarnation,
            record.created_at, record.upload_request_id, record.upload_digest],
    )?;
    if staged != 1 {
        return Err(SecretError::Unavailable);
    }
    append_audit(
        tx,
        task,
        &task.creator,
        "created",
        stage.task,
        None,
        record.created_at,
    )
}

/// Claim only the additions selected by the enclosing tracker transaction.
/// The caller supplies the authenticated principal and expected stage. The
/// writer requires them to match the staged rows and the registered owner.
pub fn attach_task_secrets_in(
    tx: &Transaction<'_>,
    ids: &[String],
    claim: &TaskSecretClaim<'_>,
    now: i64,
) -> Result<Vec<TaskSecretRecord>> {
    let end = claim
        .first_ordinal
        .checked_add(ids.len())
        .filter(|end| *end <= 10)
        .ok_or(SecretError::Invalid)?;
    let ordinals = (claim.first_ordinal..end).collect::<Vec<_>>();
    attach_task_secrets_at_in(tx, ids, claim, &ordinals, now)
}

pub(super) fn attach_task_secrets_at_in(
    tx: &Transaction<'_>,
    ids: &[String],
    claim: &TaskSecretClaim<'_>,
    ordinals: &[usize],
    now: i64,
) -> Result<Vec<TaskSecretRecord>> {
    if ordinals.len() != ids.len() || ordinals.iter().any(|ordinal| *ordinal >= 10) {
        return Err(SecretError::Invalid);
    }
    validate_claim_destination(tx, claim)?;
    let principal = claim.creator.key();
    let key = attach::ClaimKey::task(
        claim.device_id,
        claim.creator.columns().kind,
        &principal,
        claim.operation_id,
    );
    let state = attach::prepare(tx, ids, key, now)?;
    let tasks = ids
        .iter()
        .map(|id| required(tx, id))
        .collect::<Result<Vec<_>>>()?;
    for task in &tasks {
        validate_staged_creator(task, claim)?;
    }
    if state.replay {
        check_replay_owner(tx, &tasks, claim)?;
        return tasks
            .into_iter()
            .map(|mut task| {
                task.record = records::original_acceptance(tx, task.record)?;
                Ok(task)
            })
            .collect();
    }
    validate_distinct_names(tx, &tasks, claim.owner)?;
    attach::save_claim(tx, key, &state.ids_json, now)?;
    for (task, ordinal) in tasks.iter().zip(ordinals.iter().copied()) {
        bind_one(tx, task, claim, ordinal, now)?;
    }
    writes::observe_in(tx, now)?;
    ids.iter().map(|id| required(tx, id)).collect()
}

pub(super) fn validate_claim_destination(
    tx: &Transaction<'_>,
    claim: &TaskSecretClaim<'_>,
) -> Result<()> {
    claim.creator.validate()?;
    crate::secrets::validate_uuid(claim.operation_id)?;
    let owner = claim.owner;
    let stage = StageColumns::from(&claim.stage);
    crate::secrets::validate_uuid(stage.draft)?;
    if stage.project != owner.project_id
        || stage.task.is_some_and(|id| id != owner.task_id)
        || (stage.target == "comment") != owner.comment_id.is_some()
    {
        return Err(SecretError::Unavailable);
    }
    let key: String = tx
        .query_row(
            "SELECT project_key FROM tracker_tasks WHERE id=?1",
            [owner.task_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or(SecretError::Unavailable)?;
    authorize_task_destination(tx, owner.project_id, &key, None).map_err(|error| match error {
        StoreError::Db(error) => SecretError::Database(error),
        _ => SecretError::Unavailable,
    })?;
    authorize_current_task_project(tx, owner.project_id)
}

pub(in crate::store) fn authorize_current_task_project(
    connection: &Connection,
    project_id: &str,
) -> Result<()> {
    if !membership::clean(connection)? || !membership::current_project(connection, project_id)? {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

fn validate_staged_creator(task: &TaskSecretRecord, claim: &TaskSecretClaim<'_>) -> Result<()> {
    let context = &task.record.context;
    if context.device_id != claim.device_id
        || task.creator.origin() != claim.creator.origin()
        || context.creator != claim.creator.key()
        || context.stage != claim.stage
        || !matches!(&context.grant, GrantScope::Project { project_id } if project_id == claim.owner.project_id)
    {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

fn validate_distinct_names(
    tx: &Transaction<'_>,
    tasks: &[TaskSecretRecord],
    owner: TaskSecretOwner<'_>,
) -> Result<()> {
    let mut statement = tx.prepare_cached(
        "SELECT r.name FROM secret_task_bindings b JOIN secret_records r ON r.id=b.secret_id
         WHERE b.task_id=?1 AND b.comment_id IS ?2 LIMIT 11",
    )?;
    let existing = statement.query_map((owner.task_id, owner.comment_id), |row| {
        row.get::<_, String>(0)
    })?;
    let mut names = HashSet::with_capacity(10);
    for name in existing {
        if !names.insert(name?) {
            return Err(SecretError::Invalid);
        }
    }
    for task in tasks {
        if !names.insert(task.record.context.name.clone()) {
            return Err(SecretError::Invalid);
        }
    }
    if names.len() > 10 {
        return Err(SecretError::Invalid);
    }
    Ok(())
}

fn bind_one(
    tx: &Transaction<'_>,
    task: &TaskSecretRecord,
    claim: &TaskSecretClaim<'_>,
    ordinal: usize,
    now: i64,
) -> Result<()> {
    let context = &task.record.context;
    attach::claim_record(tx, &task.record, claim.operation_id, now)?;
    let accepted = required(tx, &context.id)?;
    let descriptor = serde_json::to_string(&MessageSecret::from_record(&accepted.record)?)
        .map_err(|_| SecretError::Invalid)?;
    let owner = claim.owner;
    let ordinal = ordinal as i64;
    let linked = tx.execute(
        "INSERT INTO secret_task_bindings(secret_id,project_id,task_id,comment_id,ordinal,operation_id,descriptor)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![context.id, owner.project_id, owner.task_id, owner.comment_id, ordinal,
            claim.operation_id, descriptor],
    )?;
    if linked != 1 {
        return Err(SecretError::Unavailable);
    }
    append_audit(
        tx,
        task,
        claim.creator,
        "attached",
        Some(owner.task_id),
        owner.comment_id,
        now,
    )
}

fn check_replay_owner(
    tx: &Transaction<'_>,
    tasks: &[TaskSecretRecord],
    claim: &TaskSecretClaim<'_>,
) -> Result<()> {
    for task in tasks {
        let owner = claim.owner;
        let matches: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM secret_task_bindings WHERE secret_id=?1
             AND project_id=?2 AND task_id=?3 AND comment_id IS ?4 AND operation_id=?5)",
            params![
                task.record.context.id,
                owner.project_id,
                owner.task_id,
                owner.comment_id,
                claim.operation_id
            ],
            |row| row.get(0),
        )?;
        if !matches {
            return Err(SecretError::Conflict);
        }
    }
    Ok(())
}

/// Persist a user-authorized revocation. The binding and attacher fact remain
/// for display and audit. The caller owns scope checks and post-commit unlink.
pub fn revoke_task_secret_in(
    tx: &Transaction<'_>,
    id: &str,
    device_user_id: &str,
    now: i64,
) -> Result<TaskSecretRecord> {
    retire_task_secret_in(tx, id, device_user_id, now, "revoked")
}

pub(super) fn retire_task_secret_in(
    tx: &Transaction<'_>,
    id: &str,
    device_user_id: &str,
    now: i64,
    reason: &'static str,
) -> Result<TaskSecretRecord> {
    crate::secrets::validate_text(device_user_id)?;
    let record = required(tx, id)?;
    let revoker = TaskSecretCreator::DeviceUser {
        id: device_user_id.into(),
    };
    retire_with_actor_in(tx, record, revoker.columns(), now, reason)
}

pub(super) fn retire_task_secret_as_system_in(
    tx: &Transaction<'_>,
    record: TaskSecretRecord,
    now: i64,
    reason: &'static str,
) -> Result<TaskSecretRecord> {
    let actor = ActorColumns {
        kind: "system",
        id: "build",
        generation: None,
        incarnation: None,
    };
    retire_with_actor_in(tx, record, actor, now, reason)
}

fn retire_with_actor_in(
    tx: &Transaction<'_>,
    task: TaskSecretRecord,
    actor: ActorColumns<'_>,
    now: i64,
    reason: &'static str,
) -> Result<TaskSecretRecord> {
    attach::require_full(tx)?;
    if now < 0 {
        return Err(SecretError::Invalid);
    }
    let record = &task.record;
    if record.revoked_at.is_some() {
        return Ok(task);
    }
    let id = &record.context.id;
    let latest_lifecycle_at = record.attached_at.unwrap_or(record.created_at);
    // Retirement timestamps follow the durable clock floor, even on rollback.
    let (_, now) = super::clock_observe_in(tx, now.max(latest_lifecycle_at))?;
    let changed = tx.execute(
        "UPDATE secret_records SET revoked_at=?2,revocation_reason=?3,revision=revision+1
         WHERE id=?1 AND revoked_at IS NULL",
        params![id, now, reason],
    )?;
    if changed != 1 {
        return Err(SecretError::Unavailable);
    }
    let owner = binding_owner(tx, id)?;
    let target = owner
        .as_ref()
        .map(|(task, comment)| (Some(task.as_str()), comment.as_deref()))
        .unwrap_or_else(|| (StageColumns::from(&record.context.stage).task, None));
    append_actor_audit(tx, &task, actor, reason, target, now)?;
    required(tx, id)
}

fn binding_owner(connection: &Connection, id: &str) -> Result<Option<(String, Option<String>)>> {
    Ok(connection
        .query_row(
            "SELECT task_id,comment_id FROM secret_task_bindings WHERE secret_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

pub(super) fn append_audit(
    tx: &Transaction<'_>,
    task: &TaskSecretRecord,
    actor: &TaskSecretCreator,
    outcome: &str,
    task_id: Option<&str>,
    comment_id: Option<&str>,
    now: i64,
) -> Result<()> {
    append_actor_audit(
        tx,
        task,
        actor.columns(),
        outcome,
        (task_id, comment_id),
        now,
    )
}

fn append_actor_audit(
    tx: &Transaction<'_>,
    task: &TaskSecretRecord,
    actor: ActorColumns<'_>,
    outcome: &str,
    (task_id, comment_id): (Option<&str>, Option<&str>),
    now: i64,
) -> Result<()> {
    let context = &task.record.context;
    let stage = StageColumns::from(&context.stage);
    let request = uuid::Uuid::new_v4().to_string();
    let changed = tx.execute(
        "INSERT INTO secret_audit(secret_id,creator,project_id,stage_kind,task_id,comment_id,
            actor_kind,actor_id,actor_generation,actor_incarnation,request_id,occurred_at,last_occurred_at,outcome)
         VALUES (?1,?2,?3,'task',?4,?5,?6,?7,?8,?9,?10,?11,?11,?12)",
        params![context.id, context.creator, stage.project, task_id, comment_id, actor.kind,
            actor.id, actor.generation, actor.incarnation, request, now, outcome],
    )?;
    if changed != 1 {
        return Err(SecretError::Unavailable);
    }
    Ok(())
}

pub(super) fn load(connection: &Connection, id: &str) -> Result<Option<TaskSecretRecord>> {
    let sql = format!(
        "SELECT {} FROM secret_records WHERE id=?1 AND stage_kind='task'",
        select_columns()
    );
    connection
        .query_row(&sql, [id], from_row)
        .optional()?
        .map(validate_loaded)
        .transpose()
}

pub(super) fn select_columns() -> String {
    format!(
        "{},stage_target,stage_project_id,stage_task_id,creator_kind,creator_id,
         creator_generation,creator_incarnation",
        records::COLUMNS
    )
}

pub(super) fn validate_loaded(task: TaskSecretRecord) -> Result<TaskSecretRecord> {
    records::validate_loaded(&task.record)?;
    task.validate_origin()?;
    Ok(task)
}

pub(super) fn required(connection: &Connection, id: &str) -> Result<TaskSecretRecord> {
    crate::secrets::validate_id(id)?;
    load(connection, id)?.ok_or(SecretError::Unavailable)
}

pub(super) fn from_row(row: &Row<'_>) -> rusqlite::Result<TaskSecretRecord> {
    let target: String = row.get("stage_target")?;
    let project_id = row.get("stage_project_id")?;
    let draft_id = row.get("stage_draft_id")?;
    let stage = TaskStageContext::Task(match target.as_str() {
        "new_body" => TaskStageTarget::NewBody {
            project_id,
            draft_id,
        },
        "body" => TaskStageTarget::Body {
            project_id,
            draft_id,
            task_id: row.get("stage_task_id")?,
        },
        "comment" => TaskStageTarget::Comment {
            project_id,
            draft_id,
            task_id: row.get("stage_task_id")?,
        },
        _ => return Err(rusqlite::Error::InvalidQuery),
    });
    let kind: String = row.get("creator_kind")?;
    let id = row.get("creator_id")?;
    let creator = match kind.as_str() {
        "device_user" => TaskSecretCreator::DeviceUser { id },
        "agent" => TaskSecretCreator::Agent {
            id,
            generation: row.get("creator_generation")?,
            incarnation: row.get("creator_incarnation")?,
        },
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(TaskSecretRecord {
        record: records::from_row_with_stage(row, stage)?,
        creator,
    })
}
