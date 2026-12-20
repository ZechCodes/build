import { mergeCachedRecordsTogether, readCanonicalCachedMany, recordWriteOf } from "./localCache.js";
import { entityDataInvalidatedSince, notePush, pushFence, removedSince } from "./pushFence.js";

const kinds = ["status", "log", "unpushed", "diff", "refs"];
export const missingGitPushData = { reads: kinds.slice(0, -1), logCovered: false };
const text = (field) => typeof field === "string";
const key = (field) => text(field) && field.length > 0;
const oid = (field) => /^[0-9a-f]{40}$/.test(field);
const count = (field) => Number.isSafeInteger(field) && field >= 0;
const nullable = (valid) => (value) => value === null || valid(value);
const stat = (field) => [field?.files_changed, field?.insertions, field?.deletions].every(count);
const statusFile = (file) => key(file?.path) && key(file.content_key)
  && [file.staged, file.index_status, file.worktree_status].every(key)
  && count(file.added) && count(file.deleted) && typeof file.binary === "boolean";
const commit = (entry) => oid(entry?.hash) && [entry.short, entry.subject, entry.author, entry.email].every(text)
  && Number.isSafeInteger(entry.time);

const statusHeader = (status) => [status?.status_key, status?.path, status?.branch, status?.repo_state].every(key)
  && nullable(oid)(status.head) && nullable(text)(status.upstream)
  && [status.ahead, status.behind].every(nullable(count)) && count(status.stash_count);

export function completeGitStatus(status) {
  return statusHeader(status) && stat(status.stat) && typeof status.files_truncated === "boolean"
    && Array.isArray(status.files) && status.files.every(statusFile);
}

function matchingStatus(git, held) {
  const status = git.status;
  if (!completeGitStatus(status) || git.status_key !== status.status_key) return null;
  if (held?.path && held.path !== status.path) return null;
  return (status.head === null ? git.head == null : oid(status.head) && git.head === status.head) ? status : null;
}

const logShape = (log) => log?.reset === false && typeof log.more === "boolean"
  && Array.isArray(log.commits) && log.commits.every(commit);

const logMatchesHead = (log, head) => (log.newest ?? null) === head
  && (head === null ? log.commits.length === 0 && !log.more : log.commits[0]?.hash === head);

function matchingLog(log, status) {
  return status && logShape(log) && log.branch === status.branch && logMatchesHead(log, status.head) ? log : null;
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const unpushedFile = (file) => key(file?.path) && key(file.content_key) && key(file.status)
  && count(file.additions) && count(file.deletions);

function unpushedShape(value) {
  return key(value?.diff_key) && key(value.base?.kind) && typeof value.published === "boolean"
    && stat(value.stat) && Array.isArray(value.files) && value.files.length === value.stat.files_changed
    && value.files.every(unpushedFile)
    && object(value.file_edited_at);
}

const stale = (held) => held && !held.stale ? { ...held, stale: true } : null;
const sameWrite = (current, before) => recordWriteOf(current) === recordWriteOf(before);

function statusBasis(git, status, held) {
  if (status || held?.status_key !== git.status_key) return status;
  return matchingStatus({ ...git, status: held });
}

function conflictsWithLog(status, log) {
  return status && logShape(log) && (log.branch !== status.branch || (log.newest ?? null) !== status.head);
}

const stalePushedDiff = (held, changed, git) => held && (git.diff === null || changed) ? { ...held, stale: true } : null;

function updateFor(git, values, windowedLog) {
  const [heldStatus, heldLog, , heldDiff, heldRefs] = values;
  const status = matchingStatus(git, heldStatus);
  const basis = statusBasis(git, status, heldStatus);
  if (conflictsWithLog(basis, git.log)) return [];
  const log = matchingLog(git.log, basis);
  const unpushed = status && unpushedShape(git.unpushed) ? git.unpushed : null;
  const changed = status && status.status_key !== heldStatus?.status_key;
  const { patch: _patch, ...unpushedMetadata } = unpushed || {};
  return [status, log && { ...windowedLog(heldLog, log), stale: false }, unpushed && unpushedMetadata,
    stalePushedDiff(heldDiff, changed, git), changed ? stale(heldRefs) : null];
}

/** Capture the write basis at delivery, before a queued push can be overtaken
 * by a cache writer. The transport guard is checked again in the transaction. */
export function captureGitPush({ deviceId, entityId, git, coverage, owner }) {
  if (!coverage?.()) return null;
  const addresses = kinds.map((kind) => ({ deviceId, entityId, kind }));
  if (owner) addresses.push(owner.address);
  const fence = pushFence();
  return { addresses, before: readCanonicalCachedMany(addresses), git, coverage, owner, fence };
}

export async function storeGitPush(admission, active, windowedLog) {
  if (!admission) return missingGitPushData;
  const { addresses, before, git, coverage, owner, fence } = admission;
  const original = await before;
  let update;
  const stored = await mergeCachedRecordsTogether(addresses, (records) => {
    update = null;
    if (!active() || !coverage()) return null;
    if (removedSince(addresses[0], fence) || entityDataInvalidatedSince(addresses[0], fence)) return null;
    if (owner && !owner.matches(records[kinds.length]?.value, original[kinds.length]?.value)) return null;
    // Status and log describe one checkout. A competing metadata write makes
    // its ordering ambiguous, so let mounted readers revalidate the scope.
    if (!records.slice(0, 3).every((record, index) => sameWrite(record, original[index]))) return null;
    update = updateFor(git, records.map((record) => record?.value), windowedLog)
      .map((value, index) => sameWrite(records[index], original[index]) ? value : null);
    return update;
  }, { onCommit: () => update?.forEach((value, index) => {
    if (value) notePush(addresses[index]);
  }) });
  if (!stored) return missingGitPushData;
  // Staling a held diff wakes its existing cache reader. For a cold diff the
  // mounted reader still needs an explicit wake.
  return { reads: missingGitPushData.reads.filter((_kind, index) => !update[index]), logCovered: Boolean(update[1]) };
}
