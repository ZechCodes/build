//! Shared query-class budgets, acquired before borrowing a SQL connection.
use super::{OwnedSemaphorePermit, ReadPool, Semaphore, READ_CONNECTIONS};
use std::sync::Arc;

/// A fixed set of query shapes, shared by all listeners using this pool.
/// Callers, projects and sockets never create additional semaphore classes.
#[derive(Clone, Copy)]
#[repr(usize)]
pub(crate) enum ReadClass {
    TaskDetails,
    TaskList,
    TaskDependents,
    HistorySearch,
    HistoryRead,
    Comment,
    ReviewSummary,
    ReviewContents,
    SyncRecovery,
    AssetOwnership,
}

const CLASSES: usize = ReadClass::AssetOwnership as usize + 1;
const READS_PER_CLASS: usize = READ_CONNECTIONS / 4;
const TASK_LIST_READS: usize = 4;
// Heavy MCP queries collectively leave at least one SQL connection available
// to other readers, regardless of how many different classes are in flight.
const MCP_BULK_READS: usize = READ_CONNECTIONS - 1;
const _: () = assert!(READS_PER_CLASS > 0);
const _: () = assert!(TASK_LIST_READS <= MCP_BULK_READS);

impl ReadClass {
    pub(crate) fn is_bulk_mcp(self) -> bool {
        !matches!(
            self,
            Self::TaskDependents | Self::Comment | Self::SyncRecovery | Self::AssetOwnership
        )
    }
}

pub(super) struct ReadQuotas {
    by_class: [Arc<Semaphore>; CLASSES],
    mcp_bulk: Arc<Semaphore>,
}

impl ReadQuotas {
    pub(super) fn new() -> Self {
        let by_class = std::array::from_fn(|index| {
            let permits = if index == ReadClass::TaskList as usize {
                TASK_LIST_READS
            } else {
                READS_PER_CLASS
            };
            Arc::new(Semaphore::new(permits))
        });
        Self {
            by_class,
            mcp_bulk: Arc::new(Semaphore::new(MCP_BULK_READS)),
        }
    }
}

impl ReadPool {
    pub(crate) fn try_acquire_class(&self, class: ReadClass) -> Option<OwnedSemaphorePermit> {
        self.inner.classes.by_class[class as usize]
            .clone()
            .try_acquire_owned()
            .ok()
    }

    /// Waiters stay outside SQL capacity until their class is admitted. The
    /// owned permit follows the SQL job across cancellation and blocking work.
    pub(crate) async fn acquire_class(&self, class: ReadClass) -> OwnedSemaphorePermit {
        self.inner.classes.by_class[class as usize]
            .clone()
            .acquire_owned()
            .await
            .expect("read classes stay open")
    }

    pub(crate) async fn acquire_mcp_bulk(&self) -> OwnedSemaphorePermit {
        self.inner
            .classes
            .mcp_bulk
            .clone()
            .acquire_owned()
            .await
            .expect("the bulk read quota stays open")
    }
}
