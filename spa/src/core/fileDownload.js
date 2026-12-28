import { bridgeCapabilities } from "./changeEvents.js";
import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { streamDownload } from "./streamDownload.js";
import { safeDownloadName, saveMediaBody } from "./attachmentDownload.js";
import { bytesOfBase64 } from "./bodyPages.js";
import { mediaBodyOfBlob } from "./mediaBlob.js";

const PAGE_BYTES = 1048576;
const positiveSize = (size) => Number.isSafeInteger(size) && size > 0;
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

function pageReader(callRpc, params, size) {
  let previous;
  return async (offset) => {
    const file = await callRpc("fs.read", { ...params, range: { offset, bytes: PAGE_BYTES } }, { priority: "background" });
    const { bytes, span } = checkedPage(file, offset, previous);
    if (span.total !== size || !span.version) throw incomplete();
    previous = span;
    return bytes;
  };
}

/** Keep the existing Blob handoff for small downloads and older browsers. */
async function smallFile(first, read) {
  if (!first.truncated) return new Blob([bytesOfBase64(first.content_b64)], { type: first.mime });
  const pieces = [];
  let offset = 0;
  while (offset < first.size) {
    const bytes = await read(offset);
    pieces.push(bytes);
    offset += bytes.length;
  }
  return new Blob(pieces, { type: first.mime });
}

/** Save the complete scoped file, never a preview's truncated bytes. Reads
 * stay outside the viewer so a download cannot disturb its selection/cache. */
export async function downloadFile({ callRpc, scope = {}, path, deviceId }) {
  const params = { ...scope, path };
  const name = safeDownloadName(path);
  const first = await callRpc("fs.read", params);
  if (first.truncated && !positiveSize(first.size)) throw incomplete();
  const large = first.size > ATTACHMENT_BODY_MAX_BYTES;
  if ((first.truncated || large) && !bridgeCapabilities(deviceId)?.bodies?.pages) {
    throw new Error("Update the bridge to download this entire file.");
  }
  const read = pageReader(callRpc, params, first.size);
  if (large) return streamDownload(name, first.size, read);
  saveMediaBody(mediaBodyOfBlob(await smallFile(first, read)), name);
}
