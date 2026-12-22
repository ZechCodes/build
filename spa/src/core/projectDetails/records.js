// What this browser holds of a project's activity and disk usage, and the
// requests that refill it. Views paint from the records and never from an
// answer: every request ends in a cache write, or in nothing.

import { canAnswer, deviceContextIdentity, knownDeviceContext } from "../deviceContexts.js";
import { readDeviceMethodSupport } from "../deviceMethodSupport.js";
import { cachedRecords, deleteCached, mergeCachedAtomically, writeCached } from "../localCache.js";
import { COMMIT_PATCH_MAX_BYTES } from "../cacheThresholds.js";
import { daysRange, pageRange } from "./days.js";
import { mergeDiskReading } from "./diskReading.js";

const DAYS_KEPT = 14;
const PATCHES_KEPT = 10;
export const COMMITS_PER_PAGE = 50;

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

/** Read a day's first page. A day already read further keeps its commits
 *  while its history has not moved. */
export function refreshDay(place, day) {
  const range = daysRange(day);
  const address = dayAddress(place, day);
  return ask(place, "project.activity_commits", { ...range, limit: COMMITS_PER_PAGE }, async (answer) => {
    await mergeCachedAtomically(address, (held) =>
      (sameRange(held, range) && held.revision === answer.revision && !answer.partial ? null : { ...range, ...answer }));
    await keepNewest(address, DAYS_KEPT);
  });
}

const historyMoved = (error) => error?.code === "conflict" || /history changed/i.test(error?.message || "");

/** Read the page after those held. A day whose history moved is read again
 *  from its start, since its pages no longer join. */
export async function readMoreOfDay(place, day, held) {
  const range = daysRange(day);
  const cursor = held?.next_cursor;
  if (!cursor) return ANSWERED;
  const outcome = await ask(place, "project.activity_commits", { ...range, limit: COMMITS_PER_PAGE, cursor }, (answer) =>
    mergeCachedAtomically(dayAddress(place, day), (now) =>
      (now?.next_cursor === cursor ? { ...now, ...answer, commits: [...now.commits, ...answer.commits] } : null)));
  return historyMoved(outcome.error) ? refreshDay(place, day) : outcome;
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
