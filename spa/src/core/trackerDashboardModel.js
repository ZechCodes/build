// The Dashboard is a projection of the task list, feed, and detail records
// already held by the client. Missing detail means an unknown timeline, not
// proof that a task was completed or that a comment was read.

import { taskAttentionById, attentionReasonLabel } from "./trackerAttentionModel.js";
import { agentLabels, assignableAgents, projectName } from "./trackerAssignee.js";
import { agentDisplayName } from "./agentName.js";
import { actorName } from "./trackerLineWords.js";
import { firstLine } from "./activityDigest.js";
import { taskStatus, columnName, isFinished, isLaterItem } from "./trackerModel.js";
import { taskActivityGroup, taskHasReadiness, taskIsHeld, taskReadinessGroups, tasksByPriority } from "./trackerTaskReadiness.js";
import { sortTasks } from "./trackerFilters.js";
import { parentIdOf, subtaskProgress } from "./trackerSubtaskProgress.js";
import { subtaskAsk } from "./taskSubtaskAskModel.js";
import { branchUnreadSources, isReviewChild, subtaskBranches, sumUnread } from "./taskSubtaskUnread.js";
import { taskUnreadCount } from "./taskUnread.js";
import { markdownHtml } from "./markdown.js";
import { splitDeviceKey } from "./deviceKey.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** How long an absence "since you left" reaches back over. Past it the user
 *  starts from a blank slate: 96 hours holds a three-day weekend, and a week
 *  away is too much to catch up on as a list. */
export const DONE_SINCE_CAP_MS = 96 * HOUR_MS;
/** The bridge states its own gap; this is only for an answer that does not. */
const USER_SESSION_GAP_MS = 6 * HOUR_MS;
const isDoneMove = (entry) =>
  entry?.type === "event" && entry.kind === "moved" && entry.payload?.to === "done";
const activityLineOf = (item) => {
  const data = item?.data;
  const words = item?.type === "event" ? data?.summary : data?.role === "agent" ? data?.body : "";
  return firstLine(words).trim();
};

const digestActivityLine = (window) => {
  const digests = Array.isArray(window?.activityDigests) ? window.activityDigests : [];
  const calls = digests.map((digest) => digest?.last_tool_call).filter((call) => call?.summary);
  const latest = calls.reduce((best, call) => !best || call.sequence > best.sequence ? call : best, null);
  return firstLine(latest?.summary).trim();
};

/** A line the latest cached conversation window can actually substantiate.
 * User messages are requests, not agent activity. A page may have cut older
 * activity into digests, so their last tool call is the fallback. */
export function latestCachedAgentActivity(window) {
  const items = Array.isArray(window?.items) ? window.items : [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const line = activityLineOf(items[index]);
    if (line) return line;
  }
  return digestActivityLine(window);
}

/** The most recent cached move into Done while the task still stands there.
 * `tasks.get` delivers the timeline in event order, so walking it backwards
 * finds the latest move without sorting tied timestamps differently. */
export function doneMoveToday(task, detail, nowMs) {
  if (taskStatus(task) !== "done" || !Number.isFinite(nowMs)) return null;
  const timeline = detail?.timeline;
  if (!Array.isArray(timeline)) return null;
  const event = timeline.findLast(isDoneMove);
  if (!event) return null;
  const movedMs = Date.parse(event.at || "");
  return movedMs >= nowMs - DAY_MS && movedMs <= nowMs ? event.at : null;
}

/**
 * Where "Done since you left" starts, in epoch milliseconds.
 *
 * `session` is the bridge's user session as the cache holds it
 * (core/userSessionCache.js). The cutoff is the last thing the user did before
 * their latest silence of `gap_ms` or more. An arrival is recorded on the
 * bridge (`user.present`), so normally the bridge has already started this
 * session and says where the last one ended.
 *
 * A silence the bridge had already seen when it answered (a list read that
 * landed before the arrival did) counts from its last activity. That is read
 * off the answer alone: `now_ms`, the bridge's clock when it answered, against
 * `last_activity_ms`. Nothing is inferred from time passing since the answer:
 * the user may have been busy on another client all along, and that keeps the
 * session going without moving anything this tab holds. Whatever does move it
 * (a new session) is pushed.
 *
 * With no earlier session, or one that ended more than 96 hours before this
 * one started, the cutoff is this session's start: a blank slate that fills
 * as work finishes while the user is here. Until the bridge has recorded that
 * start the slate shows nothing. The cap measures the absence, not the time
 * since it, so a long weekend does not vanish halfway through the day the
 * user comes back.
 */
export function doneSinceCutoff(session) {
  const { started, ended } = sessionAt(session);
  if (started === null) return ended ?? Infinity;
  return ended === null || started - ended > DONE_SINCE_CAP_MS ? started : ended;
}

const finite = (value) => (Number.isFinite(value) ? value : null);
const gapOf = (session) => (session?.gap_ms > 0 ? session.gap_ms : USER_SESSION_GAP_MS);

/** Where the user stood when the bridge answered: `here` inside a session,
 *  `away` in a silence of a gap or more, `gone` past the 96-hour cap, and
 *  null with no activity to measure from. */
export function standingOf(session) {
  const last = finite(session?.last_activity_ms);
  const now = finite(session?.now_ms);
  if (last === null) return null;
  if (now === null || now - last < gapOf(session)) return "here";
  return now - last > DONE_SINCE_CAP_MS ? "gone" : "away";
}

/** This session's start and where the one before it ended. A silence the
 *  bridge had seen has no start: it ended at the last activity, unless it had
 *  run past the cap, which is a blank slate. */
function sessionAt(session) {
  const standing = standingOf(session);
  if (standing === null || standing === "gone") return { started: null, ended: null };
  const last = session.last_activity_ms;
  if (standing === "away") return { started: null, ended: last };
  return { started: finite(session.session_started_ms) ?? last, ended: finite(session.previous_session_ended_ms) };
}

/** When a task moved into Done, if it is there and got there at or after
 *  `cutoffMs`. Read from the list record alone, so a task whose timeline
 *  this client never fetched is not missed. */
export function doneSince(task, cutoffMs) {
  if (taskStatus(task) !== "done" || !Number.isFinite(cutoffMs)) return null;
  const movedMs = Date.parse(task.done_at || "");
  return movedMs >= cutoffMs ? task.done_at : null;
}

/** Where the current session started, for grouping Done. A user the bridge
 *  saw away, or long gone, has no session yet: everything in Done finished
 *  while they were away. */
export function doneSessionStart(session) {
  return sessionAt(session).started ?? Infinity;
}

const QUARTER_MS = 15 * MINUTE_MS;
const AWAY_GROUP = { id: "away", title: "While you were away", rank: Infinity };

/** The group one move into Done falls in: quarter hours for the first hour,
 *  whole hours after, and anything before this session apart. */
function doneGroupOf(movedMs, nowMs, sessionStartedMs) {
  if (sessionStartedMs !== null && movedMs < sessionStartedMs) return AWAY_GROUP;
  const age = Math.max(0, nowMs - movedMs);
  if (age < HOUR_MS) {
    const quarter = Math.floor(age / QUARTER_MS);
    const title = quarter === 0 ? "Last 15 minutes" : `${quarter * 15} minutes ago`;
    return { id: `minutes-${quarter * 15}`, title, rank: quarter };
  }
  const hours = Math.floor(age / HOUR_MS);
  return { id: `hours-${hours}`, title: hours === 1 ? "1 hour ago" : `${hours} hours ago`, rank: 3 + hours };
}

/** Done's entries split by how long ago they moved, newest group first and
 *  each group in the entries' own order. Only groups with entries are given.
 *  `sessionStartedMs` is null on a bridge without the user's session, which
 *  has no "While you were away". */
export function doneGroups(entries, { nowMs, sessionStartedMs = null }) {
  const groups = new Map();
  for (const entry of entries || []) {
    const group = doneGroupOf(Date.parse(entry.movedAt), nowMs, sessionStartedMs);
    if (!groups.has(group.id)) groups.set(group.id, { ...group, entries: [] });
    groups.get(group.id).entries.push(entry);
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank)
    .map(({ id, title, entries: grouped }) => ({ id, title, entries: grouped }));
}

/** One agent's cached snippet as the row reads it: what the agent wrote, so
 *  through the one markdown entry point (core/markdown.js) as a plain line —
 *  the marks off, and each reference as the words its link would carry, read
 *  in the project the Dashboard stands in. */
const activityReader = (activityByAgent, projectKey) => {
  const place = splitDeviceKey(projectKey);
  return (agentId) => {
    const snippet = activityByAgent instanceof Map
      ? activityByAgent.get(agentId)
      : activityByAgent?.[agentId];
    return typeof snippet === "string" ? markdownHtml(snippet, { mode: "plain", place }).trim() : "";
  };
};

// Keep names separate from their workspace. Either can itself contain " · ".
function workspaceIdentities(groups) {
  const identities = new Map();
  for (const group of groups) {
    if (group.kind === "project") continue;
    group.agents.forEach((agent, index) => identities.set(agent.id, {
      name: agent.name, ordinal: index + 1, workspace_name: group.name, provider: agent.provider,
    }));
  }
  return identities;
}

const creatingNames = { new_workspace: "New workspace", new_agent: "New agent", new_project_agent: "New project worker" };

function holderOf(task, holding, reading) {
  const target = task.assignee || task.deferred_assignment?.target;
  if (!["agent", "project_agent"].includes(target?.kind)) {
    return { holder: creatingNames[target?.kind] || actorName(target, reading) };
  }
  return agentHolder(target, holding?.agent, { ...reading, identities: task.identities || {} });
}

function agentHolder(target, agent, reading) {
  const id = agent?.id || target.agent_id;
  const saved = target.identity || reading.identities[id];
  const workspace = reading.workspaces.get(id);
  const identity = workspace ? {
    ...workspace, ...saved, name: workspace.name, ordinal: agent?.ordinal || saved?.ordinal || workspace.ordinal,
  } : saved;
  const actor = { ...target, agent_id: id, identity };
  const holder = holderName(actor, agent, reading);
  return { holder, actor, provider: agent?.provider };
}

function holderName(actor, agent, reading) {
  if (actor.kind === "project_agent") return actorName(actor, reading);
  if (agent?.working && agent.name) return agentDisplayName(agent);
  if (actor.identity?.workspace_name) return agentDisplayName(actor.identity, 1);
  return agent?.name || actorName(actor, reading);
}

// A second task for the same agent is not a second agent. Count only holders
// actually drawn after filtering and sub-task roll-up.
function qualifyNamesakes(entries) {
  const ids = new Map();
  for (const { actor, holder } of entries) {
    if (!actor) continue;
    if (!ids.has(holder)) ids.set(holder, new Set());
    ids.get(holder).add(actor.agent_id);
  }
  for (const entry of entries) {
    if (ids.get(entry.holder)?.size > 1) entry.workspaceName = entry.actor?.identity?.workspace_name;
  }
}

/** Readiness-aware user-held tasks also stand in Active. Older tasks retain
 *  their assignment-only Needs-you placement. */
const belongsInActiveOrBacklog = (task) => task && !isFinished(task) &&
  (task.assignee?.kind !== "user" || taskHasReadiness(task));

/** Resolve against the whole cache, including ancestors outside the selection.
 *  An incomplete chain ends at its highest cached task. */
function dashboardRoot(task, tasksById, rootsById) {
  const visited = new Set();
  let root = task;
  while (!rootsById.has(root.id)) {
    if (visited.has(root.id)) return task;
    visited.add(root.id);
    const parent = tasksById.get(parentIdOf(root));
    if (!parent) break;
    root = parent;
  }
  root = rootsById.get(root.id) || root;
  for (const id of visited) rootsById.set(id, root);
  return root;
}

function dashboardRollups(tasks, tasksById) {
  const rootsById = new Map();
  const selectedRoots = new Set(tasks.map(({ id }) => dashboardRoot(tasksById.get(id), tasksById, rootsById)));
  const families = new Map([...tasksById.values()].filter((task) => selectedRoots.has(task)).map((task) => [task, []]));
  for (const task of tasksById.values()) {
    const root = dashboardRoot(task, tasksById, rootsById);
    if (root !== task) families.get(root)?.push(task);
  }
  return families;
}

const ACTIVE_GROUPS = ["working", "assigned", "blocked"];
const ACTIVITY_GROUPS = [...ACTIVE_GROUPS, "backlog"];
const hasLiveHolder = (task, holding) => taskActivityGroup(task, holding?.working) === "working";

function ownActivityGroup(task, holding) {
  if (!belongsInActiveOrBacklog(task)) return null;
  return taskIsHeld(task) ? taskActivityGroup(task, holding?.working) : "backlog";
}

function childActivityGroup(task, holding) {
  if (hasLiveHolder(task, holding) || ["in_progress", "in_review"].includes(task.status)) return "working";
  return ownActivityGroup(task, holding) || "backlog";
}

function bestOpenChild(children, attentionById) {
  let best = null;
  let bestRank = ACTIVITY_GROUPS.length;
  for (const task of children) {
    if (task.later || isFinished(task)) continue;
    const group = childActivityGroup(task, attentionById.get(task.id).holdingAgent);
    const rank = ACTIVITY_GROUPS.indexOf(group);
    if (rank === 0) return { task, group };
    if (rank >= bestRank) continue;
    bestRank = rank;
    best = { task, group };
  }
  return best;
}

function childAsks(children, { attentionById, unreadOf, detailById, askOptions }) {
  return children.flatMap((child) => {
    const { reasons } = attentionById.get(child.id);
    return reasons.length ? [{ ...subtaskAsk(child, reasons, detailById.get(child.id), askOptions), unread: unreadOf(child) }] : [];
  });
}

function rollupRow(task, children, context) {
  const { selectedIds, attentionById, unreadOf, rollupUnreadOf } = context;
  const selectedChildren = children.filter((child) => selectedIds.has(child.id) && !isLaterItem(child));
  const childAttention = childAsks(selectedChildren, context);
  const directAsks = children.filter((child) =>
    parentIdOf(child) === task.id && !isLaterItem(child) && attentionById.get(child.id).needsYou).length;
  const branches = isReviewChild(task) ? [] : [...subtaskBranches(task.id, children).values()];
  const unreadSources = [
    { task, total: unreadOf(task) },
    ...branches.flatMap((branch) => branchUnreadSources(branch, rollupUnreadOf)),
  ];
  // A filter controls the activity used for placement. Cached, open work
  // outside it still keeps the parent visible when no selected child is open.
  const openChild = bestOpenChild(selectedChildren, attentionById) || bestOpenChild(children, attentionById);
  const unread = sumUnread(unreadSources);
  return { task, childAttention, openChild, unread, unreadSources, progress: subtaskProgress(task, directAsks) };
}

function dashboardRows(tasks, { feed, projectKey, detailById, askedOnly, reviewSupport, subtaskSupport, projectTasks = [], unreadOf, alertsOf, reading }) {
  const selected = tasks || [];
  // A task drawn from the selected query can be newer than its catalogue row.
  const tasksById = new Map([...projectTasks, ...selected].map((task) => [task.id, task]));
  const rollups = subtaskSupport?.listSubtasks === true ? dashboardRollups(selected, tasksById) : null;
  const attentionTasks = rollups ? [...rollups].flatMap(([task, children]) => [task, ...children]) : selected;
  const attentionById = taskAttentionById(attentionTasks, { feed, projectKey, detailById, askedOnly, reviewSupport, alertsOf });
  const rollupUnreadOf = (task) => taskUnreadCount(task, detailById.get(task.id));
  const selectedIds = new Set(selected.map((task) => task.id));
  const rollupContext = {
    selectedIds, attentionById, unreadOf: unreadOf || rollupUnreadOf, rollupUnreadOf, detailById,
    askOptions: { askedOnly, reviewSupport, reading },
  };
  const rows = rollups ? [...rollups].map(([task, children]) => rollupRow(task, children, rollupContext))
    : selected.map((task) => ({ task }));
  return { rows, attentionById, later: laterEntries(selected, tasksById, detailById) };
}

function activitySource(row, attentionById) {
  const { task, openChild } = row;
  const group = ownActivityGroup(task, attentionById.get(task.id).holdingAgent);
  if (openChild && (!group || ACTIVITY_GROUPS.indexOf(openChild.group) < ACTIVITY_GROUPS.indexOf(group))) {
    return openChild;
  }
  return { task, group };
}

function activePlacement(row, attentionById, reading, activityOf, columns) {
  const { task, group } = activitySource(row, attentionById);
  const column = columnName(columns, taskStatus(task));
  if (group === "backlog") {
    const label = task === row.task ? column : `Sub-task #${task.number} · ${column}`;
    return [group, { ...row, columnName: label }];
  }
  const holding = attentionById.get(task.id).holdingAgent;
  const entry = { ...row, ...holderOf(task, holding, reading) };
  if (task !== row.task) entry.childNumber = task.number;
  if (hasLiveHolder(task, holding)) {
    return [group, { ...entry, working: true, state: "Working", activity: activityOf(holding.agent.id) }];
  }
  // An in-progress or review child can raise its parent to the Working
  // group even if nobody is working now. Report only its known column.
  if (group === "working") return [group, { ...entry, state: column }];
  const state = group === "blocked" ? "Blocked" : "Assigned";
  return [group, { ...entry, state, columnName: column }];
}

/** One stable priority pass uses cached readiness and child activity. */
function activeAndBacklog(rows, attentionById, reading, activityOf, columns) {
  const buckets = { working: [], assigned: [], blocked: [], backlog: [] };
  const tasks = rows.filter(({ task, openChild }) => !task.later && (openChild || belongsInActiveOrBacklog(task)))
    .map(({ task }) => task);
  const rowById = new Map(rows.map((row) => [row.task.id, row]));
  for (const task of tasksByPriority(tasks)) {
    const [group, entry] = activePlacement(rowById.get(task.id), attentionById, reading, activityOf, columns);
    buckets[group].push(entry);
  }
  const activeGroups = ACTIVE_GROUPS.map((id) => ({
    id, title: id[0].toUpperCase() + id.slice(1), entries: buckets[id],
  })).filter((group) => group.entries.length);
  const active = activeGroups.flatMap(group => group.entries);
  qualifyNamesakes(active);
  const { backlog } = buckets;
  const entriesById = new Map(backlog.map((entry) => [entry.task.id, entry]));
  // Older cached task lists retain their flat Backlog presentation.
  const backlogGroups = backlog.some((entry) => taskHasReadiness(entry.task))
    ? taskReadinessGroups(backlog.map((entry) => entry.task)).map(({ id, title, tasks: held }) => ({
      id, title, entries: held.map((task) => entriesById.get(task.id)),
    })) : undefined;
  return { active, activeGroups, backlog, ...(backlogGroups ? { backlogGroups } : {}) };
}

// Later links to the immediate parent, even when the dashboard rolls up
// several generations. Ignore an older parent digest after a move.
function laterEntries(tasks, tasksById, detailById) {
  return sortTasks(tasks.filter(isLaterItem)).map((task) => {
    const id = parentIdOf(task);
    const digest = detailById.get(task.id)?.task?.parent;
    const parent = tasksById.get(id) || (digest?.id === id ? digest : null);
    return { task, parent };
  });
}

/** Four tabs of the same cached task list. Active and Backlog put the
 *  most pressing first within their groups.
 * `activityByAgent` contains optional text read from cached conversations,
 * keyed by agent id. No feed digest provides a latest activity snippet.
 *
 * `doneCutoffMs` is given for a bridge that carries `done_at` and the user's
 * session: Done is then everything finished since the user left. Without it
 * Done falls back to the cached timelines' last 24 hours. `sessionStartedMs`
 * comes with it, and sets apart what finished before this session.
 *
 * `askedOnly` is the machine's cached Needs you rule (core/needsYouRule.js).
 * `columns` are the cached `tasks.columns`, which name rows' board columns.
 * `projectTasks` supplies cached ancestry and open descendants when filtered.
 * `unreadOf` can supply each task's retained unread display count.
 * `alerts` is given on a bridge that keeps them, and is then all of Needs you;
 * `alertsOf` counts a task's (core/needsYouAlerts.js). */
export function dashboardSections(tasks, options = {}) {
  const {
    feed = null, projectKey = "", detailById = new Map(), nowMs = Date.now(),
    activityByAgent = new Map(), doneCutoffMs = null, sessionStartedMs = null, columns,
  } = options;
  const agentGroups = assignableAgents(feed, projectKey);
  const reading = {
    agentGroups, agentLabels: agentLabels(agentGroups), workspaces: workspaceIdentities(agentGroups),
    projectName: projectName(feed, projectKey),
  };
  const { rows, attentionById, later } = dashboardRows(tasks, { ...options, feed, projectKey, detailById, reading });
  const placement = activeAndBacklog(rows, attentionById, reading, activityReader(activityByAgent, projectKey), columns);
  const needsYou = options.alerts || needsYouTasks(rows, attentionById);
  const done = doneEntries(rows, { detailById, nowMs, doneCutoffMs });
  return {
    ...placement, needsYou, later,
    done, doneGroups: doneGroups(done, { nowMs, sessionStartedMs }),
  };
}

const needsYouTasks = (rows, attentionById) => rows.flatMap((row) => {
  const { reasons } = attentionById.get(row.task.id);
  if (row.task.later || isFinished(row.task)) return (row.childAttention || []).map(needsYouChild);
  return reasons.length || row.childAttention?.length ? [needsYouRow(row, reasons)] : [];
});

function needsYouChild({ task, labels, unread }) {
  return { task, reasonLabels: labels, unread, unreadSources: [{ task, total: unread }] };
}

/** In Needs you, each visible link wears only its own task's unread. */
function needsYouRow(row, reasons) {
  const entry = { ...row, reasons, reasonLabels: reasons.map(attentionReasonLabel) };
  if (!row.unreadSources) return entry;
  const [parent] = row.unreadSources;
  const children = row.childAttention.map(({ task, unread }) => ({ task, total: unread }));
  return { ...entry, unread: parent.total, unreadSources: [parent, ...children] };
}

function doneEntries(rows, { detailById, nowMs, doneCutoffMs }) {
  const movedAtOf = doneCutoffMs === null
    ? (task) => doneMoveToday(task, detailById.get(task.id), nowMs)
    : (task) => doneSince(task, doneCutoffMs);
  return rows.flatMap((row) => {
    if (row.openChild) return [];
    const { task } = row;
    const movedAt = movedAtOf(task);
    return movedAt ? [{ ...row, movedAt, sha: task.links?.commits?.at(-1) || null }] : [];
  });
}
