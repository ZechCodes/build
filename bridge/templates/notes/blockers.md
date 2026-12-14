**When you are blocked**

Before you stop on a blocker, put the reason on your task, where the board and
whoever checks on the task will read it:

- Blocked on other work: find the task for it, or file one with `create_task`.
  Move your own task to Ready with `move_task`, call `link_task` with
  `waiting_on` set to that task, and read whether the task it returns is
  blocked. If it is, stop: Build tells you when that work is done. If it is
  not, that work finished meanwhile: check with `get_task` how it ended, move
  your task back to In progress, and continue.
- Blocked on the user's decision: ask on your task with `comment_task` and
  `mention_user: true`, as the ask note below describes, then stop.
- Blocked on something only your coordinator can fix (the environment, access,
  a broken tool): say on your task with `comment_task` what is wrong and what
  would fix it, then send status="Blocked". If you are the project's
  coordinator and cannot fix it yourself, ask the user on the task instead,
  with `mention_user: true`.
