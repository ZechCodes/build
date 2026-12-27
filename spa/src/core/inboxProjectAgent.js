// The project agent's entry in the inbox (#103), as a pure model.
//
// One row per project, for the agent you talk to about the project: its topic
// or existing project label, then activity, with no Done or menu. It sits among
// the workspace rows on both faces, ordered by its own conversation (the
// bridge's session summary on that conversation's feed row, since wire 1.28.0),
// and after a day without activity it moves to Recent the way a workspace row
// does on the Inbox face; the Projects face drops it instead unless it has
// unread (#1215). The inbox tally carries the project's
// watched tasks too, the ones no workspace row wears (#104). A folded project
// head summarizes its hidden rows; expanded heads leave status on each row.
//
// No DOM, no app imports — the wiring (core/inboxView.js) renders these, and
// the row itself is painted by core/inbox.js with the rest.

import { projectAgentName } from "./agentName.js";
import { entityIdOf } from "./entityId.js";
import { entryFactsText, GETTING_STARTED, PROJECT_AGENT } from "./inbox.js";
import { agentsUnreadCount, freshestRosters, runningAgentCount, watchedAgentsRunning, watchedDescendantsUnread } from "./inboxRoster.js";
import { agentIsRunning } from "./agentRunning.js";
import { conversationSummaryUnreadCount } from "./conversationUnread.js";
import { projectNameOf } from "./inboxProjects.js";
import { projectRoute } from "./projectModel.js";

/** How the project agent's row is named in the rail's DOM. */
export const projectAgentEntryKey = (projectKey) => `project-agent:${projectKey}`;

/** The conversation a project holds, as `project.list` names it. */
const conversationIdOf = (project) => project.entity_id || project.run_id || null;

const isoMs = (iso) => {
  const parsed = Date.parse(iso || "");
  return Number.isFinite(parsed) ? parsed : null;
};

const validSession = (row) => Number.isSafeInteger(row?.session_started_ms)
  && Number.isSafeInteger(row?.last_activity_ms)
  && row.session_started_ms <= row.last_activity_ms;

/** When the project agent's conversation began its current session and last
 *  said something. A bridge before 1.28.0 sends no session on the row, so its
 *  own anchor and activity stand in; a project nobody has talked to has
 *  neither. */
function conversationTimes(row) {
  if (validSession(row)) return { anchorMs: row.session_started_ms, lastActivityMs: row.last_activity_ms };
  return { anchorMs: isoMs(row?.anchor), lastActivityMs: isoMs(row?.last_activity) };
}

/** Its state, in the three words every row's dot says. */
function agentState(unread, working) {
  if (unread) return "unread";
  return working ? "working" : "inactive";
}

/** The conversation's feed row, and the freshest roster the board holds for
 *  it — `runs` carries a conversation `items` left out. */
function conversationOf(project, rows, rosterOf) {
  const entityId = conversationIdOf(project);
  if (!entityId) return { entityId: null, row: null, agents: [] };
  const mine = (row) => row.projectKey === project.projectKey && entityIdOf(row) === entityId;
  const row = rows.items.find(mine) || rows.runs.find(mine) || null;
  const roster = project.projectRoster;
  const agents = roster ? uniqueConversations(roster.agents) : rosterOf(project.projectKey, entityId)?.agents || [];
  return { entityId, row, agents, complete: !!roster };
}

const uniqueConversations = (agents = []) => [...new Map(agents.map((agent) =>
  [agent.conversation_id || agent.id, agent])).values()];

/** An empty modern session is authoritative: legacy activity can fall back
 * to creation time. Older rows instead carry their own activity timestamp. */
function conversationHasHistory(row) {
  if (row?.session_started_ms === null && row?.last_activity_ms === null) return false;
  return conversationTimes(row).lastActivityMs !== null;
}

/** Keep Git and pending facts beside the project's cached activity count. */
function conversationFacts(row, agents, hasRoster, roster) {
  const runningCount = roster?.running_count ?? runningAgentCount(agents);
  const facts = entryFactsText(row) || (runningCount || conversationHasHistory(row) ? "" : GETTING_STARTED);
  return hasRoster ? [facts, `${runningCount} running`].filter(Boolean).join(" · ") : facts;
}

function pinnedAgent(project, row, agents) {
  const roster = project.projectRoster;
  if (roster) return agents.find((agent) => agent.id === roster.pinned_agent_id);
  if (Object.hasOwn(row || {}, "pinned_agent_id")) return agents.find((agent) => agent.id === row.pinned_agent_id);
  // Only legacy rows without recorded roles used roster position as the pin.
  return agents.some((agent) => Object.hasOwn(agent, "project_role")) ? undefined : agents[0];
}

function projectAgentIdentity(project, row, agents, projectName) {
  const pin = pinnedAgent(project, row, agents);
  return { name: pin?.topic?.trim() || projectName, title: projectAgentName(project.name, pin), agentId: pin?.id ?? null };
}

function toProjectAgentEntry(project, rows, rosterOf, taskUnreadOf) {
  const { entityId, row, agents, complete } = conversationOf(project, rows, rosterOf);
  const hasRoster = complete || agents.length > 0;
  const agentUnread = hasRoster ? agentsUnreadCount(agents) : conversationSummaryUnreadCount(row);
  const unreadCount = agentUnread + taskUnreadOf(project.projectKey);
  const descendantUnread = watchedDescendantsUnread(agents);
  const working = hasRoster ? agents.some(agentIsRunning) : agentIsRunning(row);
  const watchedWorking = hasRoster ? watchedAgentsRunning(agents) : working;
  const name = projectNameOf(project);
  return {
    key: projectAgentEntryKey(project.projectKey),
    kind: PROJECT_AGENT,
    deviceId: project.deviceId,
    projectId: project.id,
    projectKey: project.projectKey,
    project: name,
    ...projectAgentIdentity(project, row, agents, name),
    entityId,
    state: agentState(unreadCount > 0 || descendantUnread, working),
    ownUnreadCount: agentUnread,
    unreadCount,
    descendantUnread,
    working,
    watchedWorking,
    muted: false,
    dismissed: false,
    facts: conversationFacts(row, agents, hasRoster, project.projectRoster),
    route: projectRoute(project),
    ...conversationTimes(row),
  };
}

/** One row per project the rail lists, for its project agent.
 *  `taskUnreadOf(projectKey)` is the unread of the project's watched tasks
 *  no workspace row wears (#104, core/taskUnread.js): they contribute to the
 *  project's unread tally alongside its agent's news. */
export function projectAgentEntries(projects = [], items = [], runs = [], taskUnreadOf = () => 0) {
  const rosterOf = freshestRosters([...runs, ...items]);
  const rows = { items, runs };
  return projects.map((project) => toProjectAgentEntry(project, rows, rosterOf, taskUnreadOf));
}
