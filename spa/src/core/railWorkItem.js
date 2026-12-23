// Which work item a rail is standing on, and hearing it move.
//
// A rail is mounted on a ROUTE, and a route is not an entity: a branch is named
// by its project and its name, a workspace by the conversation it holds. The
// device's own rows answer that (core/cachedRows.js), and the row it names is
// the work item — its agents, what they are doing, what they have observed.
// A conversation hidden from the inbox keeps its roster in the cached board's
// `runs` collection, which is also heard here.
//
// This is the whole of the rail's reading: one row address, the watch on it,
// and the workspace list beside it for the one thing a row cannot say. Nothing
// here paints; it hands the rail a row and tells it when there is another. A
// verb's answer about one agent is written here too, into the same record the
// rail reads, so the rail paints it the way it paints a push — and only where
// nothing has written that record since the verb went out.

import { projectAgentsAddress, projectAgentsSupportAddress, readProjectAgents, readProjectAgentsSupport } from "./projectAgentsCache.js";
import { ROW_RECORD_KIND, cachedRouteEntry } from "./cachedRows.js";
import { entityIdOf } from "./entityId.js";
import {
  cachedWriteOf,
  captureCachedRecord,
  isCachedWrite,
  mergeCachedIfUnwritten,
  readCached,
  subscribeCache,
  updateCachedFeed,
} from "./localCache.js";
import { taskAddress, readTaskRecord } from "./taskCache.js";

/** The other record read here: the machine's workspace list, which is the only
 *  thing that says what a workspace is mounted out of. */
const WORKSPACES_RECORD_KIND = "workspaces";

/** Kinds whose row, where the device holds none of its own, is read off the
 *  board's `runs` instead (`cachedRow`). */
const READS_BOARD_RUNS = ["workspace", "project"];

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

/**
 * One rail's reading of the cache.
 *
 * `standOn(row)` is handed each row as it is read. `reread()` is the rail's own
 * full re-read, asked for when a row this rail had none of arrives or when the
 * workspace list moves. `redrawConversation()` is called when — and only when —
 * the sources under the conversation moved, because the file chips in it are
 * addressed against them (core/threadLinks.js) and nothing else would re-draw
 * one. `alive()` is false once the rail is disposed: an answer landing after
 * that belongs to nobody.
 */
export function createRailWorkItem({
  context,
  railContext,
  cacheScope,
  callFor,
  named,
  standOn,
  reread,
  redrawConversation,
  alive,
}) {
  let mountedSources = [];
  let unwatchRow = null;
  let unwatchFeed = null;
  let unwatchSources = null;
  let unwatchProjectRoster = null;
  let unwatchProjectSupport = null;
  let watchedRowId;
  let rereading = null;
  let rereadAgain = false;
  let rowRead = 0;

  const scopeLive = () => Boolean(cacheScope) && cacheScope.active?.() !== false;
  const canRead = () => alive() && scopeLive();

  const rowAddress = (entityId) =>
    (entityId && (context.kind === "task"
      ? cacheScope?.address(taskAddress(context.deviceId, entityId, "get"))
      : cacheScope?.address({ entityId, kind: ROW_RECORD_KIND }))) || null;

  /// Null once the device is retired, like every address its scope gives. A
  /// caller that asks after an await must expect that.
  const feedAddress = () => cacheScope?.address({ entityId: "", kind: "feed" });

  /// The row itself, or nothing where this device holds none — a checkout
  /// nobody has claimed has no row anywhere, and the rail on it is the one that
  /// adopts on its first message.
  const cachedProjectRow = async (entityId) => {
    if (context.kind !== "project") return null;
    const roster = await readProjectAgents(context.deviceId, entityId);
    if (!roster) return null;
    return context.pinnedOnly
      ? { ...roster, pinned_agent_id: null, agents: roster.agents.filter((agent) => agent.id === roster.pinned_agent_id) }
      : { ...roster, project_id: context.projectId };
  };

  const cachedRow = (entityId) => context.kind === "project" ? readProjectRow(entityId) : cachedLegacyRow(entityId);
  const readProjectRow = async (entityId) => {
    if (!canRead()) return null;
    // Cache invalidations supersede a pending snapshot; independent consumers
    // of that same snapshot must not cancel one another's initial paint.
    const token = rowRead;
    const [project, legacy, support] = await Promise.all([cachedProjectRow(entityId), cachedLegacyRow(entityId), readProjectAgentsSupport(context.deviceId)]);
    const row = project || legacy;
    return canRead() && token === rowRead && row ? { ...row, projectWorkersSupported: support.projectWorkers } : null;
  };

  const cachedLegacyRow = async (entityId) => {
    const address = canRead() && rowAddress(entityId);
    if (!address) return null;
    const row = (await readCached(address))?.value;
    if (!canRead()) return null;
    if (row || !READS_BOARD_RUNS.includes(context.kind)) return row || null;
    // An unwatched conversation still has an agent, but its
    // run is deliberately absent from the inbox's `items`. The same board
    // record keeps it in `runs`; read that cached roster for the workspace
    // without putting it back into the inbox as a visible row.
    return cachedRun(entityId);
  };

  const cachedRun = async (entityId) => {
    const address = feedAddress();
    if (!address) return null;
    const feed = (await readCached(address))?.value;
    if (!canRead()) return null;
    return (feed?.runs || []).find((run) => entityIdOf(run) === entityId) || null;
  };

  /// The record `cachedRow` reads this rail's row from, and the write it holds
  /// right now: the row's own, else the board's `runs`. Taken before a verb is
  /// sent, for `patchAgentIfUnwritten` to find unchanged after its answer.
  const legacyRowWrite = async (entityId) => {
    const address = scopeLive() && rowAddress(entityId);
    if (!address) return null;
    const readsRuns = READS_BOARD_RUNS.includes(context.kind);
    const record = await (readsRuns ? captureCachedRecord(address, scopeLive) : readCached(address));
    if (!scopeLive()) return null;
    if (record?.value || !readsRuns) return { entityId, address, written: cachedWriteOf(record) };
    const feed = feedAddress();
    if (!feed) return null;
    const written = cachedWriteOf(await readCached(feed));
    if (!scopeLive()) return null;
    return {
      entityId, address: feed, written, runs: true,
      // The null row must stay the same write too: a push may create a row
      // while the feed stays unchanged, and cleanup may then delete that row.
      row: { address, written: cachedWriteOf(record) },
    };
  };

  const rowWrite = async (entityId) => {
    if (!scopeLive()) return null;
    if (context.kind !== "project" || !await readProjectAgents(context.deviceId, entityId)) {
      return legacyRowWrite(entityId);
    }
    if (!scopeLive()) return null;
    const address = projectAgentsAddress(context.deviceId, entityId);
    const written = cachedWriteOf(await captureCachedRecord(address, scopeLive));
    return scopeLive() ? { entityId, address, written } : null;
  };

  /// Lay `rewrite(agent)` over one agent of this rail's row, in the record
  /// `rowWrite` named — only while that record still holds the write it saw.
  /// Whatever was written since — a push, another tab's answer — may be newer
  /// word than this answer, and nothing on a row says which, so the answer
  /// stands down and the record keeps what came. So does one stored before
  /// writes were named, which nothing can tell unchanged: the push brings it.
  /// The record's watch hands the rail the row again.
  const patchAgentIfUnwritten = async (seen, agentId, rewrite) => {
    if (!seen || !scopeLive()) return;
    if (!seen.runs) {
      await mergeCachedIfUnwritten(seen.address, seen.written, (row) => scopeLive() ? rowWithAgent(row, agentId, rewrite) : null);
      return;
    }
    await updateCachedFeed(seen.address, (feed, record) => {
      if (!scopeLive() || !isCachedWrite(record, seen.written)) return null;
      let moved = false;
      const runs = (feed?.runs || []).map((run) => {
        if (entityIdOf(run) !== seen.entityId) return run;
        const rewritten = rowWithAgent(run, agentId, rewrite);
        moved ||= Boolean(rewritten);
        return rewritten || run;
      });
      return moved ? { ...feed, runs } : null;
    }, { unchanged: [seen.row] });
  };

  /// What the workspace list says about the workspace this rail is standing on:
  /// the name a message sent from here wears, and the sources its conversation's
  /// paths are written against. Neither is on the row — the row belongs to the
  /// conversation the workspace holds — so both come off the entry that
  /// resolved it.
  const learnWorkspaceFacts = (standing, entry) => {
    if (standing !== railContext || standing.kind !== "workspace") return;
    named(entry?.name);
    mountedSources = entry?.directories || [];
  };

  /// Which row in this device's cache is this rail's.
  ///
  /// A context handed its entity knows outright — a project's conversation is
  /// minted by the page, and a task IS its own entity. Everything else is
  /// named by a route and resolved against the device's own rows: a branch by
  /// its project and name, a workspace by the conversation it holds, which is
  /// not the workspace's id (core/cachedRows.js).
  const entityIdFor = async (standing) => {
    if (!canRead()) return null;
    if (standing.entityId) return standing.entityId;
    if (standing.kind === "task") return standing.taskId || null;
    const entry = await cachedRouteEntry(context.deviceId, standing.feedRoute());
    if (!canRead()) return null;
    learnWorkspaceFacts(standing, entry);
    return entry?.entityId || null;
  };

  /// Tasks have no board row. Their detail pull is a writer to the task's
  /// durable get record; its announcement makes this reader take it up. A
  /// warm record is returned immediately while that pull is still in flight.
  const read = async (entityId) => {
    if (!canRead()) return null;
    if (!railContext.workItem) return cachedRow(entityId);
    void readTaskRecord({ deviceId: context.deviceId, taskId: entityId, sub: "get",
      read: () => railContext.workItem(callFor()), force: true }).catch(() => null);
    return cachedRow(entityId);
  };

  const takeUpRow = async (entityId) => {
    const token = ++rowRead;
    const row = await cachedRow(entityId);
    if (canRead() && token === rowRead && watchedRowId === entityId && row) standOn(row);
  };

  /// One re-read at a time, and one more where something moved while it ran.
  ///
  /// Resolving a route walks every row the device holds, so a re-read per row
  /// written would cost N of those walks for the N rows one sync pass writes —
  /// on exactly the path the cache exists to make fast. Collapsing them loses
  /// nothing: the read that follows the burst sees every row in it.
  const rereadOnce = async () => {
    if (rereading) {
      rereadAgain = true;
      return rereading;
    }
    rereading = (async () => {
      do {
        rereadAgain = false;
        await reread();
      } while (rereadAgain && alive());
    })().finally(() => {
      rereading = null;
    });
    return rereading;
  };

  /// No row on this device answers to this route yet — a checkout nobody has
  /// claimed, or a boot whose first pass has not written the rows. Hear the
  /// rows as a whole until one of them is this rail's, and stop as soon as one
  /// is: this is the wide watch, and the narrow one is better.
  const watchForARowOfOurOwn = () => {
    const deviceAddress = cacheScope?.address({});
    if (!deviceAddress) return null;
    return subscribeCache(deviceAddress, (changed) => {
      if (changed.kind && changed.kind !== ROW_RECORD_KIND) return;
      void rereadOnce();
    });
  };

  const watchFeed = (entityId) => {
    const feed = READS_BOARD_RUNS.includes(context.kind) && feedAddress();
    return feed ? subscribeCache(feed, () => void takeUpRow(entityId)) : null;
  };

  /// Hear this row move. One watcher, re-pointed when the rail learns which row
  /// it is on — a branch adopted by its first message gains a row it did not
  /// have when it mounted.
  const watchRow = (entityId) => {
    if (watchedRowId === entityId) return;
    unwatchRow?.();
    unwatchFeed?.();
    unwatchProjectRoster?.();
    unwatchProjectSupport?.();
    unwatchRow = null;
    unwatchFeed = null;
    watchedRowId = entityId;
    if (context.kind === "project") {
      unwatchProjectRoster = subscribeCache(projectAgentsAddress(context.deviceId, entityId), () => void takeUpRow(entityId));
      unwatchProjectSupport = subscribeCache(projectAgentsSupportAddress(context.deviceId), () => void takeUpRow(entityId));
    }
    const address = rowAddress(entityId);
    unwatchRow = address
      ? subscribeCache(address, () => void takeUpRow(entityId))
      : watchForARowOfOurOwn();
    if (address) unwatchFeed = watchFeed(entityId);
  };

  /// The workspace list moved. Read everything again, and where the sources
  /// moved with it say so: the conversation has to be re-drawn for chips that
  /// are addressed against them.
  const takeUpSources = async () => {
    const held = JSON.stringify(mountedSources);
    await reread();
    if (!canRead() || JSON.stringify(mountedSources) === held) return;
    redrawConversation();
  };

  /// Hear the workspace list move. A source mounted or unmounted while the rail
  /// is open moves no row — the row is the conversation's — so the list is
  /// watched on its own, and only where there is a workspace to be mounted out
  /// of.
  const watchMountedSources = () => {
    if (context.kind !== "workspace" || unwatchSources) return;
    const address = cacheScope?.address({ entityId: "", kind: WORKSPACES_RECORD_KIND });
    if (!address) return;
    unwatchSources = subscribeCache(address, () => void takeUpSources());
  };

  return {
    entityIdFor,
    read,
    cachedRow,
    rowAddress,
    rowWrite,
    patchAgentIfUnwritten,

    /** The entity the row watch is pointed at, for a reader that needs a name
     *  for this rail before any row has answered. */
    entityId: () => watchedRowId,

    /** The sources the workspace under this rail is mounted out of. */
    sources: () => mountedSources,

    /** Listen: to this rail's row, and to the list the sources are on. */
    watch(entityId) {
      watchRow(entityId);
      watchMountedSources();
    },

    unwatch() {
      unwatchRow?.();
      unwatchRow = null;
      unwatchFeed?.();
      unwatchFeed = null;
      unwatchSources?.();
      unwatchSources = null;
      unwatchProjectRoster?.();
      unwatchProjectSupport?.();
    },
  };
}
