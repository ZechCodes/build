import { ATTACHMENT_RANGE_BYTES, attachmentRange, readAttachmentAssetPart } from "./attachmentRange.js";
import { base64ByteLength } from "./base64.js";
import { ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";
import { threadAttachmentAsset } from "./assetStream.js";
import { mediaBodyOfBlob } from "./mediaBlob.js";
import { readPreviewAsset } from "./previewAsset.js";
import { threadGenerationParam } from "./threadSync.js";
import { requestPriorityFields } from "./readRequests.js";

// One mebibyte keeps the JSON/base64 reply comfortably below the 8 MiB
// reassembly limit. Legacy first reads can be capped too: their full size
// metadata, rather than the greeting, decides whether another range is owed.
export const THREAD_ATTACHMENT_PAGE_BYTES = ATTACHMENT_RANGE_BYTES;

function attachmentSize(answer) {
  if (answer.size === undefined) return null;
  if (!Number.isSafeInteger(answer.size) || answer.size < 0) throw new Error("Invalid attachment size");
  return answer.size;
}

function validatePageMetadata(answer, first, path, offset) {
  if (answer.path !== undefined && answer.path !== path) throw new Error("Unexpected attachment path");
  if (answer.offset !== undefined && answer.offset !== offset) throw new Error("Unexpected attachment offset");
  if (offset > 0 && answer.offset === undefined) throw new Error("Missing attachment offset");
  if (answer.size !== first.size || answer.mime !== first.mime) throw new Error("Attachment metadata changed during read");
}

function pageProgress(answer, offset, size) {
  const count = base64ByteLength(answer.content_b64 || "");
  if (size === null) return count;
  if (offset + count > size) throw new Error("Attachment page exceeds its size");
  if (!count && offset < size) throw new Error("Incomplete attachment");
  return count;
}

/** The first answer and the whole file's size, null when it was not said. */
async function readFirstPage(load, path, canPage) {
  const first = canPage ? await load(path, 0, THREAD_ATTACHMENT_PAGE_BYTES) : await load(path);
  const size = attachmentSize(first);
  if (canPage && (size === null || first.offset === undefined)) throw new Error("Missing attachment range metadata");
  return { first, size };
}

/** `firstPart` stops after one range, and says so with `partial` when the file
 *  goes on. A bridge without ranges answers the whole file either way. */
export async function readThreadAttachment(load, path, canPage, { firstPart = false } = {}) {
  const { first, size } = await readFirstPage(load, path, canPage);
  if (!firstPart && size > ATTACHMENT_PAGED_MAX_BYTES) throw new Error("This attachment is too large to preview.");
  const pages = [];
  let offset = 0;
  let answer = first;
  for (;;) {
    validatePageMetadata(answer, first, path, offset);
    const count = pageProgress(answer, offset, size);
    pages.push(answer.content_b64 || "");
    offset += count;
    if (size === null || offset === size) return { ...first, pages };
    if (firstPart) return { ...first, pages, partial: true };
    answer = await load(path, offset, THREAD_ATTACHMENT_PAGE_BYTES);
  }
}

async function streamedAttachment(entityId, path, identity, signal) {
  const asset = await readPreviewAsset(identity.deviceId, threadAttachmentAsset({ ...identity, entityId }, path), { signal });
  if (!asset?.bytes) return asset;
  const { mime, size, bytes } = asset;
  return { mime, size, body: mediaBodyOfBlob(new Blob([bytes], { type: mime })) };
}

export async function fetchThreadAttachment(call, entityId, path, canPage, identity = {}, how = {}) {
  const request = (name, offset, length, fields) => call("thread.attachment", {
    ...fields,
    entity_id: entityId, path: name, ...threadGenerationParam(identity.threadId),
    ...(identity.agentId ? { agent_id: identity.agentId, conversation_id: identity.conversationId } : {}),
    ...(offset === undefined ? {} : { offset, length }),
  }, requestPriorityFields("background"));
  const load = (name, offset, length) => {
    how.signal?.throwIfAborted();
    return how.downloadOffset !== undefined || how.firstPart
      ? attachmentRange(identity.deviceId, fields => request(name, offset, length, fields))
      : request(name, offset, length);
  };
  if (how.downloadOffset === 0 && !canPage) return load(path);
  if (how.downloadOffset !== undefined) return load(path, how.downloadOffset, THREAD_ATTACHMENT_PAGE_BYTES);
  const streamed = how.firstPart
    ? await readAttachmentAssetPart(identity.deviceId, threadAttachmentAsset({ ...identity, entityId }, path), how.signal)
    : await streamedAttachment(entityId, path, identity, how.signal);
  return streamed ?? readThreadAttachment(load, path, canPage, how);
}
