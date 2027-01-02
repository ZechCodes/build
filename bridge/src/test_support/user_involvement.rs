//! When an agent involves the user (#232), one wording per rule. Every
//! surface that carries a rule — the conversation protocol, the tool
//! descriptions, the task-tools note — carries it in exactly these words, so
//! the rule reads the same wherever an agent meets it.

/// Where the user is talked to once they are on a task.
pub const ON_A_TASK: &str = "Once the user is on a task (they filed it, commented on it, were asked on it, or chose to get its messages), talk to them about it on the task with comment_task.";
/// Events worth a task comment; routine status is already on the board (#620).
pub const TASK_COMMENT_EVENTS: &str = "Comment on the task with comment_task when something changes what the reader should know: a decision or finding that changes the plan, a question, a handoff, or the final result with its evidence. The board already shows the task's column and assignee; do not comment to say you are still working.";
/// What they write on a task is answered there.
pub const REPLY_THERE: &str = "When they write on it, reply there.";
/// A question is answered where it was asked.
pub const ASKED_IN_THREAD: &str =
    "A question asked in your thread is answered in your thread, even when it is about a task.";
/// A result that is on a task is not reported twice.
pub const RESULT_ON_TASK: &str =
    "When the result is on a task the user is on, the Complete in your thread is one line that points to it.";
/// A comment is not passed on to anyone Build already told of it (#408).
pub const ALREADY_NOTIFIED: &str = "A task comment notice says who else was told of the comment: user notified, agents notified, or both. Never post a thread message or message another agent only to announce or forward that comment to anyone notified. Still read it with read_comment when it matters to you, act on the task, reply there when an answer is needed, and share meaningful new information. If you have none, end the turn without posting.";
/// An agent does not repeat its own comment to anyone it reached (#530).
pub const COMMENT_RESULT: &str = "The comment_task result says whether the user was notified and lists the agents notified. Do not post in your thread or message anyone it lists about the same comment, not even as Waiting: an ask on a task needs no thread message. A question the user asked in your thread is still answered there, and finished work still gets its one Complete or Blocked.";
/// The ask note's half of the same rule.
pub const ASK_NEEDS_NO_WAITING: &str = "An ask on a task needs no Waiting message as well.";
/// The final report belongs to an outcome, so a notice alone owes none (#414).
pub const FINAL_REPORT: &str = "When work or a question you were given reaches its outcome, always call post_thread_message once with Complete or Blocked to report it. A turn that only brought a task comment notice, and gave you nothing to do, answer or add, has no outcome to report: end it without calling post_thread_message.";
/// The whole-report rule's one exception, where the report rule is stated.
pub const WHOLE_REPORT_UNLESS: &str =
    "the body carries the whole of it unless the result is on a task the user is on.";
/// Every rule about posting and alerts, wherever an agent can send something.
pub use crate::alert::words::{
    ASK_STAYS_OPEN, PLAIN_UPDATE_OR_ASK, POST_ONLY, WAITING_AND_BLOCKED,
};
/// A request to the user goes on the task, as an ask.
pub const REQUEST_ASK: &str = "Put every task request for the user in a comment_task comment addressed to them with an ask alert.";
/// A reply to the user builds on what they wrote.
pub const BUILD_ON: &str = "When you answer what the user wrote, move it forward: settle the question, make the call, or add the detail that was missing. Do not quote it or say it back.";
/// A task's default level and the condition for opting in to notifications.
pub const TASK_NOTIFICATION_OPT_IN: &str = "The task starts muted. Pass level only when the user has explicitly asked to be notified about this task. Asking for the work, reporting the problem or calling it urgent is not asking for notifications.";
/// Tasks wait on results they need, never on a release, and Done does not wait to ship.
pub const WAIT_ON_RESULTS: &str = "Make a task wait only on a task whose result it needs before it can be worked on or merged, never on a release, launch, milestone or the project finishing, or on the task that tracks one. Put work that can only happen after a release in the backlog with no waiting_on link. Mark work Done once it is finished and checked; don't keep it open until it ships.";
/// Assigning is the one way a level moves without the user (#533).
pub const ASSIGNING_FOLLOWS: &str =
    "Assigning a task or review to the user switches it to messages, unless they picked its level.";

/// What an agent creates starts with the agent, not the user.
pub const AGENT_STARTS_MUTED: &str = "The agent starts muted unless you pass level.";

/// Whether `text` states `rule`, across line wrapping and code spans.
pub fn says(text: &str, rule: &str) -> bool {
    let plain = |words: &str| {
        let words = words.replace('`', "");
        words.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    plain(text).contains(&plain(rule))
}
