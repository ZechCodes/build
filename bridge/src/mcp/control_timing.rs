//! Bounded timing labels for the daemon's local MCP control socket.

pub(crate) const READ: &str = "mcp.control.read";
const REPORT: &str = "mcp.control.report";
const DISCOVER: &str = "mcp.control.discover";
const TASK: &str = "mcp.control.task";
const REVIEW: &str = "mcp.control.review";
const WORKSPACE: &str = "mcp.control.workspace";
const CONVERSATION: &str = "mcp.control.conversation";
const WEBHOOK: &str = "mcp.control.webhook";
const ROUTER: &str = "mcp.control.router";
const OTHER: &str = "mcp.control.other";

pub(crate) const METHODS: &[&str] = &[
    READ,
    REPORT,
    DISCOVER,
    TASK,
    REVIEW,
    WORKSPACE,
    CONVERSATION,
    WEBHOOK,
    ROUTER,
    OTHER,
];

/// Peek at a writer's envelope before permit admission. The handler still
/// authenticates the caller and validates the full action after admission.
#[cfg(unix)]
pub(crate) fn writer(frame: &serde_json::Value) -> &'static str {
    if frame.get("discover").is_some() {
        return DISCOVER;
    }
    if frame.get("report").is_some_and(|report| {
        <super::DoneReport as serde::Deserialize>::deserialize(report).is_ok()
    }) {
        return REPORT;
    }
    match frame["request"]["action"].as_str() {
        Some(
            "tracker_create_task"
            | "tracker_create_task_with_secrets"
            | "tracker_comment_task"
            | "tracker_comment_task_with_secrets"
            | "tracker_attach_task_secrets"
            | "tracker_assign_task"
            | "tracker_move_task"
            | "tracker_label_task"
            | "tracker_close_task"
            | "tracker_with_waiting_on"
            | "tracker_unlink_waiting_on"
            | "tracker_retry_task_delivery"
            | "tracker_link_task"
            | "tracker_place_task"
            | "tracker_track_task"
            | "tracker_untrack_task",
        ) => TASK,
        Some(
            "tracker_open_review"
            | "tracker_cancel_review_opening"
            | "tracker_push_review"
            | "tracker_update_review_base"
            | "tracker_merge_review"
            | "tracker_close_review"
            | "tracker_reopen_review"
            | "tracker_refresh_review"
            | "tracker_retry_review_delivery"
            | "tracker_review_comment_task",
        ) => REVIEW,
        Some(
            "set_workspace_name"
            | "create_workspace"
            | "delete_workspace"
            | "suspend_workspace"
            | "resume_workspace"
            | "reclaim_workspace"
            | "add_workspace_agent"
            | "remove_workspace_agent"
            | "add_project_agent"
            | "add_project_source"
            | "remove_project_source"
            | "add_environment_source"
            | "remove_environment_source"
            | "add_workspace_directory"
            | "remove_workspace_directory",
        ) => WORKSPACE,
        Some(
            "post_thread_message"
            | "set_topic"
            | "set_name"
            | "compact_self"
            | "compact_agent"
            | "set_agent_model"
            | "message_agent"
            | "message_workspace_agent",
        ) => CONVERSATION,
        Some("create_webhook" | "delete_webhook") => WEBHOOK,
        Some("dispatch_branch" | "ask_user" | "router_message") => ROUTER,
        _ => OTHER,
    }
}
