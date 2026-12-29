//! Durable conversation threads paired with plans and run diffs.
//!
//! A thread belongs to a stable logical agent identity (the Build-owned plan or
//! run), while individual harness processes are recorded as session lineage.
//! Messages cost agent tokens; events and revision links do not.

mod context_reading;
mod conversation;
mod items;
mod metadata;
mod paging;
mod rendering;
mod replies;
mod secrets;
mod sent_messages;
mod user_messages;

pub(crate) use replies::reply_excerpt;
pub use replies::MessageReply;
pub use secrets::{MessageSecret, MessageSecretScope, SecretEnvironment};
pub use sent_messages::SentMessageFacts;
pub(crate) use sent_messages::{ChatTurn, MessageSummary};
#[cfg(test)]
pub(crate) use user_messages::tests as user_message_cases;
pub use user_messages::{
    UserMessageCandidate, UserMessageMark, UserMessagePage, USER_MESSAGE_PAGE,
};

pub use context_reading::ContextReading;
use conversation::empty_agent;
pub(crate) use conversation::PendingSessionOpening;
pub use conversation::{
    ArtifactRevision, CompletionReport, SessionInstance, SessionLineage, SessionStart, Thread,
};
#[cfg(test)]
pub use items::items_serialized;
use items::{completion_text, count_serialized_items, doc_comment_of, excerpt_around};
pub use items::{
    git_action_failure, numbered_message_options, AgentIdentity, AgentOwnerKind, AgentOwnerRef,
    ArtifactKind, CommentSource, CompactionDetail, DiffViewingMode, DocAnchor, DocComment,
    DocCommentState, EventClass, MessageAnchor, MessageAttachment, MessageDeliveryStatus,
    MessageOption, MessageOptionDraft, MessageOutcome, MessageRole, MessageSource, NewPost,
    NoticeActor, NoticeWake, OptionChoice, SelectionSide, SessionLoss, TaskAction, TaskAskAnswer,
    TaskEnvelope, TaskNotice, ThreadDetail, ThreadEvent, ThreadEventDraft, ThreadEventKind,
    ThreadItem, ThreadLink, ThreadMessage, ToolCallOutcome, ViewingContext, ViewingContextItem,
    WebhookProvenance, AGENT_MESSAGE_REASON, EVENT_ROLE, MAX_MESSAGE_OPTIONS,
    MAX_OPTION_LABEL_CHARS, MAX_OPTION_MESSAGE_BYTES,
};
pub(crate) use metadata::CommentExcerpts;
pub use metadata::{ConversationHit, ConversationQuery, ItemMetadata, WorktreeScope};
use paging::default_query_limit;
pub use paging::{
    activity_rows_read, cut_activity_runs, page_activity_budget, run_items_shipped,
    run_items_shipped_with_activity, wire_value_activity_page, ActivityDigest, LastToolCall,
    PageActivity, PageCut, RunCensus, UnreadSummary, DEFAULT_ACTIVITY_PAGE, DEFAULT_QUERY_LIMIT,
    DEFAULT_THREAD_PAGE, MAX_ACTIVITY_PAGE, MAX_QUERY_LIMIT, MAX_THREAD_PAGE,
    PAGE_ACTIVITY_PER_MESSAGE, PAGE_ACTIVITY_RUN_CAP,
};
pub(crate) use rendering::wire_thread_items;
use rendering::{page_span, snapshot_contents};
