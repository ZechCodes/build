// The task list's attention groups, from records already in the cache.
// Feed rows say which agents hold tasks, whether each is mid-turn, and which
// watched tasks are in the user's inbox; a cached task detail supplies comments and the read mark.
// This module neither reads the bridge nor decides when a cache record loads.
//
// Two rules for what needs the user, chosen by `askedOnly` (#144). A bridge
// that keeps `notify_user` on comments (`tasks.commentUserNotifies`) gets the
// narrow one: assigned to the user, an ask, or a mentioned creation. On
// sticky-ask bridges, ordinary mentions have their own read-based fact.
// The In review column alone no longer counts, because agents
// review each other's work there. Against an older bridge, which cannot say
// which comments asked, the earlier rule stands: In review, or any unread
// agent comment on a watched task.

import { taskIsBlocked } from "./trackerTaskReadiness.js";
import { entityIdOf } from "./entityId.js";
import { projectCoordinatorAgent, projectRosterRows } from "./projectRosterFeed.js";
import { changedSince, isFinished } from "./trackerModel.js";
import { latestTaskMark } from "./trackerUnread.js";
import { partialTimelineCount, timelineAskResolution, timelineNeedsCounters, timelineWasRead } from "./taskTimelineWindow.js";
import { snoozeActive } from "./snooze.js";
import { parentIdOf } from "./trackerSubtaskProgress.js";

/** Tasks held by an agent the feed lists for this project, mid-turn or not
 *  and whatever its job, until they reach Done. The id predates the rule. */
export const WORKING_GROUP = "working";
export const NEEDS_YOU_GROUP = "needsYou";
export const REST_GROUP = "rest";

export const ATTENTION_REASONS = Object.freeze({
  inReview: "in_review",
  inbox: "inbox_comment",
  assigned: "assigned_to_user",
  question: "open_question",
  update: "open_update",
});

const REASON_LABELS = Object.freeze({
  [ATTENTION_REASONS.inReview]: "In review",
  [ATTENTION_REASONS.inbox]: "Mentioned you",
  [ATTENTION_REASONS.assigned]: "Assigned to you",
  [ATTENTION_REASONS.question]: "Question",
  [ATTENTION_REASONS.update]: "Update",
});

export const attentionReasonLabel = (reason) => REASON_LABELS[reason] || "";

const itemsOf = (feed) => feed?.items || [];
const projectsOf = (feed) => feed?.projects || [];

/** A task's event ids share a time-ordered suffix, while `tc-` and `te-`
 *  themselves do not sort together. This is the bridge inbox's comparison. */
const orderedId = (id) => String(id || "").split("-", 2).at(-1);
const afterMark = (id, mark) => !mark || orderedId(id) > orderedId(mark);

const isAgentComment = (entry) => entry?.type === "comment" && entry.author?.kind === "agent";
const isAgentCreatedEvent = (entry) => entry?.type === "event" && entry.kind === "created" && entry.actor?.kind === "agent";
const SERVICE_NOTICES = new Set(["revision_ready", "verdict_undelivered", "revision_undelivered"]);
const isServiceAsk = (entry) => entry?.type === "comment" && entry.author?.kind === "build" &&
  entry.mentions_user === true && SERVICE_NOTICES.has(entry.review_notice);
const asksTheUser = (entry) => entry.mentions_user === true || entry.notifies_user === true;
const usesStickyAsks = (task) => typeof task?.has_pending_asks === "boolean";
const isTransientAsk = (entry) => (isAgentCreatedEvent(entry) && asksTheUser(entry)) ||
  (isAgentComment(entry) && entry.notifies_user === true && entry.mentions_user !== true);

function isTimelineAsk(entry, task) {
  if (usesStickyAsks(task)) return isTransientAsk(entry);
  return (isAgentComment(entry) || isAgentCreatedEvent(entry)) && asksTheUser(entry);
}

/** The agent comments the user has not read, from the cached timeline. The
 *  read mark is the newer of the detail's and the list's: a read on another
 *  tab reaches the pushed list before the detail is read again. None until a
 *  timeline is cached. */
export function unreadAgentComments(task, detail) {
  if (!Array.isArray(detail?.timeline)) return [];
  const mark = latestTaskMark(detail.task?.read_through, task?.read_through) || "";
  return detail.timeline.filter((entry) => isAgentComment(entry) && afterMark(entry.id, mark));
}

/** Requests shown in cached history, including a pending ask past the read mark. */
export const unreadAsks = (task, detail, askedOnly = false, reviewSupport = {}) => {
  if (finishedAttention(task, detail)) return [];
  if (!askedOnly && !usesStickyAsks(task)) return unreadAgentComments(task, detail);
  if (!Array.isArray(detail?.timeline)) return [];
  const mark = taskReadMark(task, detail);
  return detail.timeline.filter((entry) => isKnownPendingAsk(entry, task, detail)
    || afterMark(entry.id, mark) && isReadScopedAsk(entry, task, reviewSupport));
};

const isReadScopedAsk = (entry, task, reviewSupport) =>
  task?.has_unread_transient_mentions !== false
  && (isTimelineAsk(entry, task) || (reviewSupport.verdictDelivery && isServiceAsk(entry)));

const isKnownPendingAsk = (entry, task, held) => task?.has_pending_asks === true && entry.ask_pending === true
  && (task.ask_resolution ?? null) === timelineAskResolution(held);

/** The earlier rule's unread comment. A cached inbox row is proof the user is
 *  watching the task. Its unread count alone may be an event such as a move,
 *  so prefer the cached timeline when there is one and require an unread agent
 *  comment there. */
export function hasUnreadInboxComment(task, detail, inboxRow) {
  if (!inboxRow || inboxRow.done_until_next === true || !(Number(inboxRow.unread) > 0)) return false;
  if (timelineNeedsCounters(detail)) {
    const count = partialTimelineCount(task, detail, "unread_agent_comments");
    if (count !== null) return count > 0;
  }
  return unreadAgentComments(task, detail).length > 0;
}

/** The ask a sub-task's Needs-you row names (Sub-tasks Plan 3.6.3), from the
 *  cache: the cached detail's `parent` digest while it names the parent the
 *  list still says, otherwise that parent's own row in the same cached list.
 *  The list is the record a move reaches first. Null for a task with no
 *  parent, or one whose parent's number is not cached yet. */
export function askParentOf(task, detail, tasks = []) {
  const parentId = parentIdOf(task);
  if (!parentId) return null;
  const digest = detail?.task?.parent;
  const known = digest?.id === parentId ? digest : tasks.find((candidate) => candidate?.id === parentId);
  return Number.isSafeInteger(known?.number) ? { id: parentId, number: known.number, title: known.title || "" } : null;
}

/** Every agent the project's feed rows list, keyed by agent id so a task's
 *  tagged assignee can find its own digest, working or not. */
export function knownAgentsOf(feed, projectKey) {
  const known = new Map();
  for (const row of projectRosterRows(feed)) {
    if (row.projectKey !== projectKey) continue;
    for (const agent of row.agents || []) {
      if (agent?.id) known.set(agent.id, { agent, row });
    }
  }
  return known;
}

/** A legacy assignment names the coordinator. A complete worker roster's
 *  persisted pin remains authoritative regardless of working state or order. */
function projectAgentOf(feed, projectKey) {
  const project = projectsOf(feed).find((candidate) => candidate.projectKey === projectKey);
  const ownerId = project?.entity_id || project?.run_id;
  if (!ownerId) return null;
  const row = projectRosterRows(feed).find((item) => item.projectKey === projectKey && entityIdOf(item) === ownerId);
  const agents = row?.agents || [];
  const agent = projectCoordinatorAgent(project, agents);
  return agent ? { agent, row } : null;
}

const knownHolderOf = (assignee, knownAgents, projectAgent) => {
  if (assignee?.kind === "project_agent") return projectAgent;
  return assignee?.kind === "agent" ? knownAgents.get(assignee.agent_id) || null : null;
};

/** The known agent holding an unfinished task, with whether it is mid-turn. */
const holdingAgentOf = (task, knownAgents, projectAgent) => {
  if (isFinished(task)) return null;
  const holder = knownHolderOf(task?.assignee, knownAgents, projectAgent);
  return holder ? { ...holder, working: holder.agent.working === true } : null;
};

/** Compact summary counts stand in for history until current details are cached. */
const serviceHistoryIsCurrent = (task, detail) => !timelineNeedsCounters(detail) && !changedSince(task, detail);
const taskReadMark = (task, detail) => latestTaskMark(detail?.task?.read_through, task?.read_through) || "";

function hasLegacyReviewServiceAsk(task, detail, reviewSupport = {}) {
  if (isFinished(task) || !reviewSupport.verdictDelivery || task?.watched !== true) return false;
  if (timelineNeedsCounters(detail)) {
    const count = partialTimelineCount(task, detail, "unread_service_mentions");
    if (count !== null) return count > 0;
  }
  if (!serviceHistoryIsCurrent(task, detail)) return Number(task.unread_service_mentions) > 0;
  const mark = taskReadMark(task, detail);
  return detail.timeline.some((entry) => isServiceAsk(entry) && afterMark(entry.id, mark));
}

const reviewNeedsAuthor = (task, reviewSupport) => reviewSupport.verdictDelivery &&
  ["changes_requested", "approved"].includes(task?.review_summary?.status);
const assignmentNeedsUser = (task, reviewSupport) => task?.assignee?.kind === "user" &&
  !taskIsBlocked(task) && !reviewNeedsAuthor(task, reviewSupport);

const reasonsOf = (task, hasUnreadComment, askedOnly, requiresReply, reviewSupport) => {
  if (isFinished(task)) return [];
  const reasons = [];
  if (!askedOnly && task?.status === "in_review") reasons.push(ATTENTION_REASONS.inReview);
  if (hasUnreadComment || requiresReply) reasons.push(ATTENTION_REASONS.inbox);
  if (assignmentNeedsUser(task, reviewSupport)) reasons.push(ATTENTION_REASONS.assigned);
  return reasons;
};

/** Whether an unread comment puts the task in Needs you. The narrow rule reads
 *  the cached task and timeline alone, as the inbox does: the board's feed row
 *  is only re-read with the board, so it can still count nothing unread long
 *  after an `tasks` push cached the comment that asked, and still be there
 *  long after Stop watching cached `watched: false`. A bridge that announces
 *  the rule always says `watched`, so the task's own is the watch. */
const hasUnreadAsk = (task, detail, inboxRow, askedOnly, reviewSupport) => (askedOnly
  ? task?.watched === true && hasUnreadTimelineAsk(task, detail, true, reviewSupport)
  : hasUnreadInboxComment(task, detail, inboxRow));

function hasUnreadTimelineAsk(task, detail, askedOnly, reviewSupport) {
  if (askedOnly && usesStickyAsks(task)) {
    return hasTransientMention(task, detail);
  }
  const count = timelineNeedsCounters(detail) || (askedOnly && changedSince(task, detail))
    ? partialTimelineCount(task, detail, askedOnly ? "unread_mentions" : "unread_agent_comments") : null;
  return count !== null ? count > 0 : unreadAsks(task, detail, askedOnly, reviewSupport).length > 0;
}

function hasTransientMention(task, detail) {
  if (typeof task.has_unread_transient_mentions === "boolean") {
    return task.has_unread_transient_mentions && !timelineWasRead(task, detail);
  }
  const mark = taskReadMark(task, detail);
  return detail?.timeline?.some((entry) => isTransientAsk(entry) && afterMark(entry.id, mark)) === true;
}

// A newer detail can settle attention while a cached listing catches up.
const finishedAttention = (task, detail) => isFinished(task)
  || (isFinished(detail?.task) && changedSince(detail.task, { task }));

// A snoozed task asks for nothing until its snooze ends (#343).
const attentionIsSettled = (task, detail) => snoozeActive(task) || finishedAttention(task, detail);

const attentionReasonsOf = (task, detail, inboxRow, askedOnly, reviewSupport) =>
  attentionIsSettled(task, detail) ? []
    : reasonsOf(task, hasUnreadAsk(task, detail, inboxRow, askedOnly, reviewSupport), askedOnly,
        requiresReply(task, detail, reviewSupport), reviewSupport);

// Current bridges include service notices in the transient flag, with the reopen cutoff applied.
const requiresReply = (task, detail, reviewSupport) => task?.has_pending_asks === true
  || (typeof task?.has_unread_transient_mentions !== "boolean" && hasLegacyReviewServiceAsk(task, detail, reviewSupport));

/** Why a watched task is in the inbox (#125): the same reasons as Needs you,
 *  read from the cached task records alone. The task's own `watched` is the
 *  watch, so no feed row is consulted. None for a task nobody watches. */
export function watchedTaskReasons(task, detail, askedOnly = false, reviewSupport = {}) {
  if (task?.watched !== true || attentionIsSettled(task, detail)) return [];
  const narrowRule = askedOnly || usesStickyAsks(task);
  return reasonsOf(task, hasUnreadTimelineAsk(task, detail, narrowRule, reviewSupport), narrowRule,
    requiresReply(task, detail, reviewSupport), reviewSupport);
}

/** On a bridge that keeps alerts, only an open one puts a task in Needs you (#422). */
const alertReasons = ({ asks, updates }) => [
  ...(asks ? [ATTENTION_REASONS.question] : []), ...(updates ? [ATTENTION_REASONS.update] : []),
];

const reasonsWithoutAlerts = (task, { detail = null, inboxRow = null, askedOnly = false, reviewSupport = {} }) =>
  attentionReasonsOf(task, detail, inboxRow, askedOnly || usesStickyAsks(task), reviewSupport);

/** One task's attention, with every reason available to a Dashboard row.
 *  A pending ask takes priority for list placement. Otherwise a known agent
 *  holding the task places it in Working, with its attention reasons retained.
 *  `alertsOf(task)`, given where the device's bridge keeps alerts, counts the
 *  open ones and replaces every other reason. */
export function taskAttention(task, { knownAgents = new Map(), projectAgent = null, ...facts } = {}) {
  const holdingAgent = holdingAgentOf(task, knownAgents, projectAgent);
  const reasons = facts.alertsOf ? alertReasons(facts.alertsOf(task)) : reasonsWithoutAlerts(task, facts);
  return { holdingAgent, needsYou: reasons.length > 0, reasons, reason: reasons[0] || null };
}

const inboxRowsOf = (feed, projectKey) => new Map(itemsOf(feed)
  .filter((row) => row.projectKey === projectKey && row.kind === "tracker_task")
  .map((row) => [row.task_id, row]));

function attentionGroupOf(task, attention, keepsAlerts) {
  if (attention.needsYou && (keepsAlerts || task.has_pending_asks === true)) return NEEDS_YOU_GROUP;
  return attention.holdingAgent ? WORKING_GROUP : attention.needsYou ? NEEDS_YOU_GROUP : REST_GROUP;
}

/** Stable partition of the list's existing order. `detailById` contains the
 *  cached `{task,timeline}` records, keyed by task id; it may be incomplete
 *  while a task page has never been opened. */
export function attentionGroups(tasks, { feed = null, projectKey = "", detailById = new Map(), askedOnly = false, reviewSupport, alertsOf = null } = {}) {
  const groups = { [WORKING_GROUP]: [], [NEEDS_YOU_GROUP]: [], [REST_GROUP]: [], attentionById: new Map() };
  const knownAgents = knownAgentsOf(feed, projectKey);
  const projectAgent = projectAgentOf(feed, projectKey);
  const inboxRows = inboxRowsOf(feed, projectKey);
  for (const task of tasks || []) {
    const attention = taskAttention(task, {
      knownAgents,
      projectAgent,
      detail: detailById.get(task.id),
      inboxRow: inboxRows.get(task.id),
      askedOnly, reviewSupport, alertsOf,
    });
    groups.attentionById.set(task.id, attention);
    groups[attentionGroupOf(task, attention, Boolean(alertsOf))].push(task);
  }
  return groups;
}
