// A video in Files that plays from its bridge is kept as what it is, with no
// bytes. An app from before streaming would take that for an empty body, so it
// is kept under a key of its own, beside the file's record and never over it.

import { cannotStream } from "./assetStream.js";
import { readCached, recordWriteOf, subscribeCache } from "./localCache.js";

export const STREAMED_FILE_KIND = "file-stream";

export const streamedFileAddress = (address) => ({ ...address, kind: STREAMED_FILE_KIND });

/** What is held for the file at `address`: `value`, and `written`, the write
 *  its own record is at. A streamed video stands only `beside` the write it was
 *  kept at, so whatever is written there after it is newer, and only while this
 *  device's connection can play it. */
export async function readHeldFile(address) {
  const [record, streamed] = address ? await Promise.all([readCached(address), readCached(streamedFileAddress(address))]) : [];
  const written = recordWriteOf(record);
  const stands = streamed && streamed.value.beside === written && !cannotStream(address.deviceId);
  return { value: (stands ? streamed : record)?.value, written };
}

/** Hear of either record. Answers how to stop. */
export function watchHeldFile(address, changed) {
  const stops = [address, streamedFileAddress(address)].map((watched) => subscribeCache(watched, changed));
  return () => stops.forEach((stop) => stop());
}
