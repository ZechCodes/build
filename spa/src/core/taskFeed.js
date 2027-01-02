// One snapshot of every device's board, read off the cache and nothing else —
// for the surfaces that live on every page (the sidebar, the nav badge) and for
// the inbox itself. The plan/run split means the feed carries both collections;
// consumers read `plans` and `runs` separately.
//
// NOTHING HERE READS A BRIDGE. The sync layer is the one reader of the wire
// (core/cacheSync.js) and it writes what it reads; this module holds each
// device's records as a snapshot and re-reads them when the cache announces
// that one of them moved. There is no timer: a push lands in the cache within a
// second for the workspace on screen and within the background cooldown for the
// rest, and the announcement behind that write is what moves the rail.
//
// A device's rows are the `feed` record's list with each row's OWN record laid
// over it. Both, because neither is the whole answer: the board pushes deltas,
// so a workspace made since the last pass rode in on its own `state` item and
// lives as a row record and nowhere else — and a bare checkout nobody has
// claimed names no entity at all, so it has no record of its own and lives in
// the board's list and nowhere else. The legacy collections the board still
// carries (plans, runs, external worktrees, and the lifecycle verbs running
// right now) come from the `feed` record, which is the only place they are.
//
// The merge is pure and lives in core/feedMerge.js.

import { notifyEach } from "./notifyEach.js";
import { App } from "../appState.js";
import { liveContexts } from "./deviceContexts.js";
import { createFeedCacheReader } from "./feedCacheReader.js";
import { entityIdOf } from "./entityId.js";
import { projectListChanging, registerSpaceProjects, spaceFeed, watchSpaceSelection } from "./spaceView.js";
import { mergeFeeds, withoutProject } from "./feedMerge.js";
import { onAlertsChanged } from "./alertStore.js";
import { syncDevice } from "./cacheSync.js";
import { DEVICES_ADDRESS, readCached, subscribeCache } from "./localCache.js";
import { isAtLeastAsFresh, withCacheFreshness } from "./cacheFreshness.js";
import { feedReferenceIndex } from "./referenceIndexFeed.js";
import { AGENT_LINEAGE_SUPPORT_KIND } from "./agentLineageSupport.js";
import { withFeedAgentRollups } from "./agentLineageFeedModel.js";
import { createSnoozeClock } from "./snoozeClock.js";
import { snapshotThreadReaders, subscribeThreadReaders } from "./syncVisibleScopes.js";
import { freshestRosters } from "./inboxRoster.js";
import { sameContent } from "./sameContent.js";
import { trailingRead } from "./trailingRead.js";
import { createPace } from "./updatePace.js";

const subscribers = new Set();
let unwatchSpaces;
const byDevice = new Map(); // deviceId → that device's last snapshot
const lineageSupport = new Map();
const watchers = new Map(); // deviceId → the cache subscription behind it
const readers = new Map(); // deviceId → what reads its records, and how often
let running = false; // whether startFeed has been called and not stopped
let unwatchDevices = null;
let unwatchReaders = null;

/** The record kinds a device's snapshot is made of. Everything else under a
 *  device — a status, a diff, a conversation — moves several times a second
 *  while an agent works and says nothing about the rail, so an announcement
 *  naming one of those is not a re-read. */
const FEED_KINDS = new Set(["project-agents", "project-agents-support", "feed", "projects", "workspaces", "row", AGENT_LINEAGE_SUPPORT_KIND]);

/** Subscribe to feed snapshots ({items, plans, runs, externalWorktrees,
 *  pending, projects, devices}); the current snapshot (if any) is delivered
 *  immediately. Returns unsubscribe. */
export function subscribeFeed(listener, { allSpaces = false } = {}) {
  // Only the legacy URL resolver and the worker's notification privacy check
  // need the full set of owners. Neither paints these records.
  const fn = allSpaces ? () => listener(mergeFeeds(byDevice, App.devices.map(device => device.id))) : listener;
  subscribers.add(fn);
  if (byDevice.size) fn(allSpaces ? undefined : merged());
  return () => subscribers.delete(fn);
}

const merged = () => {
  const isBeingRead = snapshotThreadReaders();
  const displayed = new Map([...byDevice].map(([deviceId, snapshot]) => [deviceId,
    withFeedAgentRollups(spaceFeed(deviceId, snapshot), { namesMakers: lineageSupport.get(deviceId),
      isBeingRead: (identity) => isBeingRead({ ...identity, deviceId }) })]));
  return mergeFeeds(displayed, App.devices.map((device) => device.id));
};

/** The devices the last delivery was merged in the order of. */
let deliveredOrder = "";
const deviceOrder = () => JSON.stringify(App.devices.map((device) => device.id));

/** Everything in the merge that can be snoozed: the rows and their agents. */
const feedConversations = ({ items = [], projects = [], runs = [] }) => [...items, ...projects, ...runs].flatMap((row) =>
  [row, ...[row, row.run, row.projectRoster].flatMap((holder) => holder?.agents || [])]);

/** A snooze's end changes what every surface counts, with nothing written. */
const snoozes = createSnoozeClock(() => deliverFeed());
// Every surface painted from the feed wears the alerts' bubble too (#422).
onAlertsChanged(() => deliverFeed());

/** Hand every subscriber the merge as it stands, with nothing read. The cache
 *  reads deliver after they land; this is for the other reason a surface's
 *  answer changes — the home device moved, so the slice each here-surface keeps
 *  is about a different machine now. */
export function deliverFeed() {
  const snapshot = merged();
  deliveredOrder = deviceOrder();
  if (running) snoozes.follow(feedConversations(snapshot));
  notifyEach(subscribers, snapshot);
}

// ─── One device's snapshot ───────────────────────────────────────────────────

/**
 * One device's view, out of its records.
 *
 * `cached` says this is the boot paint — the records as the last session left
 * them, with nobody having written to them since this tab opened. Whoever is
 * waiting for a device to speak reads it (views/resolving.js), and the sync
 * layer reads it as "not my own echo". A write heard through the cache clears
 * it, whichever tab made the write.
 *
 * `pending` is the lifecycle verbs a board read found running. Those settled
 * long ago in a record nobody has rewritten, so a boot paint carries none; once
 * a pass has written the record, what it says is about now.
 */
function stampedBoard(record) {
  const held = record?.value || {};
  const rows = (field) => (held[field] || []).map((row) => withCacheFreshness(row, record));
  return { ...held, items: rows("items"), runs: rows("runs") };
}

function feedSnapshot(record, view, live) {
  const resolutionReady = Boolean(record) || [view.items, view.projects, view.workspaces].some((rows) => rows.length);
  const listsPresent = Object.values(view.listKnowledge).some((list) => list.present);
  if (!resolutionReady && !listsPresent) return null;
  const board = stampedBoard(record);
  return {
    ...board,
    items: rowsOverBoard(board.items, view.items),
    projects: view.projects,
    workspaces: view.workspaces,
    listKnowledge: view.listKnowledge,
    // An observed empty roster can precede the board that answers a deep link.
    resolutionReady,
    // A runtime observation can write this record before any read has listed
    // what the device holds; only a list, empty or not, is an answer.
    boardListed: Array.isArray(record?.value?.items),
    pending: live ? board.pending || [] : [],
    cached: !live,
  };
}

/** The board's list and standalone rows, taking the newer copy of each entity.
 * A board read can arrive after a state push, or a push after the board; the
 * row's observation time decides. Local feed rewrites preserve that time.
 * Rows absent from the list are appended. */
function rowsOverBoard(listed, rows) {
  const byEntity = new Map(rows.filter((row) => entityIdOf(row)).map((row) => [entityIdOf(row), row]));
  const items = (listed || []).map((item) => {
    const row = byEntity.get(entityIdOf(item));
    return row && isAtLeastAsFresh(row, item) ? row : item;
  });
  const named = new Set(items.map(entityIdOf).filter(Boolean));
  return [...items, ...rows.filter((row) => !named.has(entityIdOf(row)))];
}

/** What a snapshot says. When its lists were last observed is not part of it:
 *  nothing shows that, and every pass moves it. When its rows were observed is
 *  part only where it decides which of two rosters is shown. */
function contentOf({ listKnowledge, ...rest }) {
  const rosterOf = freshestRosters([...rest.items, ...rest.runs]);
  return [
    rest,
    Object.entries(listKnowledge).map(([list, { present }]) => [list, present]),
    rest.runs.map((run) => rosterOf(run.projectKey, entityIdOf(run))?.agents),
  ];
}

/** Whether everyone has already been handed what this read found. */
const alreadyDelivered = (deviceId, state, snapshot, namesMakers) => state.delivered
  && deliveredOrder === deviceOrder()
  && lineageSupport.get(deviceId) === namesMakers
  && byDevice.has(deviceId) && sameContent(contentOf(byDevice.get(deviceId)), contentOf(snapshot));

/** Read a device's records and hand the snapshot on if it says something new.
 *  Most writes repeat what the cache already said: a pass rewrites the board
 *  whether or not it moved (#2033). The snapshot is kept either way, for the
 *  observation times the next read is compared by. */
async function readDeviceOnce(deviceId, state) {
  const { record, view, namesMakers } = await state.cache.refresh();
  if (readers.get(deviceId) !== state) return;
  const snapshot = feedSnapshot(record, view, state.live);
  if (!snapshot) return;
  const isKnown = alreadyDelivered(deviceId, state, snapshot, namesMakers);
  byDevice.set(deviceId, snapshot);
  lineageSupport.set(deviceId, namesMakers);
  registerAssignments(deviceId, snapshot);
  if (isKnown) return;
  state.delivered = true;
  deliverFeed();
}

function registerAssignments(deviceId, { projects, workspaces, items, runs, listKnowledge }) {
  registerSpaceProjects(deviceId, projects, workspaces, [...items, ...runs], listKnowledge.projects.present);
}

/** The one reader of a device's records. The cache keeps count of which moved,
 *  so writes that arrive together are one read; `pace` says when. */
function readerFor(deviceId) {
  if (!readers.has(deviceId)) {
    const state = { live: false, delivered: false, first: null, cache: createFeedCacheReader(deviceId) };
    state.read = trailingRead(() => readDeviceOnce(deviceId, state));
    state.pace = createPace(() => void state.read());
    readers.set(deviceId, state);
  }
  return readers.get(deviceId);
}

/** A page may be standing empty until a device has listed what it holds, so
 *  what comes before that list, and the list itself, is read at once. */
function hearWrite(deviceId) {
  const { pace } = Object.assign(readerFor(deviceId), { live: true });
  if (byDevice.get(deviceId)?.boardListed) pace.soon();
  else pace.now();
}

function dropReader(deviceId) {
  readers.get(deviceId)?.pace.stop();
  readers.delete(deviceId);
}

/** Whether an announcement is one the rail is made of. An eviction names a
 *  prefix and no kind — everything under an entity went — and that always is. */
const movesTheFeed = (address) => address.kind === undefined || FEED_KINDS.has(address.kind);

/**
 * Read one device's records and hear every later write to them.
 *
 * Idempotent, and a no-op before `startFeed` — the seam a device joining or
 * resuming after the feed started comes in through, so a bridge that arrives
 * late is painted as soon as its pass writes anything.
 */
export function joinFeed(context) {
  return watchDevice(context?.deviceId);
}

function watchDevice(deviceId) {
  if (!running || !deviceId) return undefined;
  if (watchers.has(deviceId)) return readers.get(deviceId)?.first;
  watchers.set(
    deviceId,
    subscribeCache({ deviceId }, (address) => {
      if (address.kind === "projects") projectListChanging(deviceId);
      if (movesTheFeed(address)) hearWrite(deviceId);
    }),
  );
  const state = readerFor(deviceId);
  state.first = state.read();
  return state.first;
}

/** Every device the account knows paints from its own cache — the rail is the
 *  whole account's, so a device whose session is still opening is not a gap.
 *
 *  Which machines those are is read off disk as well as off the app: the boot
 *  paint runs before `GET /api/devices` has answered, so `App.devices` is
 *  still empty while the list the last read left is not. */
async function watchKnownDevices() {
  const cached = (await readCached(DEVICES_ADDRESS))?.value || [];
  const ids = [...new Set([...cached, ...App.devices].map((device) => device?.id).filter(Boolean))];
  return Promise.all(ids.map((deviceId) => watchDevice(deviceId)));
}

/** Whether the reference index (core/referenceIndex.js) is being filled from
 *  this feed (#229). Started with the first feed and kept: it is a listener
 *  on the snapshots delivered here and on the task lists' records, so it reads
 *  nothing of its own while the feed is stood down, and what it last held is
 *  what the cache last said. */
let referenceIndexFed = false;
function startReferenceIndex() {
  if (referenceIndexFed) return;
  referenceIndexFed = true;
  feedReferenceIndex({ subscribeFeed });
}

/** Start reading the cache. Answers when every known device's records have been
 *  read, so a caller painting a shell off disk can put the rail's rows in the
 *  same frame as the shell. */
export function startFeed() {
  stopFeed();
  running = true;
  unwatchSpaces = watchSpaceSelection(deliverFeed);
  unwatchReaders = subscribeThreadReaders(deliverFeed);
  startReferenceIndex();
  unwatchDevices = subscribeCache(DEVICES_ADDRESS, () => void watchKnownDevices());
  liveContexts().forEach((context) => watchDevice(context.deviceId));
  return watchKnownDevices();
}

export function stopFeed() {
  watchers.forEach((unsubscribe) => unsubscribe());
  watchers.clear();
  [...readers.keys()].forEach(dropReader);
  running = false;
  unwatchSpaces?.();
  unwatchSpaces = null;
  snoozes.dispose();
  if (unwatchDevices) unwatchDevices();
  unwatchDevices = null;
  unwatchReaders?.();
  unwatchReaders = null;
}

/** Forget a device: its records stop being heard, its rows leave the merge, and
 *  everyone is told what is left. Called when its context is retired. */
export function dropFeedDevice(deviceId) {
  watchers.get(deviceId)?.();
  watchers.delete(deviceId);
  dropReader(deviceId);
  lineageSupport.delete(deviceId);
  if (byDevice.delete(deviceId)) {
    registerSpaceProjects(deviceId, null);
    deliverFeed();
  }
}

/**
 * Take one project's rows out of a device's snapshot, and tell everyone.
 *
 * The other half of hiding a project (core/projectHide.js): the records on disk
 * are where a gone machine's rows live between sessions, but the snapshot in
 * memory is what the rail is painting right now — and a hide that only cleared
 * the disk would repaint the block from memory before the reader's finger left
 * the button.
 *
 * Hands back the device's view AS IT STOOD, so the caller can read the entity
 * ids it is about to evict off the rows it just removed. Null when that device
 * has no snapshot here at all.
 */
export function dropFeedProject(deviceId, projectKey) {
  const view = byDevice.get(deviceId);
  if (!view || !projectKey) return null;
  const next = withoutProject(view, projectKey);
  byDevice.set(deviceId, next);
  registerAssignments(deviceId, next);
  deliverFeed();
  return view;
}

/** Ask for a pass now (after adding a project, adopting, …) — every live
 *  device, or just the one named. The pass is the sync layer's; what it writes
 *  comes back here as an announcement, the same way a push does. */
export function refreshFeed(deviceId = null, reason = "mutation") {
  const ids = deviceId === null ? liveContexts().map((context) => context.deviceId) : [deviceId];
  return Promise.all(ids.map((id) => syncDevice(id, reason)));
}
