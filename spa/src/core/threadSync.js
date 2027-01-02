// The one read-and-merge path for a conversation window.
//
// The ordered cache pass and a surface opening a cold conversation both come
// through here. That keeps the first-page request, gap handling and cache
// write identical; the surface only gives a cold read foreground priority.
//
// # What a forward read cannot see (#120)
//
// A forward read walks the conversation's own order: the items made after the
// cursor. Updates under the cursor travel by push. Forward pages also carry
// an opt-in dismissal delta for changes missed while away. If the counter
// moved on something the page omits, the recent held items are read again.
//
// The forward read moves the cursor past the evidence, so the debt is written
// down in the same write: `repairThrough`, the counter a repair must read at or
// past. It stays on the record until a repair has — through a failed repair, a
// pass stood down under it, a reload.

import { LATEST_THREAD_ITEMS, LEAN_COLD_THREAD_MESSAGES, REPAIRED_THREAD_ITEMS } from "./cacheThresholds.js";
import { mergeCachedAtomically, readCached } from "./localCache.js";
import { coordinatedRead, requestPriorityFields, rpcReadKey } from "./readRequests.js";
import { bridgeCapabilities } from "./changeEvents.js";
import {
  THREAD_RECORD_KIND,
  isDismissedPost,
  isProvisionalItem,
  latestItemSequence,
  mergeHeldDismissals,
  mergeThreadItems,
  threadItemKey,
  threadPageFloor,
  threadWindowFloor,
  windowFromThreadPayload,
} from "./thread.js";
import { digestCovering, mergeActivityDigests } from "./activityDigest.js";
import { threadHistoryStart, trimThreadHistory } from "./threadRetention.js";
import { differentThreadGeneration, threadGenerationParam } from "./threadGeneration.js";
import { withoutDismissedMarks } from "./userMessageMarks.js";

export { differentThreadGeneration, threadGenerationParam };

const ALWAYS_ACTIVE = () => true;
const threadSub = (request) => request.conversationId || request.agentId || "";
const validThreadRequest = (request) =>
  !!request?.deviceId && !!request.entityId && !!threadSub(request) && typeof request.call === "function";
const threadTarget = (request) => request.address || {
  deviceId: request.deviceId,
  entityId: request.entityId,
  kind: THREAD_RECORD_KIND,
  sub: threadSub(request),
};
const requestPriority = (request) => request.priority === undefined ? "foreground" : request.priority;
const requestIsActive = (request) => (request.active === undefined ? ALWAYS_ACTIVE : request.active)();

// Only reads dispatched under the same acknowledged coverage can share a
// reply. An opening page already on the wire cannot cover the admission gap.
const coverageBySession = new WeakMap();

export function acknowledgeThreadCoverage(session) {
  if (session) coverageBySession.set(session, (coverageBySession.get(session) || 0) + 1);
}

function readThreadPage(request, params) {
  const priority = requestPriority(request);
  const load = (envelope) => request.call("thread.page", params, envelope);
  if (!request.session) return load(requestPriorityFields(priority));
  const key = rpcReadKey({
    deviceId: request.deviceId, requestScope: request.session, repository: request.opening,
    method: "thread.page", params: [threadTarget(request).sub, coverageBySession.get(request.session), params],
  });
  return coordinatedRead({ key, priority, load, active: () => requestIsActive(request) });
}

async function requestThreadPage(request, params, cold = false) {
  try {
    const activity = threadActivityParam(request.deviceId);
    const limit = cold && activity.activity === "newest" ? LEAN_COLD_THREAD_MESSAGES : params.limit;
    const page = await readThreadPage(request, {
      ...params, ...activity, ...threadDismissalsParam(request.deviceId), limit,
    });
    return page ? { page: threadPageWithDismissals(page, params.newest ? null : params.after_sequence), lean: activity.activity === "newest" } : null;
  } catch {
    return null;
  }
}

/** Lean projection is a per-device wire feature, checked at dispatch. */
export const threadActivityParam = (deviceId) =>
  bridgeCapabilities(deviceId)?.threads?.leanActivity === true ? { activity: "newest" } : {};

export const threadDismissalsParam = (deviceId) =>
  bridgeCapabilities(deviceId)?.threads?.dismissFailed === true ? { include_dismissals: true } : {};

/** Dismissed rows in the selection still mark its floor. A forward page
 * can also carry mutations to earlier rows. Those merge into held copies
 * separately and must not extend the page's coverage. */
export function threadPageWithDismissals(page, after = null) {
  if (!page?.dismissed_items?.length) return page;
  const floor = Math.max((after ?? 0) + 1, page.oldest_sequence || 0);
  // A dismissal delta spans the entire snapshot, even when a forward page
  // only ships its beginning. Never mistake a later tombstone for coverage.
  const ceiling = after !== null && page.has_more ? forwardCut(page) : Infinity;
  const selected = page.dismissed_items.filter((item) => isDismissedPost(item)
    && item.data.sequence >= floor && item.data.sequence <= ceiling);
  return selected.length ? { ...page, items: mergeThreadItems(page.items, selected) } : page;
}

const requestForwardPage = (request, held, { after, newest }) => requestThreadPage(request, {
  ...threadPageParams(request.entityId, request.agentId || "", after),
  ...(newest ? { newest: true } : {}),
  ...threadGenerationParam(threadIdFor(request, held)),
}, !holdsAWindow(held));

const snapshotEnd = (page) => Number(page.thread_last_sequence || 0);
// A completely dismissed selection still certifies its oldest creation.
const forwardCut = (page) => highestCreationSequence(page.items) || Number(page.oldest_sequence || 0);
const delivered = (held) => Number(held?.deliveredSequence || 0);

/** Commit each page before asking for more. An unread cursor of zero
 * starts at the beginning. null means read, undefined means unknown. */
export async function syncThreadWindow(request) {
  if (!validThreadRequest(request)) return false;
  const target = threadTarget(request);
  const held = (await readCached(target))?.value;
  if (!threadIdsAgree(request.threadId, held?.thread_id)) return false;
  const complete = await walkThreadPages(request, target, held);
  if (!complete || !requestIsActive(request)) return false;
  await repairRecentItems(request, target);
  return !request.revalidate || revalidateHeldWindow(request, target);
}

/** A lost change cursor requires current copies of the retained window.
 * Use ordinary forward pages and let them update only rows already held. */
async function revalidateHeldWindow(request, target) {
  const held = (await readCached(target))?.value;
  const floor = threadWindowFloor(held);
  return !floor || revalidateThreadSpan(request, target, held, floor, highestCreationSequence(held.items));
}

async function revalidateThreadSpan(request, target, held, floor, through) {
  let after = floor - 1;
  while (after < through && requestIsActive(request)) {
    const response = await requestForwardPage(request, held, { after });
    if (!response || !repairGenerationMatches(request, held, response.page)) return false;
    const { page } = response;
    if (!await commitRevalidatedCopies(request, target, page, floor)) return false;
    if (!page.has_more) return true;
    const next = forwardCut(page);
    if (next <= after) return false;
    after = next;
  }
  return after >= through;
}

async function commitRevalidatedCopies(request, target, page, floor) {
  let sameWindow = false;
  const committed = await mergeCachedAtomically(target, (current) => {
    sameWindow = requestIsActive(request) && !differentThreadGeneration(current, page)
      && threadWindowFloor(current) >= floor && !current.catchingUpThrough;
    return sameWindow ? repairedThreadWindow(current, page) : null;
  }, { reportCommit: true });
  return sameWindow && committed;
}

async function walkThreadPages(request, target, held) {
  while (requestIsActive(request)) {
    const step = await nextThreadPage(request, held);
    if (!step) return false;
    const { page, progress } = step;
    if (!progress.more && needsDismissalRefresh(held, page)) return refreshTruncatedDismissals(request, target, page);
    const committed = await mergeCachedAtomically(target, (current) =>
      requestIsActive(request) ? mergedThreadPage(current, page, progress) : null, { reportCommit: true });
    if (!committed) return false;
    if (!progress.more) return true;
    held = (await readCached(target))?.value;
    if (!coversPage(held, step)) return false;
    if (!held.catchingUpThrough) return true;
  }
  return false;
}

const coversPage = (held, { page, progress }) => held
  && !differentThreadGeneration(held, page) && delivered(held) >= progress.through;

// A known read chat can take a single newest page. An address-only
// push has no such evidence, and a partial walk must keep its prefix.
function pageSelection(held, unreadAfter) {
  const through = delivered(held);
  if (!through) return { after: unreadAfter ?? null };
  if (unreadAfter > through + LATEST_THREAD_ITEMS) return { after: unreadAfter, restart: true };
  return { after: through, newest: unreadAfter === null && !held.catchingUpThrough };
}

async function nextThreadPage(request, held) {
  const selection = pageSelection(held, request.unreadAfter);
  const response = await requestForwardPage(request, held, selection);
  if (!response || !repairGenerationMatches(request, held, response.page)) return null;
  const { page, lean } = response;
  const append = holdsAWindow(held) && !selection.restart;
  const progress = pageProgress(page, selection, lean, append);
  return progress && { page, progress };
}

/** A confirmation may read the newest page unless an unread walk still
 *  owns the saved window. Apply its next page with the usual coverage cut. */
export async function refreshThreadWindow(held, read) {
  if (!held?.catchingUpThrough) {
    // An unqualified backwards read starts at the newest stored message.
    const page = threadPageWithDismissals(await read({}));
    return threadWindow(held, page, { newest: true });
  }
  const selection = pageSelection(held, undefined);
  const page = threadPageWithDismissals(await read({ after_sequence: selection.after }), selection.after);
  const progress = pageProgress(page, selection, false, holdsAWindow(held));
  if (!progress) throw new Error("Conversation refresh did not advance the saved window");
  return mergedThreadPage(held, page, progress);
}

function pageProgress(page, { after, newest, restart }, lean, append) {
  if (newest && pageSkipsWindow(page, lean)) return { after: null };
  const more = !newest && after !== null && page.has_more === true;
  const through = more ? forwardCut(page) : snapshotEnd(page);
  if (more && through <= after) return null;
  const debt = append && changedUnderCursor(page, after, lean, through) ? through : 0;
  return { after, through, more, debt, restart };
}

// A fresh walk has already discarded stale copies. A very large backlog
// can exceed the dismissal delta bound for many consecutive pages.
const needsDismissalRefresh = (held, page) => page.dismissals_truncated === true
  && holdsAWindow(held) && !held.catchingUpThrough;

async function refreshTruncatedDismissals(request, target, page) {
  let dropped = false;
  const committed = await mergeCachedAtomically(target, (current) => {
    dropped = false;
    if (!requestIsActive(request) || !current || differentThreadGeneration(current, page)) return null;
    if (delivered(current) > snapshotEnd(page)) return null;
    dropped = true;
    return discardStaleWindow(current, page);
  }, { reportCommit: true });
  return committed && dropped && syncThreadWindow(request);
}

// A truncated delta cannot prove which cached posts (or user marks) were
// dismissed. A partial answer can seed the replacement in the same commit.
function discardStaleWindow(current, page) {
  const { repairThrough: _repair, userMarks: _marks, ...held } = current;
  const items = held.items.filter((item) => isProvisionalItem(item) || latestItemSequence(item) > page.thread_last_sequence);
  return { ...held, items, activityDigests: [], deliveredSequence: 0 };
}

/** The window the forward merge leaves, with the repair it owes written into
 *  it — onto the window as it stood where the page added nothing to it. */
function owingRepair(current, next, owed) {
  const window = next || current;
  if (!owed || !holdsAWindow(window)) return next;
  return { ...window, repairThrough: Math.max(owed, Number(window.repairThrough || 0)) };
}

/**
 * Whether something under the cursor changed in place: the conversation's
 * counter moved past it on a value no item on the forward page wears.
 *
 * Every item made and every change in place takes the next value of one
 * counter (bridge thread/conversation.rs `next`), and an unbroken forward page
 * carries every item made past the cursor. So a value past the cursor that no
 * item on it wears was taken by a change to an item under the cursor. An item
 * changed twice leaves its first value unworn too, which costs a read and
 * never misses one. On a partial page count only values through its cut.
 */
function changedUnderCursor(page, after, lean, through) {
  if (!after || after < threadHistoryStart(page)) return false;
  const omitted = lean ? omittedNewActivity(page, after) : 0;
  const worn = valuesWornPast([...(page.items || []), ...(page.dismissed_items || [])], after, through);
  return through - after > worn.size + omitted;
}

/** A wholly new run's census accounts for creations intentionally omitted
 * by lean paging. A run crossing the cursor says nothing exact about how
 * many creations happened since it, so those reads keep conservative repair. */
const omittedNewActivity = (page, after) =>
  (page.activity_digests || []).filter((digest) => digest.from_sequence > after).reduce((total, digest) => {
    const shipped = (page.items || []).filter((item) =>
      item.data?.sequence >= digest.from_sequence && item.data?.sequence <= digest.through_sequence).length;
    return total + Math.max(0, Number(digest.rows || 0) - shipped);
  }, 0);

/** Every counter value past the cursor that an item wears. */
function valuesWornPast(items, after, through) {
  const worn = new Set();
  for (const item of items || []) {
    for (const value of [item?.data?.sequence, item?.data?.updated_sequence]) {
      if (Number(value) > after && Number(value) <= through) worn.add(Number(value));
    }
  }
  return worn;
}

/** Where the record owes one: the newest items it holds, read again, and the
 *  ones that changed taken. Nothing it does not hold is added and the cursor
 *  does not move: the forward read owns both, and a repair that crossed a new
 *  item on the wire must not carry the cursor past it. */
async function repairRecentItems(request, target) {
  const held = (await readCached(target))?.value;
  if (!held?.repairThrough) return;
  const floor = repairFloor(held);
  if (floor === null || !requestIsActive(request)) return;
  const page = await recentRepairPage(request, held, floor);
  if (!page || !requestIsActive(request)) return;
  await mergeCachedAtomically(target, (current) => requestIsActive(request) ? repairedThreadWindow(current, page) : null);
}

async function recentRepairPage(request, held, floor) {
  const response = await requestThreadPage(request, {
    entity_id: request.entityId,
    ...(request.agentId ? { agent_id: request.agentId } : {}),
    ...threadGenerationParam(request.threadId || held.thread_id),
    after_sequence: floor,
    limit: REPAIRED_THREAD_ITEMS,
  });
  if (!response || !requestIsActive(request)) return null;
  if (!repairGenerationMatches(request, held, response.page)) return null;
  await publishRepairFloor(request, held, response.page);
  return repairedHeldCopies(request, held, response.page, response.lean);
}

/** Repair only recent held representatives omitted by a cap or projection.
 * At most REPAIRED_THREAD_ITEMS exact reads can follow one repair page. A
 * sparse window therefore makes progress without walking all omitted history;
 * failed reads leave debt in place rather than blessing stale rows. */
async function repairedHeldCopies(request, held, page, lean) {
  const shipped = new Set((page.items || []).map(threadItemKey));
  const trimmed = trimThreadHistory(held, page);
  const missing = recentHeldItems(trimmed).filter((item) =>
    !shipped.has(threadItemKey(item)) && (page.has_more === true
      || (lean && !!digestCovering(page.activity_digests, item.data?.sequence))));
  const copies = [];
  let floor = Number(trimmed.historyStartSequence || 0);
  for (const item of missing) {
    if (item.data.sequence < floor) continue;
    const copy = await readHeldCopy(request, held, item, page, lean);
    if (!copy) return null;
    floor = Math.max(floor, copy.historyStartSequence);
    if (copy.item) copies.push(copy.item);
  }
  return { ...page, ...(floor ? { history_start_sequence: floor } : {}), items: mergeThreadItems(page.items, copies) };
}

function readHeldCopy(request, held, item, page, lean) {
  const projected = lean && digestCovering(page.activity_digests, item.data?.sequence);
  return projected ? readActivityCopy(request, held, item) : readExactCopy(request, held, item);
}

/** An unprojected one-item forward read reaches exactly the known creation.
 * Its snapshot counter is intentionally ignored: this read repairs a held
 * copy and cannot certify newly created messages beyond the forward page. */
async function readExactCopy(request, held, item) {
  if (!requestIsActive(request)) return null;
  const sequence = Number(item.data.sequence);
  try {
    const page = await request.call("thread.page", {
      entity_id: request.entityId,
      ...(request.agentId ? { agent_id: request.agentId } : {}),
      ...threadGenerationParam(threadIdFor(request, held)),
      ...threadDismissalsParam(request.deviceId),
      after_sequence: sequence - 1,
      limit: 1,
    }, requestPriorityFields(requestPriority(request)));
    const threadId = threadIdFor(request, held);
    if (threadId && page.thread_id !== threadId) return null;
    return repairCopyResult(request, held, threadPageWithDismissals(page, sequence - 1), sequence);
  } catch {
    return null;
  }
}

async function readActivityCopy(request, held, item) {
  if (!requestIsActive(request)) return null;
  const sequence = item.data.sequence;
  try {
    const page = await request.call("thread.activity", {
      entity_id: request.entityId,
      ...(request.agentId ? { agent_id: request.agentId } : {}),
      ...threadGenerationParam(threadIdFor(request, held)),
      from_sequence: sequence,
      through_sequence: sequence,
      limit: 1,
    }, requestPriorityFields(requestPriority(request)));
    return repairCopyResult(request, held, page, sequence);
  } catch {
    return null;
  }
}

async function repairCopyResult(request, held, page, sequence) {
  if (!repairGenerationMatches(request, held, page)) return null;
  await publishRepairFloor(request, held, page);
  const current = (await readCached(threadTarget(request)))?.value;
  const scoped = { ...page, ...threadGenerationParam(threadIdFor(request, held)) };
  if (!requestIsActive(request) || differentThreadGeneration(current, scoped)) return null;
  const floor = Math.max(Number(current?.historyStartSequence || 0), threadHistoryStart(page));
  const item = (page.items || []).find((copy) => copy.data?.sequence === sequence);
  return (item || sequence < floor) ? { item, historyStartSequence: floor } : null;
}

const threadIdsAgree = (expected, actual) => !expected || !actual || expected === actual;

function repairGenerationMatches(request, held, page) {
  return threadIdsAgree(threadIdFor(request, held), page.thread_id);
}

async function publishRepairFloor(request, held, page) {
  if (!threadHistoryStart(page) || !requestIsActive(request)) return;
  const scoped = { ...page, ...threadGenerationParam(threadIdFor(request, held)) };
  await mergeCachedAtomically(threadTarget(request), (current) =>
    requestIsActive(request) && !differentThreadGeneration(current, scoped)
      ? trimThreadHistory(current, scoped) : null);
}

/** The sequence just under the newest items the record holds from the wire,
 *  or null where it holds none. */
function repairFloor(held) {
  const recent = recentHeldItems(held);
  if (!recent.length) return null;
  return Math.max(0, Number(recent[0].data?.sequence || 0) - 1);
}

const recentHeldItems = (held) => (held?.items || [])
  .filter((item) => !isProvisionalItem(item)).slice(-REPAIRED_THREAD_ITEMS);

/** The window with the items a repair page carries newer copies of, and its
 *  debt paid where the page was read at or past it — or null where neither. */
export function repairedThreadWindow(held, page) {
  if (!holdsAWindow(held) || differentThreadGeneration(held, page)) return null;
  const trimmed = trimThreadHistory(held, page);
  const newer = newerCopies(trimmed.items, page?.items);
  const paid = repaidBy(trimmed, page);
  if (!newer.length && !paid) return trimmed === held ? null : trimmed;
  const { repairThrough, ...window } = trimmed;
  return trimThreadHistory({
    ...window,
    ...(paid || !repairThrough ? {} : { repairThrough }),
    items: newer.length ? mergeThreadItems(trimmed.items, newer) : trimmed.items,
    ...repairedDigests(trimmed, page),
  }, page);
}

const repairedDigests = (held, page) => page.activity_digests?.length
  ? { activityDigests: mergeActivityDigests(held.activityDigests, page) } : {};

/** Whether this page was read at or past the counter the record owes a
 *  repair through. */
const repaidBy = (held, page) =>
  Boolean(held.repairThrough) && Number(page?.thread_last_sequence || 0) >= Number(held.repairThrough)
  && repairCoversHeld(held, page);

/** A capped repair can spend its page on omitted activity before reaching
 * a recent held representative. Its global counter alone cannot pay that
 * representative's debt. Lean exact-copy reads join page.items beforehand. */
function repairCoversHeld(held, page) {
  if (page.has_more !== true) return true;
  const shipped = new Set((page.items || []).map(threadItemKey));
  return recentHeldItems(held).every((item) => shipped.has(threadItemKey(item)));
}

/** The arrivals that are newer copies of items held. */
function newerCopies(heldItems, arrived) {
  const heldByKey = new Map(heldItems.map((item) => [threadItemKey(item), item]));
  return (arrived || []).filter((item) => {
    const copy = heldByKey.get(threadItemKey(item));
    return copy && latestItemSequence(item) > latestItemSequence(copy);
  });
}

export const threadPageParams = (entityId, agentId, after) => ({
  entity_id: entityId,
  ...(agentId ? { agent_id: agentId } : {}),
  ...(after != null ? { after_sequence: after } : {}),
  limit: LATEST_THREAD_ITEMS,
});

/** Whether the record is a window over the conversation, or only this tab's
 *  own stand-ins waiting for one. */
const holdsAWindow = (held) => Number(held?.deliveredSequence || 0) > 0;

/**
 * The saved window after a page.
 *
 * A cold page seeds the window. For a forward seed, forwardCoverage sets
 * the history flag from the requested cursor, since has_more points toward
 * newer messages. With a window held, an abutting page is appended. A newest-mode
 * page whose `has_more` says it skipped a gap replaces the stale window with
 * the returned tip, leaving that gap behind the ordinary load-older path.
 */
export function threadWindow(held, page, { newest = false, lean = false, carried } = {}) {
  if (differentThreadGeneration(held, page)) return null;
  const arrived = windowFromThreadPayload(page);
  if (!held) return trimThreadHistory(arrived, page);
  if (!arrived) return trimThreadHistory(held, page);
  // A tip can certify that a change was consumed without covering the older
  // page that contains its original row. Keep its cursor and the old floor.
  if (carried) {
    const floor = threadWindowFloor(held);
    arrived.items = arrived.items.filter((item) => item.data?.sequence >= floor);
  }
  const next = newest && pageSkipsWindow(page, lean)
    ? newestThreadWindow(held, arrived, page) : appendedThreadWindow(held, arrived, page);
  return trimThreadHistory(withoutDismissedMarks({ ...next, ...carriedBeyondTheWindow(held) }, page), page);
}

/** What the record knows about the conversation above its window, which a page
 *  replacing the window does not make untrue. */
const carriedBeyondTheWindow = ({ historyStartSequence, userMarks, v2Messages }) => ({
  ...(historyStartSequence ? { historyStartSequence } : {}),
  ...(userMarks ? { userMarks } : {}),
  ...(v2Messages?.pending ? { v2Messages } : {}),
});

/** A newest message-budget cut starts at a message. A leading folded run
 * means has_more describes projected activity, including update-counter gaps. */
const pageSkipsWindow = (page, lean) =>
  page.has_more === true && (!lean || !digestCovering(page.activity_digests, page.items?.[0]?.data?.sequence));

const appendedThreadWindow = (held, arrived, page) => ({
  // A record of stand-ins alone is not a window to append to: the page is
  // the window, and only the reader's own messages carry over into it.
  ...(holdsAWindow(held) ? held : arrived),
  // Merged rather than appended: the record may hold this tab's own message
  // waiting for the wire to carry it, and the arrival takes that stand-in away.
  ...heldGenerationMetadata(held, arrived),
  items: mergeThreadItems(held.items, arrived.items),
  deliveredSequence: Math.max(Number(held.deliveredSequence || 0), arrived.deliveredSequence),
  knownTotalItems: arrived.knownTotalItems ?? held.knownTotalItems ?? null,
  activityDigests: mergeActivityDigests(held.activityDigests || [], page),
});

/** Reset authority belongs to the standing record even before its first
 * wire item arrives; a lean push may omit its generation revision. */
const heldGenerationMetadata = (held, arrived) => ({
  ...(held.thread_id ? { thread_id: held.thread_id,
    thread_generation_revision: Math.max(Number(held.thread_generation_revision || 0), Number(arrived.thread_generation_revision || 0)) } : {}),
  ...(held.retired_thread_ids ? { retired_thread_ids: held.retired_thread_ids } : {}),
});

/** Replace a stale window with a newest-forward page that skipped a gap.
 *
 * A send or push can write the record while the page is crossing the wire.
 * Preserve provisional stand-ins, plus wire items beyond the page's own
 * high-water, but none of the stale pre-gap window. */
const newestThreadWindow = (held, arrived, page) => {
  const pageLastSequence = Number(page.thread_last_sequence || highestCreationSequence(arrived.items));
  const provisional = (held.items || []).filter(isProvisionalItem);
  const arrivedKeys = new Set(arrived.items.map(threadItemKey));
  const retained = (held.items || []).filter((item) => !isProvisionalItem(item)
    && (Number(item.data?.sequence || 0) > pageLastSequence || arrivedKeys.has(threadItemKey(item))));
  const items = mergeThreadItems(mergeThreadItems(provisional, retained), arrived.items);
  return {
    ...arrived,
    ...heldGenerationMetadata(held, arrived),
    items,
    deliveredSequence: Math.max(Number(held.deliveredSequence || 0), arrived.deliveredSequence),
    knownTotalItems: Math.max(Number(held.knownTotalItems || 0), Number(arrived.knownTotalItems || 0)) || null,
  };
};

const highestCreationSequence = (items) =>
  (items || []).reduce((highest, item) => Math.max(highest, Number(item?.data?.sequence || 0)), 0);


const threadIdFor = (request, held) => request.threadId || held?.thread_id;
function mergedThreadPage(current, page, progress) {
  if (differentThreadGeneration(current, page)) return null;
  const next = progress.after === null ? mergeLatestPage(current, page) : mergeForwardPage(current, page, progress);
  if (!next) return null;
  const dismissed = withDismissals(next, page);
  return owingRepair(current, dismissed ? trimThreadHistory(dismissed, page) : next, progress.debt);
}

// Newest paging may omit a whole middle span. Check the returned coverage
// against the window at commit time: a reply from before that window belongs
// behind its Earlier cursor. Overlapping pages can still extend the window.
function mergeLatestPage(current, page) {
  if (current?.catchingUpThrough) return null;
  const pageEnd = Number(page.thread_last_sequence || highestCreationSequence(page.items));
  if (pageEnd && pageEnd + 1 < threadWindowFloor(current)) return trimThreadHistory(current, page);
  const start = page.has_more ? threadPageFloor(page.items, page.activity_digests) : 1;
  const next = threadWindow(current, page, { newest: start > delivered(current) + 1 });
  const joined = retainNewerPageMetadata(current, next, pageEnd);
  if (!joined) return null;
  return { ...joined, deliveredSequence: Math.max(delivered(joined), pageEnd) };
}

// A latest-only cold read may have won the race. If its tail is still
// separated from the first unread page, rebuild from the latter instead of
// permanently joining the two across a gap. Keep in-flight sends and fences.
function forwardBase(current, page, { after, through, more, restart }) {
  if (more && needsDismissalRefresh(current, page) && delivered(current) === after) return discardStaleWindow(current, page);
  // Recheck against the actual record. If a parallel read has already
  // bridged the gap, keep that context. Otherwise start a separate window.
  const gap = restart && current && delivered(current) < after;
  if (!gap && (!through || through + 1 >= threadWindowFloor(current))) return current;
  return { ...current, items: current.items.filter(isProvisionalItem), deliveredSequence: 0, activityDigests: [] };
}

function mergeForwardPage(current, page, progress) {
  // An older walk can finish after a far-ahead read cursor has already
  // started a new window. Its page belongs behind that window's floor.
  if (current?.forwardFrom > progress.through) return null;
  const base = forwardBase(current, page, progress);
  if (holdsAWindow(base) && progress.after > delivered(base)) return null;
  const merged = threadWindow(base, page);
  const joined = retainNewerPageMetadata(base, merged, progress.through);
  return joined && forwardCoverage(base, joined, page, progress);
}

function forwardCoverage(base, joined, page, { after, through, more }) {
  // Neither a mutation's updated_sequence nor the snapshot high-water
  // authorizes skipping creations still on the next page.
  const deliveredSequence = Math.max(delivered(base), through, more ? 0 : delivered(joined),
    Number(joined.historyStartSequence || 0) - 1);
  const goal = Math.max(Number(base?.catchingUpThrough || 0), more ? Number(page.thread_last_sequence || through + 1) : 0);
  const next = { ...joined, deliveredSequence };
  if (!holdsAWindow(base)) {
    next.forwardFrom = after;
    next.olderItemsRemain = after >= (joined.historyStartSequence || 1);
  }
  if (goal > deliveredSequence) next.catchingUpThrough = goal;
  else delete next.catchingUpThrough;
  return next;
}

function retainNewerPageMetadata(current, joined, pageEnd) {
  if (!joined || pageEnd >= Number(current?.deliveredSequence || 0)) return joined;
  return trimThreadHistory({
    ...joined,
    knownTotalItems: current.knownTotalItems,
    activityDigests: mergeActivityDigests(joined.activityDigests, { activity_digests: current.activityDigests }),
  });
}

/** The window with this page's dismissals taken in, or null where they touch
 *  neither a held item nor a message listed above the window. */
function withDismissals(window, page) {
  const items = mergeHeldDismissals(window, page.dismissed_items);
  const merged = items === window.items ? window : { ...window, items };
  const settled = withoutDismissedMarks(merged, page);
  return settled === window ? null : settled;
}
