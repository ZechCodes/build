# Sub-tasks plan (#1217)

Read against `origin/dev` at `7d992ed25ba6b06a953765c1dca09aa3864303f7`
(2026-11-30). Wire there is `3.42.0`. This is a plan; nothing here is built.

Zech's direction: one top-level task per direct ask, broken into sub-tasks,
with progress and a "later" backlog. Build the structure, steer agents with
tool descriptions and standing instructions, and add **no hard refusals**.
Every rule below is a default, a display rule or a description. None refuses
a call that works today.

## 1. Current state

**Parent links already exist and are half-used.**

- `TaskLinks.parent_task_id: Option<String>` is on every task record
  (`bridge/src/tracker.rs:229`) and on the wire as `links.parent_task_id`,
  serialised as an explicit `null` (`bridge/src/api/v1/tasks.rs:14`, `:763`).
  Compact summaries carry it too (`TaskSummaryLinks`, `tasks.rs:974`;
  `store/task_summaries/sql.rs:135`).
- It is written in only two places:
  - MCP `link_task {parent_task_id}` (`bridge/src/mcp.rs:1336`, handled by
    `AppState::apply_links` → `link_parent`, `app/tracker/mod.rs:592-648`).
    Rules: same project, not itself, no cycle, chain at most 20
    (`refuse_parent_cycle`). Writes a `linked` event. There is **no way to
    clear or change it except by linking another parent**: `unlink_task` only
    removes waiting-on edges, and the RPC has no `tasks.link` verb (the error
    text in `edits.rs:333` and the spec row at `Tasks Spec.md:248` name one
    that is not registered).
  - `open_review` / `tasks.review.open` with `for_task_id`
    (`store/reviews/pull_requests/opening.rs:36`) sets the new PR review
    task's parent to the work task in the publication transaction
    (ARCHITECTURE.md "Task reviews", "Workspace creation (#971)").
- MCP `create_task` does **not** take `parent_task_id`
  (`mcp/waiting_on.rs:66` allow-list); neither does `tasks.create`.
- Reads: SQLite index `tracker_tasks_by_parent` (`store/schema.rs:262`) seeks
  children by parent. Task detail adds `linked_reviews`, the newest 20 child
  **review** tasks (`app/tracker/read.rs:410`, `bounded_detail.rs:93`). A
  write invalidates the old and new parent (`invalidate_task_parents`,
  `app/tracker/mod.rs:528`), and a child review's status change invalidates
  the parent (`note_observed_tasks_changed`, `mod.rs:486`).
- SPA: the task page shows the parent as one link row (`trackerLinks.js:81`,
  `:101`); `taskWorkReview.js` renders "Review #N · status" from
  `linked_reviews`; `taskReviewRender.js:15` links a review back to its work
  task. The board (`trackerBoardModel.js`, `trackerBoardRender.js`,
  `trackerTasksPane.js`) draws every task in the list, parent or not.

**The board, lists and Needs you.** The Tasks pane reads `tasks.list`
summaries through scoped sync (`taskSummaryQuery.js`). Each list selector has
its own capability (`tasks.listWatched`, `tasks.listReviewMode`, …, in
`LEGACY_METHODS`, `bridge/src/api/mod.rs:88`), and `exclude_review_mode`
already lets a view drop review tasks. Needs you is "assigned to the user, or
an unread agent comment/created event that asks them"
(`needsYouRule.js`, `trackerAttentionModel.js`). The user's watch is
`Task.watched` with read/dismiss cursors (`tracker.rs:339`); the inbox builds
watched rows in `app/tracker/inbox.rs`. Which events count as unread is
`event_counts_as_unread` (`tracker/summary.rs:121`).

**How a user comment reaches agents today.** Every write runs
`notify_trackers` (`app/tracker/notices.rs:53`): every tracker except the
actor gets one line on its conversation and a turn after the settle window
(`deliver_notice` → `post_from_build_and_wake`, `notices.rs:217-280`). The
holder gets `task_comment_on_yours.md` ("…answer on the task with
comment_task"); everyone else `task_comment.md`. `create_task` tracks its
creator by default and assignment tracks the assignee, so the coordinator
that filed and assigned a task is woken by every user comment on it, beside
the assignee. Nothing in a workspace conversation is forwarded to trackers:
the coordinator prompt says "Nothing is forwarded"
(`templates/project_agent.md`), and the only path from a user's words to a
third agent is a task comment notice. That notice is the "assigner jumps in"
path.

**Review tasks.** Two shapes exist. A PR review opened with `for_task_id` is
already a child of its work task. A review the coordinator files by hand with
`create_task` (e.g. #1216 for #1215) is a separate parentless task.

## 2. Data model and wire

One new record field, one aggregate, new params and selectors. No schema
migration: the record is JSON and both new facts default.

### Record

```rust
// bridge/src/tracker.rs, on Task
/// Non-essential: "later" backlog. On a sub-task, the parent can be Done
/// without it. On a task with no parent, it is a project backlog item that
/// is not on the board's main view.
#[serde(default, skip_serializing_if = "std::ops::Not::not")]
pub later: bool,
```

`links.parent_task_id` stays the single source of truth for parenthood, with
its existing same-project, no-self, no-cycle, depth ≤ 20 rules. Depth is not
narrowed (no refusal); views and progress read direct children only.

Derived, never stored:

- **top-level** = `parent_task_id == null && !later`. This is the board.
- **later item** = `later && state == open && status != done`. This is the
  project's Later list, parented or not.
- **review child** = a child task that has a review record (`review_summary`
  or `legacy_review` on its summary).
- **required child** = a direct child with `!later` that is not a review
  child.

### New timeline events

| kind | on | payload | unread? | notice? |
| --- | --- | --- | --- | --- |
| `placed` | the task | `{later?: bool, parent_task_id?: string\|null, from_parent_task_id?: string}` | no | yes, ordinary tracker notice |
| `subtask_added` | the parent | `{task_id, number, later}` | no | no |
| `subtask_finished` | the parent | `{task_id, number, outcome: "done"\|"closed"}` | no | only the "all required done" notice below |

`placed` replaces the `linked {parent_task_id}` event for new writes;
`linked {parent_task_id}` stays readable for old timelines. The parent
events are written in the same store transaction as the child write, through
`save_activity_in_tx`, so they cannot drift from the child's state; they are
`record_quiet_event`-style (no tracker notice, `event_counts_as_unread` false)
so a watched parent does not light up for each child.

### Summary aggregate

Every summary row (and `tasks.get`) gains, when the task has any children:

```json
"subtasks": {
  "required": 5, "required_done": 3,
  "later_open": 2,
  "reviews_open": 1,
  "asks_open": 1
}
```

Computed from the `tracker_tasks_by_parent` index (direct children only), in
the same projection pass as `waiting_on_count`. `required_done` counts
status `done`; a required child that is closed without reaching Done is
dropped from both numbers ("3 of 4", not "3 of 5"). `asks_open` counts
children whose own attention rule currently puts them in Needs you. Absent
when there are no children, so old rows and leaf tasks are unchanged.

### RPC (wire 3.43.0)

| verb | change |
| --- | --- |
| `tasks.create` | optional `parent_task_id`, `later` |
| `tasks.update` | optional `later: bool`; optional `parent_task_id: string \| null` (null detaches). Writes one `placed` event. |
| `tasks.list` (summary) | selectors `top_level: true`, `parent_task_id: "<id>"`, `later: true` |
| `tasks.get` | `subtasks` aggregate; `parent` digest `{id, number, title, status}` so the page paints the breadcrumb from its own cached detail |

Capabilities, both added to `LEGACY_METHODS`-style feature names:

- `tasks.subtasks`: the `later` field, `placed`/`subtask_*` events, the
  create/update params and the `subtasks`/`parent` read fields.
- `tasks.listSubtasks`: the three list selectors.

Both land first in `UNADVERTISED_CAPABILITIES` (bridge slices), and the SPA
slice that consumes them removes them from that list (the existing pattern
for "registered, awaiting a SPA consumer"; done in #1224, which moved both
to `FEATURE_CAPABILITIES`). `fixtures/api/versions.json`
moves to `3.43.0` with the first slice that changes a verb's params.

**Old clients on a new bridge.** They ignore unknown fields and never send
the new selectors, so they draw the flat board as today. A `later` task still
has a status and column, so nothing disappears for them.

**New SPA on an old bridge.** Without the cached `tasks.subtasks` /
`tasks.listSubtasks` flags (Capability gating: views read cached support,
dispatch rechecks the greeting), the SPA keeps today's flat board, hides the
progress bar, the sub-task section's add/later/promote controls and the Later
list. The existing parent link row still renders.

### MCP

- `create_task`: new `parent_task_id`, `later`.
- `place_task` (new, both working surfaces): `{task_id, parent_task_id?:
  string|null, later?: bool, track?}`. One tool for "make this a sub-task of",
  "move to top level", "mark later", "promote". `link_task.parent_task_id`
  stays accepted (no removed parameters) and is described as the old
  spelling of `place_task`.
- `open_review`: description steers to `for_task_id` (already supported).

## 3. Behaviours as observable rules

### 3.1 Sub-tasks

1. A task with `parent_task_id` is a sub-task. A top-level task is one direct
   ask.
2. The aim is one level: ask → sub-tasks. A review task under a sub-task is
   the second level and is expected (epic → slice → slice's review). Deeper
   chains are accepted and render as nested links on the child's own page;
   nothing counts below direct children.
3. **An epic** is a top-level task whose required sub-tasks are its slices,
   in order (`waiting_on` between slices when one waits on another, as
   today). Each slice gets its own review child. The epic's progress is its
   slices; its column is the coordinator's to move.
4. Detaching (`parent_task_id: null`) makes a task top-level again; its
   children go with it.

### 3.2 Required vs later

1. `later` on a sub-task means the parent can be Done without it.
2. A parent in Done with open later children shows **"Done · 2 left for
   later"** on its card and page header.
3. Later items, parented or not, are listed in one project-wide **Later**
   list (Tasks pane tab), newest first, each showing its parent.
4. **Promote** sets `later: false`: a later sub-task becomes required (the
   parent's progress denominator grows by one); a parentless later item
   becomes a top-level ask on the board.
5. A parent moving to Done changes nothing on its children. Required
   children still open are shown as "Done · 1 required still open" (lenient:
   allowed, visible).

### 3.3 Progress

1. Board cards, Dashboard rows and task details show `done/total` and up to
   50 dashes, with a single `+N` mark for additional tasks. A sub-task row too
   long for one line takes one each for done, under way and waiting, each with
   its own `+N`. The rows show
   required direct sub-tasks, dependents and prerequisites in that order
   when present. The bridge sends exact counts and at most 50 states per row,
   unfinished sub-tasks first.
   Grey dashes fill unavailable states.
   Review stages and attention still have their own callouts.
2. **The parent's column stays manual.** When a write takes the last open
   required child to Done, Build sends the parent's **assignee** (only, and
   only if it is an agent other than the actor) one notice:
   "All required sub-tasks of #N are done — move it on when it is." The
   card shows a "Sub-tasks done" hint until the parent leaves its column.
   No automatic moves. (Lenient default; tighten to "suggested move button"
   later if wanted.)

### 3.4 The board shows top-level tasks

1. The Tasks pane's Board and List default to `top_level: true`.
2. A card with children has a disclosure: expanded, it lists the direct
   children (number, title, column chip, later marker), read from a cached
   `parent_task_id` list scope. Clicking one opens its page.
3. The task page has a **Sub-tasks** section: required first, then "Later"
   collapsed, then reviews as the existing "Review #N · status" row; with
   *Add sub-task*, and per row *Mark later* / *Promote* / *Detach*.
4. The task page header shows the parent breadcrumb from the cached
   `parent` digest.
5. **Agent-filed parentless tasks** default by creator: a task created by the
   user or the project's pinned coordinator with no parent is top-level; a
   parentless task created by any other agent defaults to `later: true` and
   lands in the Later list. The creating agent passes `later: false` when the
   user asked it directly in its own thread. The `create_task` answer says
   where the task went (`"placed": "top_level" | "later" | "sub_task"`), so
   the agent sees the default. No refusal either way.
6. Filters (status, label, assignee) still apply; a "Show sub-tasks" toggle
   in the filter menu drops `top_level` for anyone who wants today's flat
   view.

### 3.5 Review without a separate top-level card

Decision: **a review is a sub-task of the work it reviews**, shown on the
parent as a stage, because the PR flow already models it that way
(`for_task_id` → `parent_task_id`) and the task page already renders
`linked_reviews`.

1. `open_review` should always name `for_task_id`; its description says so.
2. A coordinator wanting review of a task that is not a PR (a plan, a doc)
   files a sub-task with label `review` under it instead of a top-level task.
   As built (S2), such a child counts as a **required** sub-task: the
   aggregate treats a child as a review only when it has a `review_summary`
   or `legacy_review` (`bridge/src/store/task_summaries/sql.rs`), so it shows
   in `required_done/required` and holds back the all-required-done notice.
   The project agent's prompt says so.
3. Review children (opened with `open_review` and `for_task_id`) are excluded
   from progress counts and shown as the parent's stage chip ("In review ·
   Review #N approved").
4. A parentless review task (opened without `for_task_id`) stays top-level,
   as a direct ask would.

### 3.6 Attention

1. **Watching follows the top-level ask.** `notify_user: true` from an agent
   on a sub-task (on `create_task`, `comment_task`, `assign_task`,
   `place_task`) watches the **top-level ancestor** instead, and the answer
   says so (`"watched_task_id"`). The user's own Watch button watches
   whatever they press it on.
2. Sub-task activity does not touch the parent's unread state: the parent
   events in 2 are not unread, so a watched parent lights up only for its own
   moves, comments and assignments.
3. **A question stays where it is answered.** `mention_user` on a sub-task
   puts the sub-task in Needs you as today. Its inbox row carries the parent
   (`parent: {id, number, title}`) and draws "#1217 › #1220 …". The parent's
   card and page show "1 question for you" from `subtasks.asks_open`, linking
   to the child. On the Dashboard's Needs you tab and the parent page, each
   child link shows its number, title and reason. A cached unread request
   contributes its first line or author. Each Needs you link counts the
   unread activity of the task it opens.
4. A sub-task filed with `mention_user` also watches the top-level ancestor
   (rule 1), so the ask stays followed after the question is answered.
5. The Dashboard parent badge includes the parent's own unread and unread
   from unfinished descendants reachable through its Sub-tasks dialog. The
   Sub-tasks strip shows the descendant subtotal. Each tab badge totals the
   unread on its rows, including a finished task's own unread where it is
   listed. A branch through an unfinished child carries its subtotal on that
   child. For a branch through a finished child, Open and Later link directly
   to the nested unfinished tasks with unread.

### 3.7 Who a user comment wakes

Zech's rule (2026-11-30): "Probably should wake but if there's an assigned
agent only it gets the full notification with all other watching agents being
notified that there's a new comment that isn't directed to them."

1. When the **user** comments on a task whose assignee is an agent, the
   holder gets the full notice and is woken as today
   (`task_comment_on_yours.md`).
2. Every other tracking agent is **still woken**, but its notice says a new
   comment arrived that is not directed to it, in new words
   (`task_comment_not_for_you.md`): "The user commented {comment_id} on
   #{number}; it is for {holder}, not you. Read it only if you need it; do not
   answer it." No non-waking delivery path is added.
3. Exception: when the user's comment is a `reply_to` of a comment written by
   a tracker, it is directed to that tracker, which gets the full notice.
4. When the task's assignee is the user, nobody, or a pending
   `project_agent`, every tracker gets the full notice as today: there is no
   holder to answer.
5. Agent-authored comments go to every tracker in full. The notice adds who
   else was told: "user notified" (mentioned or watching), the other agents
   notified, or both, and asks the reader not to announce or forward the
   comment to them (#408).

Implementation: the existing `post_from_build_and_wake` path
(`notices.rs:247`) with the template chosen per recipient. Delivery keeps the
"never to the actor" and "one notice per write" rules.

### 3.8 Existing tasks

1. Closed and Done tasks: untouched.
2. Existing review children already have parents; they appear under their
   work tasks as soon as the SPA slice lands.
3. Open parentless tasks stay top-level by default. A one-time, reversible
   triage (slice 8) marks as `later` every open, parentless task that was
   created by an agent other than the coordinator, is not assigned to the
   user, is not watched, and has no unread ask. As built (#1232, review
   #1233), it also leaves a task in progress or in review, and a task with
   an unfinished sub-task. Each gets one `placed`
   event by Build with `by: "triage"`, so Promote undoes it and the timeline
   says why. Nothing else is rewritten.

## 4. MCP description text

The text as shipped in S4 (#1225, amended after review #1227). Where the
first draft of this section and the code disagreed, the code won; the
departures are listed at the end. Wording tests pin descriptions against
`notes/task_tools.md` and the delivery templates.

**`create_task`**

> File a Build task: a card on your project's board, not an entry in your
> harness's own task or todo list. Choose where it goes. A top-level task is
> one direct ask from the user: file one when the user asked for something
> and no task holds it yet. Work that serves an existing ask is a sub-task:
> pass `parent_task_id`. Something you noticed that nobody needs now is a
> later item: pass `later: true`, with `parent_task_id` when it belongs to a
> task. File nothing for a step you will finish in this turn; your own todo
> list is for that. With no parent, a task filed by the project's
> coordinator is top-level and one filed by any other agent goes to Later
> unless you pass `later: false`; the answer says where it went. It is
> filed, not started; assign it to start anyone on it, yourself included. On
> a sub-task, notify_user watches the top-level task instead, unless that
> task is finished. A question in the body alone does not ask the user; pass
> mention_user: true.

Properties:

> `parent_task_id`: The task this one is part of. Work for an ask goes under the ask; a cycle is refused.
>
> `later` (shared with `place_task`): Non-essential: the parent can be Done without it. It stays out of the board's top-level view until someone promotes it with `place_task`.

**`place_task`**

> Change where a task sits. `parent_task_id` makes it a sub-task of that
> task; `null` makes it top-level again. `later: true` marks it
> non-essential (the parent can be Done without it); `later: false` promotes it.
> Use it when you filed something in the wrong place or the user changes
> what is required. Name at least one.

**`link_task`**: `parent_task_id` adds "`parent_task_id` here is the older
spelling of `place_task`."

**`comment_task`**: after the first sentence:

> When the user comments on a task an agent holds, that agent answers. If
> you only track it, you are woken with a short notice that the comment is
> not for you; leave the answer to the holder unless the user replied to
> your comment.

and after the comment `notify_user` sentence:

> On a sub-task, notify_user watches the top-level task instead, unless that
> task is finished.

**`assign_task`**: adds "Assigning a sub-task to an agent does not put it in front of the user." Its `notify_user` adds "On a sub-task it watches the top-level task instead, unless that task is finished."

**`track_task`**: adds:

> A comment from the user on a task another agent holds arrives as a short
> notice that it is not for you; the holder answers it unless the user
> replied to your comment.

**`open_review`**: "Pass for_task_id naming the open, non-review task this work is for: the review becomes its sub-task, not a separate top-level task."

**Standing instructions** (`templates/notes/task_tools.md`) replace "Use
Build tasks to plan your OWN work too…" and "File a Build task for follow-up
work you find…" with:

> **Where tasks go.** One direct ask from the user is one top-level task.
> Everything that serves it is a sub-task under it (`parent_task_id`).
> Something non-essential is `later`: under its task when it belongs to one,
> parentless otherwise; it stays out of the board's top-level view until
> someone promotes it with `place_task`. Plan your own multi-step work as
> sub-tasks of the task you hold, assigned to yourself. File nothing for a step
> you finish this turn. When you are not sure whether something is an ask, it is
> a sub-task or later. A
> parentless task filed by an agent other than the project's coordinator goes to
> Later: when the user asks you directly in your thread and no task holds it
> yet, file it with `later: false`. Assign yourself any task you pick up that
> nobody handed you, too: assigning records the workspace and conversation you
> are working in onto the task, so what the work is and where it is happening
> stay together.
>
> **Who answers.** When the user comments on a task an agent holds, that agent
> answers. Other trackers get a short notice that the comment is not for them
> and do not reply unless the user replied to their comment.
>
> **Reaching the user.** The user follows top-level asks. Leave `notify_user`
> off for sub-tasks: `notify_user` on a sub-task watches its top-level task
> instead, unless that task is finished. A question on a sub-task uses
> `mention_user` on that sub-task.

`templates/project_agent.md` gains one paragraph:

> File one top-level task per direct ask the user gives you; break it into
> sub-tasks you assign. A review of a task is its sub-task: open it with
> `open_review` and `for_task_id`, never as a separate top-level task. A
> sub-task that only carries the `review` label counts as a required
> sub-task.

Departures from the first draft, and why (code at `239b3e908`):

- "Its assignee answers" became "an agent holds … that agent answers": with
  no agent holding and tracking the task, every tracker gets the full notice,
  and a `reply_to` naming a tracker's comment makes it that tracker's
  ("replied to your comment").
- `notify_user` on a sub-task watches the top-level task "unless that task is
  finished": a Done or closed ask the user is not already watching is not
  re-watched; the sub-task is.
- `open_review` names an "open, non-review task": `for_task_id` is refused
  otherwise.
- `create_task` keeps "harness's own task or todo list" (pinned by #190) and
  the shared `FLAG_SPLIT` wording stays on the templates.
- Nothing promises UI before it ships: no "Later list" (S6), no "shows on
  its parent" (S7); later work "stays out of the board's top-level view"
  (S5).
- A review filed only by the `review` label is a required sub-task (see 3.5).
- The note tells a non-coordinator agent to pass `later: false` when the user
  asked it directly (3.4.5).

## 5. Security checklist delta

New rows for `Task Security Checklist.md`, scored in the slices that add
them:

| # | Control | Verified by |
| --- | --- | --- |
| 11 | `parent_task_id` from `tasks.create`, `tasks.update`, `create_task` and `place_task` goes through the one `link_parent` check: same project, not itself, no cycle, depth ≤ 20; `null` detaches only the caller-project task | bridge tests per entry point, including a foreign-project parent and a cycle through a detach/re-attach race under the app lock |
| 12 | Aggregates and list selectors are scoped by `project_key` and the child index; a `parent_task_id` selector naming another project's task returns an empty page, not its children | store tests |
| 13 | Choosing full vs not-for-you words per recipient keeps the existing actor exclusion and session-generation checks (`current_service_agent`); only the holder, or the tracker a `reply_to` names, gets the full notice | notice tests with a reset conversation, a reply_to naming a tracker, and a reply_to naming the user's own comment |
| 14 | Triage writes only `later` and one `placed` event, by Build, and is idempotent across restarts | store maintenance test |

No new secrets, transport or filesystem surface.

## 6. Slices

Bridge first; every bridge slice is behind unadvertised capabilities, so it
merges and rolls alone. Each slice amends `ARCHITECTURE.md` (Tasks/MCP tools)
and `Tasks Spec.md` for what it lands.

### S1 — Bridge: `later` and placement writes

- **Scope:** `Task.later`; `placed` event kind; `tasks.create` and
  `tasks.update` params (`parent_task_id` set/null, `later`); MCP
  `create_task.parent_task_id`/`later`, new `place_task`; creator-role
  default for parentless agent tasks (3.4.5) with `placed` in the answer;
  `notify_user` on a sub-task watches the top-level ancestor (3.6.1);
  `tasks.subtasks` registered unadvertised; wire 3.43.0.
- **Files:** `tracker.rs`, `app/tracker/{mod.rs,edits.rs,tools.rs}`,
  `api/v1/tasks.rs`, `mcp.rs`, `mcp/waiting_on.rs` (allow-list),
  `api/mod.rs`, `fixtures/api/versions.json`.
- **Tests:** create with parent/later via RPC and MCP; detach; cycle and
  foreign parent refused through every entry; default placement by
  coordinator vs worker; ancestor watch; old record without `later` reads
  false; checklist rows 11.
- **Visible after:** nothing in the UI; agents can place tasks.
- **Waits on:** nothing.

### S2 — Bridge: reads, aggregates and selectors

- **Scope:** `subtasks` aggregate on summaries and `tasks.get`; `parent`
  digest on `tasks.get`; `top_level`, `parent_task_id`, `later` selectors on
  summary lists and scoped sync membership; `tasks.listSubtasks`
  unadvertised; parent invalidation already exists, extend it to `later`
  changes.
- **Files:** `store/task_summaries/{sql.rs,query_reads.rs,query_projection.rs}`,
  `app/tracker/{read.rs,bounded_detail.rs,query_selections.rs,sync_scopes.rs}`,
  `api/v1/tasks.rs`, `api/v1/sync.rs`.
- **Tests:** counts with required/later/review/closed children; selectors
  and cursors; project scoping (row 12); query cost test beside
  `query_projection_cost_tests.rs`.
- **Visible after:** nothing.
- **Waits on:** S1.

### S3 — Bridge: parent events and notices

- **Scope:** `subtask_added`/`subtask_finished` on the parent in the child's
  transaction (not unread, no notice); "all required sub-tasks done" notice to
  the parent's agent assignee (3.3.2); user comments give the holder the full
  notice and every other tracker a waking not-for-you notice, with the
  `reply_to` exception (3.7); new message template; inbox row `parent` digest (3.6.3).
- **Files:** `app/tracker/{notices.rs,notice_words.rs,activity.rs,inbox.rs}`,
  `tracker/summary.rs`, `templates/messages/`, `templates.rs`,
  `agent_message/golden/*`.
- **Tests:** a user comment gives the holder the full notice; the
  coordinator tracker is woken with the not-for-you words; a reply_to gives
  the replied-to tracker the full notice; a user-assigned or unassigned task
  gives every tracker the full notice; last required child Done notifies the parent
  assignee once; parent unread unchanged by child events; row 13.
- **Visible after:** the assigner is told user comments for the holder are not its to answer (live
  once rolled). Parent timelines show sub-task lines once the SPA names the
  new kinds (until then `trackerTimeline.js:173` prints the bare kind).
- **Waits on:** S1.

### S4 — Bridge: descriptions and standing instructions

- **Scope:** section 4 text in `mcp.rs`, `mcp/reviews.rs`,
  `templates/notes/task_tools.md`, `templates/project_agent.md`,
  `templates/project_worker.md`; wording tests; goldens.
- **Tests:** existing description/template consistency tests, updated.
- **Visible after:** agents file asks, sub-tasks and later items per the
  rules; reviews arrive as children.
- **Waits on:** S1 (params must exist), S3 (the "who answers" sentence must
  be true).

### S5 — SPA: board shows top-level tasks with progress

- **Scope:** advertise both capabilities (remove from
  `UNADVERTISED_CAPABILITIES`, the only bridge line); cached support record;
  Board/List default `top_level: true` with "Show sub-tasks" filter toggle;
  card progress bar and "3 of 5", "Done · 2 left for later", review stage
  chip, "Sub-tasks done" hint, "1 question for you"; expandable card children
  from a cached `parent_task_id` scope.
- **Files:** `taskSummaryQuery.js`, `trackerFilters.js`,
  `trackerBoardModel.js`, `trackerBoardRender.js`, `trackerTasksPane.js`,
  `trackerChips.js`, `bridgeApi/v1/index.js`, `bridge/src/api/mod.rs`.
- **Tests:** model tests for progress text; render-from-cache cold paint of a
  card with children; capability-absent flat board; browser test for the
  disclosure.
- **Visible after:** the board is the user's asks, each with progress.
- **Waits on:** S2.
- **As built (#1224), two departures from 3.3.2 and 3.5.3:**
  - The card shows how many review children are open ("Review open",
    "2 reviews open"), not a stage chip like "In review · Review #N
    approved". The parent's row carries `reviews_open`, not the children's
    verdicts, so the chip would need a read the board does not make. It
    can come later as a task-page or per-card read.
  - The "Sub-tasks done" hint stays until the parent is Done, not until it
    leaves its column. The row says only that every required child is
    Done; it does not say which column the parent was in then, so "left
    its column" cannot be told apart from a move it made before.

### S6 — SPA: task page sub-tasks and the Later list

- **Scope:** Sub-tasks section (required, Later collapsed, reviews), Add
  sub-task, Mark later / Promote / Detach; parent breadcrumb; new timeline
  event words (`placed`, `subtask_added`, `subtask_finished`); Later tab in
  the Tasks pane (`later: true`).
- **Files:** `trackerTaskPage.js`, `trackerTaskRender.js`,
  `trackerTimeline.js`, `trackerLinks.js`, `taskWorkReview.js`,
  `trackerTasksPane.js`, `taskActions.js`.
- **Tests:** cold paint from cached detail; optimistic place/promote with
  rollback; capability-absent hides controls.
- **Visible after:** the user can break a task down, see and promote later
  items.
- **Waits on:** S5 (capability flip), S3 (event kinds).
- **As built (#1228):**
  - Files differ from the list above. The section lives in its own modules
    (`taskSubtasksPage.js`, `taskSubtaskSectionRender.js`,
    `taskSubtaskActions.js`), and the timeline words are in
    `trackerSubtaskWords.js`. The Later tab is `trackerLaterView.js` /
    `trackerLaterRender.js`, with a `later` view in `trackerPaneChrome.js`
    and `router.js`. `trackerLinks.js`, `taskWorkReview.js` and
    `taskActions.js` are unchanged.
  - The section's reviews are the page's existing reviews row (the detail's
    `linked_reviews`), moved from the header into the section when the
    bridge has sub-tasks. Review children are left out of the required and
    Later lists.
  - Detach and Promote keep the child's row in every cached list and change
    its fields. A write that is positive-only does not own list membership,
    so the section and the Later tab drop the row by reading its fields.
  - Add sub-task is not optimistic. A child cannot be drawn before the bridge
    numbers it, so the answer is written into the lists as soon as it arrives.
  - The section's progress bar counts the rows it draws once a child list
    has been read. Before that it uses the detail's `subtasks` counts. Without
    this, the bar kept the detail's stale count after each placement until
    the next `tasks.get`.
  - The Later tab is offered only on the project's Tasks pane. A workspace's
    narrowed tab has no Later list of its own. The filter bar is hidden on
    the tab, because status, label and assignee filters do not apply to the
    `later` selector. The tab reads the project's whole cached list until
    the `later: true` scoped list lands, and holds that scope only while it
    is drawn.

### S7 — SPA: Needs you and inbox from the parent

> On a bridge with `alerts.v1`, the parent page and Needs you list the sub-tasks'
> open alerts, one row each, instead of the asks below (#425). See the
> [Alerts and Levels Contract](<Alerts and Levels Contract.md>).

- **Scope:** inbox row "#parent › #child" from the row's `parent`; parent
  page "question for you" links.
- **Files:** `watchedTaskRows.js`, `inboxView.js`, `trackerAttentionModel.js`.
- **Tests:** row text from cache; parent link opens the child.
- **Visible after:** a sub-task question is legible from the ask.
- **Waits on:** S3, S5.
- **As built (#1229), departures:**
  - Summary list rows carry `links.parent_task_id`, not the `parent` digest
    (only `tasks.get` and the bridge's watched-task feed rows have it). Watched
    inbox rows therefore resolve the parent from the cache: the cached
    detail's digest when it matches the list's `parent_task_id`, else the
    parent's own row in the same cached list. Neither cached, no prefix.
    Feed `tracker_task` rows use their `parent` digest directly; one
    `taskRowName` rule names both.
  - `inboxView.js` is unchanged: the name flows through `entry.name`.
  - The parent-page links live in a stable-keyed rail slot
    (`[data-task-subtask-asks]`), filled by `taskSubtaskAsks.js` from a scoped
    sync of `{parent_task_id, attention_rule: "asked"}` — the same bridge fact
    `asks_open` counts. It touches two S6 files: `trackerTaskRender.js` (the
    slot, as the first rail part of the task and review pages) and
    `trackerTaskPage.js` (one mount, `sync` per paint, `dispose`).
  - The Dashboard's Needs you child rows and the parent-page rows use
    `taskSubtaskAskRender.js` (#1426). Child titles already come from the
    cached list rows. Visible mentions use ordinary task-detail reads to
    fill missing or older timelines, and the preview paints from the cache.
    Unread activity appears on the corresponding task's link in Needs you.
    Other Dashboard tabs keep the selected-family total.

- **Task page redesign (#1433):** A compact strip shows progress and up to
  three asking children. Show all opens the Sub-tasks sheet, with Open, Done
  and Later filters, review links and the existing sub-task actions. Tasks
  without children can open the sheet through More task actions. Work task
  headers show their linked reviews or workspace review request. The strip
  and sheet share the same cached child rows and ask context.

### S8 — Bridge: one-time triage of open parentless tasks

- **Scope:** 3.8.3, as a once-only store maintenance step at boot recorded
  in `meta`, beside `end_tracking_on_finished_tasks`.
- **Files:** `store/tracker.rs` (beside `end_tracking_on_finished_tasks`, line 185),
  `app/tracker/activity.rs`.
- **Tests:** selection rule; idempotence; Promote restores; row 14.
- **Visible after:** the board loses the backlog of stray agent tasks; they
  are in Later.
- **Waits on:** S5 (so the Later list exists when items move there), and
  Zech's yes (decision 3).
- **As built (#1232), departures:**
  - The event shaping is on `Task` in `src/tracker.rs`
    (`is_stray_agent_filing`, `triage_into_later`, `TRIAGE_PLACEMENT`),
    beside `end_tracking`, not in `app/tracker/activity.rs`: the store step
    runs off the app lock and cannot reach app code. The step itself is
    `Store::triage_parentless_into_later`, called from `load_stored_tasks`
    right after `end_tracking_on_finished_tasks`; both now share one
    `once_per_store` marker helper.
  - "The coordinator" is read from the store alone: any stored owner's
    `pinned_agent_id`, or a creator the task's `identities` record with
    `project_role: coordinator`. Either keeps the task on the board. A pin is
    matched by id, not by project, so one project's coordinator filing in
    another is not triaged.
  - "No unread ask" is `attention_asked` in `tracker_task_query_facts`, the
    fact S7's `asks_open` counts. In practice it implies watched or assigned
    to the user, so it adds a safety check rather than new exclusions; the
    test sets it directly to hold each check on its own.
  - Tasks filed by Build, and tasks already in Later, are left alone, with
    no event.
  - Review #1233: the triage takes only true backlog. A task in progress or
    in review stays on the board, and so does a task with an unfinished
    sub-task (open and not Done; read from every open child's
    `links.parent_task_id`). A parent whose sub-tasks are all finished is
    backlog like any other.

## 7. Zech's decisions

Each has a lenient default the slices assume.

1. **Parentless tasks from agents other than the coordinator go to Later by
   default** (3.4.5). Alternative: everything parentless is top-level and
   descriptions alone steer. Default: Later, with `later: false` to override.
2. **Parent column stays manual**, with an assignee notice and card hint when
   required sub-tasks are all done (3.3.2). Alternative: auto-move to In
   review/Done. Default: manual.
3. **One-time triage of existing open parentless agent tasks into Later**
   (S8). Default: yes, reversible by Promote. Say no and S8 is dropped.
