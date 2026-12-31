// Media is decoded one cached byte page at a time. The browser owns the Blob's
// byte storage; no whole-file base64 string or data URL is made on the way.
import { base64ByteLength, bytesOfBase64 } from "./base64.js";

const attached = new Map();
const observers = new WeakMap();
const pendingBuilds = new WeakMap();

// Up to about 6 MiB of decoded bytes stays on the synchronous preview path.
const LARGE_BODY_CHARS = 8 * 1024 * 1024;
const CHARS_PER_TURN = 4 * 1024 * 1024;

const pageBody = (page) => typeof page === "string" ? page : page?.body || "";

/** One body owns one Blob, even when several tiles or previews need URLs. */
export function createMediaBody(pages, mime, onBuilt = () => {}) {
  return { pages, mime: mime || "application/octet-stream", blob: null, onBuilt };
}

/** The body of a file the page already holds whole, such as a staged upload. */
export const mediaBodyOfBlob = (blob) => ({ ...createMediaBody(null, blob.type), blob });

function finishBlob(body, parts) {
  if (body.blob) return body.blob;
  body.blob = new Blob(parts, { type: body.mime });
  body.pages.length = 0;
  body.pages = null;
  body.onBuilt();
  return body.blob;
}

function blobOf(body) {
  return body.blob || finishBlob(body, Array.from(body.pages, (page) => bytesOfBase64(pageBody(page))));
}

function browserTurn() {
  return globalThis.scheduler?.yield
    ? globalThis.scheduler.yield()
    : new Promise((resolve) => setTimeout(resolve, 0));
}

async function buildInBatches(body) {
  const parts = [];
  let chars = 0;
  for (const page of body.pages) {
    if (chars >= CHARS_PER_TURN) {
      await browserTurn();
      if (body.blob) return body.blob;
      chars = 0;
    }
    const text = pageBody(page);
    parts.push(bytesOfBase64(text));
    chars += text.length;
  }
  // Let the browser handle input before copying the decoded parts into the Blob.
  await browserTurn();
  return finishBlob(body, parts);
}

/** Start or join the preparation of a large body. Small bodies stay lazy. */
export function prepareLargeMediaBody(body) {
  if (body.blob || !body.pages) return;
  if (pendingBuilds.has(body)) return pendingBuilds.get(body);
  const chars = body.pages.reduce((size, page) => size + pageBody(page).length, 0);
  if (chars <= LARGE_BODY_CHARS) return;
  const pending = buildInBatches(body).finally(() => pendingBuilds.delete(body));
  pendingBuilds.set(body, pending);
  return pending;
}

/** How many bytes a body holds, counted without decoding them. */
export const mediaBodySize = ({ blob, pages }) => blob
  ? blob.size
  : pages.reduce((size, page) => size + base64ByteLength(pageBody(page)), 0);

/** Everything a body holds, as bytes. */
export async function mediaBodyBytes(body) {
  const pending = prepareLargeMediaBody(body);
  if (pending) await pending;
  return new Uint8Array(await blobOf(body).arrayBuffer());
}

/** A streamed body (core/mediaStream.js) names its own URL and holds no bytes. */
export function createMediaUrl(pagesOrBody, mime) {
  const body = Array.isArray(pagesOrBody) ? createMediaBody(pagesOrBody, mime) : pagesOrBody;
  if (body.createUrl) return body.createUrl();
  const url = URL.createObjectURL(blobOf(body));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

export function releaseMediaSource(element) {
  const release = attached.get(element);
  if (release) {
    attached.delete(element);
    release();
  }
}

function watchRemoved(doc) {
  if (observers.has(doc)) return;
  const observer = new MutationObserver(() => {
    for (const element of attached.keys()) {
      if (element.ownerDocument === doc && !element.isConnected) releaseMediaSource(element);
    }
  });
  observer.observe(doc, { childList: true, subtree: true });
  observers.set(doc, observer);
}

/** A preview can bind controls to the source for exactly the URL's lifetime,
 *  including replacement and removal outside the preview's own disposer. */
export function attachMediaSource(element, pagesOrBody, mime, bind) {
  releaseMediaSource(element);
  const held = createMediaUrl(pagesOrBody, mime);
  let dispose;
  attached.set(element, () => {
    try { dispose?.(); }
    finally { held.revoke(); }
  });
  try {
    element.setAttribute("src", held.url);
    watchRemoved(element.ownerDocument);
    dispose = bind?.(element);
  } catch (error) {
    releaseMediaSource(element);
    throw error;
  }
  return held.url;
}

/** Reserve the source while a large body builds so release cancels binding it. */
export async function attachMediaSourceWhenReady(element, body, pending, bind) {
  releaseMediaSource(element);
  const reservation = () => {};
  attached.set(element, reservation);
  watchRemoved(element.ownerDocument);
  try {
    await pending;
  } catch (error) {
    if (attached.get(element) !== reservation) return;
    releaseMediaSource(element);
    throw error;
  }
  if (attached.get(element) !== reservation) return;
  releaseMediaSource(element);
  if (element.isConnected) attachMediaSource(element, body, body.mime, bind);
}
