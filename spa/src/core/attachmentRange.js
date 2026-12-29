import { bridgeCapabilities } from "./changeEvents.js";
import { ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";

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
