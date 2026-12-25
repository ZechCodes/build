//! An agent's own tool calls, for a bridge whose agents are stand-ins.
//!
//! The QA agent reads its prompts and says nothing, so what an agent raises or
//! posts has to be called for it. One home for that call, so the crate's own
//! tests and the harnesses that drive a whole bridge make it the same way.
//! Compiled for tests only, never into the daemon.

use std::sync::Arc;

use serde_json::{json, Value};

use super::{AppMutex, AppState};
use crate::mcp::DoneServer;

impl AppState {
    /// One `tools/call` by `agent` over the MCP stdio server, answered by the
    /// daemon the way a harness's call is: the tool's result, or its refusal.
    pub fn agent_tool_call(
        state: &Arc<AppMutex>,
        entity: &str,
        agent: &str,
        tool: &str,
        arguments: Value,
    ) -> Result<Value, Value> {
        let frame = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": tool, "arguments": arguments }
        });
        let mut output = Vec::new();
        DoneServer::for_owner(agent)
            .run_stdio(
                std::io::Cursor::new(format!("{frame}\n")),
                &mut output,
                |_| {},
                |action| {
                    state
                        .lock()
                        .unwrap()
                        .on_agent_mcp_action(entity, agent, action)
                },
            )
            .expect("the MCP stdio server answers");
        let mut reply: Value = serde_json::from_slice(&output).expect("one JSON reply");
        let result = reply["result"].take();
        match result["isError"] == false {
            true => Ok(result),
            false if result.is_null() => Err(reply),
            false => Err(result),
        }
    }
}
