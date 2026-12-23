// One agent inside the cached row of its conversation, rewritten from a verb's
// answer: the rail (core/railWorkItem.js) and the Inbox's row menu
// (core/inboxRowActions.js) both write there, so every surface hears it.
//
// Take `captureAgentRow` before sending the verb and hand it to
// `patchAgentIfUnwritten` after the answer.

import { projectAgentsAddress, readProjectAgents } from "./projectAgentsCache.js";
import { entityIdOf } from "./entityId.js";
import {
  cachedWriteOf,
  captureCachedRecord,
  isCachedWrite,
  mergeCachedIfUnwritten,
  readCached,
  updateCachedFeed,
} from "./localCache.js";

/** Kinds whose row, where the device holds none of its own, is read off the
 *  board's `runs` instead. */
export const READS_BOARD_RUNS = Object.freeze(["workspace", "project"]);

/** A row with one agent rewritten, or null where the row does not name it or
 *  `rewrite` leaves it alone. The agents are on the row, or on its run. */
function rowWithAgent(row, agentId, rewrite) {
  const holder = Array.isArray(row?.agents) ? row : Array.isArray(row?.run?.agents) ? row.run : null;
  const index = holder ? holder.agents.findIndex((agent) => agent?.id === agentId) : -1;
  if (index < 0) return null;
  const rewritten = rewrite(holder.agents[index]);
  if (!rewritten) return null;
  const agents = holder.agents.map((agent, at) => (at === index ? rewritten : agent));
  return holder === row ? { ...row, agents } : { ...row, run: { ...row.run, agents } };
}

/** The complete roster of a project's agents, and the write it holds. */
async function captureRoster({ deviceId, entityId, live }) {
  const address = projectAgentsAddress(deviceId, entityId);
  const written = cachedWriteOf(await captureCachedRecord(address, live));
  return live() ? { entityId, address, written, live } : null;
}

/** The row's own record, else the board's `runs`, and the write it holds. */
async function captureRow({ entityId, kind, address, feed, live }) {
  if (!live() || !address) return null;
  const readsRuns = READS_BOARD_RUNS.includes(kind);
  const record = await (readsRuns ? captureCachedRecord(address, live) : readCached(address));
  if (!live()) return null;
  if (record?.value || !readsRuns) return { entityId, address, written: cachedWriteOf(record), live };
  if (!feed) return null;
  const written = cachedWriteOf(await readCached(feed));
  if (!live()) return null;
  return {
    entityId, address: feed, written, live, runs: true,
    // The null row must stay the same write too: a push may create a row
    // while the feed stays unchanged, and cleanup may then delete that row.
    row: { address, written: cachedWriteOf(record) },
  };
}

/**
 * The record a conversation's agents are read from, and the write it holds
 * right now: a project's complete roster, else the row's own record at
 * `address`, else the board's `runs` in the `feed` record. Null once `live()`
 * is false: the device's cache scope it was asked under has gone.
 */
export async function captureAgentRow(request) {
  const { deviceId, entityId, kind } = request;
  const hasRoster = kind === "project" && await readProjectAgents(deviceId, entityId);
  return hasRoster && request.live() ? captureRoster(request) : captureRow(request);
}

/**
 * Lay `rewrite(agent)` over one agent of the captured row, only while its
 * scope is live and the record still holds the write that was captured.
 * Whatever was written since — a push, another tab's answer — may be newer
 * word than this answer, and nothing on a row says which, so the answer stands
 * down and the record keeps what came. So does one stored before writes were
 * named, which nothing can tell unchanged: the push brings it.
 */
export async function patchAgentIfUnwritten(seen, agentId, rewrite) {
  if (!seen?.live()) return;
  if (!seen.runs) {
    await mergeCachedIfUnwritten(seen.address, seen.written, (row) => (seen.live() ? rowWithAgent(row, agentId, rewrite) : null));
    return;
  }
  await updateCachedFeed(seen.address, (feed, record) => {
    if (!seen.live() || !isCachedWrite(record, seen.written)) return null;
    let moved = false;
    const runs = (feed?.runs || []).map((run) => {
      if (entityIdOf(run) !== seen.entityId) return run;
      const rewritten = rowWithAgent(run, agentId, rewrite);
      moved ||= Boolean(rewritten);
      return rewritten || run;
    });
    return moved ? { ...feed, runs } : null;
  }, { unchanged: [seen.row] });
}
