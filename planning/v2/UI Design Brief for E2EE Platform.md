# Build v1 — UI Design Brief & User Stories

> This describes the WebRTC path. See [Account types and hosted tunnels](<Account Types and Hosted Tunnels Plan.md>).

## Renaming an agent · #949

Choose **Rename** on the Inbox row or in the conversation header menu to
open **Edit agent**. This works for project and workspace agents, including
agents that have finished. Keep the name in the field when validation fails
and explain the problem there. Saving protects the name from changes by
the agent. Clear the field and save to return to automatic naming.

## Global inbox and conversations · #1661 design (2026-12-15)

The inbox and the workspace have independent selections. Opening a chat
from another project leaves the current workspace, editor, selection and
console in place. **Open in project** navigates to the owner. Only share
viewing context with a conversation on the same device and project. Check
the destination again when sending, including when answering an option.

| Layout | Opening an item | Returning to work |
| --- | --- | --- |
| Workspace | A floating panel swaps the list for the conversation. | Back returns to the list. Clicking outside dismisses the panel. |
| One column | A docked panel swaps the list for the conversation. | Back restores the list and keyboard position. |
| Two columns | The conversation opens between the list and the workspace. | The list remains available for the next selection. |

When the chat and page belong to different places, dragging a file over
the greyed side reveals it. Moving away or cancelling restores the shade
and keeps keyboard focus and drafts in place. Dropping turns to that side.

- Anywhere over the open chat or task discussion, including its header,
  highlight the message box. Add the dropped files to the existing draft
  and focus the box.
- On the page, highlight the destination under the pointer, such as a
  folder in Files or a task comment box. If there’s no destination, briefly
  explain that files can’t be dropped there.
- Explain refused attachments and keep the draft. Never open a dropped file
  in the browser. Text, links and drags within Build leave the shade alone.

When the floating panel is closed, the tray shows what will reopen. Keep it
plain for the list. Add a small robot for an agent chat or a checkbox for a
task in the lower right. Name the agent or task number in the tooltip and
accessible label. The badge at the top right still covers the whole Inbox.

The layout icon and the inbox header's context menu offer the same three
choices. Remember the preference across sessions. When space runs out,
use One column below 1280 px and Workspace below 901 px. Restore the chosen
layout as space returns. Carry the draft, focus and reading position with
the conversation. When the Inbox, chat and workspace are all visible, use
the Inbox Layout button and select conversations directly from the list.
The chat header shows its project and, for a task, its number alongside
the existing title and conversation details. When the list and chat share
one panel again, restore Back and the chat Layout button, with Close in
place of Layout on a phone.

Show the current icon, heading and a small down chevron at the left of
the header. Use the inbox icon and **Inbox** for status grouping, the
folders icon and **Projects** for project grouping. Start in **Inbox**
and remember the choice. Keep the other tools on the right.

Press the heading or chevron to open the view menu. Turn the chevron up
and keep the current icon and label exactly in place as the first option.
Show the other option below, over the list. Selecting either closes the
menu. Escape or a press outside keeps the current view. When space is
tight, keep the icon and chevron and show both names in the open menu.

Pressing the icon switches directly. Give it a visible keyboard focus ring
and an accessible name such as **Switch to Projects**. Leave the shortcut
out of tooltips and the menu. Keep the panel named **Inbox** and update
the single heading immediately. Roll the letters and icon together on a
switch and reverse in place on a quick return. Skip motion on first paint,
preference restoration, cache redraws and when reduced motion is on.

Opening Filter focuses Projects. Show Projects, Type and Devices in one
row when they fit. On narrow panels, put Projects above Type and Devices.
Count only active filters on the Filter button. Reset in the panel footer
clears the filters and keeps the grouping.

**Mark all read** applies to matching rows at the time of the click,
including those below the fold.
Filtered-out items and subsequent messages stay unread. If a task needs
details from the device, the first click requests them and leaves the task
unread. **Try again** uses the current filters and the latest confirmed
details, which can include messages received between clicks. Keep collapsed
group headings accessible at the bottom. Maintain Unread, Working, Idle,
Done and Closed order independently in the scrolling list and in the bottom
stack. Status and Project show the same watched agents and tasks, including
the same expiry for finished and closed items. Project groups leave out
snoozed items and finished tasks, which Status still lists. They keep their
registration order. Manage workspaces in Project settings → Workspaces,
which the Agents menu’s Manage opens.

Task replies are comments on that task. Keep questions and replies visible.
In agent chat, task chat and the task page, show Reply beside Copy on hover
or keyboard focus and faintly on touch. Focus the field and keep a one-line
quote with the draft. Cancel with × or Escape without losing text. A sent
quote goes to the highlighted original on press, loading history as needed.
Keep its excerpt readable if the source is gone.
Fold consecutive actions by the same agent only when they belong to the
task's own timeline. Split runs at comments, day changes and unread
boundaries. Full conversations retain agent configuration, option replies
and model controls. Both views place the Unread divider immediately above
the first unread item.

### Inbox pins (#948)

Pin or unpin a conversation from its Inbox row, the agent or task chat
header, or the task page’s More menu. All surfaces show a choice immediately.
Both Inbox views show pins once above the first heading, oldest pin first.
Keep each project name visible. New messages leave pins in place. A repeated
Pin keeps its place, while unpinning and pinning again moves it to the bottom.
Device, project and type filters still apply.

Pins stay visible past completion, closure, muting and expiry. While snoozed,
a pin shows “zzz” in the bubble position with its snooze duration available to
screen readers. Restore the normal bubble on expiry or Unsnooze. Keep the
ordinary Snoozed group for unpinned rows.

### Motion and color

- Use 120 ms for selection and small controls, 190 ms for panels, group
  movement and disclosure changes. Use `cubic-bezier(.2,0,0,1)` for both.
- Start a reversal at the current visible position. Input, focus and read
  tracking follow the new state immediately. A late animation callback
  cannot take focus or close a pane that has since reopened.
- Leave first paint, preference restoration and ordinary cache redraws
  still. In an expanded Inbox group, grow an arriving row vertically and
  collapse a departing row. For a move, collapse the old row with its old
  bubble while the updated row opens in its new place. Skip row motion on
  filter, grouping and fold changes. Switching on reduced motion settles
  the current movement immediately.
- Use neutral grayscale surfaces across the app. Dark uses electric mint
  (`#5AFFC2`) for active controls. Light uses `#00684F` for foreground
  accents. Both use `#131313` on solid mint. System follows OS changes.
  Retain distinct error, warning, diff and syntax colors.

## Watched inbox — #1610 implementation amendment (2026-12-14)

Inbox opens with Unread expanded and Working, Idle and Done folded at the
foot of the rail. Each watched agent chat and task appears once, ordered
within its group by the latest sent message or comment. Completed chats and
Done or closed tasks leave Unread and its counts immediately. Done shows
recent completions and Closed shows recent discards, both for 72 hours. When reading would hide an open row in a
folded group, it stays visible until five seconds after leaving. Project
and type filters show the number of hidden unread messages with Clear Filters.
Project grouping uses the same disclosure bar and conversation rows. Each
project stays in registration order within its device, and devices follow
account order. Projects stay in one scrollable list when folded. Quiet
conversations remain in their project beside active ones and sort by their
last message, newest first. Each group shows its label then chevron. Its
count centres on the round bubbles in the rows below. Wider bubbles and
99+ grow left from the same right edge. Screen readers get the full count.
Project buttons cover the count or bubble on hover or hold. Mark all read
appears immediately before the count on Unread. A collapsed project replaces
its conversation count with a pill for open alerts and unread messages.
A folded status heading keeps its conversation count beside the pill.

The + menu opens New Agent or New Task. Both flows use the filtered project
when available and let the reader create a project. Agents default to the
project with optional placement in an existing or new named workspace. Tasks
use the full tracker composer. Project grouping keeps captures and pending work. Project actions include
Workspaces, Chat, New workspace and Hide. Workspaces lists every workspace,
and Chat can open the project conversation without a watched Inbox row.
Short transitions respect reduced motion.

A section bar highlights edge to edge and folds from a press anywhere on it,
except on its own Mark all read or project actions button.

The first line ends with one pill. Unread messages alone show a number
on electric mint. An open question turns the pill orange with “?” on the
left. An update uses blue with “!” unless a question is also open. The
unread count stays on the right. Reading leaves the alert mark, and
clearing the last alert leaves any unread number in mint. A quiet row has
no pill. A screen reader hears both parts, for example “1 question, 3 unread”.

The same pill appears on tasks, agent and workspace rows, navigation
controls and Back. Back counts conversations. The folded alerts panel
counts alerts. Only a change on a visible row animates. The shape and
colour ease together as a new part slides into place. Reduced motion
applies the change immediately.

An open task row has a ⋯ button at the end of its second line. Its menu
holds a checked Watch switch. Turning it off takes the task out of the Inbox.

## Compact alert card · #845

The expanded card sits above the composer in agent chats, task chats and task
pages. The alert text and choices lead directly into one bottom control row.
At the flush bottom-left corner, “?” marks a question and “!” marks an update.
Round only the badge's top-right and bottom-left corners and give screen
readers the kind in words.

Centre the source control, kind badge, Snooze, Clear and Send answer on the
same horizontal line and keep the row compact. Show a plain jump arrow for a
source in the current conversation, with a hover background and a keyboard
focus ring. Use a label such as “On #812” for a source on another task. Keep
Snooze, Clear and Send answer at the right and give the footer controls 44 px
targets on touch screens. Use a send icon with the same accessible name on
narrow cards.

With multiple alerts, centre round previous and next chevrons vertically on
the left and right borders. Keep both visible and let them wrap at either end.
Give screen readers the current position and total without a visible count.
On touch screens, extend the tap area to 40 px tall across the available
gutter, keeping the choices and links clear.

Show a small collapse button over the top-right of the text on hover or focus
within. On devices without hover, keep the button visible and wrap the text
around it.

Put “Say something” after the suggested answer pills. Show it by itself if an
ask has no suggestions. Give the prompt a muted pencil icon and a text
cursor. Clicking it or pressing Enter or Space opens and focuses the answer
field, where “Say something” appears as a text-only placeholder. Blur or Escape
closes an empty field. A field with text stays open. Restore saved drafts in
the open field without moving focus.

## Attachment previews · #855

Show pictures and videos directly on a dimmed page, with soft shadows and
12 px corners. Keep the filename, count, Download and Close above the media.
A draft has Remove in place of Download. Put plain chevrons beside the media
where they fit. On a phone, use the full screen, respect the safe areas and
move the chevrons to the top row. Give each action at least a 40 px touch
target. Pressing the space around the media, Escape or Back closes the
preview and returns focus to the thumbnail.

Give documents a single reading surface. Put the name and controls in a
slim title bar of the same colour. On narrow screens the document tools
move below the name. A loading or error card stands on its own.

In previews, Files, reviews and full screen, float the playback controls
near the bottom of the video on smoky glass in both themes. Round the ends
of a single row into a pill and keep the corners soft when the controls
wrap. Give the glass a fine light edge, brightest at the top, and a soft
shadow. Blur and saturate only the footage behind the bar. Fade the glass
and controls together. Use a solid surface for reduced transparency,
forced colours or browsers without backdrop blur.

Keep the text and icons white and brighten icons on hover. Use translucent
white for the empty tracks and mint for their fills, thumbs and the Loop
icon and dot when enabled. Reserve focus rings for the keyboard. The
scrubber follows the video every frame until the viewer drags it. With
reduced motion, wait for Play and step the scrubber with the video's time
updates.

## Secret composer — #1006 implementation amendment (2026-11-05)

The paperclip opens a themed ARIA menu with Files or images and, on capable
devices, Secret. Secret opens a modal for Name, masked Value with reveal,
Agent/Project scope (Agent by default), and optional expiry. The copy says the
TTL starts when the message is sent. Staged chips can be removed. They and
pending sends show `NAME · Scope · No expiry` or `NAME · Scope · 1 hour after sending`.

Sent chips contain metadata only. In messages, replies, task descriptions and
comments, a deadline reads `NAME · Scope · Expires 1:11 PM` and changes to
`Expired 1:11 PM` when it passes. Revoked chips show only `Revoked` and the
revoke time when known. Times use the reader’s local clock, with a date on
other days and a year in other years. Hover and screen readers get the full
date and time. Secrets without a deadline keep `No expiry`.

## Conversation identity · #1661

Use the topic as the title with the agent’s icon and name beneath it.
Show “Starting” while the agent sets its topic. If the header has no
heading, use the name as the title and leave the icon below.
Keep the name and controls in place when the topic changes.

Link the project once in the chat action bar. Put the folders icon inside
the link before the name and shorten the name first when space runs out.
For accounts with multiple devices, show the cached device name in a chip
beside the link. Workspace agents keep a separate workspace link below the
title. A rail on its own page has no action bar, so keep the project or
workspace link below the title there.

Show model controls in the composer. The Agents
menu in the page header lists every agent. In Workspace layout
keep the inbox opener on the left. Ctrl+K or ⌘K opens search from any view.

## Workspace views — #522 implementation amendment (2026-10-13)

The decisions in [Project workspace](Project%20Workspace%20Spec.md) are settled;
#529–#536 implement the bridge and SPA behavior described here.
“Workspace” names the rail-based view: Tasks, Changes, Files, attached agents
and a terminal console. The project workspace uses the original sources and
adds Workspaces, the management face for its named child checkouts. Project
Tasks stays project-wide. Branch pages remain checkout views; tasks remain
pages within their route's Tasks face. Exactly one pinned project coordinator
is available throughout the project; source-writing workers appear only in
the project workspace (including its task pages).

The terminal is opened by the bottom Console tray on project pages (#630),
never the default face or an automatically started process. The project rail
has no separate Terminal entry. It belongs to an explicit source, not to
whichever agent happens to be selected. The original source trees are shared;
Changes makes the work visible, without promising worker isolation.

When the last terminal closes, the project or workspace console folds to
its bar and stays folded on reload. Opening a new shell restores the previous
height. The project bar still opens the source picker when no shells are
running. If focus was in the terminal, it returns to the visible bar control.

The linked amendment supplies the copy/route inventory, code contradictions,
settled decisions and child acceptance tests. It supersedes the early Information
Architecture, Task view and Terminal descriptions below within this scope.
#523 owns navigation and breadcrumbs. The navbar Agents menu opens at
search for the current project, with its agents, workspaces, New workspace and Manage.
The project and each workspace have a + that opens a new agent's composer there.
The project breadcrumb opens the project. Search finds agents, tasks, projects
and workspaces on every device. It opens over the Inbox from its icon, or
centered with Ctrl+K or ⌘K (#234).


**Product:** Build (getbuild.ing)
**Companion to:** Build v1 Scope Document
**Status:** Draft for design
**Last updated:** June 11, 2026

---

### Workspace suspension (#2196)

The Workspaces section of Project settings and Workspace settings offer
Suspend on managed workspaces when the device supports it. Confirming shows
the workspace name, its measured size and what will be kept. If the bridge
finds blockers, the page lists each affected folder and how to clear it.

The rail and Workspace settings retain the same conversation while the
checkout is suspended. The management row shows Suspended, bytes freed and
bytes kept, with a Resume button. Resume restores the checkout at its
original paths. Direct messages and task assignments resume it before delivery;
task notices stay queued until it is back.

## 1. The Experience in One Paragraph

Build should feel like reviewing work, not watching work. The user's time goes to two surfaces — a plan they're shaping and a diff they're judging — connected by stretches where Build is silent and the user is living their life. The terminal exists everywhere and announces itself nowhere: one gesture away from any screen, never the default view, never required for the happy path. If the design is right, a user ships a feature from their phone at the playground without ever seeing a terminal — and a power user who *wants* the terminal never feels it's been hidden from them.

---

## 2. Design Principles

**1. Review is the product.** Plan review and diff review are where the user spends attention, so they get the richest interactions, the best typography, and the most design effort. Everything else is plumbing to get the user to a review or away from one.

**2. The terminal is the basement.** It's always there, it holds everything (it *is* the log), and you go down when something needs fixing — not to hang out. Access must be instant and consistent from every task context (one gesture/keystroke, same one everywhere). Presence must be invisible: no terminal previews on cards, no output snippets in notifications, no "see what your agent is doing live!" affordances.

**3. Calm by default.** Build's promise is *start work and walk away*. The UI must not punish walking away or reward staring. No streaming text, no spinners that imply you should wait, no live tool-call feeds. While an agent works, Build shows a quiet, glanceable progress state — and actively communicates "you can leave."

**4. Artifacts and conversation stay distinct.** Notes attach to plan stages and comments attach to diff lines/files, while all user/agent messages and status updates share a dedicated Conversation tab. Conversation never displaces the artifact review surface and the terminal remains the full execution log.

**5. Glanceable from a phone, deep on a desktop.** The phone is for state, decisions, and light review (approve a plan, skim a small diff, answer a blocked card). The desktop is for heavy review. Same surfaces, responsive depth — not two products.

**6. Legibility is the security model.** v1 has no permission system; what it has is honesty. The UI's job is to make what agents did completely visible (the diff is total) and what agents *could* do plainly stated (YOLO disclosure at onboarding and dispatch).

---

## 3. Information Architecture

```
Board (home)
 ├─ Task ───────────────┐
 │   ├─ Plan tab        │  ← the two core surfaces
 │   ├─ Diff tab        │
 │   └─ Terminal (overlay/drawer — not a peer tab visually; see §4.4)
 ├─ New Task (dispatch sheet)
 ├─ Notifications
 └─ Settings
     ├─ Devices & keys (pairing, fingerprints)
     ├─ Projects (repos, merge behavior, templates)
     └─ Harnesses (detected credentials, integration mode defaults)
```

**Navigation direction settled in #523 (2026-10-12):** the Board/Plan/Diff tree
above records the original design, not the current SPA's Inbox and workspace
rails. [Project and workspace navigation](Navigation%20Spec.md) defines real
project breadcrumbs, sibling selection, and direct cross-project destinations,
using #522's project-workspace vocabulary. Its interaction budget is one tap up
to the project and two activations to a sibling or another project's workspace
through Switch, the leading up-arrow project/workspace switcher; search,
scrolling, and rail disclosures are additional effort.
This replaces the unqualified “everything within two taps of the board” claim.
Last visited ordering and landing behavior are adopted defaults unless Zech
objects; neither blocks implementation. Implementation follows in separately
reviewed child tasks.

---

## 4. The Surfaces

### 4.1 Tasks dashboard and search

Tasks opens the dashboard. Keep **New task** beside the search field and
**Status**, **Assignee** and **Labels** below it. The dashboard has four
sections with counts — Needs you, Active, Backlog and Done. Keep the same
controls in a workspace, scope the tasks to its agents and provide an
**All project tasks** link.

The project's Backlog ends with **Later** when there are open tasks set
aside and the bridge supports sub-tasks. Keep them out of Backlog's count
and rows. Show only the number and title on line one. On line two, link
the parent if known and align **Queue** to the right. Queue acts immediately,
blocks duplicate presses and restores the row with an error on refusal.
Omit this section in workspaces.

Typing or choosing a single filter shows a flat list, including matching
sub-tasks. Match numbers with or without a leading #, titles, labels and
bodies already in the list, ignoring case. Results default to open tasks
outside Later. Choose **Open** for that list without a term, or select
**Done**, **Closed** or **Later** under Status. Show “No tasks match your
search.” when empty. Preserve selections and text on Back. Clearing the
last criterion returns to the same dashboard section. Cache updates leave
the caret, keyboard focus and open menus in place.

### 4.2 Dispatch (new task)

A sheet, not a page — dispatching should feel lightweight:

- Goal (multiline text, the main event)
- Project/repo, base branch (remembered defaults)
- Harness + credential chip — shows detected class inline: "Claude Code · Max plan (plan limits)" with a tap-to-expand detail panel (mode, billing bucket, re-check). Defaults do the steering; details are one tap away; override is never buried.
- **Quick task toggle** — skips the plan phase for trivial work (goal → build → review). The toggle copy should set expectations: "Skips planning. Best for small, unambiguous changes."
- One YOLO disclosure line with an info link (first dispatch per project expands it fully; after that it's a quiet footer line). Honest, not nagging.
- Submit → the dashboard reflects the newly filed task. The sheet closes immediately. Nothing asks the user to wait.

### 4.3 Task view — the two core tabs

A first visit opens at the task header. Ordinary tasks start with the full
description expanded. On review tasks, the Description disclosure starts closed.
Returning readers start at the first unread timeline entry or at the end of
a fully read timeline. A link to a specific comment or review location takes
precedence. The New divider stays at the visit's original unread boundary.
The read mark advances through entries that the reader has brought into view.

The jump button floats just above the comment composer. It shows Jump to unread
with a count when unread comments are below the reading area and Jump to bottom
when the reader has more history below. Review tasks open Changes on phones.
When the reader switches to Comments, the timeline uses the visit’s opening
position.

The task composer uses the chat input surface. It stays at the bottom of the
reading column and lifts above the phone keyboard. An empty field sits inline
with Attach and Comment. When the reader enters text, the field expands above
the controls and scrolls internally past 40% of the visible viewport. Desktop reviews group
the verdicts in the header. On phones the composer bar shows Approve and
puts the other verdicts in an upward-opening menu. Each layout has one
visible place to decide.

On a finished task, the same composer shows why comments are off. Change
status opens Task info. Closed reviews offer Reopen review when available,
and merged reviews have no action. The switch is immediate on first paint
and with reduced motion. Otherwise the box eases into place. Finishing the
task stops the microphone and keeps the draft, files and recording for when
the task reopens. Focus follows the switch only from within the composer.

#### Task header and info

The full header places the issue number and status on the same row as Watch
and More task actions. When a review can be requested, Request review sits
with those actions and moves into More task actions on phones. Priority, labels
and the assignee keep their controls in the expanded header. Status opens its
menu, the assignee opens the picker, and priority and labels open Task info.
More task actions also offers Edit body, Task info and Copy link. The status
control includes Done for completed work and Closed for discarded work.

Scrolling down past the header keeps the title and actions visible, with a
compact breadcrumb above the title. It shows the current issue number and,
when available, the immediate parent as a muted link followed by a chevron.
Long parent titles truncate before the current issue number. A short upward
scroll restores the full header over the timeline, keeping the reader’s
place. Opening at a comment deep in the timeline starts with the compact header.

When the task has prerequisites, dependents, a workspace or a conversation,
the header adds a line for those links. It shows up to three prerequisite
links with a count for the rest, and a count of dependent tasks.

Task info holds all metadata controls, including adding labels with
suggestions from the project, removing individual labels, and managing
prerequisites. Each prerequisite shows its cached column, wait condition,
approval state and next actor. Approval satisfies an approval wait. An approved
prerequisite with an unresolved Done wait shows the merge owner. Cached rows
remain readable offline and when an older bridge cannot edit the links.
From Task info, readers can open linked records and choose an active status
to reopen an ordinary task. A Done or Closed task keeps its comment draft and
offers Change status beside the disabled composer. An eligible unmerged
review offers Reopen review. On phones up to 640px wide Task info opens as a full-width
bottom sheet with internal scrolling and a maximum height of 90% of the
viewport. Wider screens use a centered dialog. Focus stays in Task info
until dismissal and then returns to the opener.

The ordinary task page uses a single centered column capped at about 880px.
The glass and bottom line run across the panel as the header collapses
and expands. The title and actions stay aligned with the reading column.
On review pages the title scrolls away and the tabs stick across the panel.
The diff and commit rail stay alongside the timeline on wide screens.

#### Plan tab

The plan is a rendered document (`.build/plan.md`), and this surface should feel like reviewing a document someone handed you — closer to a Google Doc in suggestion mode than a code review:

- Clean reading typography. The plan is the hero; chrome recedes.
- **Notes attach to selections.** Select any passage → note composer anchors to it. General notes attach to the whole document.
- Notes accumulate in a local pending tray (visible count, editable, deletable) and submit as **one batch**: a single "Send notes" action dispatches the revision round. No note is ever sent individually.
- After a revision, changed sections are marked (a subtle gutter indicator — "changed since your notes") so re-review is a skim, not a re-read.
- The approve action is singular and weighty: **Approve plan & start build.** This is the dispatch tap; it should feel like a decision, not a dismissal. Confirmation shows what happens next ("A fresh session will execute this plan").
- If the plan phase touched files outside `.build/` (enforcement by observation), a flag banner sits at the top of this tab: "The planning agent also modified 3 files — view diff." Informational tone, not alarm.
- Empty/working state (while planning): the goal text, a quiet "drafting plan" indicator, time elapsed, and an explicit "You'll be notified — no need to wait." No streaming.

#### Diff tab

This is the PR-review surface, designed to be the best one the user has used:

- **While building:** not a watchable stream. A progress summary only — files changed count, additions/deletions, last-activity timestamp, current phase. One line of design intent: this screen should be *boring on purpose*, and say so ("Building. You'll be notified when it's ready for review.").
- **At review:** the full diff materializes. File tree sidebar (desktop) / file accordion (mobile), per-file viewed-checkmarks, syntax highlighting, collapsible unchanged regions.
- **Comments attach to lines or files**, accumulate in the same pending-tray pattern as plan notes, and submit as one batch via **Request changes** (with anchors: `file:line` references travel with each comment).
- Two terminal review verdicts, mirrored from the plan tab: **Request changes** (sends the batch) and **Approve & merge** (runs the git ops; shows the merge target per project settings).
- After a correction round: changed-since-last-review markers, same as the plan tab. The two review surfaces must share one interaction grammar — learn it once.
- The plan is reachable from the diff (split view on desktop, link on mobile): reviewers judge the diff *against the plan*, so the plan is reference material here.

### 4.4 Terminal — out of sight, always accessible

The terminal is **not a peer tab**. It's an overlay/drawer summoned from anywhere within a task:

- **Desktop:** a keystroke (e.g., backtick, configurable) slides it up as a bottom drawer over the current tab, full xterm.js attached to the live PTY. Same key dismisses. Resizable, can pop to full screen.
- **Phone:** one bottom bar stays in place on the page, in conversation and task discussion, in the Inbox and in settings. It holds the page's consoles on the left, voice beside them and device status at the right. When the inline console tabs run out of room, a terminal icon and count open their list with New console and the close actions. While the Inbox or a conversation is visible, the console controls hide and their menu closes. Voice and device status stay in place. Closing the panel restores the console controls and selection. A full-height console covers the conversation or Inbox above the bar and keeps its controls available. Shrinking or closing it reveals the same draft and place.
- **Phone voice:** Start opens voice. A running session shows its wave, microphone and Stop in the bar. The wave opens the rest of the voice controls. Mute works during startup and stays available with Stop over sheets. Push to talk shows a plain microphone while waiting. Device status keeps its spot with voice off, running or set aside for a voice approval.
- The phone bar clears the bottom safe area, rises above the keyboard and leaves room for the last message, the composer and Send.
- Drag to select console text. Cmd+C and Ctrl+Shift+C copy it. Ctrl+C copies
  and clears a selection, or interrupts the program when there is no selection.
  Cmd+V, Ctrl+V and Ctrl+Shift+V paste into the console.
- The terminal is *the log*: scrollback holds the session history. No separate activity log UI exists anywhere.
- Attaching never interrupts the agent; it's a window into the same PTY. Typing into it is first-class — this is the deep-interaction surface.
- Discoverability without presence: onboarding mentions it once ("Every task has a live terminal — swipe up / press ` anytime"), and blocked/idle_unreported cards include "Open terminal" as one of their resolution actions. Otherwise the UI never advertises it.

### 4.5 Notification cards

Notifications are decisions delivered to the user, so they carry payloads and actions, not just pings:

| Trigger | Card content | Actions |
|---|---|---|
| Plan ready (`done`, phase=plan) | Goal + agent's summary | Review plan |
| Build ready (`done`, phase=build) | Summary + diff stats | Review diff |
| Blocked (`done`, status=blocked) | The agent's reason, verbatim summary | Open plan · Reply (follow-up prompt) · Open terminal · Abandon |
| Failed (`done`, status=failed) | What didn't work | Same as blocked |
| Idle, unreported (quiescence) | "Agent went quiet without reporting done" + last-activity time + diff stats | View diff · Open terminal |
| Merge complete | Branch → target confirmation | View task |

Push notifications mirror the card title + one-line payload (content travels encrypted; rendered client-side). Tapping a push deep-links to the relevant surface, not to the board.

In agent chat, automated task notices show the action, task number and
title in one linked card. A comment or verdict card with a comment ID opens
the original comment. Older comment notices open the task. Assignments that
include an authored note show the full message.

### 4.6 Settings (the trust surfaces)

- **Devices & keys:** paired devices, key fingerprints displayed for verification, revoke. This page is part of the product's pitch — design it to be shown off, not buried. Plain-language framing: "Build's servers move ciphertext. These keys are why."
- **Harnesses:** detected credentials per harness with class and billing bucket, versioned detection timestamp, re-check button. The "what these credentials can do keeps changing upstream" reality should be visible here, calmly.
- **Projects:** merge behavior (merge to base / push branch / open PR), template overrides (links to `.build/templates/` files — the UI doesn't edit them in v1, it documents them).
- **Project lifecycle:** the time an In progress or In review task must be idle before Build marks it stalled and nudges the coordinator.

---

## 5. User Stories

Format: story, then acceptance criteria (AC). Grouped by journey. "User" is a developer with build-bridge running on their own machine and at least one harness authenticated locally.

### Journey A — Dispatch & walk away

**A1.** As a user with an idea on my phone, I want to create a task by typing a goal and tapping submit, so that work starts without me being at my desk.
- AC: From the board, dispatch completes in ≤ 3 interactions (new task → goal → submit) using remembered defaults.
- AC: The sheet closes immediately on submit; the task appears under Working with a "drafting plan" state.
- AC: Nothing in the post-dispatch UI implies I should wait or watch.

**A2.** As a user dispatching a trivial change, I want a quick-task option that skips planning, so that "fix the typo in the README" doesn't get a ceremony.
- AC: Quick task goes goal → building directly; the task view shows no Plan tab (or shows the goal in its place).
- AC: The toggle explains the tradeoff in one line.

**A3.** As a user with both a Max plan and an API key, I want to choose which credential a task runs on at dispatch, with the billing bucket plainly labeled, so that I control my own spend.
- AC: The credential chip shows harness + detected class + bucket ("Max plan — plan limits" / "Console key — metered").
- AC: Detail panel exposes the full disclosure and a re-check action; override persists per project.

**A4.** As a first-time user, I want the YOLO reality stated plainly before my first dispatch, so that closing my laptop on an agent is a choice I made knowingly.
- AC: First dispatch per project shows the expanded disclosure (worktree ≠ sandbox; what agents can reach); subsequent dispatches show a one-line footer with an info link.
- AC: The disclosure is honest and calm — no scare styling, no legal-wall feeling.

### Journey B — Plan review (core)

**B1.** As a user, I want to be notified when a plan is ready and read it as a clean document, so that my first interaction with the work is judgment, not monitoring.
- AC: Push notification carries the agent's `done` summary; tapping it lands directly on the Plan tab.
- AC: The plan renders with document-grade typography; no terminal output, no tool-call noise anywhere on the surface.

**B2.** As a user reading a plan, I want to attach notes to specific passages and send them all at once, so that the agent gets one coherent revision request instead of a drip-feed.
- AC: Select-to-note works on any passage; general notes are also possible.
- AC: Pending notes are visible, editable, and deletable before sending; one "Send notes" action submits the batch.
- AC: After sending, the task moves to Working state and tells me I'll be notified.

**B3.** As a user re-reviewing a revised plan, I want to see what changed since my notes, so that re-review is a skim.
- AC: Changed sections carry a gutter marker; a "changes only" view filter exists.

**B4.** As a user satisfied with a plan, I want a single decisive approve action that starts the build, so that approval and dispatch are one moment.
- AC: "Approve plan & start build" requires one confirm; the confirm states that a fresh session will execute the plan.
- AC: Task transitions to Working · building; I'm explicitly told I can leave.

**B5.** As a user whose planning agent wrote code it shouldn't have, I want to be told without drama, so that I can decide whether it matters.
- AC: An informational banner on the Plan tab links to the out-of-scope diff; no blocking, no alarm styling.

### Journey C — While it builds

**C1.** As a user waiting on a build, I want the task to show quiet progress facts rather than streaming output, so that I don't get sucked into watching.
- AC: Building state shows files-changed count, +/- lines, last-activity time, elapsed time. Nothing animates continuously.
- AC: No live diff text or terminal output renders on this surface.

**C2.** As a user away from all my screens, I want the system to need nothing from me until a gate, so that "walk away" is real.
- AC: Between approve and review-ready, zero interactions are required for the happy path.

### Journey D — Diff review (core)

**D1.** As a user notified that a build is ready, I want to review the complete diff against the plan, so that I judge the work in one sitting with full context.
- AC: Review state presents the full diff (file tree/accordion, syntax highlighting, viewed-marks per file).
- AC: The plan is one interaction away (split view on desktop; link on mobile).

**D2.** As a reviewer, I want line- and file-anchored comments that batch into one "Request changes," so that the agent receives a coherent change request with exact anchors.
- AC: Same pending-tray grammar as plan notes; submit sends one prompt with `file:line` anchors.
- AC: The session receiving the batch is the warm build session (corrections land in context).

**D3.** As a re-reviewer, I want changed-since-my-review markers, so that correction rounds get cheaper, not more tiring.
- AC: Files/hunks changed since the last review round are marked; "changes only" filter exists.

**D4.** As a satisfied reviewer, I want approve-and-merge to run the git ops and confirm the result, so that done means merged.
- AC: The action names the merge target per project settings; success notification confirms branch → target; failure surfaces the git error with "Open terminal" as a resolution.

**D5.** As a reviewer on my phone with a small diff, I want review to be genuinely workable one-handed, so that small tasks ship from anywhere.
- AC: Mobile diff supports per-file collapse, comment composition, and both verdict actions without horizontal scrolling pain on a phone-width viewport.

### Journey E — When it doesn't go smoothly

**E1.** As a user whose agent is blocked, I want its reason delivered as an actionable card, so that unblocking takes one decision, not an investigation.
- AC: Blocked card shows the agent's summary verbatim plus actions: open plan, reply (follow-up prompt composer), open terminal, abandon.
- AC: Reply writes a human-composed follow-up into the warm session and returns the task to Working.

**E2.** As a user whose agent went quiet without reporting done, I want that flagged as its own thing — not as success — so that I check before trusting.
- AC: idle_unreported is visually distinct from review-ready everywhere (board, card, push).
- AC: Card offers: view diff, open terminal.

**E3.** As a user who needs to intervene directly, I want the terminal one gesture away from wherever I am in the task, so that deep interaction is instant when I want it and invisible when I don't.
- AC: Same gesture/keystroke summons the terminal from Plan, Diff, and any card's "Open terminal" action.
- AC: The terminal attaches to the live PTY with full scrollback; typing works; dismissing returns me exactly where I was.
- AC: No surface outside the terminal ever renders terminal output.

**E4.** As a user abandoning a task, I want the worktree cleaned up and the branch kept, so that abandoning is safe and reversible-ish.
- AC: Abandon confirms once, states what's kept (branch) and removed (worktree, sessions); the task moves to Done · abandoned.

### Journey F — Parallel work & the board

**F1.** As a user running several tasks, I want the board to separate "needs me" from "working," so that a glance tells me whether I'm needed at all.
- AC: Two-bucket layout; Needs-you items sort above and read louder than Working items.
- AC: An empty Needs-you bucket has a designed state that affirms it ("Nothing needs you").

**F2.** As a user running two tasks on the same repo, I want them fully independent in the UI, so that parallelism feels safe.
- AC: Each task shows its own branch; nothing in the UI crosses task boundaries except the project grouping.

**F3.** As a user juggling tasks across harnesses, I want each card to show which harness/credential it's on, so that mixed fleets stay legible.
- AC: Harness chip on cards and task headers.

### Journey G — Trust & setup

**G1.** As a new user pairing my phone, I want QR pairing with visible key fingerprints, so that the E2EE claim is verifiable, not vibes.
- AC: Pairing flow completes phone-to-bridge with a fingerprint comparison step; Devices & keys lists every paired device with its fingerprint and a revoke action.

**G2.** As a security-conscious user, I want the UI to tell me what the relay can and can't see in plain language, so that I can explain it to someone else.
- AC: A "what our servers see" panel exists in settings: routing IDs, ciphertext sizes, timing — and explicitly nothing else.

**G3.** As a user whose vendor keeps changing the rules, I want credential detection to be visibly dated and re-checkable, so that a stale assumption never surprises me.
- AC: Detection shows "checked <time> ago" + re-check; mode defaults update on re-check with a notice if the class changed.

---

## 6. Interaction Grammar (shared patterns)

These patterns repeat across surfaces and must be designed once, consistently:

1. **The pending tray.** Notes (plan) and comments (diff) accumulate locally, visibly, editably — then submit as one batch. One grammar, two surfaces.
2. **The decisive gate.** Approve-plan and approve-merge are the two weighty actions in the product. Same visual weight, same confirm pattern, same "here's what happens next" framing.
3. **The changed-since marker.** Plan re-review and diff re-review both mark deltas since the user's last round, with a changes-only filter.
4. **The card with actions.** Every notification is a payload plus its resolution actions. No dead-end pings.
5. **The summon gesture.** One gesture/keystroke for the terminal, identical everywhere.
6. **The quiet working state.** Every in-progress surface shares the same visual language: facts, timestamps, "you'll be notified," nothing streaming.

---

## 7. Mobile vs. Desktop Posture

| | Phone | Desktop |
|---|---|---|
| Tasks | Dashboard sections, task search and New task | Same controls and more room for results |
| Plan review | Full capability — reading + notes are phone-native | Same + side-by-side with diff |
| Diff review | Workable for small/medium diffs; viewed-marks and collapse carry the weight | The heavy-review home; split plan/diff |
| Terminal | Full-screen overlay; usable, not optimized | Drawer; fully capable |
| Notifications | The main entry point into the app | Secondary |

The phone story we're designing for: *triage on the dashboard, approve a plan in line at the store, answer a blocked card from the couch, review a small diff at the playground, drop into a terminal only when something's weird.*

---

## 8. States Checklist (for design completeness)

Every surface needs designed states for:

- Cover empty and populated dashboard sections, Later with and without parents, pending and refused Queue actions, search results and no matches.
- Task: planning, plan_review (incl. out-of-scope flag variant), building, review, re-review (changed-since markers), blocked, failed, idle_unreported, merging, merged, abandoned
- Diff: empty (no changes yet), small (single file), large (50+ files — collapse/virtualization strategy needed)
- Terminal: attached/live, session released (warm-cap LRU or post-merge — scrollback preserved, "session ended" banner)
- Connectivity: bridge offline (laptop asleep — the honest state: "your machine is unreachable"; tasks show last-known state, clearly stamped)
- Notifications: granted/denied permission states (denied needs an in-app inbox to carry the load)

The **bridge-offline** state deserves real design attention: it's the inherent cost of the local-custody architecture and the moment users compare Build to cloud agents. It should be honest, calm, and specific ("Your machine has been unreachable since 3:42 PM — tasks will resume when it reconnects"), never error-red.

---

## 9. Out of Scope for This Design Pass

- Visual identity / brand system for Build (separate effort; this brief is structure and behavior)
- SDK-mode and auto-dispatch surfaces (v1.x — but the credential chip and mode switch are designed now to receive them)
- Permission/approval cards (v2 — note they will reuse the card-with-actions pattern)
- Template editing UI (v1 documents the files; doesn't edit them)
- Team/multiplayer anything
