//! The tracker commits receipts with their mutations on the FULL writer.
use super::{ReadTransaction, Store, StoreError};
use crate::tracker::Task;
use rusqlite::{Connection, Transaction};

pub(crate) trait TaskReceipt {
    type Acceptance;

    fn lookup(&self, connection: &Connection) -> Result<Option<Self::Acceptance>, StoreError>;
    fn insert(&self, tx: &Transaction<'_>, receipt: &Self::Acceptance) -> Result<(), StoreError>;
    fn check_write_target(&self, task: &Task) -> Result<(), StoreError>;
}

/// Only a fresh write carries a publication for post-commit effects.
pub(crate) enum ObservedTaskMutation<T, A> {
    Applied { observed: T, acceptance: Option<A> },
    Replayed(A),
}

impl<T, A> ObservedTaskMutation<T, A> {
    pub(super) fn into_ordinary(self) -> T {
        match self {
            Self::Applied {
                observed,
                acceptance: None,
            } => observed,
            Self::Applied { .. } | Self::Replayed(_) => {
                unreachable!("ordinary task writes have no receipt")
            }
        }
    }
}

impl Store {
    /// Reconcile against one bounded snapshot before attempting the writer.
    pub(crate) fn read_task_receipt<T>(
        &self,
        read: impl FnOnce(&ReadTransaction<'_>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        self.read_pool()
            .try_acquire()
            .ok_or(StoreError::MutationBusy)?
            .read(read)?
    }

    /// Check for replay again inside the writer transaction. Only a fresh
    /// request runs preparation and saves an acceptance.
    pub(super) fn observe_task_mutation<T, R: TaskReceipt>(
        &self,
        request: Option<&R>,
        work: impl FnOnce(&Transaction<'_>) -> Result<(T, Option<R::Acceptance>), StoreError>,
    ) -> Result<ObservedTaskMutation<T, R::Acceptance>, StoreError> {
        self.in_waiting_on_transaction_with_durability(request.is_some(), |tx| {
            if let Some(request) = request {
                if let Some(acceptance) = request.lookup(tx)? {
                    return Ok(ObservedTaskMutation::Replayed(acceptance));
                }
            }
            let (observed, acceptance) = work(tx)?;
            if let Some(request) = request {
                let saved = acceptance.as_ref().ok_or_else(|| {
                    StoreError::MutationInvalid("task write omitted its receipt acceptance".into())
                })?;
                request.insert(tx, saved)?;
            }
            Ok(ObservedTaskMutation::Applied {
                observed,
                acceptance,
            })
        })
    }
}
