// A picture or a video shown as a file's preview, in Files and in a review.
// While there is no preview to show, the placeholder card stands in the pane;
// once the bytes are here, it covers only what the browser cannot decode.

import { formatAttachmentSize } from "./composer.js";
import { attachMediaSource, releaseMediaSource } from "./mediaBlob.js";
import { coverMedia, focusMediaCard, mediaCardElement } from "./mediaCover.js";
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

/** Give a preview's `element` its bytes. `onRetry` reads the file again. */
export function attachPreviewMedia(element, body, { path, file, onRetry }) {
  const name = fileName(path);
  const video = element.tagName === "VIDEO";
  const onFailure = (card) => {
    // A failed player must leave Retry in charge of the keyboard.
    if (element.parentElement.contains(element.ownerDocument.activeElement)) focusMediaCard(card);
    releaseMediaSource(element);
  };
  coverMedia(element, { name, size: formatAttachmentSize(file.size), onRetry, onFailure: video ? onFailure : undefined });
  if (video) element.setAttribute("aria-label", name);
  attachMediaSource(element, body, file.mime, video ? bindVideoPlayer : undefined);
}
