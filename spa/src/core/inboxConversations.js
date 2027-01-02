// The inbox's rows (#1610): one per agent conversation and one per task at
// Messages or Alerts (#578), never a workspace or project aggregate. A pinned or
// snoozed conversation keeps its row after the reader stops watching it (#345).
//
// Chat rows come from the cached rosters the rail already holds: each
// workspace's conversation and each project's own conversation, where the
// project's complete roster (project workers included) replaces its legacy
// owner row. An agent listed by both its workspace and the project is one
// row, opened on its workspace page. Task rows are supplied whole by the
// caller and keep their keys.
//
// Rows carry their last message time (`last_message_at` for an agent, the
// caller's `lastMessageMs` for a task) with no fallback; the caller's grouping
// orders them and partitions Done.
//
// No DOM, no app imports.

import { isPassedUpOn } from "./alertStore.js";
import { agentDisplayName, projectAgentName } from "./agentName.js";
import { agentIsRunning } from "./agentRunning.js";
import { projectBadgeIdentity } from "./environmentIdentity.js";
import { agentUnreadCursor } from "./chatReadReporter.js";
import { agentStanding } from "./agentStanding.js";
import { conversationUnreadCount, conversationIsWatched } from "./conversationUnread.js";
import { shownInboxPinAt } from "./inboxPinState.js";
import { freshestRosters } from "./inboxRoster.js";
import { projectPin } from "./projectPin.js";
import { projectNameOf } from "./inboxProjects.js";
import { conversationRoute } from "./router.js";
import { snoozeActive } from "./snooze.js";
import { standsOnProjectCheckout, workspaceDisplayName } from "./workspaceModel.js";

export const CHAT_ROW = "chat";
export const TASK_ROW = "task";

/** One agent's row key, named by its account-wide project and its agent id. */
export const chatRowKey = (projectKey, agentId) => `chat:${JSON.stringify([projectKey, agentId])}`;

/** Wire times arrive as ISO strings; a number is already milliseconds. */
function timeMs(value) {
  if (Number.isFinite(value)) return value;
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

const conversationIdOf = (record) => record.entity_id || record.run_id || null;
const projectIdOf = (project) => project.id || project.project_id;

/** What each place holding agents says about them: where their chat opens
 *  and what the row says beside the agent's name. */
function workspacePlace(workspace) {
  return {
    projectKey: workspace.projectKey,
    entityId: conversationIdOf(workspace) || workspace.id,
    detail: workspaceDisplayName(workspace),
    // What locking this checkout reads (core/workspaceLock.js).
    workspace: { id: workspace.id, deviceId: workspace.deviceId, locked: workspace.locked, status: workspace.status },
    page: { kind: "workspace", deviceId: workspace.deviceId, projectId: workspace.project_id, workspaceId: workspace.id },
  };
}

function projectPlace(project) {
  return {
    projectKey: project.projectKey,
    entityId: conversationIdOf(project),
    projectName: project.name,
    pinnedAgentId: project.projectRoster?.pinned_agent_id ?? null,
    page: { kind: "project", deviceId: project.deviceId, projectId: projectIdOf(project) },
  };
}

function placeAgents(place, rosterOf, projectRoster) {
  const roster = projectRoster?.agents ? projectRoster : rosterOf(place.projectKey, place.entityId);
  const agents = roster?.agents || [];
  const pin = place.page.kind === "project" && projectPin(agents, roster?.pinned_agent_id);
  return agents.map(agent => ({ place, agent, isProjectAgent: Boolean(pin) && agent === pin }));
}

/** Whether the chat was marked done, and when. */
function doneFacts(agent) {
  const doneAtMs = timeMs(agent.ended_at);
  return { done: agent.state === "ended" || doneAtMs !== null, doneAtMs };
}

/** What a row says of its project: its name, and the badge its own agent wears. */
const projectFactsOf = (project) => ({ project: projectNameOf(project) || projectIdOf(project), projectBadge: projectBadgeIdentity(project) });

const inboxPinAt = (place, agent) => shownInboxPinAt({ deviceId: place.page.deviceId, agentId: agent.id }, agent);

function chatRow({ place, agent, isProjectAgent }, projectFacts) {
  return {
    key: chatRowKey(place.projectKey, agent.id),
    kind: CHAT_ROW,
    agentId: agent.id,
    projectAgent: isProjectAgent,
    // Where the transcript is stored and which thread it is, so a read report
    // names the exact conversation its cached window belongs to (#1666).
    entityId: place.entityId,
    conversationId: agent.conversation_id || null,
    threadId: agent.thread_id || null,
    threadGeneration: agent.thread_generation_revision ?? null,
    provider: agent.provider,
    deviceId: place.page.deviceId,
    projectId: place.page.projectId,
    workspaceId: place.page.workspaceId || null,
    pinned: place.pinnedAgentId === agent.id,
    isProjectAgent,
    projectKey: place.projectKey,
    ...(projectFacts.get(place.projectKey) || { project: place.page.projectId, projectBadge: null }),
    name: isProjectAgent ? projectAgentName(place.projectName, agent) : agentDisplayName(agent),
    route: conversationRoute({ ...place.page, agentId: agent.id }),
    unreadCount: conversationUnreadCount(agent),
    unreadAfter: agentUnreadCursor(agent),
    working: agentIsRunning(agent),
    standing: agentStanding(agent),
    watched: conversationIsWatched(agent),
    level: agent.level,
    passedUp: isPassedUpOn(place.page.deviceId, "agent", agent.id),
    snooze: agent.snooze,
    inbox_pinned_at: inboxPinAt(place, agent),
    ...doneFacts(agent),
    lastMessageMs: timeMs(agent.last_message_at),
    ...(place.detail ? { detail: place.detail } : null),
    ...(place.workspace ? { workspace: place.workspace } : null),
  };
}

/** Workspaces first, so an agent the project also lists opens where it works.
 *  The project's own checkout is the project conversation, not a workspace. */
function listedAgents({ projects, workspaces, items, runs }) {
  const rosterOf = freshestRosters([...runs, ...items]);
  const projectsByKey = new Map(projects.map((project) => [project.projectKey, project]));
  const inWorkspaces = workspaces
    .filter((workspace) => !standsOnProjectCheckout(workspace, projectsByKey.get(workspace.projectKey)))
    .flatMap((workspace) => placeAgents(workspacePlace(workspace), rosterOf));
  const inProjects = projects.filter(conversationIdOf)
    .flatMap((project) => placeAgents(projectPlace(project), rosterOf, project.projectRoster));
  return [...inWorkspaces, ...inProjects];
}

function chatRows(input, isListed) {
  const projectFacts = new Map(input.projects.map((project) => [project.projectKey, projectFactsOf(project)]));
  const rows = new Map();
  for (const listed of listedAgents(input)) {
    if (!listed.agent?.id || !isListed(listed)) continue;
    const row = chatRow(listed, projectFacts);
    if (!rows.has(row.key)) rows.set(row.key, row);
  }
  return [...rows.values()];
}

/** Every agent the cached rosters name, watched or not, as a chat row each. */
export const everyAgentRow = ({ projects = [], workspaces = [], items = [], runs = [] } = {}) =>
  chatRows({ projects, workspaces, items, runs }, () => true);

/** The panel follows one chat, including muted agents. Avoid building every
 *  other chat's presentation on each roster change. */
export function agentRowForKey({ projects = [], workspaces = [], items = [], runs = [] }, key) {
  return chatRows({ projects, workspaces, items, runs },
    ({ place, agent }) => chatRowKey(place.projectKey, agent.id) === key)[0];
}

export const taskConversationKey = (task) => `task:${JSON.stringify([task.projectKey, task.taskId || task.key])}`;
const taskRow = (task) => ({ ...task, key: taskConversationKey(task), kind: TASK_ROW });

const listsAgent = ({ agent, place }) => conversationIsWatched(agent) || snoozeActive(agent) || inboxPinAt(place, agent)
  || isPassedUpOn(place.page.deviceId, "agent", agent.id);

/**
 * Every conversation and task that is pinned, unmuted, snoozed or has an alert passed up
 * to the user (#579), as one row each: chats, then tasks.
 * `items`, `runs`, `projects` and `workspaces` are the inbox's cached feed;
 * `tasks` are the caller's task rows, finished ones included.
 */
export function inboxConversations({ projects = [], workspaces = [], items = [], runs = [], tasks = [] } = {}) {
  return [...chatRows({ projects, workspaces, items, runs }, listsAgent), ...tasks.map(taskRow)];
}

const sameDevice = (row, route) => row.deviceId === route.deviceId;

/** The chat page a route stands on: its device, project and workspace. */
const onChatPage = (route) => (row) => row.kind === CHAT_ROW && sameDevice(row, route)
  && row.projectId === route.projectId
  && row.workspaceId === (route.name === "workspace" ? route.workspaceId : null);

const STANDS_ON = {
  trackerTask: (rows, route) => taskOn(rows, route),
  workspace: (rows, route, selectedAgentId) => taskOn(rows, route) || agentOn(rows, route, selectedAgentId),
  project: (rows, route, selectedAgentId) => agentOn(rows, route, selectedAgentId)
    || rows.find((row) => onChatPage(route)(row) && row.pinned),
};

function taskOn(rows, route) {
  if (!route.taskId) return null;
  return rows.find((row) => row.kind === TASK_ROW && row.taskId === route.taskId && sameDevice(row, route)) || null;
}

function agentOn(rows, route, selectedAgentId) {
  const agentId = route.agent || selectedAgentId;
  if (!agentId) return null;
  return rows.find((row) => onChatPage(route)(row) && row.agentId === agentId) || null;
}

/**
 * The row the current route stands on, or null. An open task wins over the
 * chat beside it. A route naming no agent stands on the rail's
 * `selectedAgentId`, and on a project page falls back to the pinned agent.
 */
export function activeConversationKey(rows = [], route = null, { selectedAgentId = null } = {}) {
  const standsOn = route && STANDS_ON[route.name];
  return (standsOn && standsOn(rows, route, selectedAgentId))?.key || null;
}
