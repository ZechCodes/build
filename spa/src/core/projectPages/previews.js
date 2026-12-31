// The small picture or opening words a page shows of an asset version. A
// picture is redrawn here at a bounded size, so a page is handed a plain bitmap
// and never the file or a photograph's metadata.

import { libraryImage, readLibraryPreview } from "./libraryAssets.js";
import { heldPreview, keepPreview } from "./records.js";

const SIDE_MAX_PX = 1024;
const PICTURE_MAX_BYTES = 20 * 1024 * 1024;
const TEXT_READ_BYTES = 8 * 1024;
const TEXT_MAX_CHARS = 4_000;
const AT_ONCE = 3;

const NONE = Object.freeze({ kind: "none" });
const TEXT_MIMES = /^(text\/(?!html)|application\/(json|xml|yaml|toml|javascript))/;

function scaled(image) {
  const width = image.naturalWidth || SIDE_MAX_PX;
  const height = image.naturalHeight || SIDE_MAX_PX;
  const scale = Math.min(1, SIDE_MAX_PX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function pictureOf(blob) {
  const source = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), scaled(image));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return { kind: "image", url: canvas.toDataURL("image/webp", 0.85) };
  } catch {
    return NONE; // A file that does not decode has no picture to show.
  } finally {
    URL.revokeObjectURL(source);
  }
}

async function wordsOf(blob, size) {
  // A cut may fall inside a character; `stream` leaves that one off.
  const words = new TextDecoder().decode(await blob.arrayBuffer(), { stream: true });
  const text = words.slice(0, TEXT_MAX_CHARS);
  return { kind: "text", text, truncated: blob.size < size || text.length < words.length };
}

async function draw(place, assetId, version, scope) {
  scope?.assertCurrent();
  const { mime, size } = version;
  if (libraryImage(mime) && size <= PICTURE_MAX_BYTES) {
    const blob = await readLibraryPreview(place, assetId, version, Infinity, scope);
    return libraryImage(blob.type) ? pictureOf(blob) : NONE;
  }
  if (TEXT_MIMES.test(mime)) {
    const blob = await readLibraryPreview(place, assetId, version, TEXT_READ_BYTES, scope);
    return wordsOf(blob, size);
  }
  return NONE;
}

const waiting = [];
let running = 0;

/** Run `work` once fewer than a handful are out: a page asks for every card it
 *  shows at once, and the device answers other things meanwhile. */
async function inTurn(work) {
  if (running >= AT_ONCE) await new Promise((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** The preview of one listed version, from the cache once it has been drawn. */
export async function previewOf(place, assetId, listed, scope) {
  if (/^(image\/svg\+xml|text\/html)\b/i.test(listed.mime)) return NONE;
  const held = await heldPreview(place, assetId, listed.version);
  scope?.assertCurrent();
  if (held) return held;
  const preview = await inTurn(() => draw(place, assetId, listed, scope));
  scope?.assertCurrent();
  if (preview !== NONE) await keepPreview(place, assetId, listed.version, preview, scope?.assertCurrent);
  return preview;
}
