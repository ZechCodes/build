// Saving a file from one authorized GET. The shared client owns the request,
// its queue and any continuation; this side checks the bytes and hands them to
// the disk, and leaves nothing behind when they are not the whole file.

import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { mediaBodyOfBlob } from "./mediaBlob.js";
import { saveMediaBody } from "./saveMediaBody.js";
import { streamDownload } from "./streamDownload.js";

const incomplete = () => new Error("The file could not be read completely. Try downloading it again.");
const changed = () => new Error("The file changed. Try downloading it again.");
const released = () => new Error("The file is no longer available.");

const lost = () => new Error("The connection was lost. Try downloading it again.");

// What the shared client's codes mean to someone saving a file.
const EXPLAINED = { asset_changed: changed, asset_incomplete: incomplete, network: lost };

/** The next bytes of `stream` on each call. The last ones are held back until
 *  the stream has ended cleanly at `size`, so no output is finished before. */
function checkedReads(stream, size, current) {
  const reader = stream.getReader();
  let received = 0;
  const next = async () => {
    const { value, done } = await reader.read();
    if (!current()) throw released();
    return done ? null : value;
  };
  const expectEnd = async () => {
    if (await next()) throw incomplete();
  };
  return {
    expectEnd,
    async read() {
      const bytes = await next();
      if (!bytes) throw incomplete();
      received += bytes.length;
      if (received > size) throw incomplete();
      if (received === size) await expectEnd();
      return bytes;
    },
  };
}

async function wholeBlob({ size, mime, stream }, current) {
  const reads = checkedReads(stream, size, current);
  if (size === 0) await reads.expectEnd();
  const pieces = [];
  for (let received = 0; received < size;) {
    const bytes = await reads.read();
    pieces.push(bytes);
    received += bytes.length;
  }
  return new Blob(pieces, { type: mime });
}

/**
 * Save what `open({ signal })` answers, `{ size, mime, stream }`, as `name`.
 * `size` is the length on record, when there is one. A large file with one has
 * its output chosen before the request, while the press still allows a picker.
 * Without one the answer says how large it is, and a picker would then hold up
 * a body already on its way, so it goes to the browser's own downloads.
 */
export async function saveAsset({ open, name, size, current = () => true }) {
  const request = new AbortController();
  const opened = async () => {
    const asset = await open({ signal: request.signal });
    if (!current()) throw released();
    if (size && asset.size !== size) throw changed();
    return asset;
  };
  try {
    if (size > ATTACHMENT_BODY_MAX_BYTES) {
      let reads;
      await streamDownload(name, size, async () => {
        reads ||= checkedReads((await opened()).stream, size, current);
        return reads.read();
      });
      return;
    }
    const asset = await opened();
    if (asset.size > ATTACHMENT_BODY_MAX_BYTES) {
      const reads = checkedReads(asset.stream, asset.size, current);
      await streamDownload(name, asset.size, reads.read, { picker: false });
      return;
    }
    saveMediaBody(mediaBodyOfBlob(await wholeBlob(asset, current)), name);
  } catch (error) {
    throw EXPLAINED[error?.code]?.() ?? error;
  } finally {
    // Ends a request still queued or running. One that finished is unaffected.
    request.abort();
  }
}
