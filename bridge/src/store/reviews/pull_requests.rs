//! Dormant PR persistence. Git preparation/recovery belongs to the services;
//! these transactions retain identity, ownership and compare-and-swap journals.

use super::{check_version, decode, load_header, require_task, ReviewHeader};
use crate::reviews::model::*;
use crate::store::ReadTransaction;
use crate::store::{Store, StoreError};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

mod merge;
pub(super) use merge::publication_pending;
mod linked;
mod opening;
pub(super) mod revision_dispatch;
mod sync;
mod tracking;
pub(super) use sync::validate_received_snapshot;
pub(in crate::store) use tracking::clear_tracking_expectations;
pub(crate) use tracking::TrackingExpectation;

impl Store {
    /// Branch allocation consults durable claims as well as refs on disk: an
    /// interrupted opening may have reserved its name before creating a ref.
    pub fn review_branch_owner(
        &self,
        repository_id: &str,
        branch_ref: &str,
    ) -> Result<Option<String>, StoreError> {
        self.with_read(|read| read.connection().query_row(
            "SELECT task_id FROM review_branch_bindings WHERE repository_id = ?1 AND dedicated_ref = ?2",
            params![repository_id, branch_ref],
            |row| row.get(0),
        ).optional().map_err(StoreError::from))?
    }

    /// Lightweight projection for task rows, without reading snapshots/actions.
    pub fn load_review_summary(&self, task_id: &str) -> Result<Option<ReviewSummary>, StoreError> {
        self.with_read(|read| read.load_review_summary(task_id))?
    }

    /// Prefer the workspace's active owner; otherwise retain its latest PR link.
    /// A preparing opening suppresses an older terminal link until it publishes.
    pub fn load_workspace_review_summary(
        &self,
        workspace_id: &str,
    ) -> Result<Option<ReviewSummary>, StoreError> {
        self.with_read(|read| {
            let conn = read.connection();
            let task_id: Option<String> = conn.query_row(
                "SELECT COALESCE(
                    (SELECT task_id FROM review_workspace_claims WHERE workspace_id = ?1),
                    (SELECT reviews.task_id FROM reviews
                     JOIN tracker_tasks ON tracker_tasks.id = reviews.task_id
                     WHERE reviews.workspace_id = ?1 AND json_extract(reviews.record, '$.mode') = 'pull_request'
                     ORDER BY tracker_tasks.created_at DESC, tracker_tasks.number DESC LIMIT 1))",
                [workspace_id], |row| row.get(0),
            )?;
            match task_id {
                Some(id) => load_summary(conn, &id),
                None => Ok(None),
            }
        })?
    }
}

fn header_summary(header: ReviewHeader, parent_task_id: Option<String>) -> Option<ReviewSummary> {
    if header.mode != ReviewMode::PullRequest {
        return None;
    }
    header.pull_request.map(|metadata| ReviewSummary {
        task_id: header.task_id,
        workspace_id: metadata.originating_workspace_id,
        version: header.version,
        status: metadata.status,
        latest_published_snapshot_id: metadata.latest_published_snapshot_id,
        parent_task_id,
        number: None,
    })
}

fn load_summary(conn: &Connection, task_id: &str) -> Result<Option<ReviewSummary>, StoreError> {
    let Some(header) = load_header(conn, task_id)? else {
        return Ok(None);
    };
    let parent_task_id: Option<String> = conn
        .query_row(
            "SELECT CASE WHEN json_valid(record) THEN json_extract(record, '$.links.parent_task_id') END
             FROM tracker_tasks WHERE id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(header_summary(header, parent_task_id))
}

pub(super) fn load_bindings(
    conn: &Connection,
    task_id: &str,
) -> Result<Vec<ReviewBranchBinding>, StoreError> {
    let mut statement = conn.prepare(
        "SELECT directory_id, record FROM review_branch_bindings WHERE task_id = ?1 ORDER BY directory_id",
    )?;
    let rows = statement.query_map([task_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    rows.map(|row| {
        let (id, raw) = row?;
        decode(&raw, "review_branch_bindings", &format!("{task_id}/{id}"))
    })
    .collect()
}

pub(super) fn sync_workspace_claim(
    tx: &Transaction,
    header: &ReviewHeader,
) -> Result<(), StoreError> {
    if header.mode == ReviewMode::Snapshot {
        return Ok(());
    }
    let metadata = header
        .pull_request
        .as_ref()
        .ok_or_else(|| invalid("PR header is missing metadata"))?;
    if metadata.originating_workspace_id != header.workspace_id {
        return Err(invalid("PR workspace identity cannot change"));
    }
    if metadata.status.is_active() {
        let task = require_task(tx, &header.task_id)?;
        claim_workspace(
            tx,
            &task.project_path,
            &header.workspace_id,
            &header.task_id,
        )
    } else {
        release_workspace(tx, &header.task_id)
    }
}

fn claim_workspace(
    tx: &Transaction,
    project: &str,
    workspace: &str,
    task: &str,
) -> Result<(), StoreError> {
    let owner: Option<String> = tx
        .query_row(
            "SELECT task_id FROM review_workspace_claims WHERE workspace_id = ?1",
            [workspace],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(owner) = owner {
        if owner != task {
            let request_id = tx
                .query_row(
                    "SELECT request_id FROM review_openings
                     WHERE task_id = ?1 AND project_key = ?2
                       AND state IN ('preparing', 'failed', 'interrupted')",
                    params![owner, project],
                    |row| row.get(0),
                )
                .optional()?;
            return Err(StoreError::ReviewWorkspaceBusy {
                workspace_id: workspace.into(),
                task_id: owner,
                request_id,
            });
        }
        return Ok(());
    }
    tx.execute("INSERT INTO review_workspace_claims (workspace_id, project_key, task_id) VALUES (?1, ?2, ?3)", params![workspace, project, task])?;
    Ok(())
}

fn release_workspace(tx: &Transaction, task: &str) -> Result<(), StoreError> {
    tx.execute(
        "DELETE FROM review_workspace_claims WHERE task_id = ?1",
        [task],
    )?;
    Ok(())
}

fn invalid(message: &str) -> StoreError {
    StoreError::ReviewPullRequestInvalid(message.into())
}

fn check_operation_version(request: &str, expected: u64, found: u64) -> Result<(), StoreError> {
    if expected != found {
        return Err(StoreError::ReviewOperationVersionConflict {
            request_id: request.into(),
            expected,
            found,
        });
    }
    Ok(())
}

fn binding_identity(binding: &ReviewBranchBinding) -> ReviewBranchBinding {
    let mut identity = binding.clone();
    identity.last_received_head = None;
    identity.preparation = ReviewPreparationState::Planned;
    identity.publication = ReviewPublicationState::Pending;
    identity.recovery = None;
    identity
}

pub(super) fn require_pull_request(
    conn: &Connection,
    task_id: &str,
) -> Result<ReviewHeader, StoreError> {
    let header = load_header(conn, task_id)?.ok_or_else(|| StoreError::ReviewNotFound {
        task_id: task_id.into(),
    })?;
    if header.mode != ReviewMode::PullRequest || header.pull_request.is_none() {
        return Err(invalid("operation requires a PR-mode review"));
    }
    Ok(header)
}

impl ReadTransaction<'_> {
    pub fn load_review_summary(&self, task_id: &str) -> Result<Option<ReviewSummary>, StoreError> {
        load_summary(self.connection(), task_id)
    }
}
