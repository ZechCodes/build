// What this browser holds of a project's activity and disk usage, and the
// requests that refill it. Views paint from the records and never from an
// answer: every request ends in a cache write, or in nothing.

import { canAnswer, deviceContextIdentity, knownDeviceContext } from "../deviceContexts.js";
import { readDeviceMethodSupport } from "../deviceMethodSupport.js";
import { cachedRecords, deleteCached, mergeCachedAtomically, readCached, writeCached } from "../localCache.js";
import { COMMIT_PATCH_MAX_BYTES } from "../cacheThresholds.js";
import { daysRange, pageRange } from "./days.js";
import { mergeDiskReading } from "./diskReading.js";

const DAYS_KEPT = 14;
const PATCHES_KEPT = 10;
export const COMMITS_PER_PAGE = 50;
/** The most commits a bridge puts in one answer. */
const MOST_PER_READ = 200;

const addressIn = (kind) => ({ deviceId, projectId }, sub = "") => ({ deviceId, entityId: projectId, kind, sub: String(sub) });
/** One 52-week page of counts, by how many pages back it is. */
export const activityAddress = addressIn("project-activity");
/** One local day's commits, as many pages as have been read. */
export const dayAddress = addressIn("project-activity-day");
export const patchAddress = addressIn("project-activity-patch");
export const diskAddress = addressIn("project-disk");

/** What became of a request: whether its answer was kept, and what went wrong
 *  if the device refused it. A device that cannot be asked is neither. */
const NOT_ASKED = Object.freeze({ answered: false, error: null });
const ANSWERED = Object.freeze({ answered: true, error: null });

async function served(context, deviceId, method) {
  if (!canAnswer(context)) return false;
  return Boolean((await readDeviceMethodSupport(deviceId))?.methods.includes(method));
}

/** Ask the project's device, and hand the answer to `keep` unless the device
 *  or the account changed while it was answering. */
async function ask({ deviceId, projectId }, method, params, keep, needs = method) {
  const context = knownDeviceContext(deviceId);
  if (!(await served(context, deviceId, needs))) return NOT_ASKED;
  const asked = deviceContextIdentity(deviceId);
  try {
    const answer = await context.rpc(method, { project_id: projectId, ...params });
    if (deviceContextIdentity(deviceId) !== asked || !context.active()) return NOT_ASKED;
    await keep(answer);
    return ANSWERED;
  } catch (error) {
    return { answered: false, error };
  }
}

async function keepNewest(address, limit) {
  const { deviceId, entityId, kind } = address;
  const records = await cachedRecords({ deviceId, entityId, kind });
  if (records.length <= limit) return;
  const oldest = records.sort((one, other) => other.at - one.at).slice(limit);
  await deleteCached(oldest.map((record) => record.address));
}

export const refreshActivity = (place, today, page) =>
  ask(place, "project.activity", pageRange(today, page), (answer) => writeCached(activityAddress(place, page), answer));

const sameRange = (record, range) => record?.from === range.from && record?.to === range.to;

/** The commits of one day the browser may show: a record read for this exact
 *  day in this time zone. */
export const dayCommits = (record, day) => (sameRange(record, daysRange(day)) ? record : null);

const addsTo = (held, answer) => {
  const known = new Set(held.commits.map(({ hash }) => hash));
  const goesFurther = answer.next_cursor && !held.next_cursor && held.commits.length <= answer.commits.length;
  return goesFurther || answer.commits.some(({ hash }) => !known.has(hash));
};

/** Whether a day read from its start replaces the one held. The revision names
 *  the branch tips and not how much of their history was read, so a partial
 *  day can gain commits, or become whole, without the revision moving. */
function replacesDay(held, answer) {
  if (held.revision !== answer.revision) return true;
  if (held.partial !== answer.partial) return held.partial;
  return addsTo(held, answer);
}

/** Read a day from its start, as far as it was read before or to `count`
 *  commits, so that newer results do not close what the reader opened. */
export async function refreshDay(place, day, count = 0) {
  const range = daysRange(day);
  const address = dayAddress(place, day);
  const before = dayCommits((await readCached(address))?.value, day);
  const limit = Math.min(MOST_PER_READ, Math.max(COMMITS_PER_PAGE, count, before?.commits.length || 0));
  return ask(place, "project.activity_commits", { ...range, limit }, async (answer) => {
    await mergeCachedAtomically(address, (held) =>
      (sameRange(held, range) && !replacesDay(held, answer) ? null : { ...range, ...answer }));
    await keepNewest(address, DAYS_KEPT);
  });
}

const historyMoved = (error) => error?.code === "conflict" || /history changed/i.test(error?.message || "");

/** Whether only the reader can find what a later walk adds to a day: it was
 *  read to its end, in part, and is longer than the one read a refresh makes. */
export const endsUnsure = (held) => held.partial && !held.next_cursor && held.commits.length > MOST_PER_READ;

/** Read a long partial day again from its start, a page further than it is
 *  held. Commits can turn up anywhere in it, so its last page is not enough. */
async function recheckDay(place, day, held) {
  const count = held.commits.length + COMMITS_PER_PAGE;
  let read = { partial: false, commits: [] };
  do {
    const limit = Math.min(MOST_PER_READ, count - read.commits.length);
    const next = read.next_cursor ? { cursor: read.next_cursor } : {};
    const outcome = await ask(place, "project.activity_commits", { ...daysRange(day), limit, ...next }, (answer) => {
      read = { ...answer, partial: read.partial || answer.partial, commits: [...read.commits, ...answer.commits] };
    });
    if (!outcome.answered) return historyMoved(outcome.error) ? refreshDay(place, day) : outcome;
  } while (read.next_cursor && read.commits.length < count);
  await mergeCachedAtomically(dayAddress(place, day), (now) =>
    (now?.revision === held.revision && now.partial && replacesDay(now, read) ? { ...now, ...read } : null));
  return ANSWERED;
}

/** Read the page after those held. Each page of a partial day may come from a
 *  walk that saw different commits, so such a day is read again from its start
 *  while one read can hold it. So is a day whose pages no longer join: its
 *  history moved, or the rest of it is whole and the part held is not. */
export async function readMoreOfDay(place, day, held) {
  const range = daysRange(day);
  const cursor = held?.next_cursor;
  if (!cursor) return held && endsUnsure(held) ? recheckDay(place, day, held) : ANSWERED;
  const count = held.commits.length + COMMITS_PER_PAGE;
  if (held.partial && count <= MOST_PER_READ) return refreshDay(place, day, count);
  let recovered = false;
  const outcome = await ask(place, "project.activity_commits", { ...range, limit: COMMITS_PER_PAGE, cursor }, async (answer) => {
    recovered = held.partial && !answer.partial;
    if (recovered) return;
    await mergeCachedAtomically(dayAddress(place, day), (now) =>
      (now?.next_cursor === cursor && now.partial === held.partial
        ? { ...now, ...answer, commits: [...now.commits, ...answer.commits] } : null));
  });
  return recovered || historyMoved(outcome.error) ? refreshDay(place, day) : outcome;
}

/** Read one commit's changes. A commit never changes, so one held is kept. */
export function readPatch(place, commit) {
  const address = patchAddress(place, commit.hash);
  const params = {
    source_id: commit.source_id, source_path: commit.source_path, hash: commit.hash, max_bytes: COMMIT_PATCH_MAX_BYTES,
  };
  return ask(place, "git.show", params, async ({ patch, truncated }) => {
    await writeCached(address, { patch, truncated: Boolean(truncated) });
    await keepNewest(address, PATCHES_KEPT);
  }, "project.activity_commits");
}

const keepDisk = (place) => (answer) =>
  mergeCachedAtomically(diskAddress(place), (held) => ({ ...mergeDiskReading(held, answer), read_at: Date.now() }));

export const refreshDisk = (place) => ask(place, "project.disk", {}, keepDisk(place));

/** Start a walk. The only request here that does. */
export const measureDisk = (place) =>
  ask(place, "project.measure_disk", {}, ({ state }) => keepDisk(place)({ state, measurement: null }));

const READING_LASTS_MS = 30_000;

/** Whether the device is measuring, as far as a recent answer says. An old
 *  one says nothing: the walk ended long ago. */
export const isMeasuring = (record, now = Date.now()) =>
  Boolean(record) && record.state !== "idle" && now - record.read_at < READING_LASTS_MS;
