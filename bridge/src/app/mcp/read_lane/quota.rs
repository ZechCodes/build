//! Apply per-tool and combined heavy-read quotas before SQL checkout.
use super::service::McpReadService;
use crate::mcp::BridgeAction;
use crate::store::{ReadClass, ReadConnection, ReadPool};
use crate::timing::FrameTimer;
#[cfg(test)]
use crate::timing::WaitTimer;
use std::future::Future;
use tokio::sync::OwnedSemaphorePermit;

pub(super) struct SqlCheckout {
    // Drop the connection first so its capacity is returned before admission.
    pub(super) connection: ReadConnection,
    _bulk: Option<OwnedSemaphorePermit>,
    _class: OwnedSemaphorePermit,
}

impl McpReadService {
    pub(super) async fn checkout_sql(
        &self,
        pool: &ReadPool,
        action: &BridgeAction,
        _timer: &FrameTimer,
    ) -> SqlCheckout {
        let class = class(action);
        let tool = action.tool_name();
        // Take the class first so a burst of the same tool cannot queue more
        // than that class's share against the combined budget.
        #[cfg(test)]
        let waiting = WaitTimer::start();
        let class_permit = self.observe_wait(tool, pool.acquire_class(class)).await;
        #[cfg(test)]
        _timer.sample_read_duration("read.class_wait", waiting.elapsed());
        let bulk_permit = if class.is_bulk_mcp() {
            #[cfg(test)]
            let waiting = WaitTimer::start();
            let permit = self.observe_wait(tool, pool.acquire_mcp_bulk()).await;
            #[cfg(test)]
            _timer.sample_read_duration("read.bulk_wait", waiting.elapsed());
            Some(permit)
        } else {
            None
        };
        #[cfg(test)]
        let waiting = WaitTimer::start();
        let connection = pool.acquire().await;
        #[cfg(test)]
        _timer.sample_read_duration("read.sql_wait", waiting.elapsed());
        SqlCheckout {
            connection,
            _bulk: bulk_permit,
            _class: class_permit,
        }
    }

    async fn observe_wait(
        &self,
        _tool: &'static str,
        waiting: impl Future<Output = OwnedSemaphorePermit>,
    ) -> OwnedSemaphorePermit {
        #[cfg(test)]
        if let Some(probe) = &self.sql_probe {
            return probe.observe_wait(_tool, waiting).await;
        }
        waiting.await
    }
}

fn class(action: &BridgeAction) -> ReadClass {
    match action {
        BridgeAction::TrackerGetTask { .. } => ReadClass::TaskDetails,
        BridgeAction::TrackerListTasks { .. } => ReadClass::TaskList,
        BridgeAction::TrackerTaskDependents { .. } => ReadClass::TaskDependents,
        BridgeAction::SearchConversation { .. } => ReadClass::HistorySearch,
        BridgeAction::ReadConversation { .. } => ReadClass::HistoryRead,
        BridgeAction::TrackerReadComment { .. } => ReadClass::Comment,
        BridgeAction::TrackerGetReview { .. } => ReadClass::ReviewSummary,
        BridgeAction::TrackerReadReview { .. } => ReadClass::ReviewContents,
        // Adding a SQL-backed adapter must also choose a bounded class;
        // a missing mapping must never silently bypass the quota.
        _ => unreachable!("every SQL-backed MCP read must have a query class"),
    }
}
