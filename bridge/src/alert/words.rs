//! What every agent is told about posting and alerts (#426), one wording per
//! rule. The sending tools and the conversation protocol use these constants.
//! The templates repeat them, and `test_support::user_involvement` checks that
//! they do.

/// What is worth sending at all.
pub const POST_ONLY: &str = "Post only what your reader needs: a result, a decision, a blocker or a real question. Each post wakes whoever receives it.";

/// A plain message, an update or an ask.
pub const PLAIN_UPDATE_OR_ASK: &str = "Send it plain when it can wait until it is read. Add an `alert` of kind update for something important the reader should not miss, and of kind ask when you need an answer. Never use an alert for progress.";

/// How an ask ends, so nobody re-asks an open one or leaves a moot one open.
pub const ASK_STAYS_OPEN: &str = "An ask stays open until it is answered or dismissed. Take back one you no longer need with `clear_alert`.";

/// The two statuses that stop for somebody else.
pub const WAITING_AND_BLOCKED: &str = "Waiting needs an ask: attach one to the message, or have one you raised still open in your thread or on a task. Blocked goes to the agent you answer to, or to the user when there is none.";

/// Why a post that says Waiting was refused.
pub(crate) const WAITING_WITHOUT_ASK: &str = "Waiting needs an ask, and none you raised is open. Post again with `alert: {\"kind\": \"ask\"}`, or put the ask in a task comment first.";
