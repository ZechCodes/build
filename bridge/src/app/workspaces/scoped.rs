//! Return a complete claim only for verbs owned by this layer.
use crate::app::{mcp::McpConversationGeneration, read_context::ReadContext, scopes::ScopeSet};
use serde_json::Value;

pub(in crate::app) fn scope(
    _context: &ReadContext,
    _verb: &str,
    _params: &Value,
    _caller: Option<&McpConversationGeneration>,
) -> Option<ScopeSet> {
    None
}

pub(in crate::app) fn route(_method: &str) -> Option<crate::app::rpc::ReservedRoute> {
    None
}
