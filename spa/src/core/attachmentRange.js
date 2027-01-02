import { assetBytes, assetOpener } from "./assetStream.js";
import { base64OfBytes } from "./base64.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";

export const ATTACHMENT_RANGE_BYTES = 1_048_576;

/** The first part of a document preview, with no body kept after it closes. */
export async function readAttachmentAssetPart(deviceId, locator, signal) {
  const open = assetOpener(deviceId, locator);
  if (!open) return null;
  const asset = await open({ range: { start: 0, end: ATTACHMENT_RANGE_BYTES }, signal });
  const bytes = await assetBytes(asset);
  signal?.throwIfAborted();
  return { mime: asset.mime, size: asset.size, pages: [base64OfBytes(bytes)], partial: bytes.length < asset.size };
}

// Only the live greeting can select legacy reads. A missing version in a
// streaming reply must never silently downgrade the rest of a download.
export async function attachmentRange(deviceId, read) {
  const streaming = bridgeCapabilities(deviceId)?.fs?.largeUploads === true;
  const page = await read(streaming ? { streaming: true } : {});
  if (!streaming && page.size > ATTACHMENT_PAGED_MAX_BYTES) {
    throw new Error("Update the bridge to download attachments larger than 50 MB.");
  }
  return { ...page, legacyRange: !streaming };
}
