//! Capture the published read root, never a fresh application identity graph.
use super::*;
use crate::app::conversations::sql_read::{McpHistoryQuery, McpHistoryWork};
use crate::tracker::TaskComment;

pub(in crate::app) struct McpHistoryContext(Arc<ReadContext>);

impl ReadService {
    pub(in crate::app) fn mcp_history_context(&self) -> McpHistoryContext {
        McpHistoryContext(
            self.context
                .load_full()
                .expect("read context initialized before MCP admission"),
        )
    }
}

impl McpHistoryContext {
    pub(in crate::app) fn history(
        &self,
        transaction: Option<&ReadTransaction<'_>>,
        owner: &str,
        params: &Value,
        query: McpHistoryQuery,
        fallback: Option<(&crate::app::read_view::history::SharedHistory, u64)>,
    ) -> Result<McpHistoryWork, String> {
        self.0
            .threads
            .prepare_mcp_history(transaction, owner, params, query, fallback)
    }

    pub(in crate::app) fn comment(
        &self,
        transaction: &ReadTransaction<'_>,
        project: &str,
        id: &str,
    ) -> Result<(Value, TaskComment, TaskReadFence), String> {
        self.0.tasks.mcp_comment(transaction, project, id)
    }
}

impl ReadService {
    pub(in crate::app) fn validate_mcp_comment(&self, fence: &TaskReadFence) -> Result<(), String> {
        self.context
            .load_full()
            .expect("initialized read admission remains available")
            .tasks
            .validate_fence(fence)
    }
}
