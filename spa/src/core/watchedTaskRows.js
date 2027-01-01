import { taskReviewSummaryFor } from "./taskReviewSummaryRender.js";
// Inbox needs finished work for its recent Done and Closed groups.
// Attention reasons explain the rows that need the user; every row keeps the
// same anchor order and Recent rule as workspaces, regardless of attention.
//
// Read from the cached task records, never the board feed's `tracker_task`
// rows: an `tasks` push re-reads the project's list and nothing re-reads the
// board for it, so the list is the record that moves when the task does.
//
// No DOM, no app imports — the wiring (core/watchedTaskFollower.js) reads the
// cache and core/inboxView.js paints these beside the workspace rows.

import { isPassedUpOn, keepsAlerts } from "./alertStore.js";
import { shownInboxPinAt } from "./inboxPinState.js";
import { isMuted } from "./attentionLevel.js";
import { TRACKER_TASK, byAnchor, entryKeyOf, entryRoute, taskRowName } from "./inbox.js";
import { isFinished } from "./trackerAgentTasks.js";
import { taskUnreadCount } from "./taskUnread.js";
import { ATTENTION_REASONS, askParentOf, watchedTaskReasons } from "./trackerAttentionModel.js";
import { taskActivityGroup, taskHasReadiness, taskIsHeld, taskWaitingText, unresolvedTaskBlockers } from "./trackerTaskReadiness.js";
import { changedSince, columnName, isPullRequestTask, taskStatus } from "./trackerModel.js";
import { snoozeActive } from "./snooze.js";
import { hasSessionSummary, sessionTimes } from "./sessionSpans.js";

/** Why the row is there, in the inbox's words. */
const REASON_WORDS = Object.freeze({
  [ATTENTION_REASONS.inReview]: "In review",
  [ATTENTION_REASONS.assigned]: "Assigned to you",
});

const reasonWord = (reason, askedOnly) => reason === ATTENTION_REASONS.inbox
  ? (askedOnly ? "Mentioned you" : "New comment") : REASON_WORDS[reason];

/** Where the bridge keeps alerts, a row's bubble says what is asked or
 *  unread; the older mention facts behind this reason say nothing there. */
const reasonsShown = (project, reasons) => (keepsAlerts(project.deviceId)
  ? reasons.filter((reason) => reason !== ATTENTION_REASONS.inbox) : reasons);

const ms = (iso) => {
  const parsed = Date.parse(iso || "");
  return Number.isFinite(parsed) ? parsed : null;
};

const titleOf = (task) => task.title || "(untitled)";

/** Detail reads and list pushes arrive independently. The newer task owns
 * activity; the list settles equal update stamps, as it does assignment. */
function taskSessionRecord(task, detail) {
  const detailed = detail?.task;
  if (hasSessionSummary(detailed) && changedSince(detailed, { task })) return detailed;
  if (hasSessionSummary(task)) return task;
  return !changedSince(task, detail) && hasSessionSummary(detailed) ? detailed : null;
}

/** Current bridges summarize the complete timeline, so no history read is
 * needed to sort a task. Older cached records retain their legacy fallback. */
function taskTimes(task, detail) {
  const session = taskSessionRecord(task, detail);
  if (session) return sessionTimes(session);
  const activity = [task.created_at, task.updated_at, task.last_activity,
    ...(detail?.timeline || []).map((item) => item.created_at || item.at)]
    .map(ms).filter(Number.isFinite);
  const lastActivityMs = activity.reduce((latest, value) => Math.max(latest ?? value, value), null);
  return { anchorMs: ms(task.anchor) ?? ms(task.created_at) ?? lastActivityMs, lastActivityMs };
}

/** The fields a row carries about a checkout, which a task has none of. */
const NOT_A_CHECKOUT = Object.freeze({
  branch: null,
  pending: null,
  placeholder: false,
  canFinish: false,
  merged: false,
  muted: false,
  dismissed: false,
  warnings: [],
});

/** A task follows the running state of the agent it is assigned to. */
export function taskAgentIsRunning(task, runningAgentIds, projectAgentId = null) {
  if (task?.stalled) return false;
  const assignee = task?.assignee;
  const agentId = assignee?.kind === "project_agent" ? projectAgentId
    : assignee?.kind === "agent" ? assignee.agent_id : null;
  return taskActivityGroup(task, runningAgentIds.has(agentId)) === "working";
}

/** Where a cached task opens. `detail` is its cached timeline, or null. */
export function inboxTaskRoute(project, task, detail, workspaces) {
  // The list owns assignment and any identities it supplies, including an
  // availability change that does not advance the task's update stamp.
  const identities = changedSince(task, detail) ? task.identities
    : { ...detail.task.identities, ...task.identities };
  return entryRoute({ ...task, kind: TRACKER_TASK, task_id: task.id,
    deviceId: project.deviceId, project_id: project.id, identities, workspaces });
}

const summaryFor = (task, reviewFacts) => taskReviewSummaryFor(task, reviewFacts.get(task.id));

const ACTIVITY_WORDS = Object.freeze({ working: "Working", assigned: "Assigned", blocked: "Blocked" });
const taskActivityWord = (task, group) => task.stalled ? "Stalled" : taskHasReadiness(task) ? ACTIVITY_WORDS[group] : "";

// A change of status or assignment is never a message. Older summaries
// may have only the already-cached comments to supply a date.
function lastCommentMs(task, detail) {
  const listed = ms(task.last_comment_at);
  const latest = detail?.timeline?.findLast(item => item.type === "comment");
  const cached = ms(latest?.created_at ?? latest?.at);
  if (listed === null || cached === null) return listed ?? cached;
  return Math.max(listed, cached);
}

const inboxPinAt = (project, task) => shownInboxPinAt({ deviceId: project.deviceId, taskId: task.id }, task);

function toEntry(project, task, detail, reasons, askedOnly, runningAgentIds, projectAgentId, workspaces, unreadOf, reviewSupport, reviewFacts, parent, columns) {
  const working = taskAgentIsRunning(task, runningAgentIds, projectAgentId);
  const group = taskIsHeld(task) ? taskActivityGroup(task, working) : "backlog";
  const activity = taskActivityWord(task, group);
  const factList = [activity, taskWaitingText(task), ...reasons.map((reason) => reasonWord(reason, askedOnly))].filter(Boolean);
  const facts = factList.join(" · ");
  const unreadCount = unreadOf(task, detail);
  const status = taskStatus(task);
  return {
    ...NOT_A_CHECKOUT,
    key: entryKeyOf({ kind: TRACKER_TASK, task_id: task.id }),
    kind: TRACKER_TASK,
    // A task is not an entity the board's read and mute verbs know; its own
    // verbs are `tasks.*`, named by the task id.
    entityId: null,
    taskId: task.id,
    number: task.number ?? null,
    deviceId: project.deviceId,
    projectId: project.id,
    projectKey: project.projectKey,
    project: project.name || project.id,
    name: taskRowName(task, parent),
    title: titleOf(task),
    parent,
    // The board column, named as the project's cached columns name it (#201).
    statusLabel: columnName(columns, status),
    watched: task.watched === true,
    level: task.level,
    passedUp: isPassedUpOn(project.deviceId, "task", task.id),
    snooze: task.snooze,
    inbox_pinned_at: inboxPinAt(project, task),
    pullRequest: isPullRequestTask(task),
    reviewSummary: summaryFor(task, reviewFacts),
    reviewSupport,
    // Attention, running, and unread are independent facts about a task.
    state: working ? "working" : unreadCount > 0 ? "unread" : "inactive",
    working,
    taskGroup: group,
    taskBlockers: unresolvedTaskBlockers(task),
    quiet: reasons.length === 0,
    reason: facts,
    facts,
    // The same facts, one per entry, so the row can drop one its column already says (#202).
    factList,
    unreadCount,
    // Watch confirmation follows record updates, independently of row order.
    updatedMs: ms(task.updated_at),
    lastMessageMs: lastCommentMs(task, detail),
    done: status === "done",
    doneAtMs: status === "done" ? ms(task.done_at ?? task.closed_at) : null,
    closed: status === "closed",
    closedAtMs: status === "closed" ? ms(task.closed_at) ?? ms(task.done_at) : null,
    route: inboxTaskRoute(project, task, detail, workspaces),
    ...taskTimes(task, detail),
  };
}

const SOURCE_DEFAULTS = { tasks: [], columns: null, details: new Map(), askedOnly: false, runningAgentIds: new Set(),
  projectAgentId: null, unreadOf: taskUnreadCount, reviewSupport: {}, reviewFacts: new Map() };

/** A task is a row at Messages or Alerts, while it is pinned or snoozed, or
 *  while it has an alert that agents passed up to the user (#579). A record
 *  that says neither a level nor a watch is nobody's. */
const isListed = (project, task) => !isMuted({ level: task.level, watched: task.watched === true }) || snoozeActive(task)
  || inboxPinAt(project, task) || isPassedUpOn(project.deviceId, "task", task.id);

function entriesFromSource(source, includeFinished) {
  const { project, tasks, columns, details, askedOnly, runningAgentIds, projectAgentId, workspaces,
    unreadOf, reviewSupport, reviewFacts } = { ...SOURCE_DEFAULTS, ...source };
  const entries = [];
  for (const task of tasks) {
    if (!isListed(project, task)) continue;
    const detail = details.get(task.id) || null;
    const reasons = reasonsShown(project, watchedTaskReasons(task, detail, askedOnly, reviewSupport));
    if (!includeFinished && isFinished(task) && reasons.length === 0 && !isPassedUpOn(project.deviceId, "task", task.id)) continue;
    entries.push(toEntry(project, task, detail, reasons, askedOnly, runningAgentIds, projectAgentId, workspaces, unreadOf,
      reviewSupport, reviewFacts, askParentOf(task, detail, tasks), columns));
  }
  return entries;
}

/**
 * The rows, from each followed project's cached records: `sources` is
 * `[{ project, tasks, details, askedOnly, runningAgentIds, projectAgentId, workspaces }]`.
 * `project` is the feed's project (`id`, `deviceId`, `projectKey`, `name`), `tasks` the cached
 * `tasks.list`, `details` the cached `tasks.get` answers by task id, and
 * `askedOnly` the machine's cached Needs you rule (core/needsYouRule.js), and
 * `runningAgentIds` the cached agent lineage's running members, and
 * `projectAgentId` the cached project owner's holder for legacy assignments.
 * `workspaces` is the device's cached workspace list, used only for inbox destinations.
 */
export function watchedTaskEntries(sources = [], { includeFinished = false } = {}) {
  const rows = sources.flatMap(source => entriesFromSource(source, includeFinished));
  return includeFinished ? rows : rows.sort(byAnchor);
}
