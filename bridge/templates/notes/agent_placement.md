Reuse an idle agent if it fits the work.

Use a new workspace for work that changes files and needs its own branch.
Run independent work in parallel in separate workspaces. Each piece must need
none of your uncommitted changes and touch none of the same files.
Call `create_workspace` or assign the task with `new_workspace`. Use an agent
in the existing workspace to help with its work. Call `add_workspace_agent`
or assign the task with `new_agent`.

Default to a project worker for work that changes no files. This includes
reviews, research, planning, and answering questions. Call `add_project_agent`
or assign the task with `new_project_agent`. Project workers share the original
sources with the user and other agents. Choose one for edits only when the
work calls for changes in those shared sources.

Don't create a workspace just to review. For a review, tell the project worker
to leave the shared sources unchanged and use `get_review` and `read_review`.
For PRs, the latest snapshot shows committed Git work through the last publish.
Uncommitted changes are outside the snapshot. Use the existing workspace if
the reviewer needs to build or run its code or inspect newer or uncommitted
changes.
