// The one lightbox: every attachment that opens, in a conversation and on a
// task alike (#116). What each kind looks like in it is a view of its own
// (core/attachmentViews.js); this is the dialog round them.
//
// It is handed the files of ONE list — a message's files, a task body's, one
// comment's — and the index that was pressed, so the arrows and a swipe move
// through what was said together and nothing else. Each item brings its own
// `source()`, a promise of cached byte pages: a picture already on
// the page answers at once, and a recording that was never fetched is fetched
// when it is shown, with the stage saying so meanwhile.
//
// Esc and a press on the backdrop close it (core/modal.js), as does Back
// (core/overlayHistory.js), and focus goes
// back to the thumbnail of what was showing when it closed — found again by
// path when a repaint replaced the one that was pressed.

import { modalDialogHtml, openModal } from "./modal.js";
import { ICON_CHEVRON_LEFT, ICON_CHEVRON_RIGHT, ICON_DOWNLOAD, ICON_TRASH_2, ICON_X } from "./icons.js";
import { wirePreviewDownload } from "./attachmentDownload.js";
import { wirePreviewFilename } from "./previewFilename.js";
import { createMediaBody, prepareLargeMediaBody } from "./mediaBlob.js";
import { formatAttachmentSize } from "./composer.js";
import { focusMediaCard, mediaCardElement } from "./mediaCover.js";
import { LOADING, mediaFailure, NOT_LOADED, WAITING } from "./mediaPlaceholder.js";
import { matchesConversationContent } from "./conversationContentScope.js";
import { attachmentView } from "./attachmentViews.js";
import { OPENS_PREVIEW } from "./attachmentTiles.js";
import { LIGHTBOX_END_HTML, wireLightboxKeys, wireSwipe } from "./lightboxInput.js";
import { closeOnBack } from "./overlayHistory.js";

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

/** Another chat is being shown: a preview would stay on top of it. */
export function closeAttachmentLightboxes() {
  for (const modal of conversationLightboxes.keys()) void modal.close();
}

const stepsHtml = (count) => (count > 1
  ? `<button type="button" class="thread-lightbox-step thread-lightbox-prev" aria-label="Previous attachment">${ICON_CHEVRON_LEFT}</button>
    <button type="button" class="thread-lightbox-step thread-lightbox-next" aria-label="Next attachment">${ICON_CHEVRON_RIGHT}</button>`
  : "");

const COUNT_HTML = '<p class="thread-lightbox-count" aria-live="polite"></p>';
const DOWNLOAD_HTML = `<button type="button" class="thread-lightbox-action thread-lightbox-download">${ICON_DOWNLOAD}<span>Download</span></button>`;
const REMOVE_HTML = `<button type="button" class="thread-lightbox-action thread-lightbox-remove">${ICON_TRASH_2}<span>Remove</span></button>`;

// Close comes first: the dialog opens with the focus on its first button.
const lightboxHtml = (count, { downloadable, removable }) => modalDialogHtml(`
  <button type="button" class="thread-lightbox-close" aria-label="Close preview">${ICON_X}</button>
  <div class="thread-lightbox-toolbar">
    ${count > 1 ? COUNT_HTML : ""}
    ${downloadable ? DOWNLOAD_HTML : ""}
    ${removable ? REMOVE_HTML : ""}
    <span class="thread-lightbox-filename" dir="auto" aria-hidden="true" hidden></span>
  </div>
  <div class="thread-lightbox-stage"></div>
  ${stepsHtml(count)}
  ${LIGHTBOX_END_HTML}
`, { className: "thread-lightbox" });

/** What stands on the stage instead of the file. A failure is announced. */
function stageCard(doc, item, state, onRetry) {
  const card = mediaCardElement(doc, state, {
    name: item.name || "attachment", size: item.size ? formatAttachmentSize(item.size) : "",
    icon: attachmentView(item.kind).icon, onRetry,
  });
  card.setAttribute("role", state.phase === "failed" ? "alert" : "status");
  return card;
}

const dialogLabel = (item) => `${attachmentView(item.kind).label}: ${item.name || "attachment"}`;

/** The thumbnail to hand focus back to: the one pressed if it is still on the
 *  page, and otherwise the tile a repaint drew for the same path. */
function thumbnailOf(item) {
  if (item.trigger?.isConnected) return item.trigger;
  const doc = item.trigger?.ownerDocument || document;
  return [...doc.querySelectorAll(OPENS_PREVIEW)]
    .find((tile) => tile.dataset.attachmentPath === item.path) || null;
}

/**
 * Open `items[index]`. Each item is `{ trigger, path, kind, name, source }`:
 * `kind` names its view, and `source()` answers `{body, mime}` or
 * `{pages, mime}`. A shared body lets the tile and lightbox use one Blob.
 * `source({ firstPart: true })`, asked of a file over its view's limit, may
 * answer with its start and `partial: true`.
 * A posted file also brings its `size`, reads again past what is kept with
 * `source({ fresh: true })`, and `released()` resolves when a file that was
 * waiting for the computer is worth asking for again.
 * `lost(error)` says a video played from the bridge stopped, and why.
 * `onClose` runs once the focus is back on the thumbnail. `onRemove` puts a
 * Remove across from Close, which calls it and closes. Only a composer passes
 * it, for a file still in its draft: what was posted is never removed here.
 * `downloadable` puts Download there instead, for a file that was posted.
 */
export function openAttachmentLightbox(items, index = 0, { onClose, onRemove, downloadable, ...ownership } = {}) {
  let current = Math.max(0, Math.min(index, items.length - 1));
  let showing = 0; // which show() is the latest, so a slow source cannot land late
  const doc = items[current]?.trigger?.ownerDocument || document;
  let unwireKeys = () => {};
  let onStage; // the view showing, to be let go of when it leaves
  let opening; // tells a view still being opened that nobody waits for it
  let reading; // tells a file still being read the same
  const clearStage = () => {
    opening?.abort();
    onStage?.dispose();
    onStage = null;
  };
  const modal = openModal({
    dialogHtml: lightboxHtml(items.length, { downloadable, removable: Boolean(onRemove) }),
    dialogAxis: "opacity",
    onClosing: () => {
      reading?.abort();
      clearStage();
    },
    onClose: () => {
      conversationLightboxes.delete(modal);
      filename.dispose();
      unwireKeys();
      leaveHistory();
      // A chat opened over the preview may have taken the focus by now.
      if ([null, document.body].includes(document.activeElement)) thumbnailOf(items[current])?.focus();
      onClose?.();
    },
  });
  const leaveHistory = closeOnBack(() => void modal.close());
  const dialog = modal.body;
  const stage = dialog.querySelector(".thread-lightbox-stage");
  const retire = () => {
    reading?.abort();
    clearStage();
    stage.replaceChildren();
    unwireKeys();
    modal.setVisible(false);
    void modal.close();
  };
  conversationLightboxes.set(modal, { scope: ownership, retire });
  const count = dialog.querySelector(".thread-lightbox-count");
  const filename = wirePreviewFilename(dialog.querySelector(".thread-lightbox-filename"));
  const remove = dialog.querySelector(".thread-lightbox-remove");

  const download = wirePreviewDownload(dialog.querySelector(".thread-lightbox-download"), () => show(current));

  // A dismissed preview is still on the page while it animates away, and is
  // already done with: nothing lands in it, and nothing is saved from it.
  const awaited = (turn) => turn === showing && !modal.isClosing();
  const bodyOf = (src) => src.body || createMediaBody(src.pages, src.mime);
  const wholeOf = (item) => async () => bodyOf(await item.source());
  const mount = (view, failed) => {
    clearStage();
    onStage = view;
    stage.replaceChildren(view.element);
    try { view.mounted?.(); }
    catch { failed(); }
  };
  const land = async (item, turn, src) => {
    if (!awaited(turn)) return;
    // One body for the view and its download: reading raw pages empties them.
    const body = bodyOf(src);
    await prepareLargeMediaBody(body);
    if (!awaited(turn)) return;
    if (src.partial) download.landedPart(wholeOf(item));
    else download.landed(body);
    const { open, undecodable, ...wanted } = attachmentView(item.kind);
    const failed = (state = undecodable) => {
      if (!awaited(turn)) return;
      if (!body.failure) return put(item, state);
      // Reconnected without streams: the file is read by pages instead.
      if (!body.playable()) return show(current);
      item.lost?.(body.failure);
      refuse(item, turn, mediaFailure(body.failure));
    };
    opening = new AbortController();
    const { signal } = opening;
    // A view that breaks on a file has nothing to show of it either.
    const view = await Promise.resolve()
      .then(() => open({ ...wanted, doc, item, kind: item.kind, body, partial: src.partial, signal, failed }))
      .catch(() => null);
    if (!view?.element) return failed(view?.refusal);
    if (!awaited(turn)) return view.dispose();
    // Reading views already include the filename in their document header.
    if (wanted.reading) dialog.classList.add("thread-lightbox-reading");
    else filename.show(item.name || "attachment");
    mount(view, failed);
  };
  const put = (item, state) => {
    const carryFocus = stage.contains(doc.activeElement);
    clearStage();
    dialog.classList.remove("thread-lightbox-reading");
    filename.hide(); // The placeholder card carries its own name.
    const card = stageCard(doc, item, state, () => {
      show(current, { fresh: true });
      // The pressed button went with its card.
      dialog.querySelector(".thread-lightbox-close").focus();
    });
    stage.replaceChildren(card);
    if (carryFocus) focusMediaCard(card);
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
    reading?.abort();
    reading = new AbortController();
    const wanted = { ...how, signal: reading.signal };
    const { limit, largest, tooLarge } = attachmentView(item.kind);
    dialog.setAttribute("aria-label", dialogLabel(item));
    download.showing(item);
    remove?.setAttribute("aria-label", `Remove ${item.name || "attachment"}`);
    if (count) count.textContent = `${current + 1} of ${items.length}`;
    if (largest && item.size > largest) {
      put(item, tooLarge);
      return download.landedPart(wholeOf(item));
    }
    put(item, LOADING);
    Promise.resolve()
      .then(() => item.source(limit && item.size > limit ? { ...wanted, firstPart: true } : wanted))
      .then((src) => (src ? land(item, turn, src) : refuse(item, turn, NOT_LOADED)))
      .catch((error) => refuse(item, turn, mediaFailure(error)));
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
  unwireKeys = wireLightboxKeys(dialog, step);
  // Empty space around the media belongs to the scrim, but can still be swiped.
  wireSwipe(dialog.parentElement, step);
  show(current);
  return { ...modal, show, current: () => current };
}
