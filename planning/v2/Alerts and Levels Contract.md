# Alerts and Levels Contract (3.69.0, `alerts.v1`)

The contract for #422. It replaces Watch, `mention_user` and `notify_user` with
one level per agent and task, and with explicit alerts.

| Who | Builds |
| --- | --- |
| #423 | This document, the wire types, verbs, event, fixtures. All withheld until #426. |
| #424 | Storage, migration, lifecycle, Build's own alerts, counts, phone. Turns the capability on. |
| #425 | The app. |
| #426 | Agent tools, rerouting, mention removal. |

Types: `bridge/src/alert.rs`, `bridge/src/api/v1/alerts.rs`. Fixtures:
`fixtures/api/v1/{alerts.*,conversation.set_level,tasks.set_level,events}.json`
and `fixtures/api/alerts/{agent-tools,rules}.json`.

Three goals decide anything unclear below. Asks climb the chain of agents, one
agent's decision at a time, until the user has them or an agent has their answer. No ask adds a task
to the ones the user follows. The user can read an alert, leave, and find their way
back to it, because they decide when it is dealt with.

## Levels

| Level | Reaches the user | Goes to the owner |
| --- | --- | --- |
| `messages` | messages or comments, and alerts | nothing |
| `alerts` | alerts | messages or comments without an alert |
| `muted` | nothing | everything |

- **Stored** on the agent record and the task record, in place of `watched`, with who
  set it: `user`, `agent` (asked for at creation) or `build` (a starting or migrated
  level). Picking `muted` on something already muted makes it the user's choice.
  `level_set_by` is not on the wire.
- **On the wire** as optional `level` on agent digests, task records, task
  summaries and tracker rows. Absent means the bridge has no levels.
- **The place decides.** A comment follows its task's level. A thread message
  follows its agent's level. A muted agent's ask on a task at `alerts` reaches the
  user. The one exception is an agent on
  [a muted task that it, or an agent below it, owns](#an-agent-at-or-above-the-tasks-owner).
- **Raising an alert never changes a level** and never makes a task followed.
  Nor does commenting on or reading one.
- **Assigning a task or review to the user moves it to `messages`**, set by `build`,
  unless the user picked its level. Handing it on leaves the level where it is.
- **Otherwise only the user changes a level** after creation. An agent sets one only
  on what it creates.
- **Followed** means a task at `messages`. Lists and filters that ask for watched
  tasks return those. The app's Inbox lists tasks at `alerts` too (#578).

| Created | Starts at |
| --- | --- |
| By the user (agent, chat or task) | Their pick. The picker starts on `messages`, and an omitted `level` means that. |
| Project agent | `messages` |
| Agent, by an agent | `muted`, unless the creating agent sets `level` |
| Task or review, by an agent | `muted`, unless the creating agent sets `level` |
| Task, by Build | `muted` |
| Task or review created for the user to do or decide | `messages`, unless the user picked a level |

A sub-task has its own level and inherits nothing.

## Alerts

An alert is an `update` (something important happened) or an `ask` (the raiser
needs an answer). It is attached to one thread message or task comment, or raised
by Build with no message.

| Field | Meaning |
| --- | --- |
| `id`, `revision` | `revision` rises across the device. A client keeps the higher copy. |
| `kind`, `state` | `update`/`ask`; `open`, `answered`, `cleared`, `withdrawn` |
| `source` | The agent and message, or the task and comment. It never changes. This is what a link opens. |
| `place` | Where its bubble counts, [unless that place is muted](#the-panel-bubbles-and-needs-you): project, workspace, then either one agent, or the task and its parents, nearest first |
| `title`, `text` | The agent's name or task's title, and one line of at most 200 characters |
| `options`, `selection` | At most six options, `single` or `multi`. Both absent on an update or a free-text ask. |
| `raised_by`, `holder` | Who raised it, and who has it now: `user`, or one `agent` |
| `snooze` | Optional on the user's copy. `{until}` holds a UTC RFC3339 timestamp or explicit null for indefinite. Absent or expired means active. |
| `surfaced` | Optional. The agents that [passed it up](#climbing-the-chain), in order: `agent_id`, `name`, `note` when one was given, and `at`. Left out when nobody did. |
| `detached` | Only when `source` can no longer be opened. Its `body` is the whole message, if there was one. |
| `created_at`, `resolution` | `resolution` holds who, when, option ids, `text`, and a fixed `reason` when withdrawn. `text` is the custom answer, or why an agent cleared it or took it back. |

The alerts table is the truth. The `alert` field on a thread message or task
comment is filled in when that record is read, and is not stored in it.

### Answering

| Ask | Accepts |
| --- | --- |
| No options | Text |
| `single` | One option, or text |
| `multi` | One or more options, text, or both |

Text is at most 4,000 bytes. An update cannot be answered, only cleared.

### How an alert ends

| What happens | Result |
| --- | --- |
| The user answers | `answered` by the user |
| The user clears | `cleared` by the user |
| The owner answers or clears, while it holds the alert | `answered` or `cleared` by that agent |
| The raising agent takes it back | `withdrawn`, `by_raiser` |
| Build's own condition is over | `withdrawn`, `condition_ended` |
| The **user** removes the agent whose thread it is in | `withdrawn` by the user, `agent_removed` |
| Another agent, or automatic cleanup, removes that agent | Stays open, with whoever holds it |
| It is opened, scrolled past, or its thread or task is read | Stays open |
| Anybody comments, or sends an ordinary message | Stays open. The words still reach the agent. |
| Its task moves to Done or Closed, or reopens | Stays open |
| Its level changes, it is snoozed, or the bridge restarts | Stays open |

Resolved alerts stay in history on their message or comment. A removed agent's
alerts **on tasks** always stay open, because the task is still there.

**Removing an agent.** What counts is who asked for the removal. The user deleting a
workspace or project removes its agents, so it withdraws the alerts in their threads.
An agent deleting a workspace, or Build cleaning one up, does not.

An alert that stays open can outlive its thread. The transaction that removes the
thread then copies the whole message into `detached.body`, and drops from `place` any
row that is gone. No Inbox row could explain a bubble for it, so it has none (#578) and
stays in Needs you. Its row there links nowhere. It
expands in place, with the full message, options, custom answer and Clear.
`fixtures/api/alerts/rules.json` has each kind of removal as a tested case.

### First resolution wins

- `alerts.answer` and `alerts.clear` carry an `operation_id`. The resolution and
  its outgoing notice commit in one transaction.
- `applied: true` means this operation resolved it, now or on an earlier try. A
  retry repeats the answer and sends nothing twice.
- `applied: false` returns the alert as someone else resolved it. That is not an
  error: the app shows the standing answer and who gave it.
- An agent gets an ended alert back only if it raised it, passed it up, or was holding
  it when it ended. Any other agent is told the alert is unknown, as for an id that does
  not exist.
- The bridge serialises the user, the owner and the raiser on the same row. The
  loser's answer is not delivered.

### Telling the raising agent

| Ask or update | What the agent gets |
| --- | --- |
| Ask in a thread | The answer as a reply in that thread, through `post_option_reply` and `answers_options_of` |
| Ask on a task, active or finished | One Build notice with the task, the ask, the answer and who gave it |
| Ask cleared | One notice: dismissed without an answer, by whom, and the reason if one was given |
| Update cleared | Nothing |
| Its own withdrawal | Nothing |

**Task answers in chat (#806).** When the user answers, the raising agent's
chat shows the chosen labels and custom text as a reply. The question links
to the task comment. The reply moves the chat in Inbox just like a user's
answer to a thread ask. The agent still receives one Build notice. Other
agents' answers, forwarded endings and dismissals remain activity.

**Finished tasks.** Done and Closed refuse comments, so an answer on a task is
never a comment. It lives in `resolution` and appears in `get_task`. The app draws
an answer row at the time it was given, with a quote linking to the question.
A summary under the original comment links back to the answer.
Answering works the same on an active and a finished task. The task keeps its
status, and the notice says the task is finished and that the answer does not
reopen it. The agent decides whether to reopen it or file
follow-up work.

**The reason on `clear_alert`** is stored in `resolution.text`, with the same 4,000-byte
limit as an answer. It is shown with the ended alert and is in the notice to the agent
whose ask was dismissed, or to the agent holding an alert its raiser took back. The
app's Clear sends none.

### Telling the agent that holds it

An owner may have raised its own ask about an alert it holds, and an agent that passed
one up may be waiting to hear how it ended. So **whenever somebody
else ends that alert or takes it away, the holder gets one notice**, saying what
happened and to withdraw any ask it raised about it:

| What happened | The notice says |
| --- | --- |
| The user answered | The answer |
| The user cleared it | Dismissed without an answer |
| The raiser took it back | That, and the reason if one was given |
| The user removed the agent whose thread it is in | That |
| Build's condition is over | That |
| The user unmuted the agent or task | The user has it now |

- **Each agent that passed the alert up gets one notice when it ends**, with the answer
  or how it ended, and nothing to relay. The words are `passed_up_ended`. One that was
  removed meanwhile is not told, and nothing fails.
- One change that takes several alerts from a holder sends it one notice listing them.
- An agent is not told of what it did itself. A holder that was removed is not told.
- Withdrawing its ask tells that ask's holder in turn, so a whole chain is cleaned up.
- An agent due this notice and the raiser's gets only one, with the answer in it.
- The rule is `AlertHolder::told_when_taken`, and its cases are `held` in `rules.json`.
  The wording is `no_longer_held` in `agent-tools.json`.

**If the raiser is gone**, the notice goes to its owner (below), which is told
whose ask it was. The answer is recorded either way. An owner that gave the answer
itself is not told.

Every answer and dismissal wakes the agent that gets it. The notice uses the
durable notice outbox, so a restart neither loses nor repeats it.

## Rerouting

**The owner** is found when the item is posted:

1. For an agent, the agent in `created_by`. For a task, the agent that filed it.
2. If there is none, or it is removed or unavailable: the project agent.
3. For the project agent's own thread, or when the project agent is unavailable:
   nobody.

An item goes to one owner and stops. The delivery is a Build notice, which is
never rerouted. The owner's own level does not matter. Every rerouted item wakes the
owner.

"Message" below also means a comment without an alert.

| Place | Message | Update | Ask |
| --- | --- | --- | --- |
| `messages` | user | user | user |
| `alerts`, has an owner | owner | user | user |
| `muted`, has an owner | owner | owner | owner |
| `alerts`, no owner | stays in the thread or task, silent | user | user |
| `muted`, no owner | stays in the thread or task, silent | user, no push | user, no push |

This is who gets an item when it is posted. An alert its holder passes up goes on as
below.

### Climbing the chain

An owner that gets an ask does one of three things:

1. **It has an answer from the user that covers the case:** it answers the ask.
2. **It does not, and the user can answer the question where it was asked:** it passes
   the alert up with `surface_alert`.
3. **It needs the user in its own conversation, or the question needs rewording or
   combining with others:** it raises its own ask in its own thread, linking the
   original (`#12/c/<comment-id>` for a task, `@agent:<agent-id>` for a thread). Once
   that is answered, it answers the alert it holds.

Nothing is passed up unless the agent holding it decides so. The tool descriptions and
notices say all this, in `agent-tools.json`.

**Passing an alert up** (#579) works for an ask or an update. It stays the same alert:
`id`, `source`, `raised_by`, `text` and `options` do not change. Only the holder
does, and the agent is added to `surfaced`. `place` is that of `source`.

| The agent passing it up | Who has it next |
| --- | --- |
| At `messages` or `alerts` | The user, with the usual push |
| `muted` | Its owner, which is woken and can answer it or pass it up again |
| `muted`, with nobody above it | The user, without a push |

- **It only moves towards the user.** The agent that raised it, the one whose thread it
  is in, and any that already passed it up are skipped.
- **It stays where it was asked.** The bubble, Inbox row, panel, push link and Needs
  you row belong to `source`. Parent tasks include the same alert in their panels
  and bubble totals. The agents that passed it up show nothing for it.
- **`note`** is one optional line of at most 200 characters. The panel shows it under the
  question, with the name of the agent that wrote it. It is never part of `text`. An agent handed
  the alert reads it quoted and escaped, as that agent's note and not an answer from the
  user.
- **The answer goes straight to the agent that asked.** So do a dismissal and a
  withdrawal. Each agent that passed it up [is told](#telling-the-agent-that-holds-it).
- **Refused** for an agent that does not hold the alert, and when `source` can no longer be
  opened. There is no conversation to show it in then, so the agent raises its own ask.
- The new holder, `surfaced` and the notices commit together. Whichever commits first of
  this, an answer, a withdrawal and a level change stands. A retry, or passing up an alert
  that has ended, returns `applied: false` and does nothing. An agent the ended alert
  never concerned [is refused](#first-resolution-wins).
- An app that does not know `surfaced` still shows the alert in the panel and Needs you,
  and answers it. No wire version changes.

The rule is `AlertSurfacing`, and its cases are `surfacing` in `rules.json`.

### An agent at or above the task's owner

Handing over an alert must move it towards the user. On a muted task it would not when
the raiser **is the task's owner**, or **is above the owner** in the chain. The alert
would come back to the raiser, or go down to an agent that can only ask back up. This
is common: the agent that did the work files the review, and the project agent asks
about it there.

"Above" is the owner's owner, and so on, found by the same three steps as the owner. The
project agent is above every other agent.

The alert then counts as raised in the raiser's own thread:

- That agent's level and owner decide who holds it.
- `source` stays the comment, so it still links to the task, and the answer notice
  names the task.
- `place` names the agent and no tasks. The panel in the agent's thread shows it, and
  so does the task's.
- Later changes to the agent's level move it. If the task leaves `muted`, or the agent
  is removed, it counts on the task again.
- An alert already open when the task becomes `muted` follows the same rule.
- Once an agent passes it up, `place` is the task again, because it shows where it was
  asked.

Plain comments do not change. The filer still gets one from an agent above it, and its
own is handed to nobody.

### Agents on the task

Levels decide what reaches the user and what is handed to the owner. They never change
how agents talk to each other: a task's holder, its trackers and anyone a comment
addresses get the same notices as today, at every level. An agent that would be told
twice, such as an owner that also tracks the task, gets one notice.

### Cases

`fixtures/api/alerts/rules.json` holds these as tested cases, with chains of two muted
agents, a chain ending at the project agent, and raisers at, above, below and outside
the owner's chain. The rules are
`AlertRouting` and `CommentDelivery` in `bridge/src/alert.rs`.

| Case | What happens |
| --- | --- |
| Muted agent comments on a task at `alerts` | The task decides: alert to the user, plain comment to the task's owner |
| Agent at `messages` comments on a muted task | Everything goes to the task's owner |
| Muted project agent raises an alert | Nobody owns it, so the user holds it. It shows in the panel and Needs you, without a bubble or a push. |
| Task the user filed, then muted | No agent filed it, so the project agent gets it |
| Owner already gets the comment as the holder, a tracker or an addressee | One notice, not two |
| The user's own comments and messages | Never rerouted |
| Build's own alert on a muted place | Goes to the owner |
| Build's notices and task events | Never rerouted; their audiences do not change |
| Owner is removed while holding open alerts | They move to the next owner by the same rule, which is woken with one notice listing them, or to the user without a push |
| Owner is stopped but can be started | The notice waits and wakes it, like any message |

**Level changes with alerts open:**

| Change | Open alerts |
| --- | --- |
| To `muted` | Move to the owner, which is woken with one notice listing them. With no owner they stay with the user. |
| From `muted` | Unresolved ones return to the user. One push says how many, not one each. The owner [is told](#telling-the-agent-that-holds-it). |
| Between `messages` and `alerts` | No change |

**After an alert was passed up,** the last agent that did so decides who has it, not the
level of `source`. These are `surfaced_later` in `rules.json`:

| Change | While an agent holds it | Once the user holds it |
| --- | --- | --- |
| The source leaves `muted` | The user has it, and the holder is told | No change |
| The agent that passed it up leaves `muted` | No change: it was already handed on | No change |
| The agent that passed it up is muted | No change | No change |
| The agent that passed it up is removed | No change | No change |
| The agent holding it is removed | The next owner above has it, or the user | Does not apply |
| The source is removed | It becomes [detached](#alerts), like any other | The same, with no bubble or Inbox row |

**Once the user holds it, it stays with them until it ends.**

Messages sent before a change are not rerouted or replayed. The level change and
the new holders commit together. An answer racing it applies if it commits first;
an owner that lost the alert is refused and told that the user has it.

**The owner's powers.** While it holds an alert it may answer or clear it, if the user
has already given it an answer that covers the case. The app shows the user no alert
an owner holds (#578), so they answer it only after it reaches them. The bridge still
accepts the user's answer to it, as from an older app.

**The seam for #426.** #424 puts one function between raising an item and
delivering it: `AlertRouting::route` for alerts, `CommentDelivery::agents` for comments
and the same shape for thread messages. Until
#426 lands it always returns the user, without a push when the level suppresses
the item. Nothing is lost in between.

## Alerts Build raises

Build raises these on the agent or task, with `raised_by: build` and a
deterministic id, so a restart or a repeat raises nothing twice. They follow the
level of their place, like any other.

| Condition | Kind | Place | Ends by itself when |
| --- | --- | --- | --- |
| An agent crashed | update | agent | it runs again |
| An agent failed to start | update | agent, or the task when there is no agent | it starts, or the task is reassigned |
| Usage is exhausted | update | agent | a turn succeeds, or the agent changes model or account |
| A review could not be delivered | update | review task | it is delivered, or the review closes |

- **An assignment raises no alert** (#533). A task or review assigned to the user is
  at `messages`, so it comes up unread in their Inbox and the phone hears of the
  assignment once. A task whose level the user picked follows that level instead.
- An agent that needs an answer on assigned work still raises its own ask.
- These replace the terminal failure comment only as a signal. The comment stays.

## The panel, bubbles and Needs you

**One cached collection.** The app caches every open alert, from `alerts.list` and
`alerts.changed`. The panel, the bubbles and Needs you are all computed from it, so
they paint offline and never disagree. Rows carry only `level`.

- **Panel.** Above the composer in an agent's thread, a task's chat and its page,
  finished tasks included. It shows open alerts the user holds whose `source` is
  that task or any descendant, or whose `place` names that agent. A descendant's
  number opens its original comment in the same view. Answers stay on that task.
- **An alert an agent holds is hidden from the user everywhere** (the user's rule,
  #578): no panel, even on the muted task or agent that raised it, no Needs you row,
  no bubble, count or push. Its message or comment stays in the conversation as plain
  text, with no controls and no open-question mark. It appears as soon as the user
  becomes its holder. The agents' tools see it as before.
- **Finished tasks** hide the composer but keep the panel, and answering there works.

**Muted means no bubble** (the user's rule, #578), except for an alert passed up to the
user (below). An alert counts in bubbles by the
level of its own place: the agent `place` names, else the first of its `task_ids`. On
a muted place it counts nowhere: no row, project, workspace, device, Inbox icon or app
icon. `source` does not matter, so an alert placed on an agent's thread counts by that
agent, even when it was raised on a muted task. One the user still holds there, such as
a migrated one or one with no owner, stays in its panel and Needs you. Until the app
knows a place's level the alert counts, and the app reads that level at once.

**An alert passed up to the user shows at its source, muted or not** (the user's rule,
#579). The app knows it by `holder: user` and a `surfaced` that is not empty.

- It counts in bubbles, and its agent or task gets an Inbox row in Unread, finished or
  not. The row goes when the alert ends in any way.
- The level stays `muted`, so the row brings no messages, unread number or pushes, and
  does not make a task followed. A level the user picks meanwhile decides from then on.
- It is one alert, so a project, a device and the Inbox icon count it once.
- Without `surfaced`, an alert the user holds on a muted place is one no agent could take.
  It still gets no bubble or row.

**A bubble** at any row counts the open alerts held by the user, passed up or on a place
that is not muted, whose `place` includes that row, and shows the first of:

1. Orange "?" when any is an ask.
2. "!" in the green bubble when any is an update.
3. The unread number.

| Where | Alerts counted | Unread number |
| --- | --- | --- |
| Agent row | whose `place` names it | its thread, at `messages` |
| Task row | the task and every sub-task beneath it | as today, at `messages` |
| Workspace | its agents, and tasks held by an agent there | as today |
| Project | every such alert in the project | as today |
| Device, Inbox icon, app icon | every such alert | as today |

- `place` is computed by the bridge. Reassigning or reparenting a task sends its
  alerts again with the new one.
- **Finished tasks and reviews count for alerts**, though not for the number.
- **Every "?" and "!" has a row that explains it** (#578). The Inbox lists every agent
  and task at `messages` or `alerts`, and a muted one while an alert passed up from it is
  open. An open alert puts its row in Unread. A
  finished one follows the rules for finished rows, except that an open alert brings it
  up. Only a filter hides that row.
- A place below `messages` adds nothing to the number.
- Reading clears the number. "!" and "?" stay until the alert ends.
- The phone's app icon can show only a number: unread items plus open alerts held by
  the user, counting a message that is both once.
- Accessible names say the kind and count: "2 questions", "1 update", "5 unread".

**Needs you** lists every open ask, then every open update, newest first, that the
user holds. That includes muted places and finished tasks. Each row
opens `source` at that message or comment, with the alert focused in the panel. A
`detached` alert is read and answered in the row instead.
Opening it does not remove it. Nothing else puts a row in Needs you.

### Snoozing an alert (#748)

- Only the user holding an open ask or update can snooze it. The change belongs
  to that alert ID and survives a restart. It changes no holder, level, unread
  message or pending ask. An agent gets no notice, sees no snooze and can still
  withdraw the alert. Answering, clearing or withdrawing ends the snooze.
- Each time an agent chat, task chat or task page opens, including on reload,
  it starts as a pill without animation if every open alert is snoozed,
  individually or through its source. The first open alerts in the cache
  decide this, even if they arrive later. A link to a specific alert opens
  that card. A saved draft stays behind the pill until the reader opens it.
  The panel then stays open through redraws and remounts during that visit.
- A new active ask or update during a visit expands the pill once and shows
  that alert. This works whether the reader folded the panel or a snooze did.
  Expansion uses the usual motion, respects reduced motion and leaves the
  composer's focus, text and selection alone. An open panel keeps the reader
  on their current alert. Refilling the cache, editing an alert, receiving a
  snoozed alert or reaching its deadline leaves the pill folded.
- Active alerts come first. Snoozing the current alert shows the next active
  one or folds the panel if none remain. A snooze that arrives while an answer
  field has focus leaves it open. Reopening restores any draft and keeps the
  panel open through confirmation.
- The folded pill shows only a symbol and count. It counts active alerts as
  usual or, when all are snoozed, turns grey and counts them all. Its accessible
  name includes the snoozed count in either case.
- The expanded card and message mark use grey and say “Snoozed”. All actions
  remain available. The time is in the reader's local time. Beside Clear, Snooze opens
  the row presets for 1, 6 or 12 hours, tomorrow at 9 am or until unsnoozed.
  Unsnooze replaces it in place. If a whole chat or task is snoozed, the
  panel names that source and Unsnooze acts on it. When both apply the user
  can lift each independently.
- While either snooze applies, the alert contributes nothing to Inbox placement,
  counts, bubbles, Needs you, the Tasks dashboard, title, app icon or voice
  announcements. Other reasons to list the row still apply. A snoozed task
  leaves its own alerts out of its parents' bubbles but keeps them in their panels.
  Its sub-tasks keep their own settings.
- Every device compares its clock with the end and repaints at the deadline
  and on resume. Nothing is queued for replay. A detached alert has no panel
  where an indefinite snooze could be lifted. Detaching clears an indefinite
  snooze so the alert stays reachable through Needs you. Timed snoozes expire
  as usual.

## Phone notifications

| Level | Sends |
| --- | --- |
| `messages` | What a watched agent or task sends today, and alerts |
| `alerts` | Alerts only |
| `muted` | Nothing, except an alert [passed up](#climbing-the-chain) to the user |

- A message carrying an alert sends one notification. The alert's text is the body.
- It opens `source`, or Needs you when the alert is `detached`.
- An alert that ends takes its notification down where the platform allows.
- A resolved alert, the user muting it and a snooze suppress an unsent one.
- Every event kind in `app/board/agent_push.rs` is sent at `messages`. RunFailed,
  RecoveryFailed and usage failures become Build's alerts, so they are not sent
  twice.

## Thread statuses

- `Waiting` requires an ask: attached to the message, or already open and raised by
  this agent, in the thread or on a task.
- `Blocked` goes to the owner, whatever the level. If the level also shows messages
  to the user, they see it too. With no owner, Build attaches an ask with no options.
- `Complete` and `Working` need no alert.

## Wire

The original verbs require `alerts.v1` (3.69.0). Single-alert snooze also
requires both new verbs in the greeting (3.84.0). An older bridge keeps its
existing panel without this picker.

**3.69.0 follows #410's 3.68.0 on hosted `dev`.** #462 may number it again when the
release is put together.

| Verb | Does |
| --- | --- |
| `alerts.list` | One bounded page, newest first. Filters by project, agent, task and state; open ones by default. |
| `alerts.answer`, `alerts.clear` | Resolve one. Returns `{alert, applied}`. |
| `alerts.snooze` | `{alert_id, until}` requires an explicit null or a future RFC3339 time. Replaces any existing end. Returns `{alert}`. |
| `alerts.unsnooze` | `{alert_id}` removes a snooze if present and returns `{alert}`. |
| `conversation.set_level`, `tasks.set_level` | Set a level and move its open alerts |

- `level` is also an optional parameter on `agent.add`, `tasks.create` and
  `workspace.ensure_conversation`.
- **`alerts.changed`** `{project_id, revision, alerts, truncated}` carries each
  changed alert whole. Past 50, `alerts` is empty and `truncated` is true: list the
  project again.
- **Resuming.** After a reconnect the app lists open alerts through to the last page.
  It replaces its open set with the result, except copies newer than the list's
  `revision`.
- **Optimistic writes.** The app marks an alert resolved at once and keeps the draft.
  On failure it reopens it with the draft. On `applied: false` it shows the standing
  resolution. Snooze changes preview immediately against the cached revision.
  A refusal removes the preview. Later revisions from another device win.
- A page of `alerts.list` can stop short of `limit` to stay within the reply bound.
- `alerts.list` is classed as an app-lock read. #424 should move it to a SQL read.

**Turning it on.** `ALERTS_ENABLED` in `api/v1/alerts.rs` is one switch for the
capability, verbs and event. While it is off every verb, and any creation that names
a level, refuses with `unsupported_feature`. #424 fills in the handlers. #426
adds the agent tools and the owner's notices, and turns it on.

**#424 is not released without #426 and #427.** Were the switch turned off
again, a question on a muted task would be held by the user but no app would show it
as an alert. No level is raised to make up for that.

## Migration

| Today | Becomes |
| --- | --- |
| Watched agent | `messages` |
| Unwatched agent | `muted`, set by `build` |
| Watched task | `messages` |
| Unwatched task | `muted`, set by `build`; set by `user` if its latest watch event is the user's own `unwatched` (#559) |
| Comment with `ask_pending` | Open ask, no options, held by the user, even on a task that becomes `muted` |
| Newest unanswered message offer in a thread | Open `single` ask with its options |
| Older offers, answered or dismissed asks | Nothing; history stays as it is |
| Unfinished review or task assigned to the user | `messages`, set by `build`, unless the user picked its level. Once per store (#533). |
| Build's open ask on assigned work, from an older bridge | Withdrawn, and no agent is told |

- **No push** for anything migrated, and nothing is handed to an owner. An alert
  migrated from a muted agent or task stays with the user, in its panel and
  Needs you, without a bubble. Its next level change follows the normal rules.
- Ids derive from the comment or message id. The backfill runs in checkpointed
  batches, like `task_asks_backfill`, so a restart repeats nothing.
- **Going back to an older bridge and forward again** loses no question. An older
  bridge writes no alerts, so every open compares what is pending with what is open:
  a pending ask or newest offer without an alert gets one, an ask or a condition that
  ended is closed, and moved or renamed sources are routed again. All of it is as
  silent as the backfill, and it writes nothing when there is nothing to do. A plain
  reply to an offer does not name it, so that alert stays until the user clears it.
- `is_stray_agent_filing` tests `!watched` today. It becomes `level != messages`.

### Old app, new bridge

| Old | Behaves as |
| --- | --- |
| `watched` on an agent | true at `messages` and `alerts` |
| `watched` on a task | true at `messages` only |
| `conversation.watch`, `tasks.watch` | set `messages` |
| `conversation.unwatch`, `tasks.unwatch` | set `muted`, as the user's choice |
| `mentions_user`, `ask_pending`, `has_pending_asks` | Derived from open asks on comments that the user holds |
| `tasks.dismiss_ask` | Clears that alert |
| Option buttons on a message | `options` is still written, and an option reply answers the alert |
| `unread_count` at `alerts` | Counts open alerts the user holds, so the row still shows a number |

- A comment no longer settles an ask, so an old app shows it until Dismiss. The
  comment still reaches the agent.
- An old app cannot show a task ask's options. It shows the comment, which should
  read well alone.
- A task at `alerts` looks unwatched there, so the old app offers only Watch.
- The old names stay advertised until the next major version.

### New app, old bridge

Without `alerts.v1` the app keeps Watch, mentions, Dismiss, the numeric bubble and
today's Needs you for that device. Levels are hidden. Two devices can differ in one
app, so this is checked per device, from the cache.

## Agent tools

Shapes and wording are in `fixtures/api/alerts/agent-tools.json`, and its examples
run through the bridge's own check.

| Tool | Change |
| --- | --- |
| `post_thread_message`, `comment_task` | Gain `alert: {kind, text?, options?, multi_select?}` |
| `create_task`, `add_workspace_agent`, `add_project_agent` | Gain `level` |
| `list_alerts` | Alerts you raised and alerts you hold. `held: true` lists only those you hold; naming an agent or task you own lists those raised there. |
| `answer_alert` | An ask you hold as owner |
| `surface_alert` | Passes an alert you hold up towards the user, with an optional `note` |
| `clear_alert` | Your own (withdrawn) or one you hold as owner (cleared), with an optional `reason` |

- These work on finished tasks. An agent can withdraw an ask there, but cannot raise
  one, because raising needs a comment.
- Without `text`, the panel uses the message's first line.
- Sending tools must say: post only what your reader needs, because each post wakes
  whoever receives it.

## Removal list

#426 removes these. #424 stops reading the stored fields and keeps the projections in
"Old app, new bridge".

**Tool parameters**

| Tool | Removed | Replaced by |
| --- | --- | --- |
| `comment_task` | `mention_user`, `notify_user` | `alert` |
| `create_task` | `mention_user`, `notify_user` | `level`, then a comment with an alert |
| `assign_task` | `notify_user` | nothing; assigning to the user moves the task to `messages` unless they picked its level |
| `add_workspace_agent`, `add_project_agent` | `notify_user` | `level` |
| `post_thread_message` | top-level `options` | `alert.options` |

**Bridge code**

| Where | What goes |
| --- | --- |
| `mcp.rs` | The parameters, their parsing, `THREAD_WAITING_GUIDANCE`, every mention sentence |
| `mcp/waiting_on.rs`, `mcp/task_secret.rs`, `app/mcp.rs`, `operation.rs` | Mention arguments and wording |
| `app/tracker/{tools,scoped,views,bounded_detail,deferred_resources,dispatch,delivery_acceptance,failures,said,tracking,mod}.rs` | `notify_user_asked`, comment asks, watch-on-mention |
| `app/tracker/{notices,notice_words}.rs` | Mention wording |
| `app/tracker/reviews/{revision_dispatch,verdict_delivery}.rs`, `app/tracker/custody/policy.rs` | Mention flags |
| `app/projects/agent_writes.rs`, `app/runtime/agents/endpoints.rs` | `watching_asked` |
| `store/tracker_asks.rs` | All of it, after the migration reads it |
| `store/task_summaries/{sql,sql/activity,query_projection}.rs` | Mention facts; `has_pending_asks` is derived |
| `store/{task_custody,schema}.rs`, `store/reviews/pull_requests/revision_dispatch.rs`, `tracker.rs`, `tracker/summary.rs` | Stored mention fields |
| `agent_message/mod.rs`, `orchestrator/workspace.rs`, `templates.rs`, `thread/items.rs` | Mention wording and fields |
| `api/{mod,effects}.rs`, `api/v1/{tasks,thread}.rs`, `app/rpc.rs`, `http/routes/resources.tsv` | Kept as projections until the next major |

**Templates and prompts:** `templates/notes/{task_tools,blockers,user_ask}.md`,
`templates/messages/{prerequisites_closed,delivery_handed_task}.md`. Regenerate
`agent_message/golden/{adk,claude,codex,codex_app_server,pi}/{agent_assignment,user_assignment,user_in_thread_cold}.txt`.
One test must check that every tool and template describes alerts in the same words.

**Bridge tests:** in `app/tests/`, `tracker_tools`, `tracker_watching`,
`tracker_subtask_watching`, `tracker_watch_baselines`, `tracker_tracking`,
`tracker_scoped/`, `tracker_placement`, `task_custody`, `web_push`, `project_agent`,
`project_workers/` and `reviews/`; in `store/tests/`, `tracker` and
`query_attention`; `store/sync/task_producer_tests.rs`; `tests/api_contract.rs`;
`tests/task_rename_real_store.rs`; `test_support/user_involvement.rs`.

**App.** Kept behind the missing capability, for old bridges: `watchSetting`,
`watchToggle`, `trackerWatch`, `inboxTaskWatch`, `taskWatchAuthority`,
`taskWatchFacts`, `taskWatchIntents`, `needsYouRule` and `trackerAttentionModel`, all
in `spa/src/core/`. Mention rendering elsewhere there follows the same rule.

**Docs:** `ARCHITECTURE.md`, `docs/task-query-validation.md`, and in `planning/v2/`,
Bridge Wire Protocol Spec, Task Security Checklist, Sub-tasks Plan and Tasks Spec.

To find what is left, search outside `fixtures/api/history/`:

```
mention_user|notify_user|mentions_user|notifies_user|mentionUser|notifyUser|mentionsUser|notifiesUser|commentUserNotifies|pending_ask|pendingAsk|dismiss_ask|dismissAsk|ask_pending|service_mentions|transient_mentions|unread_mentions|user_notified|notified_user
```

### Comment notices from #414

#414 has merged. `app/tracker/comment_audience.rs` says who else got a comment, through
`task_comment_already_notified.md`. #424 changes only how it decides the user was told.

- **"agents notified: …" stays.** An owner that got a rerouted comment is listed.
- **"user notified" stays, with a new test:** the comment reaches the user under the
  task's level. At `messages` that is any comment, at `alerts` only one with an
  alert, at `muted` never.
- `user_is_told_of` loses its inputs: `mentions_user`, the watching check and
  `notifies_user`. `notifying_watches_the_task` and `ancestor_to_watch` in
  `app/tracker/tools.rs` go with them.
- `app/tests/tracker_comment_voice.rs` and `test_support/user_involvement.rs` stay,
  with their mention and watch cases rewritten as level and alert cases.
- A turn that brought only a notice still needs no final report.

## Overlapping work

| Task | Files #425 or #424 will also touch |
| --- | --- |
| #402 | `spa/index.html`, `styles.css`, `core/{directoryRail,projectRail,workspaceRail,toolbarRender,trackerWorkspaceTasksView}.js`, `views/{branchView,projectView,workspaceView}.js` |
| #410 | The #402 files, `core/{changeEvents,httpSession,inboxCreateTaskPanel,projectRailState,taskComposer}.js`, `core/bridgeApi/v1/index.js`, `views/trackerTaskView.js` |
| #417 | `core/{taskChat,taskChatComposer,taskChatRender,taskChatTranscript,taskCommentDraft,taskCommentOutbox,taskCommentSend,trackerTaskPage}.js`, `styles/chat.css` |
| #418 | `core/{agentRail,thread}.js` |
| #421 | `core/{agentMenuModel,agentMenuView,agentRail,chatHeader,conversationHost,inboxCreateModel,inboxView,projectRail}.js` |

**#410 has landed as 3.68.0**, so this work follows it as 3.69.0. The operation count,
manifests, `ANNOUNCED_EVENTS`, `fixtures/api/versions.json` and the `ARCHITECTURE.md`
entry hold both. The two do not share a verb, field or event.

## Decisions made here

The user did not decide these. Each is the smallest reading of what they did decide.

1. **Needs you lists what the user holds.** Alerts on a muted place are with the
   owner, so they are not in it. Listing them would undo muting. A muted project
   agent has no owner, so its alerts are listed, without a bubble (#578).
2. Only the user removing an agent withdraws alerts in its thread. This replaces that
   part of rule 4 on #422. Those it raised on tasks always stay.
3. Replaced by the user in #533: Build raises no ask for a review or task assigned
   to them.
4. An answer on a task is never a comment, whether or not the task is finished.
5. An alert moved back from an owner sends one push in total.
6. A plain comment by an agent on its own muted task is not handed on. The task's
   holder and trackers still get it. An alert there counts in that agent's thread, and
   so does one raised by any agent above the task's owner.
7. Alerts on reviews and finished tasks count in parents' bubbles, unless the review or
   task is muted.
8. Work assigned to the user moves to `messages` unless they picked its level (the
   user's decision, #533). A task's Unwatch from before the migration counts as
   that choice while it is the latest watch event on the timeline (#559). An agent
   has no such history, so its Unwatch reads as a default.
9. Migration never hands anything to an owner.
10. With no owner, a suppressed plain message stays where it was posted, silently.
