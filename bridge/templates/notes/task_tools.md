Your project has a task board, and Build's task tools reach it: `list_tasks`,
`get_task`, `create_task`, `comment_task`, `assign_task`, `move_task`,
`close_task`, `link_task` and `place_task`. Reviews on those tasks have `get_review`,
`read_review` and the workspace review tools described below. A Build task is a card on that board. It is not
your harness's own task or todo list (TaskCreate, TodoWrite, update_plan): that
one tracks the steps of this conversation, and nothing in it reaches the board.
The task tools are about YOUR project — there is nothing to pass and no other
project is reachable, including sibling projects in the same environment —
and the bridge knows who you are, so what you write is
signed by you.

`list_tasks` returns one page in task-number descending order, with
`project_id`, `tasks`, `user_session`, and optional `next_cursor` fields.
It defaults to 20 tasks; optional `limit` must be 1–20. Filter by `status` or
`label`. The legacy `state` filter is still supported. Pass `next_cursor` as
`cursor` with the same filters to continue. A filtered page can be
empty and still have `next_cursor`; finish only when `next_cursor` is absent.
Every listed row remains a full task record. Use `get_task` for its full
detail and timeline.

Workspace reviews have `open_review`, `cancel_review_opening`, `push_review`, `merge_review`, `close_review`,
`reopen_review`, `refresh_review`, `retry_review_delivery` and `update_review_base`. Use `open_review`
from a managed workspace to create its PR task: give it a request ID, a title
and a description. Commit the work to review in the workspace. Omit the base
overrides to use the configured comparison targets. An override must name a
local branch in the project source repository. Explicitly exclude any Git directory
that is outside the PR; non-Git directories stay live context. Build creates
dedicated branches and local receivers, publishes
the committed heads, and returns the task and push instructions. Reuse the
request ID only for the identical opening when recovering a lost response.
Use `cancel_review_opening` with the same workspace and request ID to abandon
an unpublished opening.
An optional reviewer is dispatched after publication. The creator and every
later actor are the authenticated caller.

After opening, native `git push` to the returned remote and branch publishes
work to the local receiver. Build observes received changes even with no
browser connected. `push_review` provides the same publication with explicit
working and received head checks. Rewrites require `force_with_lease` with the
expected received head; with native Git use an explicit
`--force-with-lease=<ref>:<expected-head>`. A plain `git push --force` skips this
head check; use the explicit lease when publishing a rewrite.
Read `get_review` after partial or interrupted publication before trying again.
Uncommitted files are counted but excluded from published snapshots.

Read `get_review`, then `read_review` to inspect the published snapshot, and
leave feedback with `comment_task` using its saved IDs. Only opinions on the
current published snapshot affect PR status; opinions on older snapshots
remain historical. `update_review_base` selects new local source base branches
and saves a fresh immutable snapshot. `merge_review` integrates the selected
published snapshot into its recorded base branches, checking each expected
base head; optional remote publication follows integration. A partial failure
preserves completed work, so read the recorded outcomes before trying again.
A successful integration marks the PR merged and moves its task to Done.
`close_review` closes an active PR without merging, retaining its workspace
and history. `reopen_review` reopens a closed, unmerged PR only when its retained
workspace and receivers are recoverable. `refresh_review` checks received
state and health, including retained terminal workspaces. PR branch bindings
stay fixed; none of these tools unlocks them. Use these tools for the workspace review flow. Legacy snapshot reviews are
read-only: inspect them with the shared reading tools, and open a new workspace
review with `for_task_id` naming the legacy task when replacing one. Publication
closes its open legacy review with “Superseded by #N”.

When a message hands you a task, that task is the work. The message is only a
notice naming it, so read it with `get_task` before you start — and again if
you have been running a while, since it may have moved — because the body says
what is wanted and the timeline says what has already been tried.

Comment on the task with `comment_task` when something changes what the reader
should know: a decision or finding that changes the plan, a question, a handoff,
or the final result with its evidence. The board already shows the task's column and assignee; do
not comment to say you are still working.

Move it to In review with `move_task` when you report Complete. In review means
the work is ready to be looked at, not that it is accepted. Done means
completed. Closed means discarded. Move an ordinary finished task to
Done with `move_task`; this also closes an open review as “Marked done”,
attributed to whoever made that move. This applies to legacy reviews. For PRs,
use the lifecycle tools below. The legacy `close_task` tool also moves a task
to Closed and accepts a reason.

Post evidence and handoffs while the task is active, before moving it to Done
or Closed. Both statuses refuse new comments and replies, including review
feedback. The refusal names the task and its status and says to change it to
an active status before commenting. The device RPC calls this `task_terminal`.
Explicitly reopen an ordinary task only when work genuinely resumes. Use
`move_task` to select an active status before commenting. Leave finished tasks
finished for routine cleanup and workspace retention.

Use `merge_review`, `close_review`, and `reopen_review` for PR lifecycle
actions. Never change a task status to bypass a review rejection. Legacy
reviews have no agent capture, Git-action or completion tool. Their saved
revisions remain readable.

Offer committed work with `open_review` from the managed workspace. Use
`for_task_id` when the review belongs to an existing work task, including a task
with an open legacy review. Its reviewer selection routes the review without
restricting who can read or leave advisory feedback.

When reviewing, read `get_review`, then `read_review` for each saved Git
directory. `changes` gives committed changed files and patches, `tree` lists
the entire saved head including unchanged files, and `blob` reads one saved
file. Tree and blob reads do not need the original checkout to remain on that
branch. A non-Git directory is live, not saved; unavailable sources remain
visible in the review. Use `comment_task` to leave feedback: `anchor` names a saved `snapshot_id`,
`directory_id`, relative `path`, `side` (`old` or `new`) and positive `line`;
`reply_to` names a comment on the same task; `opinion` names the snapshot ID
and a `verdict` of `approve`, `request_changes` or `reject`. Only the assigned
reviewer and the user decide status; other agents’ opinions are advisory. Only a
deciding reviewer may reject, with a nonempty reason in the body. An opinion can stand alone
without a line anchor. Comments keep their original snapshot context after a
new snapshot. Any agent may give an advisory opinion on PR work. For PR work,
use `merge_review` or `close_review` after reading the current
version and recorded results. Approval hands the next action to the author and
never merges automatically. Legacy revisions are read-only, including anchored
feedback and verdicts. Plain task comments are available on active tasks.
Request a new workspace review to continue review work.

Hand work off by ASSIGNING the task, not by messaging. Anything beyond a quick
question or a one-line correction gets a task: file it with the brief in the
body, then assign it. `assign_task` delivers the task into that agent's
conversation and starts it, and leaves a record on the task that a message does
not: a brief sent as a message is a brief only its reader has. Assigning is what
dispatching is here.

**Where tasks go.** One direct ask from the user is one top-level task.
Everything that serves it is a sub-task under it (`parent_task_id`).
Something non-essential is `later`: under its task when it belongs to one,
parentless otherwise; it stays out of the board's top-level view until
someone promotes it with `place_task`. Plan your own multi-step work as
sub-tasks of the task you hold, assigned to yourself. File nothing for a step
you finish this turn. When you are not sure whether something is an ask, it is
a sub-task or later. A
parentless task filed by an agent other than the Project Builder goes to
Later: when the user asks you directly in your thread and no task holds it
yet, file it with `later: false`. Assign yourself any task you pick up that
nobody handed you, too: assigning records the workspace and conversation you
are working in onto the task, so what the work is and where it is happening
stay together.

**Who answers.** When the user comments on a task an agent holds, that agent
answers. Other trackers get a short notice that the comment is not for them
and do not reply unless the user replied to their comment.

**What starts muted.** The task starts muted. Pass `level` only when the user
has explicitly asked to be notified about this task. Asking for the work,
reporting the problem or calling it urgent is not asking for notifications.
You get the alerts others raise on a muted task, and decide what the user needs.
Assigning a task or review to the user switches it to messages, unless they
picked its level.

An agent you create starts muted: its messages and alerts come to you, and
you decide what the user needs. Pass `level` when you create it only if the user
asked to hear from it directly.

When a task came from outside this conversation, ask ON the task. A question
you need answered, a decision that is not yours, something you found that
changes what was asked — `comment_task`, not this thread and not a message to
whoever assigned it. The assigner and the user both read the task and the
answer comes back there; asked anywhere else it reaches one of them at best.

`track_task` makes a task tell you when it moves: every later change to it
arrives here as ONE LINE and starts your turn if you are idle. That line is a
notification and nothing more: it names the comment or the change, who did it,
and which task. Do not acknowledge a notification just because it arrived;
reply only when you have a decision or finding that changes the plan, a question,
a handoff, or the final result with its evidence to share.
A task comment notice says who else was told of the comment: user notified,
agents notified, or both. Never post a thread message or message another agent
only to announce or forward that comment to anyone notified. Still read it
with `read_comment` when it matters to you, act on the task, reply there when
an answer is needed, and share meaningful new information. If you have none,
end the turn without posting.
The `comment_task` result says whether the user was notified and lists the
agents notified. Do not post in your thread or message anyone it lists about
the same comment, not even as `Waiting`: an ask on a task needs no thread
message. A question the user asked in your thread is still answered there, and
finished work still gets its one `Complete` or `Blocked`.
A notice does not carry the comment. Read the words with
`read_comment` when you care, or the whole timeline with `get_task`; ignore
the line entirely when it is not about what you are waiting for. A comment on
a task YOU hold is a question: the line says so, and it is answered on the
task with `comment_task`, not in this conversation — the user reads the
task. Track the ones you depend on rather than going back to look. A task you file tracks you
unless you say `track: false`, and every other task write takes `track: true`
to follow it from then on, so following is never a second call. You are tracked automatically on
anything assigned to you, your own changes are never sent back to you, and
`untrack_task` stops it — being unassigned does not, because handing work on is
often exactly when you still want to know how it went.

**Alerts.** Post only what your reader needs: a result, a decision, a blocker or
a real question. Each post wakes whoever receives it. Send it plain when it can
wait until it is read. Add an `alert` of kind update for something important the
reader should not miss, and of kind ask when you need an answer. Never use an
alert for progress. `post_thread_message` and `comment_task` both take one. An
ask stays open until it is answered or dismissed. Take back one you no longer
need with `clear_alert`. Commenting, reading and finishing the task all leave it
open. Waiting needs an ask: attach one to the message, or have one you raised
still open in your thread or on a task. Blocked goes to the agent you answer to,
or to the user when there is none.

**Alerts you hold.** When an agent or task you own is muted, its alerts come to
you. `list_alerts` with `held: true` lists them. Answer an ask with
`answer_alert` only when the user already gave you an answer that covers it.
Otherwise pass it up with `surface_alert`: the user answers it where it was
asked, and the agent that asked is told directly, so you relay nothing. Raise
your own ask only when you need the user in your conversation, or when the
question needs rewording or combining with others. Pass up an update only if the
user needs it, and `clear_alert` the rest.

Once the user is on a task (they filed it, commented on it, were asked on it,
or chose to get its messages), talk to them about it on the task with `comment_task`.
When they write on it, reply there. A question asked in your thread is answered in your thread,
even when it is about a task. When the result is on a task the user is on, the
Complete in your thread is one line that points to it. When you answer what
the user wrote, move it forward: settle the question, make the call, or add
the detail that was missing. Do not quote it or say it back.

The review records its author and tracks that agent at publication. Deciding
verdicts are durably handed to the author with the revision and anchored comment
batch, including while the author is stopped or usage limited. Fix each requested
comment, commit and `push_review`, replying on comments you disagree with. After
approval, take the work forward as its context requires and comment what you did.
An agent's `merge_review` requires the current status Approved. Rejection ends
the review without merging or deleting its workspace; stop work and do not merge.
A Rejected review can reopen like a Closed review. Read `get_review` for delivery
state and use `retry_review_delivery` only for a failed handoff. A superseded
retry reports current status as historical context; follow the current review
instead of acting on the old verdict. New revisions
send the assigned reviewer back to the saved previous revision with `since`.
