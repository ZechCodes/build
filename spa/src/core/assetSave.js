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

const saveFailed = () => new Error("The file could not be written to the selected destination.");
const lost = () => new Error("The connection was lost. Try downloading it again.");

// What the shared client's codes mean to someone saving a file.
const EXPLAINED = { asset_changed: changed, asset_incomplete: incomplete, network: lost, asset_save_failed: saveFailed };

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

/** End `request` when `signal` ends, for as long as the request runs. */
function endWith(request, signal) {
  if (signal?.aborted) request.abort(signal.reason);
  else signal?.addEventListener("abort", () => request.abort(signal.reason), { once: true, signal: request.signal });
}

/**
 * Save what `open({ signal })` answers, `{ size, mime, stream }`, as `name`.
 * The answer's own `signal`, where it has one, ends with the session that
 * opened it. That and the owner's `signal` end the save at any point: in the
 * queue, waiting for bytes, or before the last write is kept.
 * `size` is the length on record, when there is one. A large file with one has
 * its output chosen before the request, while the press still allows a picker.
 * When the length comes from the response, the browser can save the open
 * body using its download manager. Desktop closes that body before showing
 * its dialog, then reopens the same version after the destination is chosen.
 */
export async function saveAsset({ open, name, size, signal, current = () => true }) {
  const request = new AbortController();
  endWith(request, signal);
  const opened = async () => {
    request.signal.throwIfAborted();
    const asset = await open({ signal: request.signal });
    endWith(request, asset.signal);
    if (!current()) throw released();
    if (size && asset.size !== size) throw changed();
    return asset;
  };
  const saveNative = async (how) => {
    request.signal.throwIfAborted();
    if (!current()) throw released();
    await open.save({ name, signal: request.signal, ...how });
  };
  const target = { name, current, signal: request.signal, saveNative: open.save && saveNative };
  try {
    if (size > ATTACHMENT_BODY_MAX_BYTES) await saveLarge(opened, size, target);
    else await saveOpened(await opened(), target);
  } catch (error) {
    if (signal?.aborted) throw released();
    throw EXPLAINED[error?.code]?.() ?? error;
  } finally {
    // Ends a request still queued or running. One that finished is unaffected.
    request.abort();
  }
}

async function saveLarge(opened, size, { name, current, signal, saveNative }) {
  if (saveNative) {
    await saveNative({ size });
    return;
  }
  let reads;
  await streamDownload(name, size, async () => {
    reads ||= checkedReads((await opened()).stream, size, current);
    return reads.read();
  }, { signal, current });
}

async function saveOpened(asset, { name, current, signal, saveNative }) {
  if (asset.size <= ATTACHMENT_BODY_MAX_BYTES) {
    const blob = await wholeBlob(asset, current);
    signal.throwIfAborted();
    saveMediaBody(mediaBodyOfBlob(blob), name);
    return;
  }
  if (saveNative) {
    await asset.stream.cancel();
    await saveNative({ size: asset.size, etag: asset.etag });
    return;
  }
  const reads = checkedReads(asset.stream, asset.size, current);
  await streamDownload(name, asset.size, reads.read, { picker: false, signal, current });
}
