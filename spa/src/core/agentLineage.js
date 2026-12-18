// Who made whom among a project's agents, read off this device's cached rows
// (#216).
//
// It asks the bridge for nothing. Every work item's row record carries its
// agents' digests, each naming the agent that made it (`created_by`); the
// sync layer rewrites those records on every pull and push, so listening to
// the device's row records gives a live answer with no read of its own. A
// cold or offline start answers off whatever rows are on disk.
//
// Nothing here knows which agent is in focus: the rail asks per agent at
// paint time (core/agentLineageModel.js holds the answers).

import { PROJECT_AGENTS_KIND, PROJECT_AGENTS_SUPPORT_KIND } from "./projectAgentsCache.js";
import { projectRosterRows } from "./projectRosterFeed.js";
import { subscribeCache } from "./localCache.js";
import { ROW_RECORD_KIND } from "./cachedRows.js";
import { entityIdOf } from "./entityId.js";
import { createFeedCacheReader } from "./feedCacheReader.js";
import { AGENT_LINEAGE_SUPPORT_KIND } from "./agentLineageSupport.js";
import { agentIsRunning, agentWorkTime } from "./agentRunning.js";
import { agentLineage, buildAgentEntries, lineageMembers, lineagePrint, withRollup } from "./agentLineageModel.js";

/** The cache writes a read answers to: a row, the workspace and project lists
 *  that say whose run a row is (#226), or what a greeting said about whether
 *  the bridge names makers. */
const REREAD_KINDS = new Set([ROW_RECORD_KIND, "feed", "workspaces", "projects", AGENT_LINEAGE_SUPPORT_KIND, PROJECT_AGENTS_KIND, PROJECT_AGENTS_SUPPORT_KIND]);

function lineageRows(feed, runs = []) {
  const owners = new Set(feed.items.map(entityIdOf));
  const unwatched = runs.filter((row) => Array.isArray(row.agents) && !owners.has(entityIdOf(row)));
  return projectRosterRows({ ...feed, items: [...unwatched, ...feed.items] });
}

function clockWithoutReport(agent, held) {
  const background = !agent.working || agent.turn_open === false;
  const since = (background && held?.since) || agentWorkTime(agent)?.since;
  return since ? { since, background } : null;
}

function clockInterval(agent, held) {
  const reported = agent.working && agent.working_time?.since;
  if (!reported) return clockWithoutReport(agent, held);

  // The first stamp after background-only work belongs to the visible clock.
  // Once recorded, a different stamp identifies a new interval.
  const continues = held?.background || reported === held?.reported;
  return { since: continues ? held.since : reported, reported };
}

/**
 * Mount the reader. `onChanged` is called when a read lands whose answers
 * differ from the last one's, and the rail repaints what it drew from them.
 */
export function mountAgentLineage({ deviceId, projectId, onChanged } = {}) {
  const state = { lineage: null, print: null, disposed: false, reading: false, again: false };
  const named = Boolean(deviceId) && Boolean(projectId);
  const cacheReader = createFeedCacheReader(deviceId);

  /** One read at a time: writes that land during a read ask for one more
   *  after it, however many there were — a pass writes many rows at once. */
  async function reread() {
    if (state.reading) {
      state.again = true;
      return;
    }
    state.reading = true;
    try {
      do {
        state.again = false;
        await readOnce();
      } while (state.again && !state.disposed);
    } finally {
      state.reading = false;
    }
  }

  /** The rows, the lists that say where each lives, and whether the bridge
   *  that wrote them names makers (`agents.createdBy`, #221): all off the cache. */
  async function readOnce() {
    const { record, view: feed, namesMakers } = await cacheReader.refresh();
    if (state.disposed) return;
    const members = lineageMembers(lineageRows(feed, record?.value?.runs), { projectId, workspaces: feed.workspaces, projects: feed.projects });
    const print = `${namesMakers}${lineagePrint(members)}`;
    if (print === state.print) return;
    state.print = print;
    state.lineage = agentLineage(members, { namesMakers });
    for (const id of clocks.keys()) {
      if (!state.lineage.rollup(id).running) clocks.delete(id);
    }
    onChanged?.();
  }

  const clocks = new Map();
  function decorate(agent) {
    const decorated = withRollup(agent, state.lineage);
    if (!decorated) return decorated;
    const interval = agentIsRunning(decorated) && clockInterval(decorated, clocks.get(agent.id));
    if (!interval) {
      clocks.delete(agent.id);
      return decorated;
    }
    clocks.set(agent.id, interval);
    return { ...decorated, running_time: { since: interval.since } };
  }

  let unsubscribe = null;

  return {
    /** Begin reading. Asked for by the rail once its own row has painted: the
     *  lineage reads every row on the device, and a reader first opening a
     *  chat is owed that chat before who made whom. Asking again does nothing. */
    start() {
      if (!named || unsubscribe || state.disposed) return;
      unsubscribe = subscribeCache({ deviceId }, (address) => {
        if (!address?.kind || REREAD_KINDS.has(address.kind)) void reread();
      });
      void reread();
    },
    /** The Build agents this agent made, as Agents-surface entries, or none
     *  at all — which keeps the pill away from an agent that made nothing. */
    buildAgentsFor: (agentId) => buildAgentEntries(state.lineage, agentId, decorate),
    /** The agent with how many agents in its panel run laid beside it. */
    decorate,
    dispose() {
      state.disposed = true;
      if (unsubscribe) unsubscribe();
    },
  };
}
