// Media is decoded one cached byte page at a time. The browser owns the Blob's
// byte storage; no whole-file base64 string or data URL is made on the way.
import { bytesOfBase64 } from "./bodyPages.js";

const attached = new Map();
const observers = new WeakMap();

const pageBody = (page) => typeof page === "string" ? page : page?.body || "";

/** One body owns one Blob, even when several tiles or previews need URLs. */
export function createMediaBody(pages, mime, onBuilt = () => {}) {
  return { pages, mime: mime || "application/octet-stream", blob: null, onBuilt };
}

/** The body of a file the page already holds whole, such as a staged upload. */
export const mediaBodyOfBlob = (blob) => ({ ...createMediaBody(null, blob.type), blob });

function blobOf(body) {
  if (body.blob) return body.blob;
  let blob = null;
  for (const page of body.pages) {
    const bytes = bytesOfBase64(pageBody(page));
    blob = new Blob(blob ? [blob, bytes] : [bytes], { type: body.mime });
  }
  body.blob = blob || new Blob([], { type: body.mime });
  body.pages.length = 0;
  body.pages = null;
  body.onBuilt();
  return body.blob;
}

/** Everything a body holds, as bytes. */
export const mediaBodyBytes = async (body) => new Uint8Array(await blobOf(body).arrayBuffer());

export function createMediaUrl(pagesOrBody, mime) {
  const body = Array.isArray(pagesOrBody) ? createMediaBody(pagesOrBody, mime) : pagesOrBody;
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
