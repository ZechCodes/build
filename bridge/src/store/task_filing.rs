//! Immutable acceptances for verified device-user filings.
use super::{secrets, task_receipts::TaskReceipt, Store, StoreError};
use crate::{execution::CallContext, tracker::Task};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS task_filing_receipts (
    principal       TEXT NOT NULL,
    operation_id    TEXT NOT NULL,
    project_id      TEXT NOT NULL,
    request_digest  BLOB NOT NULL CHECK(length(request_digest)=32),
    task_id         TEXT NOT NULL,
    task_number     INTEGER NOT NULL CHECK(task_number>0),
    PRIMARY KEY (principal, operation_id)
) WITHOUT ROWID;
";

pub(super) fn install(connection: &Connection) -> Result<(), StoreError> {
    connection.execute_batch(SCHEMA)?;
    Ok(())
}

/// Receipt identity survives task and project removal. It never reads a
/// changed task row or permits a second filing under an accepted UUID.
#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct TaskFilingAcceptance {
    pub id: String,
    pub number: u64,
}

impl From<&Task> for TaskFilingAcceptance {
    fn from(task: &Task) -> Self {
        Self {
            id: task.id.clone(),
            number: task.number,
        }
    }
}

pub(crate) struct TaskFilingScope<'a> {
    pub caller: &'a CallContext,
    pub project_id: &'a str,
    pub project_key: &'a str,
    pub operation_id: &'a str,
    pub expected_incarnation: Option<&'a str>,
}

impl TaskFilingScope<'_> {
    fn principal(&self) -> Result<&str, StoreError> {
        self.caller
            .verified_device()
            .filter(|_| self.caller.execution_is_live())
            .ok_or(StoreError::TaskFilingUnauthorized)
    }

    fn check(&self, connection: &Connection) -> Result<String, StoreError> {
        self.principal()?;
        secrets::authorize_task_destination(connection, self.project_id, self.project_key, None)?;
        // This database incarnation survives an ordinary reopen. Store
        // replacement, explicit restore and projection rebuild rotate it.
        let incarnation: String = connection.query_row(
            "SELECT value FROM meta WHERE key='sync_incarnation'",
            [],
            |row| row.get(0),
        )?;
        if self
            .expected_incarnation
            .is_some_and(|expected| expected != incarnation)
        {
            return Err(StoreError::TaskFilingStoreChanged);
        }
        Ok(incarnation)
    }

    fn lookup(
        &self,
        connection: &Connection,
        digest: Option<&[u8]>,
    ) -> Result<Option<TaskFilingAcceptance>, StoreError> {
        let row = connection
            .prepare_cached(
                "SELECT project_id=?3 AND (?4 IS NULL OR request_digest=?4), task_id, task_number
                 FROM task_filing_receipts WHERE principal=?1 AND operation_id=?2",
            )?
            .query_row(
                params![
                    self.principal()?,
                    self.operation_id,
                    self.project_id,
                    digest
                ],
                |row| Ok((row.get::<_, bool>(0)?, row.get(1)?, row.get::<_, i64>(2)?)),
            )
            .optional()?;
        match row {
            Some((false, _, _)) => Err(StoreError::OperationConflict {
                operation_id: self.operation_id.to_owned(),
            }),
            Some((true, id, number)) => Ok(Some(TaskFilingAcceptance {
                id,
                number: u64::try_from(number).map_err(invalid_number)?,
            })),
            None => Ok(None),
        }
    }
}

pub(crate) struct TaskFilingRequest<'a> {
    scope: &'a TaskFilingScope<'a>,
    digest: [u8; 32],
}

impl<'a> TaskFilingRequest<'a> {
    pub(crate) fn new(scope: &'a TaskFilingScope<'a>, draft: &Task) -> Self {
        let normalized = serde_json::json!([draft.title, draft.body]);
        Self {
            scope,
            digest: Sha256::digest(normalized.to_string()).into(),
        }
    }

    pub(crate) fn replay(
        &self,
        store: &Store,
    ) -> Result<(String, Option<TaskFilingAcceptance>), StoreError> {
        store.lookup_task_filing(self.scope, Some(&self.digest))
    }
}

impl TaskReceipt for TaskFilingRequest<'_> {
    type Acceptance = TaskFilingAcceptance;

    fn lookup(&self, connection: &Connection) -> Result<Option<Self::Acceptance>, StoreError> {
        self.scope.check(connection)?;
        self.scope.lookup(connection, Some(&self.digest))
    }

    fn insert(&self, tx: &Transaction<'_>, receipt: &Self::Acceptance) -> Result<(), StoreError> {
        let number = i64::try_from(receipt.number).map_err(invalid_number)?;
        tx.execute(
            "INSERT INTO task_filing_receipts
             (principal, operation_id, project_id, request_digest, task_id, task_number)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                self.scope.principal()?,
                self.scope.operation_id,
                self.scope.project_id,
                self.digest.as_slice(),
                receipt.id,
                number,
            ],
        )?;
        Ok(())
    }

    fn check_write_target(&self, task: &Task) -> Result<(), StoreError> {
        if task.project_path != self.scope.project_key {
            return Err(StoreError::TaskSecretUnavailable);
        }
        Ok(())
    }
}

fn invalid_number(_: std::num::TryFromIntError) -> StoreError {
    StoreError::MutationInvalid("invalid task number in filing receipt".into())
}

impl Store {
    pub(crate) fn lookup_task_filing(
        &self,
        scope: &TaskFilingScope<'_>,
        digest: Option<&[u8]>,
    ) -> Result<(String, Option<TaskFilingAcceptance>), StoreError> {
        self.read_task_receipt(|read| {
            let connection = read.connection();
            let incarnation = scope.check(connection)?;
            Ok((incarnation, scope.lookup(connection, digest)?))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{
        task_receipts::ObservedTaskMutation, task_secret_receipts::ObservedTaskCreate,
    };
    use crate::tracker::{Actor, TaskEvent, TaskEventKind};
    use std::sync::Barrier;

    #[test]
    fn independent_writers_admit_only_one_filing_after_both_miss_the_receipt() {
        let dir = tempfile::tempdir().unwrap();
        let first = Store::new(dir.path()).unwrap();
        first
            .writer_for_test()
            .execute(
                "INSERT INTO device_project_ids VALUES ('filing-key', 'filing-project')",
                [],
            )
            .unwrap();
        let second = Store::new(dir.path()).unwrap();
        let gate = Barrier::new(2);
        let operation = uuid::Uuid::new_v4().to_string();
        let submit = |store: &Store| {
            let caller =
                CallContext::detached("writer").with_verified_relay_device(Some("device".into()));
            let scope = TaskFilingScope {
                caller: &caller,
                project_id: "filing-project",
                project_key: "filing-key",
                operation_id: &operation,
                expected_incarnation: None,
            };
            let now = crate::store::now_rfc3339();
            let draft = Task::drafted(scope.project_key, "File once", Actor::User, &now);
            let created = TaskEvent::new(
                &draft.id,
                Actor::User,
                TaskEventKind::Created,
                serde_json::json!({"source":"voice"}),
                &now,
            );
            let receipt = TaskFilingRequest::new(&scope, &draft);
            assert!(receipt.replay(store).unwrap().1.is_none());
            gate.wait();
            let mutation = store
                .create_observed_task_with_receipt(
                    Some(&receipt),
                    |_| {
                        Ok(ObservedTaskCreate {
                            draft,
                            events: vec![created].into(),
                            waiting_on: Vec::new().into(),
                        })
                    },
                    |_, task| Ok(TaskFilingAcceptance::from(task)),
                )
                .unwrap();
            match mutation {
                ObservedTaskMutation::Applied { acceptance, .. } => (acceptance.unwrap(), true),
                ObservedTaskMutation::Replayed(receipt) => (receipt, false),
            }
        };
        let (left, right) = std::thread::scope(|scope| {
            let thread = scope.spawn(|| submit(&first));
            let settled = submit(&second);
            (thread.join().unwrap(), settled)
        });
        assert_eq!(left.0, right.0);
        assert_ne!(left.1, right.1);
    }
}
