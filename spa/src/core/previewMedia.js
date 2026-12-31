// A picture or a video shown as a file's preview, in Files and in a review.
// While there is no preview to show, the placeholder card stands in the pane;
// once the bytes are here, it covers only what the browser cannot decode.

import { formatAttachmentSize } from "./composer.js";
import { attachMediaSource, attachMediaSourceWhenReady, createMediaBody, prepareLargeMediaBody, releaseMediaSource } from "./mediaBlob.js";
import { coverMedia, focusMediaCard, mediaCardElement } from "./mediaCover.js";
import { notifyError } from "./notify.js";
import { bindVideoPlayer } from "./videoPlayer.js";

const PICTURE_PATH = /\.(?:png|jpe?g|gif|webp|ico|bmp|svg|mp4|m4v|webm|mov)$/i;

/** Whether the file at `path` is shown as a picture or a video, judged by its
 *  name: nothing else is known of it before it is read. */
export const isPicturePath = (path) => PICTURE_PATH.test(path || "");

const fileName = (path) => path.split("/").at(-1);

/** The whole preview pane as one card, before there is a file to show. */
export function showMediaCard(pane, path, state, onRetry) {
  const card = mediaCardElement(pane.ownerDocument, state, { name: fileName(path), onRetry });
  card.setAttribute("role", "status");
  pane.replaceChildren(card);
}

/** Give a preview's `element` its bytes. `onRetry` reads the file again, and
 *  `onLost(error)` hears why a video played from the bridge stopped. */
export function attachPreviewMedia(element, pagesOrBody, { path, file, onRetry, onLost }) {
  const body = Array.isArray(pagesOrBody) ? createMediaBody(pagesOrBody, file.mime) : pagesOrBody;
  const name = fileName(path);
  const video = element.tagName === "VIDEO";
  const onFailure = (card) => {
    // A failed player must leave Retry in charge of the keyboard.
    if (element.parentElement.contains(element.ownerDocument.activeElement)) focusMediaCard(card);
    releaseMediaSource(element);
    if (body.failure) onLost?.(body.failure);
  };
  const pending = prepareLargeMediaBody(body);
  const cover = coverMedia(element, {
    loading: Boolean(pending), name, size: formatAttachmentSize(file.size), onRetry, onFailure: video ? onFailure : undefined,
  });
  if (video) element.setAttribute("aria-label", name);
  const bind = video ? (node) => {
    const dispose = bindVideoPlayer(node);
    // Some browsers wait for a play gesture before reading video metadata.
    cover.reveal();
    return dispose;
  } : undefined;
  if (!pending) attachMediaSource(element, body, file.mime, bind);
  else void attachMediaSourceWhenReady(element, body, pending, bind).catch((error) => {
    if (cover) cover.fail();
    else if (element.isConnected) notifyError(`Could not preview ${name}`, error?.message || String(error));
  });
}
