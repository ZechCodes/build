// A preview's file over one authorized GET. A large video stays on the bridge
// and is played from there; anything else arrives whole.

import { assetBytes, assetStreams, fileAsset } from "./assetStream.js";
import { ATTACHMENT_BODY_MAX_BYTES, ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";
import { fileBodyReading } from "./fileViewer.js";
import { canStreamMedia, streamedMediaBody } from "./mediaStream.js";

const isLargeVideo = ({ mime, size }) => mime.startsWith("video/") && size > ATTACHMENT_BODY_MAX_BYTES;

/**
 * `{ mime, size, etag, bytes }`, or `{ mime, size, etag, body, partial }` for a
 * video played from the bridge. Null where the caller should read pages: this
 * device's session has no streams, or `wants` turned the file down before its
 * bytes were read. A refusal is thrown, never retried another way. `signal`
 * ends the read, from its wait for a turn to its last byte. A caller supplying
 * `assertCurrent` also owns the subsequent video ranges through that signal.
 */
export async function readPreviewAsset(deviceId, locator, { wants = () => true, signal, assertCurrent } = {}) {
  const assets = assetStreams(deviceId, locator);
  if (!assets) return null;
  const asset = await assets.open(locator, { signal });
  const { mime, size, etag, stream } = asset;
  if (isLargeVideo(asset) && await canStreamMedia()) {
    await stream.cancel();
    const body = streamedMediaBody({
      deviceId, locator, size, etag, mime, assertCurrent, ownerSignal: assertCurrent && signal,
    });
    return { mime, size, etag, partial: true, body };
  }
  if (!wants(asset)) {
    await stream.cancel();
    return null;
  }
  if (size > ATTACHMENT_PAGED_MAX_BYTES) {
    await stream.cancel();
    throw new Error("This attachment is too large to preview.");
  }
  return { mime, size, etag, bytes: await assetBytes(asset) };
}

const shownWhole = ({ mime, size }) => fileBodyReading(mime) === "media" && size <= ATTACHMENT_PAGED_MAX_BYTES;

/**
 * A picture, sound or video in Files as `cacheFileBody` keeps it: `bytes`, or
 * `streamed` with none for a video played from the bridge, and the version
 * they are `of`. `held`, the record kept before, comes back `unchanged` with
 * its pages left as they are where it is still this version. Null where the
 * caller should ask `fs.read`.
 */
export async function readFileAsset(deviceId, scope, path, { held = null, signal } = {}) {
  let unchanged = false;
  const asset = await readPreviewAsset(deviceId, fileAsset(scope, path), { signal, wants: (opened) => {
    unchanged = Boolean(held?.paged) && held.of === opened.etag;
    return !unchanged && shownWhole(opened);
  } });
  if (unchanged) return { ...held, unchanged };
  if (!asset) return null;
  const { mime, size, etag, bytes } = asset;
  return { path, mime, size, of: etag, truncated: false, editable: false, ...(bytes ? { bytes } : { streamed: true }) };
}

/** The body of a video Files keeps as `streamed`, from its record alone. */
export const streamedFileBody = (deviceId, scope, { path, size, mime, of }) =>
  streamedMediaBody({ deviceId, locator: fileAsset(scope, path), size, etag: of, mime });
