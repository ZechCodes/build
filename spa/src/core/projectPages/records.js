// What this browser holds of a project's library (#410): the list of its pages
// and assets, the document of each page opened, and the previews drawn from
// asset versions. An asset's own bytes are read when wanted and never kept.

import { bytesOfBase64 } from "../bodyPages.js";
import { keepFresh } from "../projectDetails/keepFresh.js";
import { mergeCachedAtomically, readCached, subscribeCache, writeCached } from "../localCache.js";
import { ANSWERED, addressIn, ask, keepNewest } from "../projectRecords.js";
import { onProjectLibraryChanged, touchesProject } from "./events.js";

const PREVIEWS_KEPT = 60;
/** The most bytes the bridge puts in one answer. */
const PIECE_BYTES = 1024 * 1024;

export const libraryAddress = addressIn("project-library");
export const pageAddress = addressIn("project-page");
export const previewAddress = addressIn("project-asset-preview");
const previewSub = (assetId, version) => `${assetId}:${version}`;

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);

export const refreshLibrary = (place) => ask(place, "project.library", {}, (answer) =>
  mergeCachedAtomically(libraryAddress(place), (held) => (same(held, answer) ? null : answer)));

const heldPage = async (place, pageId) => (await readCached(pageAddress(place, pageId)))?.value;

/** Read a page's document, unless the one held is the one the library lists. */
export async function refreshPage(place, pageId) {
  const listed = (await readCached(libraryAddress(place)))?.value?.pages.find(({ id }) => id === pageId);
  if (!listed || (await heldPage(place, pageId))?.version === listed.version) return ANSWERED;
  return ask(place, "project.page", { page_id: pageId }, (answer) => writeCached(pageAddress(place, pageId), answer));
}

/** Hand `paint` one cached record: now, and whenever it is written. */
function watchRecord(address, paint) {
  let disposed = false;
  const show = async () => {
    const record = await readCached(address);
    if (!disposed) paint(record?.value ?? null);
  };
  const stop = subscribeCache(address, () => void show());
  void show();
  return () => { disposed = true; stop(); };
}

/** Paint a project's library from the cache, without asking for it. */
export const watchLibrary = (place, paint) => watchRecord(libraryAddress(place), paint);

/** Keep a project's library read while a surface showing it is open. */
export function followLibrary(place) {
  const reading = keepFresh(() => refreshLibrary(place));
  const stopEvents = onProjectLibraryChanged(place.deviceId, (event) => {
    if (touchesProject(event, place.projectId)) reading.now();
  });
  return () => { stopEvents(); reading.dispose(); };
}

/** Paint one page's document from the cache, and read it again whenever the
 *  library lists another version of it. */
export function followPage(place, pageId, paint) {
  const stopPainting = watchRecord(pageAddress(place, pageId), paint);
  const reading = keepFresh(() => refreshPage(place, pageId));
  const stopLibrary = subscribeCache(libraryAddress(place), () => reading.now());
  return () => { stopPainting(); stopLibrary(); reading.dispose(); };
}

/** Read `length` bytes of an asset version, or all of it, as a Blob. */
export async function readAsset(place, assetId, version, length = Infinity, options) {
  const pieces = [];
  let offset = 0;
  let mime = "";
  let size;
  let end = length;
  while (offset < end) {
    const params = { asset_id: assetId, version, offset, length: Math.min(PIECE_BYTES, end - offset) };
    const { answered, error } = await ask(place, "project.asset_read", params, (answer) => {
      const bytes = bytesOfBase64(answer.content_b64);
      size ??= answer.size;
      end = Math.min(length, size);
      if (answer.asset_id !== assetId || answer.version !== version || answer.offset !== offset
        || answer.size !== size || bytes.length !== Math.min(params.length, end - offset)) {
        throw new Error("The asset changed or could not be read completely.");
      }
      pieces.push(bytes);
      mime = answer.mime;
      offset += bytes.length;
    }, undefined, options);
    if (error) throw error;
    if (!answered) throw new Error("The project's device isn't connected. Try again once it is.");
  }
  return new Blob(pieces, { type: mime });
}

export const heldPreview = async (place, assetId, version) =>
  (await readCached(previewAddress(place, previewSub(assetId, version))))?.value;

export async function keepPreview(place, assetId, version, preview, assertCurrent) {
  const address = previewAddress(place, previewSub(assetId, version));
  await mergeCachedAtomically(address, () => {
    assertCurrent?.();
    return preview;
  });
  await keepNewest(address, PREVIEWS_KEPT);
}
