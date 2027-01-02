// Task attachment bytes are fetched in ranges, persisted as byte pages, and
// read back from the cache before the lightbox creates its Blob URL.

import { ATTACHMENT_RANGE_BYTES, attachmentRange, readAttachmentAssetPart } from "./attachmentRange.js";
import { taskAttachmentAsset } from "./assetStream.js";
import { base64ByteLength, base64OfBytes } from "./base64.js";
import { createCachedBodies } from "./cachedBodies.js";
import { BODY_PAGE_BYTES, bytePagesOf, dropBodyPages } from "./bodyPages.js";
import { ATTACHMENT_BODY_MAX_BYTES, ATTACHMENT_PAGED_MAX_BYTES, ATTACHMENT_RECORD_KIND } from "./cacheThresholds.js";
import { cachedAddresses, deleteCached, readCached, readCachedMany, recordWriteOf, writeCached } from "./localCache.js";
import { readPreviewAsset } from "./previewAsset.js";

/** Bound the storage of large videos across a device and within each task.
 *  A revisit also expires their pages after 72 hours. */
export const TASK_VIDEO_RECORDS = 2;
export const DEVICE_VIDEO_RECORDS = 4;
export const TASK_VIDEO_TTL_MS = 72 * 60 * 60 * 1000;
export const TASK_VIDEO_META_KIND = "attachment-video";

const isLargeVideo = (record) => record.value?.mime?.startsWith("video/")
  && Number(record.value.size) > ATTACHMENT_BODY_MAX_BYTES;

function newestVideos(videos, taskId, preferredPath) {
  const fresh = videos.filter((record) => Date.now() - record.at < TASK_VIDEO_TTL_MS);
  const preferred = (record) => record.address.entityId === taskId && record.address.sub === preferredPath;
  fresh.sort((one, other) => Number(preferred(other)) - Number(preferred(one)) || other.at - one.at);
  const byTask = new Map();
  const keep = new Set();
  for (const record of fresh) {
    if (keep.size >= DEVICE_VIDEO_RECORDS) break;
    const task = record.address.entityId;
    const count = byTask.get(task) || 0;
    if (count >= TASK_VIDEO_RECORDS) continue;
    keep.add(record);
    byTask.set(task, count + 1);
  }
  return keep;
}

async function trimDeviceVideos(deviceId, taskId, preferredPath = null) {
  if (!deviceId || !taskId) return;
  // Metadata records are small. Inline attachment bodies and byte pages are
  // never deserialized by a sweep.
  const addresses = (await cachedAddresses({ deviceId }))
    .filter((address) => address.kind === TASK_VIDEO_META_KIND);
  const records = await readCachedMany(addresses);
  const videos = records.flatMap((record, index) => record ? [{ ...record, address: addresses[index] }] : []).filter(isLargeVideo);
  const keep = newestVideos(videos, taskId, preferredPath);
  for (const record of videos) {
    if (keep.has(record)) continue;
    const head = { ...record.address, kind: ATTACHMENT_RECORD_KIND };
    await deleteCached([record.address, head]);
    await dropBodyPages(head);
  }
}

async function markLargeVideo(deviceId, taskId, path, body) {
  if (!deviceId || !taskId || !isLargeVideo({ value: body })) return false;
  const head = { deviceId, entityId: taskId, kind: ATTACHMENT_RECORD_KIND, sub: path };
  const stored = await readCached(head);
  if (!stored?.value?.paged) return false;
  const marker = { ...head, kind: TASK_VIDEO_META_KIND };
  const headWrite = recordWriteOf(stored);
  if ((await readCached(marker))?.value?.headWrite === headWrite) return false;
  await writeCached(marker, { mime: body.mime, size: body.size, headWrite });
  return true;
}

async function trimNewVideo(deviceId, taskId, path, body) {
  if (await markLargeVideo(deviceId, taskId, path, body)) await trimDeviceVideos(deviceId, taskId, path);
}

/** Split each wire answer separately. No base64 string spanning the file is
 *  constructed, including when a legacy bridge answers it in one message. */
function splitPieces(pieces, total, of = "whole") {
  const pages = [];
  let offset = 0;
  for (const piece of pieces) {
    for (const page of bytePagesOf(piece, { of, total })) {
      pages.push({ ...page, offset: offset + page.offset, end: offset + page.end });
    }
    offset = pages.at(-1)?.end || 0;
  }
  return pages;
}

/** Read all byte ranges before returning. The first response may be the whole
 *  file from a bridge without ranges; it then needs no second request. */
function partAt(answer, held, size) {
  if (Number(answer?.offset ?? held) !== held) throw new Error("Attachment page starts at the wrong offset.");
  const content = answer?.content_b64 || "";
  const length = base64ByteLength(content);
  if (!length && held < size) throw new Error("Attachment download ended before the file was complete.");
  if (length > size - held) throw new Error("Attachment page exceeds the file size.");
  return { content, length };
}

export async function readAttachmentPages(read) {
  const first = await read(0);
  const size = Number(first?.size) || 0;
  if (size > ATTACHMENT_PAGED_MAX_BYTES) throw new Error("This attachment is too large to preview.");
  const pieces = [];
  let answer = first;
  let held = 0;
  for (;;) {
    const { content, length } = partAt(answer, held, size);
    if (length) pieces.push(content);
    held += length;
    if (held >= size) break;
    answer = await read(held);
  }
  return { mime: first?.mime || "application/octet-stream", size, pages: splitPieces(pieces.length ? pieces : [""], size).map((page) => page.body) };
}

function pagesOfBytes({ mime, size, bytes }) {
  const pages = [];
  for (let at = 0; at < size; at += BODY_PAGE_BYTES) pages.push(base64OfBytes(bytes.subarray(at, at + BODY_PAGE_BYTES)));
  return { mime, size, pages: pages.length ? pages : [""] };
}

function hasAllBytes(body) {
  if (!body) return false;
  if (body.pages?.complete !== undefined) return body.pages.complete;
  const parts = Array.isArray(body.content_b64) ? body.content_b64 : [body.content_b64 || ""];
  return parts.reduce((size, part) => size + base64ByteLength(part), 0) >= Number(body.size);
}

function loadedMedia(body) {
  const size = Number(body.size) || 0;
  const pages = Array.isArray(body.content_b64)
    ? [...body.content_b64]
    : splitPieces([body.content_b64 || ""], size).map((page) => page.body);
  return { mime: body.mime, size, pages };
}

/** One task's attachment loader. `load` returns `{ mime, size, pages }`, with
 *  each page a base64 string the shared Blob helper decodes independently.
 *  The list is the caller's own, which that helper empties as it decodes. */
export function createTaskAttachmentBodies({ deviceId, taskId, call }) {
  const answered = new Map();
  const reads = new Map(); // path → { signal, body }: the load its fetch is for, and the body when a GET brought it
  const readRange = (path, offset, fields) => call("tasks.attachment", {
    ...fields,
    task_id: taskId, path, ...(offset ? { offset } : {}), length: ATTACHMENT_RANGE_BYTES,
  }, { priority: "background" });
  const streamRange = (path, offset) => attachmentRange(deviceId, fields => readRange(path, offset, fields));
  const rangesOf = (path, signal) => readAttachmentPages((offset) => {
    signal?.throwIfAborted();
    return readRange(path, offset);
  });
  const fetchBody = (path) => {
    const { signal, body } = reads.get(path) ?? {};
    return body ?? rangesOf(path, signal);
  };
  const bodies = createCachedBodies({
    addressOf: (path) => deviceId && taskId
      ? { deviceId, entityId: taskId, kind: ATTACHMENT_RECORD_KIND, sub: path }
      : null,
    fetchMissing: (paths) => Promise.all(paths.map(async (path) => ({ path, body: await fetchBody(path) }))),
    valueOf: ({ path, body }) => {
      const value = { mime: body.mime, size: body.size, content_b64: body.pages };
      answered.set(path, value);
      return { key: path, value };
    },
    cacheable: () => false,
    pages: {
      field: "content_b64",
      split: (body, of) => splitPieces(body.content_b64, body.size, of),
      join: (pages) => pages.map((page) => page.body),
    },
  });

  const bodyOf = (path) => bodies.read(path) ?? answered.get(path);

  /** Ask for a path that is not held, or for any path when `fresh`. A read that
   *  stopped short of the whole file is asked for once more. */
  async function completeBody(path, fresh) {
    // A key whose record was looked up already goes to the wire.
    if (fresh) await bodies.hydrate([path]);
    if (fresh || !bodies.has(path)) await bodies.ensure([path]);
    if (!hasAllBytes(bodyOf(path))) await bodies.ensure([path]);
    const body = bodyOf(path);
    answered.delete(path);
    if (!hasAllBytes(body)) throw new Error("This attachment could not be loaded completely.");
    return body;
  }

  /** `completeBody` for one load: with the bytes its GET brought, or by ranges
   *  until its caller leaves. */
  async function bodyFor(path, fresh, read) {
    reads.set(path, read);
    try {
      return loadedMedia(await completeBody(path, fresh));
    } finally {
      if (reads.get(path) === read) reads.delete(path);
    }
  }

  /** The start of a file, for a preview that shows no more: the copy already
   *  held if there is one, and otherwise one range that is not kept. */
  async function firstPartOf(path, fresh, signal) {
    const held = await heldMedia(path, fresh);
    if (held) return held;
    const asset = await readAttachmentAssetPart(deviceId, taskAttachmentAsset(taskId, path), signal);
    if (asset) return asset;
    signal?.throwIfAborted();
    const answer = await streamRange(path, 0);
    const size = Number(answer?.size) || 0;
    const { content, length } = partAt(answer, 0, size);
    return { mime: answer?.mime, size, pages: [content], partial: length < size };
  }

  /** `stored` marks a copy the bridge was not asked for. */
  async function heldMedia(path, fresh) {
    if (fresh) return null;
    await bodies.hydrate([path]);
    const body = bodyOf(path);
    return hasAllBytes(body) ? { ...loadedMedia(body), stored: true } : null;
  }

  /** The file over one GET, kept in the cache as paged bytes are and answered
   *  as the cache took it. A video played from the bridge is not kept. */
  async function streamedBody(path, signal) {
    const asset = await readPreviewAsset(deviceId, taskAttachmentAsset(taskId, path), { signal });
    if (!asset || asset.body) return asset;
    return bodyFor(path, true, { signal, body: pagesOfBytes(asset) });
  }

  async function wholeFile(path, fresh, signal) {
    return await heldMedia(path, fresh)
      ?? await streamedBody(path, signal)
      ?? bodyFor(path, fresh, { signal });
  }

  let swept;
  return {
    /** `fresh` asks the wire again past a copy already kept, for a Retry.
     *  `firstPart` is enough of a large file to start reading it. */
    async load(path, { fresh = false, firstPart = false, downloadOffset, signal } = {}) {
      if (downloadOffset !== undefined) return streamRange(path, downloadOffset);
      if (firstPart) return firstPartOf(path, fresh, signal);
      swept ||= trimDeviceVideos(deviceId, taskId);
      await swept;
      const file = await wholeFile(path, fresh, signal);
      await trimNewVideo(deviceId, taskId, path, file);
      return file;
    },
    forget: (path) => {
      answered.delete(path);
      return bodies.forget(path);
    },
    dispose: () => {
      answered.clear();
      bodies.dispose();
    },
  };
}
