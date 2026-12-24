// The one lightbox: every picture and video an attachment tile opens, in a
// conversation and on a task alike (#116).
//
// It is handed the media of ONE list — a message's files, a task body's, one
// comment's — and the index that was pressed, so the arrows and a swipe move
// through what was said together and nothing else. Each item brings its own
// `source()`, a promise of cached byte pages: a picture already on
// the page answers at once, and a recording that was never fetched is fetched
// when it is shown, with the stage saying so meanwhile.
//
// Esc and a press on the backdrop close it (core/modal.js), and focus goes
// back to the thumbnail of what was showing when it closed — found again by
// path when a repaint replaced the one that was pressed.

import { modalDialogHtml, openModal } from "./modal.js";
import { ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT, ICON_DOWNLOAD, ICON_TRASH_2 } from "./icons.js";
import { wirePreviewDownload } from "./attachmentDownload.js";
import { attachMediaSource, createMediaBody, releaseMediaSource } from "./mediaBlob.js";
import { formatAttachmentSize } from "./composer.js";
import { mediaCardElement } from "./mediaCover.js";
import { LOADING, mediaFailure, NOT_LOADED, undecodableMedia, WAITING } from "./mediaPlaceholder.js";
import { matchesConversationContent } from "./conversationContentScope.js";

const conversationLightboxes = new Map();

/** A reset immediately removes previews, including pending media reads. */
export function closeConversationAttachmentLightboxes(ownership) {
  for (const [modal, held] of conversationLightboxes) {
    if (matchesConversationContent(held.scope, ownership)) {
      held.retire();
      conversationLightboxes.delete(modal);
    }
  }
}

/** How far a finger has to travel sideways, in px, for a swipe to count. */
const SWIPE_MIN_PX = 48;

const stepsHtml = (count) => (count > 1
  ? `<button type="button" class="thread-lightbox-step thread-lightbox-prev" aria-label="Previous attachment">${ICON_CHEVRON_LEFT}</button>
    <button type="button" class="thread-lightbox-step thread-lightbox-next" aria-label="Next attachment">${ICON_CHEVRON_RIGHT}</button>`
  : "");

const COUNT_HTML = '<p class="thread-lightbox-count" aria-live="polite"></p>';
const DOWNLOAD_HTML = `<button type="button" class="thread-lightbox-action thread-lightbox-download">${ICON_DOWNLOAD}<span>Download</span></button>`;
const REMOVE_HTML = `<button type="button" class="thread-lightbox-action thread-lightbox-remove">${ICON_TRASH_2}<span>Remove</span></button>`;

// Close comes first: the dialog opens with the focus on its first button.
const lightboxHtml = (count, { downloadable, removable }) => modalDialogHtml(`
  <button type="button" class="thread-lightbox-close" aria-label="Close preview">×</button>
  <div class="thread-lightbox-toolbar">
    ${count > 1 ? COUNT_HTML : ""}
    ${downloadable ? DOWNLOAD_HTML : ""}
    ${removable ? REMOVE_HTML : ""}
  </div>
  <div class="thread-lightbox-stage"></div>
  ${stepsHtml(count)}
`, { className: "thread-lightbox" });

/** Attach cached bytes only after the complete body has arrived. */
function mediaElement(doc, item, body, onError) {
  const video = item.kind === "video";
  const element = doc.createElement(video ? "video" : "img");
  element.className = video ? "thread-lightbox-video" : "thread-lightbox-image";
  if (video) {
    element.setAttribute("controls", "");
    element.setAttribute("playsinline", "");
    element.setAttribute("preload", "metadata");
    element.setAttribute("aria-label", item.name || "video");
  } else {
    element.setAttribute("alt", item.name || "");
  }
  element.onerror = onError;
  attachMediaSource(element, body);
  return element;
}

/** What stands on the stage instead of the picture. A failure is announced. */
function stageCard(doc, item, state, onRetry) {
  const card = mediaCardElement(doc, state, {
    name: item.name || "attachment", size: item.size ? formatAttachmentSize(item.size) : "", onRetry,
  });
  card.setAttribute("role", state.phase === "failed" ? "alert" : "status");
  return card;
}

const dialogLabel = (item) => `${item.kind === "video" ? "Video" : "Image preview"}: ${item.name || "attachment"}`;

/** The thumbnail to hand focus back to: the one pressed if it is still on the
 *  page, and otherwise the tile a repaint drew for the same path. */
function thumbnailOf(item) {
  if (item.trigger?.isConnected) return item.trigger;
  const doc = item.trigger?.ownerDocument || document;
  return [...doc.querySelectorAll("button.thread-attachment-preview[data-attachment-path]")]
    .find((tile) => tile.dataset.attachmentPath === item.path) || null;
}

const FOCUSABLE = "button, video[controls]";

/** Tab and Shift+Tab go round the lightbox's own controls and never leave it. */
function trapFocus(dialog, event) {
  if (event.key !== "Tab") return;
  const stops = [...dialog.querySelectorAll(FOCUSABLE)];
  if (!stops.length) return;
  const at = stops.indexOf(dialog.ownerDocument.activeElement);
  const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length;
  event.preventDefault();
  stops[next].focus();
}

/** Left and right step, except inside a playing video, whose own controls
 *  take the arrows to seek. */
const stepOfKey = (event) => {
  if (event.target?.tagName === "VIDEO") return 0;
  if (event.key === "ArrowLeft") return -1;
  if (event.key === "ArrowRight") return 1;
  return 0;
};

/** A sideways swipe on the stage steps; a mostly-vertical one is a scroll. */
function wireSwipe(stage, step) {
  let start = null;
  stage.addEventListener("touchstart", (event) => {
    const touch = event.changedTouches?.[0];
    start = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }, { passive: true });
  stage.addEventListener("touchend", (event) => {
    const touch = event.changedTouches?.[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    start = null;
    if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  });
}

/**
 * Open `items[index]`. Each item is `{ trigger, path, kind, name, source }`:
 * `kind` is "image" or "video", and `source()` answers `{body, mime}` or
 * `{pages, mime}`. A shared body lets the tile and lightbox use one Blob.
 * A posted file also brings its `size`, reads again past what is kept with
 * `source({ fresh: true })`, and `released()` resolves when a file that was
 * waiting for the computer is worth asking for again.
 * `onClose` runs once the focus is back on the thumbnail. `onRemove` puts a
 * Remove across from Close, which calls it and closes. Only a composer passes
 * it, for a file still in its draft: what was posted is never removed here.
 * `downloadable` puts Download there instead, for a file that was posted.
 */
export function openAttachmentLightbox(items, index = 0, { onClose, onRemove, downloadable, ...ownership } = {}) {
  let current = Math.max(0, Math.min(index, items.length - 1));
  let showing = 0; // which show() is the latest, so a slow source cannot land late
  const doc = items[current]?.trigger?.ownerDocument || document;
  let onKeydown = () => {};
  let stage;
  const clearStage = () => {
    stage?.querySelectorAll("img,video,audio").forEach(releaseMediaSource);
  };
  const modal = openModal({
    dialogHtml: lightboxHtml(items.length, { downloadable, removable: Boolean(onRemove) }),
    onClose: () => {
      conversationLightboxes.delete(modal);
      clearStage();
      doc.removeEventListener("keydown", onKeydown);
      thumbnailOf(items[current])?.focus();
      onClose?.();
    },
  });
  const dialog = modal.body;
  stage = dialog.querySelector(".thread-lightbox-stage");
  const retire = () => {
    clearStage();
    stage.replaceChildren();
    doc.removeEventListener("keydown", onKeydown);
    modal.setVisible(false);
    void modal.close();
  };
  conversationLightboxes.set(modal, { scope: ownership, retire });
  const count = dialog.querySelector(".thread-lightbox-count");
  const remove = dialog.querySelector(".thread-lightbox-remove");

  const download = wirePreviewDownload(dialog.querySelector(".thread-lightbox-download"), () => show(current));

  // A dismissed preview is still on the page while it animates away, and is
  // already done with: nothing lands in it, and nothing is saved from it.
  const awaited = (turn) => turn === showing && !modal.isClosing();
  const land = (item, turn, src) => {
    if (!awaited(turn)) return;
    // One body for the picture and its download: reading raw pages empties them.
    const body = src.body || createMediaBody(src.pages, src.mime);
    const undecodable = () => {
      if (awaited(turn)) put(item, undecodableMedia(item.kind));
    };
    clearStage();
    stage.replaceChildren(mediaElement(doc, item, body, undecodable));
    download.landed(body);
  };
  const put = (item, state) => {
    clearStage();
    stage.replaceChildren(stageCard(doc, item, state, () => {
      show(current, { fresh: true });
      // The pressed button went with its card.
      dialog.querySelector(".thread-lightbox-close").focus();
    }));
  };
  const refuse = (item, turn, state) => {
    if (!awaited(turn)) return;
    put(item, state);
    download.refused();
    if (state !== WAITING) return;
    void item.released?.().then(() => {
      if (awaited(turn)) show(current);
    });
  };

  function show(at, how) {
    if (modal.isClosing()) return;
    current = (at + items.length) % items.length;
    const item = items[current];
    const turn = ++showing;
    dialog.setAttribute("aria-label", dialogLabel(item));
    download.showing(item);
    remove?.setAttribute("aria-label", `Remove ${item.name || "attachment"}`);
    if (count) count.textContent = `${current + 1} of ${items.length}`;
    put(item, LOADING);
    Promise.resolve()
      .then(() => item.source(how))
      .then(
        (src) => (src ? land(item, turn, src) : refuse(item, turn, NOT_LOADED)),
        (error) => refuse(item, turn, mediaFailure(error)),
      );
  }
  const step = (by) => {
    if (by && items.length > 1) show(current + by);
  };

  dialog.querySelector(".thread-lightbox-close").onclick = modal.close;
  if (remove) {
    remove.onclick = () => {
      onRemove();
      void modal.close();
    };
  }
  const previous = dialog.querySelector(".thread-lightbox-prev");
  const next = dialog.querySelector(".thread-lightbox-next");
  if (previous) previous.onclick = () => step(-1);
  if (next) next.onclick = () => step(1);
  // On the document rather than the dialog: a press on a thumbnail leaves
  // focus where it was until the dialog has finished opening, and the arrows
  // should work from the first frame.
  onKeydown = (event) => {
    trapFocus(dialog, event);
    const by = stepOfKey(event);
    if (!by) return;
    event.preventDefault();
    step(by);
  };
  doc.addEventListener("keydown", onKeydown);
  wireSwipe(stage, step);
  show(current);
  return { ...modal, show, current: () => current };
}
