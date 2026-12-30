// The read cursor: telling the daemon an entry has been read, on the machine
// that keeps it.
//
// An inbox caller names an entity, so its row supplies the device. A chat
// already knows its device and supplies it explicitly, even before the inbox
// has indexed that owner's row.

import { viewportReportDelay } from "./visibleReadPriority.js";
import { entityIdOf } from "./entityId.js";
import { verbCall } from "./inboxDevices.js";
import { captureDeviceGreeting, contextFor, homeContext, onDeviceStateChanged } from "./deviceContexts.js";
import { pushFence, pushedSince } from "./pushFence.js";
import { captureReadFeed, mergeReadRoster, readStateRows, repairReadFeed, repairReadOwner } from "./readStateRepair.js";
import { captureCachedRecord, mergeCachedReadState } from "./localCache.js";

// The row holding each entity the feed named, minted with every snapshot.
let rowsByEntity = new Map();
const rosterRefreshes = new Map();

/**
 * Tell the bridge this entry has been read. No agent id means the whole entry —
 * which is what opening it means; a bubble passes its own agent.
 *
 * A reader who holds a WINDOW on a long conversation rather than the whole of
 * it passes the sequence that window starts at, so the daemon moves the read
 * cursor only as far as the reader was actually sent. No floor says what it
 * always said: the conversation arrived whole.
 *
 * `readThroughSequence` is the newest message the reader's viewport actually
 * reached. Reading is per message — a panel showing half of what arrived clears
 * half of it — and no sequence says the reader read to the end of what they
 * hold, which is what opening a whole entry means.
 *
 * A chat passes its device explicitly so a cold inbox cannot route its read
 * through another machine. Returns true after the bridge accepts the report;
 * the cached roster tells callers whether its read cursor actually advanced.
 *
 * This is also the hook for a self-initiated ending: merge and abandon are
 * attention-class events, so a merge the user triggered from this client would
 * otherwise badge its own entry. Whoever runs that verb calls this after it.
 */
export async function markSeen(entityId, agentId, readFromSequence = null, readThroughSequence = null, threadId = "", deviceId = null) {
  if (!entityId) return false;
  const row = seenRow(entityId, deviceId);
  const call = verbCall(row);
  let context = readContext(seenDeviceId(row), call);
  const wait = delayForViewport(context, agentId, threadId, readFromSequence, readThroughSequence);
  if (wait) {
    const device = contextFor(context.deviceId);
    const greeting = captureDeviceGreeting(device, { allowLegacy: true });
    await wait;
    if (!sameGreeting(context, greeting)) context = await onReturn(context, device, greeting);
    if (!sameGreeting(context)) return false;
  }
  try {
    await call("entity.seen", seenParams(entityId, agentId, readFromSequence, readThroughSequence, threadId));
  } catch {
    return false;
  }
  // The report was accepted even if this compatibility read cannot finish.
  await queueRosterRefresh(context, entityId).catch(() => null);
  return true;
}

function sameGreeting(context, greeting) {
  if (!context?.active() || greeting && !greeting.current()) return false;
  const device = contextFor(context.deviceId);
  return device?.adapter === context.adapter && !device.offline;
}

// Only for a bounded report that has never been dispatched. A new carrier
// must prove the same process on the same account and paired device. Never
// retry an uncertain delivery or transfer a legacy report across greetings.
function onReturn({ deviceId, call }, device, previous) {
  if (!previous?.epoch) return null;
  const current = () => contextFor(deviceId) === device && device.active() && device.accountActive();
  return new Promise((resolve) => {
    const check = () => {
      const greeting = current() && captureDeviceGreeting(device, { allowLegacy: true });
      if (!greeting && current() && !device.unsupported && device.blocked !== "refused") return;
      stop();
      resolve(greeting?.epoch === previous.epoch ? readContext(deviceId, call) : null);
    };
    const stop = onDeviceStateChanged(check);
    check();
  });
}

// Only the rail supplies both limits. A deliberate Mark all read and
// unbounded legacy reports keep their immediate dispatch.
function delayForViewport(context, agentId, threadId, floor, through) {
  if (agentId && threadId && Number.isSafeInteger(floor) && Number.isSafeInteger(through)) {
    return viewportReportDelay(context.adapter);
  }
}

const seenRow = (entityId, deviceId) => deviceId ? { ...rowHolding(entityId), deviceId } : rowHolding(entityId);
const seenDeviceId = (row) => row?.deviceId || homeContext()?.deviceId;
const seenParams = (entityId, agentId, floor, read, threadId) => ({
  entity_id: entityId,
  ...(agentId ? { agent_id: agentId } : {}),
  ...(threadId ? { thread_id: threadId } : {}),
  ...(typeof floor === "number" ? { read_from_sequence: floor } : {}),
  ...(typeof read === "number" ? { read_through_sequence: read } : {}),
});

// Each pull takes its cache fence after the prior pull has written. Otherwise
// the older fallback write can make the newer read lose its own write fence.
function queueRosterRefresh(context, entityId) {
  const { deviceId } = context;
  const key = JSON.stringify([deviceId, entityId]);
  const held = rosterRefreshes.get(key);
  const previous = held?.context.session === context.session && held?.context.requestScope === context.requestScope
    ? held?.refresh : null;
  const refresh = (previous || Promise.resolve()).catch(() => null).then(() => refreshReadRoster(context, entityId));
  const next = { context, refresh };
  rosterRefreshes.set(key, next);
  return refresh.finally(() => {
    if (rosterRefreshes.get(key) === next) rosterRefreshes.delete(key);
  });
}

function readContext(deviceId, call) {
  const context = contextFor(deviceId);
  const session = context?.session;
  const requestScope = context?.cacheScope;
  return { deviceId, call, session, requestScope, adapter: context?.adapter, capabilities: () => context?.adapter?.capabilities,
    active: () => !context || contextFor(deviceId) === context && context.session === session
      && context.cacheScope === requestScope && context.active() };
}

/** Older bridges emit only a board revision after a read. Refresh the exact
 *  cached roster the badges use, including owners absent from inbox items.
 *  An intervening cache write or generation change always wins. */
async function refreshReadRoster(context, entityId) {
  const { deviceId, call } = context;
  if (!deviceId || !context.active()) return;
  const address = { deviceId, entityId, kind: "row", sub: "" };
  const [before, captured] = await Promise.all([captureCachedRecord(address), captureReadFeed(deviceId)]);
  if (!before?.value && !captured.record?.value) {
    void repairReadOwner(context, entityId).catch(() => null);
    return;
  }
  const fence = pushFence();
  if (!context.active()) return;
  const board = await call("board.list", {});
  const row = readStateRows(board).find((candidate) => entityIdOf(candidate) === entityId);
  await repairSeenRow(context, address, before, row, fence);
  // User-triggered roster writes announce before either background repair.
  void repairReadFeed(context, captured, board, entityId).catch(() => null);
  void repairReadOwner(context, entityId).catch(() => null);
}

function repairSeenRow(context, address, before, row, fence) {
  if (!row || !before?.value) return;
  return mergeCachedReadState(address, before, (held, original) =>
    context.active() && !pushedSince(address, fence) ? mergeReadRoster(held, row, !original) : null);
}

/** The row holding an entity, off the index the last snapshot minted. A caller
 *  names an entity and nothing else — only the feed knows which machine
 *  answered for it, and that is the machine the read cursor belongs to. An
 *  entity no row names is nobody's in particular, and its cursor goes home
 *  (core/inboxDevices.js). */
const rowHolding = (entityId) => rowsByEntity.get(entityId) || null;

/** Every row that names an entity, by that id — minted with each snapshot
 *  rather than scanned for: the agent rail reports a read on every bubble the
 *  reader scrolls past. */
export function indexRowsByEntity(rows) {
  rowsByEntity = new Map();
  for (const row of rows) {
    const entityId = entityIdOf(row);
    if (entityId && !rowsByEntity.has(entityId)) rowsByEntity.set(entityId, row);
  }
}

/** The entries a mutation from this client just ended, cleared in one call. */
export function noteSelfAction(...entityIds) {
  return Promise.all([...new Set(entityIds.filter(Boolean))].map((id) => markSeen(id)));
}
