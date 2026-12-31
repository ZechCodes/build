// A preview's file over one authorized GET. A large video stays on the bridge
// and is played from there; anything else arrives whole.

import { assetBytes, assetStreams } from "./assetStream.js";
import { ATTACHMENT_BODY_MAX_BYTES, ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";
import { canStreamMedia, streamedMediaBody } from "./mediaStream.js";

const isLargeVideo = ({ mime, size }) => mime.startsWith("video/") && size > ATTACHMENT_BODY_MAX_BYTES;

/**
 * `{ mime, size, bytes }`, or `{ mime, size, body, partial }` for a video
 * played from the bridge. Null where this device's session has no streams, and
 * the caller reads pages. A refusal is thrown, never retried another way.
 */
export async function readPreviewAsset(deviceId, locator) {
  const assets = assetStreams(deviceId);
  if (!assets) return null;
  const asset = await assets.open(locator);
  const { mime, size, etag, stream } = asset;
  if (isLargeVideo(asset) && await canStreamMedia()) {
    await stream.cancel();
    return { mime, size, partial: true, body: streamedMediaBody({ deviceId, locator, size, etag, mime }) };
  }
  if (size > ATTACHMENT_PAGED_MAX_BYTES) {
    await stream.cancel();
    throw new Error("This attachment is too large to preview.");
  }
  return { mime, size, bytes: await assetBytes(asset) };
}
