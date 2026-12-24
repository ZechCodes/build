// What the toolbar's Agents menu lists: a project's own agents, then every
// workspace with the agents working in it. Pure, no DOM.

import { navigationTime } from "./destinationRecency.js";
import { workspaceKey } from "./deviceKey.js";
import { fuzzyScore } from "./fuzzy.js";
import { workspaceRoute } from "./projectModel.js";
import { workspaceTakesAgents } from "./workspaceModel.js";

/** A background agent is one the reader explicitly stopped watching. A roster
 *  that says nothing about watching keeps its agents in view. */
const isBackground = (agent) => agent.watched === false;

/**
 * The places rows were first given, for as long as one menu stays open. New
 * rows are sorted among themselves and appended, so activity never moves a row
 * under the reader, and a row that returns takes its old place.
 */
export function createHeldOrder() {
  const places = new Map();
  const sections = new Map();
  return {
    arrange(rows, compare) {
      for (const row of rows.filter(({ key }) => !places.has(key)).sort(compare)) places.set(row.key, places.size);
      return [...rows].sort((left, right) => places.get(left.key) - places.get(right.key));
    },
    /** The section a row was first listed in. */
    sectionOf(key, section) {
      if (!sections.has(key)) sections.set(key, section);
      return sections.get(key);
    },
  };
}

const byKey = (left, right) => (left.key < right.key ? -1 : Number(left.key > right.key));

const byAgentRecency = (left, right) => Number(right.pinned) - Number(left.pinned)
  || navigationTime(right.lastMessageMs) - navigationTime(left.lastMessageMs)
  || byKey(left, right);

const byWorkspaceRecency = (left, right) => Number(right.current) - Number(left.current)
  || right.activeAt - left.activeAt
  || right.visitedAt - left.visitedAt
  || right.createdAt - left.createdAt
  || byKey(left, right);

const latest = (times) => times.reduce((last, time) => Math.max(last, navigationTime(time)), 0);

/** Where an agent is started for a workspace: null for one that takes none. */
export const workspaceNewAgentRoute = (workspace) => (workspaceTakesAgents(workspace) ? { ...workspaceRoute(workspace), newAgent: true } : null);

function agentCounts(agents) {
  const background = agents.filter(isBackground).length;
  return { foreground: agents.length - background, background };
}

/** Every agent counts towards its workspace's activity and numbers, listed or
 *  not, so neither the background checkbox nor a search can change them. */
function workspaceGroup(row, agents, { currentKey, visits }) {
  return {
    ...row,
    agents,
    agentCounts: agentCounts(agents),
    current: row.key === currentKey,
    newAgentRoute: workspaceNewAgentRoute(row.workspace),
    activeAt: latest([row.workspace.last_activity_ms, ...agents.map((agent) => agent.lastMessageMs)]),
    visitedAt: latest(visits.filter((visit) => visit.kind === "workspace" && visit.key === row.key).map((visit) => visit.at)),
    createdAt: navigationTime(row.workspace.created_at),
  };
}

const homeKey = (agent) => (agent.workspaceId ? workspaceKey(agent.deviceId, agent.workspaceId) : null);

function agentsByHome(agents) {
  const homes = new Map();
  for (const agent of agents) homes.set(homeKey(agent), [...(homes.get(homeKey(agent)) || []), agent]);
  return homes;
}

/** One paint's search: what matches, which row matches best, and how many
 *  matches are background agents the menu is not showing. */
function createSearch(query, showBackground) {
  const searching = Boolean(query.trim());
  const best = { key: null, score: -Infinity };
  let hiddenMatches = 0;
  const matches = (row) => fuzzyScore(row.name, query) !== null;
  const visible = (agent) => showBackground || !isBackground(agent);

  function consider(row) {
    const score = fuzzyScore(row.name, query);
    if (!searching || score === null || score <= best.score) return;
    Object.assign(best, { key: row.key, score });
  }

  function foundAgents(agents) {
    const found = agents.filter(matches);
    const shown = found.filter(visible);
    if (searching) hiddenMatches += found.length - shown.length;
    shown.forEach(consider);
    return { any: found.length > 0, shown };
  }

  /** The workspace as this search shows it, or nothing. Its own name brings
   *  all its agents; otherwise only the agents that match come. */
  function foundGroup(group) {
    const named = matches(group);
    if (named) consider(group);
    const agents = foundAgents(group.agents);
    if (!named && !agents.any) return [];
    return [{ ...group, agents: named ? group.agents.filter(visible) : agents.shown }];
  }

  return {
    foundAgents: (agents) => foundAgents(agents).shown,
    foundGroups: (groups) => groups.flatMap(foundGroup),
    summary: () => ({ bestMatch: best.key, hiddenMatches }),
  };
}

/**
 * The menu's rows. `workspaces` are the project's catalog rows
 * (core/navigationModel.js) and `agents` its chat rows
 * (core/inboxConversations.js); `order` is the open menu's `createHeldOrder`.
 *
 * Answers `{ projectAgents, active, finished, bestMatch, hiddenMatches }`:
 * workspaces each carry their visible `agents`, the current one first, and a
 * workspace stays listed when all its agents are hidden.
 */
export function agentMenuModel({
  workspaces = [], agents = [], currentKey = null, visits = [], order, query = "", showBackground = false,
}) {
  const homes = agentsByHome(order.arrange(agents, byAgentRecency));
  const unique = [...new Map(workspaces.map((row) => [row.key, row])).values()];
  const groups = order.arrange(
    unique.map((row) => workspaceGroup(row, homes.get(row.key) || [], { currentKey, visits })), byWorkspaceRecency,
  );
  const sectionOf = (group) => order.sectionOf(group.key, group.status === "finished" && !group.current ? "finished" : "active");
  const search = createSearch(query, showBackground);
  const projectAgents = search.foundAgents(homes.get(null) || []);
  const active = search.foundGroups(groups.filter((group) => sectionOf(group) === "active"));
  const finished = search.foundGroups(groups.filter((group) => sectionOf(group) === "finished"));
  return { projectAgents, active, finished, ...search.summary() };
}
