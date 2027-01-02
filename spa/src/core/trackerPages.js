// A project's task list, pulled a page at a time from a bridge that pages it
// (#85, announced as `tasks.listPaged`).
//
// The bridge answers in number-descending order, and each page's cursor goes
// on below where that page stopped reading. Numbers never move, so each page
// is the whole truth about one stretch of numbers: from where the page before
// it stopped down to its own last row (the first page reaches up without
// bound, the final one down). A pull lays each page over the held list for
// exactly that stretch, so the Tasks tab fills in as the pages land rather
// than after the last of them, and a row outside the stretch is never touched.
//
// Render from cache: a page is written under its own address — one per
// filter, cursor, limit and read — the list is folded from what is read back from
// there, and the views repaint from the list record's announcement. Nothing
// paints from the wire.
//
// A page can be older than what the cache already holds: a push re-read, the
// Tasks tab's own read or another tab's may lay a row, or take one away,
// while a page is out. So a page yields every row a read asked after it has
// had the say on, present or absent (core/taskReadOrder.js) — the newer word
// wins the way `pushFence` has it win for whole records (#142). A writer that
// is not a read of pages — a whole list from an older bridge, a task filed
// here — is not in that order, so for what it wrote the timestamps stand in: a
// held row written after the page's copy of it keeps its place, and so does a
// row the page does not name that was written after the page was read.

import { projectColumnsAddress, withProjectColumns } from "./projectColumnsCache.js";
import { cachedSubKeys, deleteCached, readCached, recordWriteOf } from "./localCache.js";
import { lastSayIn, readsAddress, withStretch } from "./taskReadOrder.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { sortTasks } from "./trackerFilters.js";
import {
  TRACKER_TASKS_PAGE_KIND, tasksPageAddress, tasksRecord, listAskedAt, preserveReviewSummary, preserveTaskReviewSummary,
} from "./trackerCache.js";
import { captureTaskContentRead, mergeTaskContentRecordsTogether, observeTaskContent, reconcileTaskContentWrite, withTaskContentComponents } from "./taskContentAuthority.js";
import { userSessionOf } from "./userSessionCache.js";
import { reconcileTaskReadFacts } from "./taskWatchFacts.js";
import { withTaskReadFacts } from "./taskSummaryCache.js";

/** Tasks per page. A tenth of a large tracker, and one page of a small one. */
export const TASK_PAGE_LIMIT = 100;

/** Whether this device's bridge answers `tasks.list` a page at a time.
 *  Defensive like every capability read: a shape this build does not expect
 *  costs the paging and nothing else, and the whole-list read stands in. */
export const pagesTasks = (deviceId) => bridgeCapabilities(deviceId)?.tasks?.listPaged === true;

const instant = (text) => Date.parse(text || "");
const writtenAfter = (held, answered) => instant(held.updated_at) > instant(answered.updated_at);
const writtenAfterRead = (held, readAt) => Number.isFinite(readAt) && instant(held.updated_at) > readAt;

/** What a page lays: the rows it names that no newer read has had the say on
 *  and that are not older than the held copy. */
function rowsToLay(tasks, heldById, overtaken) {
  return tasks.filter((row) => {
    const heldRow = heldById.get(row.id);
    return !overtaken(row) && !(heldRow && writtenAfter(heldRow, row));
  }).map((row) => preserveReviewSummary(heldById.get(row.id), row));
}

/** The span of a stretch a number falls in, or undefined outside it. A
 *  stretch without spans is one span: all of it read by the page itself. */
function spanAt(stretch, number) {
  const { above = Infinity, through = -Infinity, read = 0, readAt = null } = stretch;
  const spans = stretch.spans || [{ above, through, read, readAt }];
  return spans.find((span) => number < span.above && number >= span.through);
}

/**
 * The held list with one page laid over the stretch of numbers it answers for:
 * `through` (inclusive) up to `above` (exclusive). Pure. Each span of it was
 * read as read `read` at `readAt`, and `lastSay(row)` names the newest read
 * that had the say on a row: where that is newer than the span's, the held
 * list stands, the row present or absent.
 */
export function withTaskPage(held, stretch, lastSay = () => 0) {
  const { tasks = [], read = 0 } = stretch;
  const heldRows = held || [];
  const spanOf = (row) => spanAt(stretch, Number(row.number));
  const overtaken = (row) => lastSay(row) > (spanOf(row)?.read ?? read);
  const laid = rowsToLay(tasks, new Map(heldRows.map((row) => [row.id, row])), overtaken);
  const laidIds = new Set(laid.map((row) => row.id));
  const namedIds = new Set(tasks.map((row) => row.id));
  const keeps = (row) => {
    const span = spanOf(row);
    return !span || namedIds.has(row.id) || overtaken(row) || writtenAfterRead(row, span.readAt);
  };
  const kept = heldRows.filter((row) => !laidIds.has(row.id) && keeps(row));
  return sortTasks([...kept, ...laid]);
}

function summaryPageOvertaken(held, stretch, row, lastSay) {
  const read = spanAt(stretch, Number(row.number))?.read ?? stretch.read ?? 0;
  return Math.max(Number(held?.read_order) || 0, lastSay(row)) > read;
}

/** A whole-list read has no page stretch note. Its accepted PR field,
 * including absence, still stands over a page asked before that list read.
 * A higher version of the same visible PR can advance even when the page's
 * ordinary fields were overtaken. Only rows still on the list participate. */
function foldedTaskRows(held, stretch, reads) {
  const lastSay = lastSayIn(reads);
  const old = new Map((held?.tasks || []).map((row) => [row.id, row]));
  const answered = new Map((stretch.tasks || []).map((row) => [row.id, row]));
  return withTaskPage(held?.tasks, stretch, lastSay).map((row) => {
    const answer = answered.get(row.id);
    if (!answer) return row;
    const overtaken = summaryPageOvertaken(held, stretch, answer, lastSay);
    return preserveTaskReviewSummary(old.get(row.id), answer, {
      readOrder: spanAt(stretch, Number(answer.number))?.read ?? stretch.read,
      allowMissing: !overtaken,
      keepHeld: overtaken,
      baseRow: row,
    });
  });
}

/** Lay one page over the list record at `address`, and note beside it that
 *  the page had the say on its stretch there — the two in one transaction, so
 *  a write landing between the read and the write is not lost, and another
 *  tab never reads the list without the note or the note without the list.
 *  The list is stamped with the newest word folded into it (#129): the pull's
 *  first page's read, which every page after it is newer than, or what the
 *  list held already — its number, or the cache's stamp on one that has none —
 *  where that is newer. A page never makes a list look older than it was. */
function contentPageRows(held, stretch, reads, address, context, written) {
  const old = new Map((held?.tasks || []).map((task) => [task.id, task]));
  const answered = new Map((stretch.tasks || []).map((task) => [task.id, task]));
  const candidates = foldedTaskRows(held, stretch, reads);
  const results = candidates.map((task) => reconcileTaskContentWrite(old.get(task.id), task,
    { context, address, heldWritten: written }));
  const rows = results.flatMap((result, index) => {
    if (!result.task) return [];
    const task = candidates[index], raw = answered.get(task.id);
    const facts = raw && stretch.contentRead ? pageTaskFacts(address, old.get(task.id), raw, stretch.contentRead, context) : task;
    return [withTaskContentComponents(withTaskReadFacts(task, facts), result.task)];
  });
  const ids = new Set(rows.map((task) => task.id));
  return { rows, retire: results.some((result) => result.retired) || (held?.tasks || []).some((task) => !ids.has(task.id)) };
}

function pageTaskFacts(address, held, raw, contentRead, context) {
  return reconcileTaskReadFacts({ deviceId: address.deviceId, projectId: address.entityId }, held,
    { watched: false, read_through: null, watch_started_after: null, dismissed_through: null, ...raw },
    { contentRead, context, markerPolicy: "legacy" }).task;
}

export const foldTasksPage = (address, stretch, columnsOf) =>
  mergeTaskContentRecordsTogether({ deviceId: address.deviceId, projectId: address.entityId },
    [address, readsAddress(address), projectColumnsAddress(address.deviceId, address.entityId)], ([heldRecord, readsRecord, columnsRecord], context) => {
      const held = heldRecord?.value, reads = readsRecord?.value;
      const content = contentPageRows(held, stretch, reads, address, context, recordWriteOf(heldRecord));
      return { values: [withProjectColumns(tasksRecord(content.rows, columnsOf(held), foldedOrder(heldRecord, stretch)), columnsRecord?.value),
        withStretch(reads, stretch), null],
        retire: content.retire };
    }, { watchTaskIds: (stretch.tasks || []).map((task) => task.id) });

const foldedOrder = (heldRecord, { read = 0, pullRead = read }) => Math.max(listAskedAt(heldRecord), pullRead);

const pageParams = (params, cursor, limit) => (cursor ? { ...params, limit, cursor } : { ...params, limit });

/** The cursor to ask with next, or null when this page was the last. A page
 *  can be short, or empty, and still name the next: under a label or an
 *  assignee the bridge reads a bounded stretch per page and answers what it
 *  kept there. A cursor that does not move ends the pull rather than asking
 *  for the same page forever. */
function nextCursorOf(page, cursor) {
  const next = page?.next_cursor;
  if (typeof next !== "string" || !next || next === cursor) return null;
  return next;
}

const numbersOf = (tasks) => tasks.map((row) => Number(row.number));

/** The numbers a page answers for, and which read had the say on each.
 *
 *  A page answers down to its last row — the last page, everything below —
 *  and up to where the page before it left off. But the cursor is opaque, and
 *  a page need not end where its rows do: under a label or an assignee the
 *  bridge reads a bounded stretch past the last row it keeps, and a page can
 *  keep none. So the numbers between the last row the walk laid and this
 *  page's first were read by some page since that row's, and no later than
 *  by the oldest of those (`since`): that is the read that has the say on
 *  them. A read asked in between may have seen a row there that this page
 *  never read. From its own first row down, the page read every number
 *  itself. A page with a next and no rows answers for nothing yet: the page
 *  after it answers for the numbers it read past. */
function stretchOf(page, place, own, next) {
  const tasks = Array.isArray(page.tasks) ? page.tasks : [];
  const named = numbersOf(tasks);
  const through = next ? (named.length ? Math.min(...named) : place.above) : -Infinity;
  const top = named.length ? Math.min(Math.max(...named) + 1, place.above) : through;
  const spans = [
    { above: place.above, through: top, ...(place.since || own) },
    { above: top, through, ...own },
  ].filter((span) => span.through < span.above);
  return { tasks, above: place.above, through, spans, ...own };
}

/** Whether a stretch answers for any number, and so has anything to lay. */
const coversNumbers = (stretch) => stretch.through < stretch.above;

/** Keep the body and the read that produced it together. Even simultaneous
 * reads of one cursor have their own addresses, so one can never borrow the
 * other's body or cursor. */
async function landPage(deviceId, projectId, asked, answer, contentRead, active) {
  const read = contentRead.readOrder;
  const address = tasksPageAddress(deviceId, projectId, { ...asked, read_order: read });
  await mergeTaskContentRecordsTogether({ deviceId, projectId }, [address], ([held], context) => {
    if (!active() || Number(held?.value?.read_order) > read) return null;
    const old = new Map((held?.value?.tasks || []).map((task) => [task.id, task]));
    const results = (answer.tasks || []).map((task) => reconcileTaskContentWrite(old.get(task.id),
      observeTaskContent(task, { contentRead, coverage: answer.summary === true ? "summary" : "full" }),
      { context, address, heldWritten: recordWriteOf(held) }));
    if (results.some((result) => !result.task)) return null;
    return { values: [{ ...answer, tasks: results.flatMap((result, index) => result.task
      ? [withTaskContentComponents(pageTaskFacts(address, old.get(answer.tasks[index].id), answer.tasks[index], contentRead, context), result.task)] : []), read_order: read,
      content_read: contentRead }] };
  }, { watchTaskIds: (answer.tasks || []).map((task) => task.id) });
  return { sub: address.sub, page: (await readCached(address))?.value };
}

/** A page's filter and originating read, from its sub-key. An old page with
 * no read token is eligible for cleanup when a current walk completes. */
function pageIdentity(sub) {
  try {
    const filter = { ...JSON.parse(sub) };
    const read = Number.isSafeInteger(filter.read_order) ? filter.read_order : 0;
    delete filter.cursor;
    delete filter.limit;
    delete filter.read_order;
    return { filter: JSON.stringify(filter), read };
  } catch {
    return null;
  }
}

/** Drop only pages from older reads of this filter that this walk did not
 * land. A newer walk may have written a page but still await its readback. */
async function forgetOtherPages(deviceId, projectId, params, landed, pullRead) {
  const filter = JSON.stringify(params);
  const subs = await cachedSubKeys(deviceId, projectId, TRACKER_TASKS_PAGE_KIND);
  const stale = subs.filter((sub) => {
    const page = pageIdentity(sub);
    return !landed.has(sub) && page?.filter === filter && page.read < pullRead;
  });
  if (stale.length) await deleteCached(stale.map((sub) => ({ deviceId, entityId: projectId, kind: TRACKER_TASKS_PAGE_KIND, sub })));
}

/** Ask for, land and fold the page at `place`, and answer where the next
 *  starts (no cursor once this was the last), or null when the pull stops.
 *  Each page is a read of its own, numbered as it is asked; `pullRead` is the
 *  pull's first, and `since` the read that has the say on the numbers below
 *  the last row laid, until a page lays a row under them. */
async function pullPage({ ask, deviceId, projectId, params, fold, active, limit }, place) {
  const asked = pageParams(params, place.cursor, limit);
  const contentRead = await captureTaskContentRead({ deviceId, projectId }, { revalidate: "summary" });
  const read = contentRead.readOrder;
  if (!active()) return null;
  const answer = await ask(asked);
  if (!answer || !active()) return null;
  const { sub, page } = await landPage(deviceId, projectId, asked, answer, contentRead, active);
  if (!Number.isSafeInteger(page?.read_order) || page.read_order !== read || !active()) return null;
  return foldLandedPage({ sub, page, place, read, fold });
}

/** This read's cached body owns both the fold and the cursor walk. */
async function foldLandedPage({ sub, page, place, read, fold }) {
  const next = nextCursorOf(page, place.cursor);
  const own = { read: page.read_order, readAt: userSessionOf(page)?.now_ms ?? null };
  const stretch = { ...stretchOf(page, place, own, next), pullRead: place.pullRead ?? read, contentRead: page.content_read };
  if (page.content_read) {
    const coverage = page.summary === true ? "summary" : "full";
    stretch.tasks = stretch.tasks.map((task) => observeTaskContent(task, { contentRead: page.content_read, coverage }));
  }
  // An exhausted or refused canonical write did not lay this stretch. Keep
  // its cursor out of the walk so a later page cannot conceal the gap.
  if (coversNumbers(stretch) && await fold(stretch, page) === false) return null;
  return {
    sub,
    cursor: next,
    above: stretch.through,
    pullRead: stretch.pullRead,
    since: sinceAfter(stretch, place, own),
  };
}

/** The read that has the say below a page: the page's own once it has laid
 *  a row, and otherwise still the oldest one that read past the last row. */
const sinceAfter = (stretch, place, own) => (stretch.tasks.length ? own : place.since || own);

/**
 * Pull one list page by page. `ask(params)` answers a page or null; each page
 * is written under its own address, read back, and handed to
 * `fold(stretch, page)` before the next is asked. Answers whether the pull
 * reached the last page. A caller that stops being `active` stops it.
 */
export const pullTaskPages = (pull) => createTaskPagePull(pull).rest();

/** A page walk that can yield after its first page without losing the
 * cursor, the read spans across empty pages, or its eventual page cleanup. */
export function createTaskPagePull(pull) {
  const walk = { active: () => true, limit: TASK_PAGE_LIMIT, ...pull };
  const landed = new Set();
  let place = { cursor: null, above: Infinity, pullRead: null, since: null };
  let finished = null;
  let firstPromise = null;
  let restPromise = null;
  const advance = async () => {
    if (!walk.active()) return false;
    if (finished !== null) return finished;
    place = await pullPage(walk, place);
    if (!place) return (finished = false);
    landed.add(place.sub);
    if (place.cursor) return true;
    if (!walk.active()) return false;
    await forgetOtherPages(walk.deviceId, walk.projectId, walk.params, landed, place.pullRead);
    return (finished = true);
  };
  const first = () => (firstPromise ||= advance());
  const finish = async () => {
    if (!await first()) return false;
    while (finished === null && walk.active()) {
      if (!await advance()) return false;
    }
    return finished === true && walk.active();
  };
  return { first, rest: () => (restPromise ||= finish()) };
}
