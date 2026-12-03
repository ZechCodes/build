use crate::secrets::{GrantScope, SecretContext, SecretRecord, TaskStageContext, TaskStageTarget};
use crate::store::secrets::{
    attach_task_secrets_in, stage_task_secret_in, TaskSecretClaim, TaskSecretCreator,
    TaskSecretOwner, TaskSecretRecord,
};

const DRAFT: &str = "22222222-2222-4222-8222-222222222222";

pub(crate) fn seed_bindings(
    db: &mut rusqlite::Connection,
    owner: TaskSecretOwner<'_>,
    count: usize,
) -> Vec<String> {
    let creator = TaskSecretCreator::DeviceUser {
        id: "device_user".into(),
    };
    let stage = TaskStageContext::Task(match owner.comment_id {
        Some(_) => TaskStageTarget::Comment {
            project_id: owner.project_id.into(),
            task_id: owner.task_id.into(),
            draft_id: DRAFT.into(),
        },
        None => TaskStageTarget::Body {
            project_id: owner.project_id.into(),
            task_id: owner.task_id.into(),
            draft_id: DRAFT.into(),
        },
    });
    let now = crate::store::sync::now_ms() / 1000;
    db.pragma_update(None, "synchronous", "FULL").unwrap();
    let tx = db.transaction().unwrap();
    let ids = (0..count)
        .map(|index| {
            let id = format!("sec_{}", uuid::Uuid::new_v4());
            stage_task_secret_in(
                &tx,
                &TaskSecretRecord {
                    creator: creator.clone(),
                    record: SecretRecord {
                        context: SecretContext {
                            id: id.clone(),
                            device_id: "synthetic-device".into(),
                            creator: "device_user".into(),
                            name: format!("SYNTHETIC_DETAIL_METADATA_{index}"),
                            ttl_seconds: Some(60),
                            grant: GrantScope::Project {
                                project_id: owner.project_id.into(),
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
                        upload_digest: Some("ab".repeat(32)),
                        blob_present: true,
                    },
                },
            )
            .unwrap();
            id
        })
        .collect::<Vec<_>>();
    attach_task_secrets_in(
        &tx,
        &ids,
        &TaskSecretClaim {
            device_id: "synthetic-device",
            creator: &creator,
            operation_id: &uuid::Uuid::new_v4().to_string(),
            owner,
            stage,
            first_ordinal: 0,
        },
        now,
    )
    .unwrap();
    tx.commit().unwrap();
    ids
}
