// Who made whom among a project's agents, and what that makes running (#216).
//
// An agent that asks Build for another agent — `add_workspace_agent`, or
// `assign_task` to a new agent or a new workspace — is named on the new one's
// digest as `created_by`. Its activity panel lists those Build agents beside
// its harness sub-agents, and it counts as running while any agent in that
// panel runs, even with its own loop waiting.
//
// The rollup is transitive, and has to be: it applies to the panel's rows as
// well as to the agent. If A made B and B made C, and C is running, then B's
// row on A's panel says running — so A has a running agent in its panel, and
// by the same rule is running. Stopping at one level would have A's panel
// show a running row under an agent that says it is idle.
//
// Read off the cached rows alone; no DOM, no app imports.

import { agentDisplayName } from "./agentName.js";
import { entityIdOf } from "./entityId.js";
import { conversationRoute } from "./router.js";
import { workspaceDisplayName } from "./workspaceModel.js";
import { agentIsRunning, agentWorkMode, agentWorkTime } from "./agentRunning.js";

const NOTHING_RUNNING = Object.freeze({ running: false, agentsRunning: 0, since: null });
const NO_SURFACE_ACTIVITY = Object.freeze({ agentsRunning: 0, backgroundRunning: false, since: null });

const SUBAGENT_RUNNING_STATE = "running";

/** The conversation a workspace or a project holds, as its list names it. */
const ownedEntityOf = (owner) => owner?.entity_id || owner?.run_id || null;

/** Where each owned conversation lives, by its entity (#226). The bridge files
 *  every agent on its run's branch row, a workspace's and the project agent's
 *  included; only the cached workspace and project lists say whose run it is. */
function placesByEntity(workspaces, projects) {
  const places = new Map();
  const place = (owner, where) => ownedEntityOf(owner) && places.set(ownedEntityOf(owner), where);
  for (const project of projects || []) place(project, { kind: "project", workspaceId: null, workspaceName: "" });
  for (const workspace of workspaces || []) {
    place(workspace, { kind: "workspace", workspaceId: workspace.id || null, workspaceName: workspaceDisplayName(workspace, "") });
  }
  return places;
}

/** Where a row's agents live when no workspace or project owns its run: what
 *  the row says of itself. */
const rowPlace = (row) => ({ kind: row.kind || "", workspaceId: row.workspace_id || null, workspaceName: row.title || row.name || "" });

/** Every agent the project's rows carry, with where it lives: the entity its
 *  conversation is on and, for a workspace's agent, the workspace. */
export function lineageMembers(rows, { projectId, workspaces = [], projects = [] } = {}) {
  const places = placesByEntity(workspaces, projects);
  return (rows || [])
    .filter((row) => row && Array.isArray(row.agents) && (!projectId || row.project_id === projectId))
    .flatMap((row) => {
      const entityId = entityIdOf(row);
      const where = places.get(entityId) || rowPlace(row);
      return row.agents.filter((agent) => agent && agent.id).map((agent) => ({ agent, entityId, ...where }));
    });
}

function surfaceEntries(agent, kind) {
  const entries = agent?.surfaces?.[kind];
  return Array.isArray(entries) ? entries : [];
}

const runningSubagents = (agent) => surfaceEntries(agent, "subagents")
  .filter((entry) => entry?.state === SUBAGENT_RUNNING_STATE);

const SURFACE_RUNNING_STATES = new Set(["running", "working", "in_progress"]);
const runningSurfaces = (agent) => ["shells", "workflows"].flatMap((kind) =>
  surfaceEntries(agent, kind).filter((entry) => SURFACE_RUNNING_STATES.has(entry?.state)));

const isoOfMs = (ms) => (Number.isFinite(ms) ? new Date(ms).toJSON() : null);

function surfaceActivity(agent) {
  if (agent.state && agent.state !== "live") return NO_SURFACE_ACTIVITY;
  const summary = agent.surface_activity;
  if (summary) {
    return { agentsRunning: summary.agents_running, backgroundRunning: summary.background_running,
      since: isoOfMs(summary.since) };
  }
  const agents = runningSubagents(agent), background = runningSurfaces(agent);
  return { agentsRunning: agents.length, backgroundRunning: background.length > 0,
    since: earliest([...agents, ...background].map((entry) => isoOfMs(entry.started_at))) };
}

/** The earliest of some moments, as the ISO string it started as. */
function earliest(moments) {
  const known = moments.filter((moment) => Number.isFinite(Date.parse(moment || "")));
  if (!known.length) return null;
  return known.reduce((first, moment) => (Date.parse(moment) < Date.parse(first) ? moment : first));
}

const ownSince = (agent) => (agent.working ? agent.working_time?.since || null : null);
const canonicalConversationOf = (agent) => agent.conversation_id || agent.id;

/** One digest per owner's canonical conversation, matching roster last-wins
 * selection. Old agent ids still name the winner, including as creators. */
function canonicalMembers(members) {
  const keyOf = ({ agent, entityId }) => JSON.stringify([entityId, canonicalConversationOf(agent)]);
  const byConversation = new Map(members.map((member) => [keyOf(member), member]));
  const aliases = new Map(members.map((member) => [member.agent.id, byConversation.get(keyOf(member)).agent.id]));
  const idOf = (agentId) => aliases.get(agentId) || agentId;
  const canonical = [...byConversation.values()].map((member) => {
    const creator = idOf(member.agent.created_by);
    return creator === member.agent.created_by ? member
      : { ...member, agent: { ...member.agent, created_by: creator } };
  });
  return { members: canonical, idOf };
}

/** Whether an agent's line of makers leads back to itself: a cycle no bridge
 *  should write. Each agent names one maker, so its line is one walk up. */
function onMakerCycle(agentId, byId) {
  const seen = new Set();
  for (let at = byId.get(agentId)?.agent.created_by; at && !seen.has(at); at = byId.get(at)?.agent.created_by) {
    if (at === agentId) return true;
    seen.add(at);
  }
  return false;
}

/** Who made whom among `members`. `namesMakers` is whether their bridge
 *  announces `agents.createdBy` (core/agentLineageSupport.js); without it no
 *  agent counts as made by another, whatever its digest carries (#221). The
 *  harness's own sub-agents roll up either way. */
export function agentLineage(members, { namesMakers = true } = {}) {
  const canonical = canonicalMembers(members);
  const byId = new Map(canonical.members.map((member) => [member.agent.id, member]));
  // An agent on a cycle counts as made by no one. Cut there, who made whom is
  // a forest, so every rollup below is the same whichever agent is asked
  // about first (#221).
  const children = new Map();
  for (const member of canonical.members) {
    const creator = namesMakers ? member.agent.created_by : null;
    if (!creator || onMakerCycle(member.agent.id, byId)) continue;
    if (!children.has(creator)) children.set(creator, []);
    children.get(creator).push(member);
  }
  const rollups = new Map();

  /** One agent's rollup. */
  const rollupOf = (agentId) => {
    if (rollups.has(agentId)) return rollups.get(agentId);
    const member = byId.get(agentId);
    if (!member || member.agent.state === "ended") return NOTHING_RUNNING;
    const activity = surfaceActivity(member.agent);
    const madeRunning = (children.get(agentId) || [])
      .map((child) => ({ child, rollup: rollupOf(child.agent.id) }))
      .filter(({ rollup }) => rollup.running);
    const agentsRunning = activity.agentsRunning + madeRunning.length;
    const answer = {
      running: agentIsRunning({ working: member.agent.working, agents_running: agentsRunning, background_running: activity.backgroundRunning }),
      agentsRunning,
      since: ownSince(member.agent) || earliest([activity.since, ...madeRunning.map(({ rollup }) => rollup.since)]),
    };
    rollups.set(agentId, answer);
    return answer;
  };

  return {
    /** The Build agents this agent made, as members, in the rows' order —
     *  none that sit on a cycle of makers. */
    createdBy: (agentId) => (agentId && children.get(canonical.idOf(agentId))) || [],
    /** Whether the agent counts as running, how many agents in its panel
     *  run, and since when the earliest running thing has been going. */
    rollup: (agentId) => rollupOf(canonical.idOf(agentId)),
  };
}

/** An agent as the rail paints it: its own digest, with how many agents in
 *  its panel are running laid beside `working` — never over it, because
 *  `working` is the agent's own loop, which the composer's interrupt asks
 *  about. The same object when nothing in its panel runs. */
export function withRollup(agent, lineage) {
  if (!agent || agent.state === "ended") return agent;
  const rollup = lineage?.rollup(agent.id);
  const activity = surfaceActivity(agent);
  const agentsRunning = rollup?.agentsRunning || activity.agentsRunning;
  if (!agentsRunning && !activity.backgroundRunning) return agent;
  return { ...agent, agents_running: agentsRunning, background_running: activity.backgroundRunning,
    agents_since: rollup?.since || activity.since };
}

/** Where a Build agent stands on its creator's panel. */
const buildAgentState = (member, rollup) => {
  if (rollup.running) return "running";
  return member.agent.start_error ? "failed" : "idle";
};

/** The Build agents this agent made, as entries on its Agents surface — or
 *  none at all for an agent that made nothing, which keeps the pill away. */
export function buildAgentEntries(lineage, agentId, decorate = (agent) => withRollup(agent, lineage)) {
  const made = lineage ? lineage.createdBy(agentId) : [];
  if (!made.length) return null;
  return made.map((member) => {
    const rollup = lineage.rollup(member.agent.id);
    const agent = decorate(member.agent);
    const since = Date.parse(agentWorkTime(agent)?.since || "");
    return {
      id: member.agent.id,
      name: agentDisplayName(member.agent),
      state: buildAgentState(member, rollup),
      work_mode: agentWorkMode(agent),
      started_at: Number.isFinite(since) ? since : null,
      entity_id: member.entityId,
      workspace_id: member.workspaceId,
      workspace_name: member.workspaceName,
      kind: member.kind,
      // What the rail says it runs: the model now, else the one it starts on.
      model: member.agent.active_model || member.agent.model || "",
      provider: member.agent.provider || "",
    };
  });
}

/** The pages a Build agent's chat opens on (#221): its workspace's, or the
 *  project's for an agent that has no workspace. */
const CHAT_PAGES = {
  workspace: ({ workspaceId }) => !!workspaceId,
  project: () => true,
};

/** Which page a Build agent's chat opens on, or null when it is on neither —
 *  its row is then not pressable at all, rather than pressable for nothing. A
 *  row that names its workspace opens there, whatever kind it is (#226). */
export const buildAgentChatKind = ({ kind, workspaceId }) =>
  [kind, "workspace"].find((page) => CHAT_PAGES[page]?.({ workspaceId })) || null;

/** The route a press on a Build agent's row goes to: the same conversation
 *  route every other link to an agent's chat is written from. */
export function buildAgentChatRoute({ agentId, kind, workspaceId }, { deviceId, projectId }) {
  const page = buildAgentChatKind({ kind, workspaceId });
  return page ? conversationRoute({ kind: page, projectId, deviceId, workspaceId, agentId }) : null;
}

const workPrint = (agent) => [
  agent.state ?? null, !!agent.working, agent.working_time?.since || null, agent.turn_open ?? null,
  surfaceActivity(agent),
];

/** What the lineage answers depend on, as one string: who made whom, where
 *  each lives, and what runs. Two reads with the same print answer alike, so
 *  a row rewritten for anything else (a message, a read cursor) moves nothing
 *  drawn from here. */
export function lineagePrint(members) {
  return JSON.stringify(members.map(({ agent, kind, entityId, workspaceId, workspaceName }) => [
    agent.id, canonicalConversationOf(agent), agent.created_by || null, agent.name || null, agent.ordinal || null,
    kind, agent.provider || null, agent.active_model || null, agent.model || null,
    agent.start_error || null, workPrint(agent),
    entityId, workspaceId, workspaceName,
  ]));
}
