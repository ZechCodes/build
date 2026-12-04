//! Encrypted fixtures for task grants while public attachment is gated.
use super::*;
use crate::secrets::{GrantScope, TaskStageContext, TaskStageTarget};
use crate::store::secrets::{
    attach_task_secrets_in, stage_task_secret_in, TaskSecretClaim, TaskSecretCreator,
    TaskSecretOwner,
};
use crate::store::Store;

pub(crate) const VALUE: &[u8] = b"synthetic task grant value";

impl SecretService {
    pub(crate) fn seed_task_grant_for_test(
        &self,
        store: &Store,
        project: &str,
        owner: Option<TaskSecretOwner<'_>>,
        creator: TaskSecretCreator,
    ) -> String {
        self.seed_task_grant_with_ttl_for_test(store, project, owner, creator, Some(10))
    }

    pub(crate) fn seed_task_grant_with_ttl_for_test(
        &self,
        store: &Store,
        project: &str,
        owner: Option<TaskSecretOwner<'_>>,
        creator: TaskSecretCreator,
        ttl_seconds: Option<i64>,
    ) -> String {
        let draft_id = uuid::Uuid::new_v4().to_string();
        let target = match owner.filter(|owner| owner.comment_id.is_some()) {
            Some(owner) => TaskStageTarget::Comment {
                project_id: project.into(),
                draft_id,
                task_id: owner.task_id.into(),
            },
            None => TaskStageTarget::NewBody {
                project_id: project.into(),
                draft_id,
            },
        };
        let stage = TaskStageContext::Task(target);
        let id = format!("sec_{}", uuid::Uuid::new_v4());
        let now = self.state().wall_now();
        let task = crate::store::secrets::TaskSecretRecord {
            record: SecretRecord {
                context: SecretContext {
                    id: id.clone(),
                    device_id: self.device_id().into(),
                    creator: creator.key(),
                    name: "SYNTHETIC_TASK".into(),
                    ttl_seconds,
                    grant: GrantScope::Project {
                        project_id: project.into(),
                    },
                    stage: stage.clone(),
                },
                created_at: now,
                attached_at: None,
                expires_at: None,
                revoked_at: None,
                revocation_reason: None,
                revision: 1,
                message_operation_id: None,
                upload_request_id: uuid::Uuid::new_v4().to_string(),
                upload_digest: matches!(creator, TaskSecretCreator::DeviceUser { .. })
                    .then(|| "ab".repeat(32)),
                blob_present: true,
            },
            creator,
        };
        self.vault()
            .unwrap()
            .write(
                &task.record.context,
                &SecretValue::new(VALUE.to_vec()).unwrap(),
            )
            .unwrap();
        let mut conn = store.writer_for_test();
        let synchronous: i64 = conn
            .pragma_query_value(None, "synchronous", |row| row.get(0))
            .unwrap();
        conn.pragma_update(None, "synchronous", "FULL").unwrap();
        let tx = conn.transaction().unwrap();
        stage_task_secret_in(&tx, &task).unwrap();
        if let Some(owner) = owner {
            attach_task_secrets_in(
                &tx,
                std::slice::from_ref(&id),
                &TaskSecretClaim {
                    device_id: self.device_id(),
                    creator: &task.creator,
                    operation_id: &uuid::Uuid::new_v4().to_string(),
                    owner,
                    stage,
                    first_ordinal: 0,
                },
                now,
            )
            .unwrap();
        }
        tx.commit().unwrap();
        conn.pragma_update(None, "synchronous", synchronous)
            .unwrap();
        id
    }
}
