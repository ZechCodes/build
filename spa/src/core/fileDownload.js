import { bridgeCapabilities } from "./changeEvents.js";
import { contextFor } from "./deviceContexts.js";
import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { saveAsset } from "./assetSave.js";
import { assetStreams, fileAsset } from "./assetStream.js";
import { streamDownload } from "./streamDownload.js";
import { safeDownloadName, saveMediaBody } from "./attachmentDownload.js";
import { bytesOfBase64 } from "./bodyPages.js";
import { mediaBodyOfBlob } from "./mediaBlob.js";

const PAGE_BYTES = 1048576;
const incomplete = () => new Error("The file changed or could not be read completely. Try downloading again.");

function spanContinues(span, offset, previous) {
  if (!Number.isSafeInteger(span.total) || span.total < span.end || span.end < offset) throw incomplete();
  if (span.end === offset && span.end !== span.total) throw incomplete();
  if (previous && (span.version !== previous.version || span.total !== previous.total)) throw incomplete();
}

function checkedPage(file, offset, previous) {
  const span = file.range;
  const bytes = bytesOfBase64(file.content_b64);
  if (file.truncated || !span || span.offset !== offset || span.end !== offset + bytes.length) throw incomplete();
  spanContinues(span, offset, previous);
  return { bytes, span };
}

async function readPage(callRpc, params, offset, previous) {
  const file = await callRpc("fs.read", { ...params, range: { offset, bytes: PAGE_BYTES } }, { priority: "background" });
  const page = checkedPage(file, offset, previous);
  if (!page.span.version) throw incomplete();
  return { ...page, mime: file.mime };
}

function pageReader(callRpc, params, first) {
  let previous = first.span;
  return async (offset) => {
    if (offset === 0) return first.bytes;
    const { bytes, span } = await readPage(callRpc, params, offset, previous);
    previous = span;
    return bytes;
  };
}

async function smallFile(size, read, mime) {
  const pieces = [];
  for (let offset = 0; offset < size;) {
    const bytes = await read(offset);
    pieces.push(bytes);
    offset += bytes.length;
  }
  return new Blob(pieces, { type: mime });
}

/** Save a file from one GET where the connection streams files, and in pages
 *  where it does not. A refused stream is not asked for again. */
export async function downloadFile({ callRpc, scope = {}, path, deviceId }) {
  const name = safeDownloadName(path);
  const assets = assetStreams(deviceId);
  if (!assets) return downloadPages({ callRpc, params: { ...scope, path }, name, deviceId });
  return saveAsset({ open: (how) => assets.open(fileAsset(scope, path), how), name });
}

/** A paged download must start with a range. An unranged fs.read can
 * return a legacy 32 MiB media preview even for a much larger video. */
async function downloadPages({ callRpc, params, name, deviceId }) {
  if (!bridgeCapabilities(deviceId)?.bodies?.pages) {
    const file = await callRpc("fs.read", params);
    if (file.truncated || file.size > ATTACHMENT_BODY_MAX_BYTES) {
      throw new Error("Update the bridge to download this entire file.");
    }
    const blob = new Blob([bytesOfBase64(file.content_b64)], { type: file.mime });
    return saveMediaBody(mediaBodyOfBlob(blob), name);
  }
  const context = contextFor(deviceId);
  const first = await readPage(callRpc, params, 0);
  const size = first.span.total;
  const read = pageReader(callRpc, params, first);
  // A reconnect keeps the device's context. A sign-out drops it.
  const current = () => contextFor(deviceId) === context;
  if (size > ATTACHMENT_BODY_MAX_BYTES) return streamDownload(name, size, read, { current });
  saveMediaBody(mediaBodyOfBlob(await smallFile(size, read, first.mime)), name);
}
