// Per-consumer display history, never counter authority or arithmetic input.
// Rendering is synchronous; guarded persistence is detached and may fail.
import { readCachedMany, mergeCachedRecordsTogether, recordWriteOf, subscribeCache } from "./localCache.js";
import { taskWatchIntentAddress, TASK_CONTENT_GENERATION_ADDRESS, taskContentScopeAddress,
  taskWatchControlAddress, TASK_READS_KIND } from "./taskReadOrder.js";
import { randomToken } from "./idbRecords.js";
import { taskSpeaksUp, taskUnreadCount, taskUnreadDisplayCount } from "./taskUnread.js";
import { timelineNeedsCounters } from "./taskTimelineWindow.js";
import { changedSince } from "./trackerModel.js";
import { TASK_FAMILY_CACHE, TASK_WATCH_CACHE, hasTaskWatchSnapshot } from "./taskWatchFacts.js";
import { messageOf } from "./text.js";

const DISPLAY = "task_unread_display";
const consumers = ["tasks-pane", "inbox"];
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const own = (value, key) => Object.hasOwn(value || {}, key);
const nonempty = (value) => typeof value === "string" && value.length > 0;
const lineage = (task) => ["watched", "watch_started_after"].map((key) =>
  [key, own(task, key), typeof task?.[key], task?.[key]]);
const renderWatchSnapshot = (task) => [lineage(task), task?.__task_watch_intent, task?.[TASK_WATCH_CACHE]];
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const input = (task, detail) => JSON.stringify([task, detail]);
const detailAddress = (scope, id) => ({ deviceId: scope.deviceId, entityId: scope.projectId, kind: "tracker-task", sub: id });
const lifetimeAddresses = (scope) => [TASK_CONTENT_GENERATION_ADDRESS, taskContentScopeAddress(scope), taskWatchControlAddress(scope)];
const contextOf = ([store, domain, control]) => {
  const watch = control?.value || {};
  return { storeGeneration: store?.value?.generation, scopeGeneration: domain?.value?.generation,
    watchGeneration: watch.generation, watchEpoch: watch.watchRetirementEpoch, pending: watch.pendingCount };
};
const lifetime = (context) => [context?.storeGeneration, context?.scopeGeneration];
const validLifetime = (context) => lifetime(context).every(nonempty);
const reportFailure = (error) => console.info("Task unread display persistence unavailable", error);
const familyAvailable = (task) => Boolean(task?.[TASK_FAMILY_CACHE]?.total || task?.[TASK_FAMILY_CACHE]?.paint?.total);
const familyUnknown = (task) => Boolean(task?.[TASK_FAMILY_CACHE]?.unknown?.total);
const timelineCurrent = (task, detail) => !timelineNeedsCounters(detail) && !changedSince(task, detail);

function unknownTotal(task, detail, previous) {
  if (familyUnknown(task)) return true;
  if (timelineCurrent(task, detail) && familyUnknown(detail.task)) return true;
  if (previous?.hadListed && !count(task?.unread_count)) return true;
  return Boolean(previous?.hadFamily && !familyAvailable(task));
}

function sourceOrigin(task, detail) {
  if (timelineCurrent(task, detail)) return "cached-timeline";
  if (count(task?.unread_count)) return "listed";
  return previousTimeline(task, detail) ? "cached-timeline" : null;
}

const previousTimeline = (task, detail) => Array.isArray(detail?.timeline) && detail.timeline.length > 0
  && same(lineage(task), lineage(detail.task));

function observedLineage(task, context, scope) {
  const proof = task?.[TASK_WATCH_CACHE];
  if (!hasTaskWatchSnapshot(task) || !validLifetime(context)) return null;
  if (!positive(proof.observed_read_order)) return null;
  if (!scopedObservation(proof, task, scope)) return null;
  if (!sameObservationLifetime(proof, context)) return null;
  if (context.pending !== 0 && proof.source !== "ack") return null;
  return { lineage: lineage(task), observedRead: proof.observed_read_order };
}

const sameObservationLifetime = (proof, context) => proof.storeGeneration === context.storeGeneration
  && proof.scopeGeneration === context.scopeGeneration && proof.watchGeneration === context.watchGeneration
  && nonempty(context.watchGeneration) && proof.watchRetirementEpoch === context.watchEpoch && nonempty(context.watchEpoch);

function scopedObservation(proof, task, scope) {
  if (task.__task_watch_intent || !["read", "ack"].includes(proof.source)) return false;
  return proof.taskId === task.id && proof.scope?.deviceId === scope.deviceId
    && proof.scope?.projectId === scope.projectId;
}

function endedAssociation(previous, task, context, scope) {
  if (!previous || previous.retired) return false;
  const observed = observedLineage(task, context, scope);
  if (!observed || same(previous.lineage, observed.lineage)) return false;
  return !previous.observedRead || observed.observedRead > previous.observedRead;
}

function validSlot(slot, scope, id, context) {
  if (!count(slot?.total) || !validLifetime(context)) return false;
  if (slot.deviceId !== scope.deviceId || slot.projectId !== scope.projectId || slot.taskId !== id) return false;
  return slot.storeGeneration === context.storeGeneration && slot.scopeGeneration === context.scopeGeneration;
}

function stateFromSlot(slot) {
  return { total: slot.total, lineage: slot.lineage, observedRead: slot.observedRead,
    origin: slot.origin, hadListed: slot.hadListed, hadFamily: slot.hadFamily, token: slot.token };
}

function selectedState(task, detail, selected, previous, context, scope) {
  const observed = observedLineage(task, context, scope);
  return { total: selected, lineage: observed?.lineage || lineage(task), observedRead: observed?.observedRead,
    origin: sourceOrigin(task, detail), hadListed: count(task.unread_count), hadFamily: familyAvailable(task),
    token: previous?.token || randomToken() };
}

const scopedTask = (scope, task) => nonempty(task?.id)
  && (!own(task, "project_id") || task.project_id === scope.projectId);
const sameSelection = (left, right) => same([left?.total, left?.lineage, left?.origin], [right?.total, right?.lineage, right?.origin]);
const noteSlot = (record, consumer) => record?.value?.[DISPLAY]?.[consumer];
const canRecord = (task, detail, total, previous) => taskSpeaksUp(task)
  && !unknownTotal(task, detail, previous) && Boolean(sourceOrigin(task, detail)) && count(total);
const shouldWrite = (slot, selected, context) => validLifetime(context)
  && !sameSelection(slot, selected);
const saveKey = ({ sourceKey, noteWrite, listedAddress, context }) => [sourceKey, noteWrite, listedAddress, context];
const sameSave = (left, right) => Boolean(left) && left.selected === right.selected
  && left.session === right.session && same(saveKey(left), saveKey(right));
const withoutDisplay = (record) => ({ ...record?.value, [DISPLAY]: undefined });

function byListedAddress(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify(row.listedAddress);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups.values();
}

/** What one save reads: the list once, then each row's own two records. */
const savedAddresses = (rows, scope) => [rows[0].listedAddress,
  ...rows.flatMap(({ task }) => [detailAddress(scope, task.id), taskWatchIntentAddress(scope, task.id)]),
  ...lifetimeAddresses(scope)];

function savedRecords(rows, records) {
  const shared = 1 + rows.length * 2;
  return { listed: records[0], context: contextOf(records.slice(shared)),
    sharedWrites: [records[0], ...records.slice(shared)].map(recordWriteOf),
    rows: rows.map((_row, index) => ({ detail: records[1 + index * 2], note: records[2 + index * 2] })) };
}

function pruneTo(entries, tasks) {
  for (const id of entries.keys()) if (!tasks.has(id)) entries.delete(id);
}

/** The owner calls preview during selection and rendered only after its actual
 * synchronous painter succeeds. Merely loading/enumerating rows never records
 * a display. One fixed note slot per consumer; mounted maps hold admitted IDs. */
export function createTaskUnreadDisplayOwner({ scope, consumer, active = () => true, sessionOf = () => null, onChange = () => {} }) {
  if (!consumers.includes(consumer)) throw new TypeError("Unknown task unread display consumer");
  const states = new Map(), notes = new Map(), tasks = new Map();
  const pending = new Map(), queued = new Map();
  let context = {}, disposed = false, serial = 0, hydrating = false;
  // A draw is owed once rows are handed over, or a paint was held back while
  // their notes were read.
  let drawOwed = false, saving = false;

  const usable = () => !disposed && active();
  const previousOf = (task) => {
    const previous = states.get(task.id);
    if (endedAssociation(previous, task, context, scope)) return undefined;
    return previous?.retired ? undefined : previous;
  };
  const preview = (task, detail) => taskUnreadDisplayCount(task, detail,
    { unknown: unknownTotal(task, detail, previousOf(task)), previous: previousOf(task)?.total });
  const currentRender = (task) => Boolean(tasks.get(task.id))
    && same(renderWatchSnapshot(tasks.get(task.id)), renderWatchSnapshot(task));

  function heldBack() {
    drawOwed ||= hydrating;
    return hydrating;
  }

  function rendered(task, detail, total, listedAddress) {
    if (!usable() || heldBack() || !scopedTask(scope, task) || !currentRender(task)) return;
    const previous = previousOf(task);
    if (endedAssociation(states.get(task.id), task, context, scope)) states.set(task.id, { retired: true });
    if (!canRecord(task, detail, total, previous) || total !== taskUnreadCount(task, detail)) return;
    const next = selectedState(task, detail, total, previous, context, scope);
    const selected = same(previous, next) ? previous : next;
    states.set(task.id, selected);
    if (shouldWrite(noteSlot(notes.get(task.id), consumer), selected, context)) prepareWrite(task, detail, selected, listedAddress);
  }

  function prepareWrite(task, detail, selected, listedAddress) {
    if (!listedAddress) return;
    const prepared = { task, detail, selected, listedAddress, sourceKey: input(task, detail),
      noteWrite: recordWriteOf(notes.get(task.id)), session: sessionOf(), context: { ...context } };
    if (sameSave(pending.get(task.id), prepared)) return; // a redraw: its save is on the way
    pending.set(task.id, prepared);
    queued.set(task.id, prepared);
    if (saving) return;
    saving = true;
    void Promise.resolve().then(saveQueued); // once the paint has named all its rows
  }

  /** One save at a time. Numbers drawn meanwhile wait for the next, where a
   *  newer one has already replaced the older. */
  async function saveQueued() {
    while (queued.size) {
      const rows = [...queued.values()];
      queued.clear();
      for (const group of byListedAddress(rows)) await saveTogether(group).catch(reportFailure);
      for (const row of rows) if (pending.get(row.task.id) === row) pending.delete(row.task.id);
    }
    saving = false;
  }

  const current = (prepared) => usable() && sessionOf() === prepared.session
    && states.get(prepared.task.id) === prepared.selected && pending.get(prepared.task.id) === prepared;

  /** Save the rows of one list in one transaction: the list is read once to
   *  check them and once more inside it, however many they are. */
  async function saveTogether(drawn) {
    const read = savedRecords(drawn, await readCachedMany(savedAddresses(drawn, scope)));
    const listed = new Map(read.listed?.value?.tasks?.map((task) => [task.id, task]));
    const matched = drawn.map((prepared, index) => ({ ...read.rows[index], prepared }))
      .filter((row) => preparedMatches(row, listed.get(row.prepared.task.id), read.context));
    if (!matched.length) return;
    const rows = matched.map(({ prepared }) => prepared);
    await mergeCachedRecordsTogether(savedAddresses(rows, scope), (records) => {
      const held = savedRecords(rows, records);
      if (!same(held.sharedWrites, read.sharedWrites)) return null;
      const notes = matched.flatMap((row, index) => [null, savedNote(row, held.rows[index], read.sharedWrites[0])]);
      return [null, ...notes, null, null, null];
    });
  }

  function savedNote({ prepared, detail, note }, held, listedWrite) {
    if (!current(prepared) || recordWriteOf(held.detail) !== recordWriteOf(detail)
      || recordWriteOf(held.note) !== recordWriteOf(note)) return null;
    const value = held.note?.value || {};
    const slots = Object.fromEntries(consumers.filter((key) => own(value[DISPLAY], key)).map((key) => [key, value[DISPLAY][key]]));
    return { ...value, [DISPLAY]: { ...slots, [consumer]: persistedSlot(prepared, scope, [listedWrite, recordWriteOf(detail)]) } };
  }

  function preparedMatches({ prepared, detail: held, note }, task, readContext) {
    if (!current(prepared) || recordWriteOf(note) !== prepared.noteWrite) return false;
    if (!same(readContext, prepared.context)) return false;
    const detail = held?.value || null;
    if (input(task, detail) !== prepared.sourceKey) return false;
    return taskUnreadCount(task, detail) === prepared.selected.total && !unknownTotal(task, detail, prepared.selected);
  }

  async function updateTasks(next) {
    drawOwed = true;
    tasks.clear();
    for (const task of next || []) if (scopedTask(scope, task)) tasks.set(task.id, task);
    for (const entries of [states, notes, pending]) pruneTo(entries, tasks);
    await readNotes();
  }

  async function readNotes() {
    const read = ++serial;
    hydrating = true;
    const ids = [...tasks.keys()];
    try {
      const records = await readCachedMany([...lifetimeAddresses(scope), ...ids.map((id) => taskWatchIntentAddress(scope, id))]);
      acceptNotes(read, ids, records);
    } catch (error) {
      reportFailure(error);
      if (read === serial) drawOwed = true;
      const failure = new Error(messageOf(error), { cause: error });
      failure.superseded = !usable() || read !== serial;
      throw failure;
    } finally {
      if (read === serial) {
        const draw = drawOwed;
        hydrating = drawOwed = false;
        if (draw && usable()) onChange();
      }
    }
  }

  function acceptNotes(read, ids, records) {
    if (!usable() || read !== serial) return;
    const nextContext = contextOf(records);
    drawOwed ||= !same(context, nextContext) || ids.some((id, index) => noteAsksForDraw(id, records[index + 3], nextContext));
    if (validLifetime(context) && !same(lifetime(context), lifetime(nextContext))) states.clear();
    context = nextContext;
    ids.forEach((id, index) => acceptNote(id, records[index + 3]));
  }

  /** Whether a note gives this view a reason to draw: it says something new
   *  about the task, or still lacks the number drawn here, whose save another
   *  write got ahead of. Having saved that number is no reason. */
  function noteAsksForDraw(id, record, context) {
    if (!same(withoutDisplay(notes.get(id)), withoutDisplay(record))) return true;
    const drawn = states.get(id);
    return Boolean(drawn && !drawn.retired) && shouldWrite(noteSlot(record, consumer), drawn, context);
  }

  function acceptNote(id, record) {
    notes.set(id, record);
    const task = tasks.get(id), previous = states.get(id);
    if (endedAssociation(previous, task, context, scope)) { states.set(id, { retired: true }); return; }
    if (previous) return;
    const slot = noteSlot(record, consumer);
    if (!validSlot(slot, scope, id, context)) return;
    const selected = stateFromSlot(slot);
    if (!endedAssociation(selected, task, context, scope)) states.set(id, selected);
  }

  // "asked" until its read begins, so the notes of one save are read once;
  // a note written after that needs another read.
  let refresh = null;
  async function refreshNotes() {
    while (refresh === "asked" && usable()) {
      refresh = "reading";
      // readNotes reports its failure and notifies on settlement; this
      // detached refresh only consumes the already-reported rejection.
      await readNotes().catch(() => {});
    }
    refresh = null;
  }
  const unsubscribe = subscribeCache({ deviceId: scope.deviceId, entityId: scope.projectId, kind: TASK_READS_KIND }, () => {
    if (!usable()) return;
    const idle = refresh === null;
    refresh = "asked";
    if (idle) void Promise.resolve().then(refreshNotes);
  });

  return { preview, rendered, updateTasks, hydrating: heldBack,
    dispose() { disposed = true; serial += 1; hydrating = false; unsubscribe(); states.clear(); notes.clear(); tasks.clear(); pending.clear(); queued.clear(); } };
}

function persistedSlot(prepared, scope, writes) {
  const state = prepared.selected;
  return { deviceId: scope.deviceId, projectId: scope.projectId, taskId: prepared.task.id,
    storeGeneration: prepared.context.storeGeneration, scopeGeneration: prepared.context.scopeGeneration,
    total: state.total, lineage: state.lineage, observedRead: state.observedRead, origin: state.origin,
    hadListed: state.hadListed, hadFamily: state.hadFamily, token: state.token,
    source: { kind: prepared.listedAddress.kind, sub: prepared.listedAddress.sub || "", listedWrite: writes[0], detailWrite: writes[1] } };
}
