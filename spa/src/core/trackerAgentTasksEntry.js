// What an agent is carrying on the task board, as one of its SURFACES.
//
// Not a block in the conversation any more (#34). The maintainer, on the #14
// entry as it rolled: "Right now the in review tasks on an agent are just
// noise taking up space on the chat. I had envisioned the tasks activity to be
// the same UX as agents/workflows/tasks/shells. So it's only visible when the
// user wants it to be and there's a clear pattern for done work."
//
// So this file no longer draws anything. It supplies rows, and the surfaces
// layer draws them behind a pill like every other kind — which also gets the
// fold for finished work for free, rather than this file inventing a second
// one beside it.
//
// The rows come off cached lists, and subscribing to those RECORDS is what
// makes the surface live. The project's whole list is one of them, but under
// scoped sync ownership only a mounted Tasks view keeps that one current. So
// while it is mounted this supplier also follows two small lists of the agent
// in focus (core/trackerAgentTaskLists.js). The sync layer reads them when they
// are registered, on a reconnect and on a `tasks` push (#2200).
//
// It supplies from that cache alone and never asks whether the bridge is
// connected or what its greeting said, so a cold or offline start shows the
// pill off the cached list (#104 review). Where there is no list — a bridge that
// has never carried tasks writes none — nothing is supplied and no pill
// appears. Not an empty one: a pill that is always there and opens on nothing
// is one a reader learns to skip.

import { subscribeCache } from "./localCache.js";
import { tasksAddress, readTasksCached } from "./trackerCache.js";
import { agentTaskEntries } from "./trackerAgentTasks.js";
import { followAgentTaskLists, withNewerRows } from "./trackerAgentTaskLists.js";

const NO_LISTS = { agentId: null, rows: () => [], decides: () => false, dispose() {} };

/**
 * Mount the supplier.
 *
 * `onChanged` is called whenever the answer to `entriesFor` would differ — a
 * published list, or the first read landing — and the rail re-syncs its
 * surfaces off it. The rail says which agent is in focus through `follow`, and
 * asks for that agent's rows at paint time.
 */
export function mountAgentTasks({ deviceId, projectId, onChanged } = {}) {
  const state = { whole: null, tasks: [], lists: NO_LISTS, disposed: false };
  const named = Boolean(deviceId) && Boolean(projectId);

  function changed() {
    state.tasks = withNewerRows(state.whole?.value?.tasks || [], state.lists.rows());
    onChanged?.();
  }

  async function reread() {
    if (!named) return;
    const whole = await readTasksCached(deviceId, projectId);
    if (state.disposed) return;
    state.whole = whole;
    changed();
  }

  const unsubscribe = named && subscribeCache(tasksAddress(deviceId, projectId), () => void reread());

  void reread();

  return {
    /** The project's tasks as this rail has read them. What a `#42` written
     *  in a message is resolved against (core/referenceTargets.js): the list
     *  is already here, and reading it twice would be two answers to one
     *  question (#63). */
    tasks: () => state.tasks,

    /** Keep this agent's own lists current until the focus moves. Asking again
     *  for the agent already followed does nothing. */
    follow(agentId) {
      if (!named || state.disposed || state.lists.agentId === (agentId || null)) return;
      state.lists.dispose();
      state.lists = agentId ? followAgentTaskLists({ deviceId, projectId, agentId, onChanged: changed }) : NO_LISTS;
    },

    /** This agent's tasks as surface entries, or none at all — which is what
     *  keeps the pill away from an agent holding and tracking nothing. */
    entriesFor(agentId, working = false) {
      if (!named || !agentId) return null;
      const decided = state.lists.agentId === agentId && state.lists.decides(state.whole);
      const entries = agentTaskEntries(decided ? state.lists.rows() : state.tasks, agentId, { working, deviceId, projectId });
      return entries.length ? entries : null;
    },
    dispose() {
      state.disposed = true;
      state.lists.dispose();
      if (unsubscribe) unsubscribe();
    },
  };
}
