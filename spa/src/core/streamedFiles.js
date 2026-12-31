// A video in Files that plays from its bridge is kept as what it is, with no
// bytes. An app from before streaming would take that for an empty body, so it
// is kept under a key of its own, and the file's record only marks it streamed.

import { readCached, recordWriteOf, subscribeCache } from "./localCache.js";

export const STREAMED_FILE_KIND = "file-stream";

export const streamedFileAddress = (address) => ({ ...address, kind: STREAMED_FILE_KIND });

/** What is held for the file at `address`: `value`, and `written`, the write
 *  its own record is at. A streamed video stands while that record marks it: a
 *  body written there since is newer, and a push marks it stale. */
export async function readHeldFile(address) {
  const [record, streamed] = address ? await Promise.all([readCached(address), readCached(streamedFileAddress(address))]) : [];
  const stands = streamed && record?.value?.streamed && !record.value.stale;
  return { value: (stands ? streamed : record)?.value, written: recordWriteOf(record) };
}

/** Hear of either record. Answers how to stop. */
export function watchHeldFile(address, changed) {
  const stops = [address, streamedFileAddress(address)].map((watched) => subscribeCache(watched, changed));
  return () => stops.forEach((stop) => stop());
}
