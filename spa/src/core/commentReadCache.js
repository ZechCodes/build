// A receipt advances one immutable comment. It has no effect on task content,
// ordering, attention, or the user's own read cursor.
import { mergeCachedAtomically } from "./localCache.js";

export const commentReadSupport = (deviceId) => ({ deviceId, entityId: "", kind: "comment-read-support" });

export function rememberCommentReadSupport(deviceId, capabilities, current) {
  if (!deviceId) return;
  const supported = capabilities.tasks?.commentReads === true;
  return mergeCachedAtomically(commentReadSupport(deviceId), (held) =>
    current() && held?.supported !== supported ? { supported } : null);
}

function mergeReaders(row, receipts) {
  if (!Array.isArray(row.readers) || !receipts?.length) return row;
  const readers = new Map(row.readers.map(reader => [reader.agent_id, reader]));
  let changed = false;
  for (const receipt of receipts) {
    const held = readers.get(receipt.agent_id);
    if (!receipt.read_at || held?.read_at) continue;
    readers.set(receipt.agent_id, held ? { ...held, read_at: receipt.read_at } : receipt);
    changed = true;
  }
  return changed ? { ...row, readers: [...readers.values()] } : row;
}

function updateTimeline(rows, update) {
  const next = rows?.map(row => row.type === "comment" ? update(row) : row);
  return next?.some((row, i) => row !== rows[i]) ? next : rows;
}

// An overlapping page may have been fetched before the push arrived.
export function preserveCommentReads(rows, cached) {
  const receipts = new Map(cached.filter(row => row.readers).map(row => [row.id, row.readers]));
  return updateTimeline(rows, row => mergeReaders(row, receipts.get(row.id)));
}

function updatePages(detail, update) {
  const timeline = updateTimeline(detail.timeline, update);
  let anchors = detail.timeline_anchor_pages;
  for (const [id, page] of Object.entries(anchors || {})) {
    const rows = updateTimeline(page.timeline, update);
    if (rows !== page.timeline) anchors = { ...anchors, [id]: { ...page, timeline: rows } };
  }
  if (timeline === detail.timeline && anchors === detail.timeline_anchor_pages) return detail;
  return { ...detail, timeline, ...(anchors ? { timeline_anchor_pages: anchors } : {}) };
}

export function supportedCommentReads(detail, support) {
  if (!detail || support?.supported !== false) return detail;
  return updatePages(detail, row => {
    if (!row.readers) return row;
    const { readers: _readers, ...rest } = row;
    return rest;
  });
}

function addBatch(receipts, { comment_ids, reader }) {
  for (const id of comment_ids) {
    if (!receipts.has(id)) receipts.set(id, []);
    receipts.get(id).push(reader);
  }
}

function applyToTask(deviceId, projectId, taskId, batches) {
  const receipts = new Map();
  for (const batch of batches) addBatch(receipts, batch);
  const address = { deviceId, entityId: projectId, kind: "tracker-task", sub: taskId };
  return mergeCachedAtomically(address, (held) => {
    if (held?.task?.id !== taskId || held.task.project_id !== projectId) return null;
    const next = updatePages(held, row => mergeReaders(row, receipts.get(row.id)));
    return next === held ? null : next;
  });
}

export function applyCommentReads(deviceId, projectId, batches) {
  const valid = batches.filter(batch => batch?.task_id && batch.reader?.agent_id && Array.isArray(batch.comment_ids));
  const tasks = Map.groupBy(valid, batch => batch.task_id);
  return Promise.all([...tasks].map(([id, rows]) => applyToTask(deviceId, projectId, id, rows)));
}
