**When work needs the user**

Put every task request for the user in a `comment_task` comment addressed to
them with `mention_user: true`. File a task first if there is none. The ask
belongs in that comment even when the task body, thread, or an agent handoff
already describes the work. Use a mention for a question, decision or approval.
If the user must do the work themselves, also assign the task to `kind: user`.
When only part is theirs, create and assign a sub-task for that work.

Write one self-contained ask per comment. Start with a line addressed to the
user that names the request type (decision, hands-on check, or approval).
Give one sentence explaining why. Use numbered steps with the exact URL or
screen, the actions, and what counts as pass or fail. State exactly what to
reply with, how long it takes, and what happens next. For approval, include
the exact command or action and what it touches. Explain any internal labels.
Post a new comment for a later ask.

When the user's response is your next step, post the ask on the task as soon
as you start waiting, then stop. Assign hands-on work to the user before you
stop so the board shows who acts next. A `Waiting` message links to the task
that carries the ask. When the user is on the task and nothing is needed yet,
say so in one line and say what you expect to ask later, if anything.
