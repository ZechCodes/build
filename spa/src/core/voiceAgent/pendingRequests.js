// The requests waiting on the user. A device that keeps alerts has every one of
// them in its alert cache, as the alerts panel shows them. An older bridge only
// says in its task list which tasks are waiting, so a task whose saved copy may
// be out of date or incomplete is read from it. One that can't be read is named,
// never silently left out.
import { newestFirst } from "../alertModel.js";
import { readTaskRecord } from "../trackerCache.js";
import { changedSince } from "../trackerModel.js";
import { alertRequestRows, sameSource } from "./alertRequests.js";
import { fromDevices } from "./context.js";
import { askedExactly, pendingTaskAsks, savedOriginal, taskDetail } from "./dataReads.js";

const MOST_READS = 40;
/** Voice gives up on a whole request after 12 seconds. */
const READING_MS = 6_000;

const taskKey = (deviceId, projectId, taskId) => JSON.stringify([deviceId, projectId, taskId]);
const keyOf = ({ target }) => taskKey(target.deviceId, target.projectId, target.taskId);

const requestRows = (row, asks) => asks.map((entry) => ({
  ...row, key: `request:${row.key}:${entry.id}`, kind: "request", requestId: entry.id,
  text: entry.body, author: entry.author?.kind, pendingSet: askedExactly(asks),
  answeredBy: "comment", page: { ...row.target.route, commentId: entry.id },
}));

export const isRequest = ({ kind }) => kind === "request";

const wholeAndCurrent = (detail, listed) => listed && !detail?.stale && !detail?.has_more && !changedSince(listed, detail);

async function savedAsks({ target }, listed) {
  const detail = await readTaskRecord(target.deviceId, target.projectId, target.taskId);
  return wholeAndCurrent(detail, listed) ? pendingTaskAsks(detail) : [];
}

async function bridgeAsks({ target }, lifetime) {
  const whileCurrent = async (effect) => lifetime.current() ? effect() : { error: "stale" };
  const read = await taskDetail(target, lifetime, whileCurrent, { live: true });
  return read && pendingTaskAsks(read.value);
}

/** Every device is read at once, so one that never answers holds up only its own tasks. */
function readEach(rows, read) {
  const byDevice = Map.groupBy(rows, ({ target }) => target.deviceId);
  return Promise.all([...byDevice.values()].map((tasks) => fromDevices(tasks, read)));
}

async function withinTime(lifetime, read) {
  const expiry = new AbortController();
  const expired = Promise.withResolvers();
  const timer = setTimeout(() => { expiry.abort(); expired.resolve(); }, READING_MS);
  const signal = AbortSignal.any([lifetime.signal, expiry.signal].filter(Boolean));
  const bounded = { ...lifetime, signal, current: () => lifetime.current() && !signal.aborted };
  try { await Promise.race([read(bounded), expired.promise]); }
  finally { clearTimeout(timer); }
}

async function readRequests(waiting, listed, lifetime) {
  const asked = new Map();
  for (const row of waiting) {
    const asks = await savedAsks(row, listed.get(keyOf(row)));
    if (asks.length) asked.set(row, asks);
  }
  const unread = waiting.filter((row) => !asked.has(row));
  if (unread.length) await withinTime(lifetime, (bounded) => readEach(unread.slice(0, MOST_READS), async (row) => {
    const asks = await bridgeAsks(row, bounded);
    if (asks) asked.set(row, asks);
  }));
  return waiting.flatMap((row) => asked.has(row) ? requestRows(row, asked.get(row)) : [row]);
}

/** The requests older bridges keep as comments, in the order of the tasks. */
function commentRequests({ taskRows, taskLists, lifetime }) {
  const listed = new Map(taskLists.flatMap(({ project, tasks }) =>
    tasks.map((task) => [taskKey(project.deviceId, project.id, task.id), task])));
  // A task looked up by number may not be on any saved list.
  const mayWait = (row) => listed.get(keyOf(row))?.has_pending_asks ?? !listed.has(keyOf(row));
  const read = (rows) => readRequests(rows.filter(mayWait), listed, lifetime);
  return {
    all: () => read(taskRows),
    of: ({ target }) => read(taskRows.filter(({ key }) => key === target.key)),
  };
}

const withOriginal = async (row) => ({ ...row, body: row.body ?? await savedOriginal(row) });

/** The requests in the alert cache, each with the message it was raised with
 * where that is saved too. Reading them asks no bridge. */
function alertRequests(sources, alerts) {
  const rows = alertRequestRows(sources, alerts);
  const read = (wanted) => Promise.all(wanted.map(withOriginal));
  return {
    all: () => read(rows), of: (row) => read(rows.filter(sameSource(row))),
    async newest(wanted, most) {
      const newest = rows.filter(({ target, alert }) => wanted({ deviceId: target.deviceId, alert }))
        .sort((left, right) => newestFirst(left.alert, right.alert));
      return { rows: await read(newest.slice(0, most)), rest: newest.slice(most) };
    },
  };
}

/**
 * A row for each pending request. A waiting task Build could not read stands in
 * its own place, as a row of kind `task`.
 */
export function pendingRequests({ sources, alerts, taskLists, lifetime }) {
  const inAlerts = alertRequests(sources, alerts);
  const inComments = commentRequests({ taskRows: sources.tasks.filter(({ target }) => !alerts.keptOn(target.deviceId)), taskLists, lifetime });
  return {
    all: async () => [...await inAlerts.all(), ...await inComments.all()],
    /** The latest `most` of those kept as alerts that are `wanted`, and the `rest`
     * without the messages behind them. */
    newest: inAlerts.newest,
    /** Of the task or agent that a row, or one of its requests, is about: the
     * requests as `rows`, and the task as `unread` when it could not be read. */
    async of(row) {
      const entries = await (alerts.keptOn(row.target.deviceId) ? inAlerts : inComments).of(row);
      return { rows: entries.filter(isRequest), unread: entries.filter((entry) => !isRequest(entry)) };
    },
  };
}
