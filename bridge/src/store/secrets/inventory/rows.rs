//! Return an explicit metadata allowlist after limiting the indexed ID ranges.
use super::InventoryCoverage;
use crate::api::v1::secrets::SecretLifecycle;
use crate::secrets::{validate_id, validate_text, Result, SecretError};
use rusqlite::{params, Connection, Params, Row};
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InventoryGrant {
    Project,
    Agent,
    Environment,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InventoryRecipient {
    pub owner_id: String,
    pub agent_id: String,
    pub conversation_id: String,
    pub generation: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "snake_case")]
pub enum InventoryOrigin {
    Thread {
        #[serde(skip_serializing_if = "Option::is_none")]
        conversation_id: Option<String>,
    },
    TaskBody {
        #[serde(skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
    },
    TaskComment {
        #[serde(skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        comment_id: Option<String>,
    },
    ScopeMove,
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields, tag = "kind", rename_all = "snake_case")]
pub enum InventorySource {
    Project { project_id: String },
    Agent { project_id: String },
    Task { project_id: String },
    Environment { environment_id: String },
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct InventoryRow {
    pub secret_id: String,
    pub name: String,
    pub grant: InventoryGrant,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<InventoryRecipient>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attaching_agent_id: Option<String>,
    pub origin: InventoryOrigin,
    pub expires_at: Option<i64>,
    pub status: String,
    pub revision: i64,
    pub source: InventorySource,
    /// A live same-name Project grant exists in an active member project.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub overridden: Option<bool>,
}

const RANGE_IDS: &str = "
    primary_ids AS MATERIALIZED (
        SELECT secret_id FROM secret_inventory_index INDEXED BY secret_inventory_page
        WHERE device_id=?1 AND lane=?2 AND scope_id=?3 AND secret_id>?4 AND ?7 IS NULL
        ORDER BY secret_id LIMIT ?5
    ), task_ids AS MATERIALIZED (
        SELECT secret_id FROM secret_inventory_index INDEXED BY secret_inventory_page
        WHERE device_id=?1 AND lane=?6 AND scope_id=?3 AND secret_id>?4
        ORDER BY secret_id LIMIT ?5
    ), page_ids AS MATERIALIZED (
        SELECT secret_id FROM primary_ids UNION ALL SELECT secret_id FROM task_ids
        ORDER BY secret_id LIMIT ?5
    )";

const EXACT_IDS: &str = "
    page_ids AS MATERIALIZED (
        SELECT i.secret_id FROM json_each(?7) f
        CROSS JOIN secret_inventory_index i ON i.secret_id=f.value
        WHERE i.device_id=?1 AND i.lane IN (?2,?6) AND i.scope_id=?3 AND i.secret_id>?4
        ORDER BY i.secret_id LIMIT ?5
    )";

const PAGE: &str = "
    WITH {candidate_ids}
    SELECT r.id,r.name,r.grant_scope,r.stage_kind,r.stage_target,r.stage_draft_id,
        r.created_at,r.attached_at,r.expires_at,r.revoked_at,r.revocation_reason,r.blob_present,r.revision,
        r.creator_agent_id,t.task_id,t.comment_id,r.grant_environment_id,
        CASE WHEN f.project_id=?3 AND ?2 IN ('project','agent') THEN f.conversation_id END AS origin_conversation,
        COALESCE(f.owner_id,r.agent_owner_id,r.stage_owner_id) AS recipient_owner,
        COALESCE(f.agent_id,r.grant_agent_id) AS recipient_agent,
        COALESCE(f.conversation_id,r.grant_conversation_id) AS recipient_conversation,
        COALESCE(f.generation,r.grant_generation) AS recipient_generation,
        f.secret_id IS NOT NULL OR r.stage_draft_id IS NULL AS exact_recipient
    FROM page_ids p
    CROSS JOIN secret_records r ON r.id=p.secret_id
    LEFT JOIN secret_final_bindings f ON f.secret_id=r.id AND f.operation_id=r.message_operation_id
    LEFT JOIN secret_task_bindings t ON t.secret_id=r.id AND t.project_id=?3 AND t.operation_id=r.message_operation_id
    ORDER BY p.secret_id";

pub(super) fn page(
    connection: &Connection,
    device: &str,
    coverage: &InventoryCoverage,
    after: &str,
    limit: usize,
    now: i64,
) -> Result<Vec<InventoryRow>> {
    let (lane, scope_id) = coverage.lane();
    let exact = coverage
        .secret_ids
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| SecretError::Invalid)?;
    let candidates = if exact.is_some() {
        EXACT_IDS
    } else {
        RANGE_IDS
    };
    materialize(
        connection,
        candidates,
        params![
            device,
            lane,
            scope_id,
            after,
            limit as i64,
            coverage.task_lane(),
            exact,
        ],
        scope_id,
        now,
        None,
    )
}

pub(super) fn selected(
    connection: &Connection,
    project: &str,
    recipient: &InventoryRecipient,
    ids: &[&str],
    now: i64,
) -> Result<Vec<InventoryRow>> {
    let ids = serde_json::to_string(ids).map_err(|_| SecretError::Invalid)?;
    materialize(
        connection,
        "page_ids AS MATERIALIZED (SELECT value AS secret_id FROM json_each(?1))",
        params![ids, "agent", project],
        project,
        now,
        Some(recipient),
    )
}

fn materialize(
    connection: &Connection,
    candidates: &str,
    params: impl Params,
    scope_id: &str,
    now: i64,
    recipient: Option<&InventoryRecipient>,
) -> Result<Vec<InventoryRow>> {
    let mut statement = connection.prepare_cached(&PAGE.replace("{candidate_ids}", candidates))?;
    let mut rows = statement.query(params)?;
    let mut entries = Vec::new();
    while let Some(row) = rows.next()? {
        let mut entry = entry(row, scope_id, now)?;
        if let Some(recipient) = recipient.filter(|_| matches!(entry.grant, InventoryGrant::Agent))
        {
            entry.recipient = Some(recipient.clone());
        }
        entry.validate()?;
        entries.push(entry);
    }
    Ok(entries)
}

fn entry(row: &Row<'_>, scope_id: &str, now: i64) -> Result<InventoryRow> {
    let stage_kind: String = row.get("stage_kind")?;
    let (grant, source) = grant_source(row, scope_id, &stage_kind)?;
    let recipient = if matches!(grant, InventoryGrant::Agent) && row.get("exact_recipient")? {
        Some(InventoryRecipient {
            owner_id: row.get("recipient_owner")?,
            agent_id: row.get("recipient_agent")?,
            conversation_id: row.get("recipient_conversation")?,
            generation: row.get("recipient_generation")?,
        })
    } else {
        None
    };
    let attaching_agent_id = if stage_kind == "task" {
        row.get("creator_agent_id")?
    } else {
        None
    };
    let revocation_reason: Option<String> = row.get("revocation_reason")?;
    let lifecycle = SecretLifecycle {
        created_at: row.get("created_at")?,
        attached_at: row.get("attached_at")?,
        expires_at: row.get("expires_at")?,
        revoked_at: row.get("revoked_at")?,
        revocation_reason: revocation_reason.as_deref(),
        blob_present: row.get("blob_present")?,
    };
    Ok(InventoryRow {
        secret_id: row.get("id")?,
        name: row.get("name")?,
        grant,
        recipient,
        attaching_agent_id,
        origin: origin(row, &stage_kind)?,
        expires_at: lifecycle.expires_at,
        status: lifecycle.status(now).into(),
        revision: row.get("revision")?,
        source,
        overridden: None,
    })
}

fn grant_source(
    row: &Row<'_>,
    scope_id: &str,
    stage_kind: &str,
) -> Result<(InventoryGrant, InventorySource)> {
    let scope: String = row.get("grant_scope")?;
    let id = scope_id.to_owned();
    Ok(match scope.as_str() {
        "project" if stage_kind == "task" => (
            InventoryGrant::Project,
            InventorySource::Task { project_id: id },
        ),
        "project" => (
            InventoryGrant::Project,
            InventorySource::Project { project_id: id },
        ),
        "agent" => (
            InventoryGrant::Agent,
            InventorySource::Agent { project_id: id },
        ),
        "environment" => (
            InventoryGrant::Environment,
            InventorySource::Environment {
                environment_id: row.get("grant_environment_id")?,
            },
        ),
        _ => return Err(SecretError::Invalid),
    })
}

fn origin(row: &Row<'_>, stage_kind: &str) -> Result<InventoryOrigin> {
    Ok(match stage_kind {
        "thread" => InventoryOrigin::Thread {
            conversation_id: row.get("origin_conversation")?,
        },
        "settings_move" => InventoryOrigin::ScopeMove,
        "task" if row.get::<_, String>("stage_target")? == "comment" => {
            InventoryOrigin::TaskComment {
                task_id: row.get("task_id")?,
                comment_id: row.get("comment_id")?,
            }
        }
        "task" => InventoryOrigin::TaskBody {
            task_id: row.get("task_id")?,
        },
        _ => return Err(SecretError::Invalid),
    })
}

impl InventoryRow {
    fn validate(&self) -> Result<()> {
        validate_id(&self.secret_id)?;
        validate_text(&self.name)?;
        let origin = match &self.origin {
            InventoryOrigin::Thread { conversation_id } => [conversation_id.as_deref(), None],
            InventoryOrigin::TaskBody { task_id } => [task_id.as_deref(), None],
            InventoryOrigin::TaskComment {
                task_id,
                comment_id,
            } => [task_id.as_deref(), comment_id.as_deref()],
            InventoryOrigin::ScopeMove => [None, None],
        };
        let recipient = self.recipient.as_ref().into_iter().flat_map(|recipient| {
            [
                recipient.owner_id.as_str(),
                recipient.agent_id.as_str(),
                recipient.conversation_id.as_str(),
                recipient.generation.as_str(),
            ]
        });
        for field in origin
            .into_iter()
            .flatten()
            .chain(recipient)
            .chain(self.attaching_agent_id.as_deref())
        {
            validate_text(field)?;
        }
        Ok(())
    }
}
