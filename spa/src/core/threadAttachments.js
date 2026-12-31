// Filling and opening the attachment tiles core/attachmentTiles.js draws, for a
// conversation and a task alike. The timeline is a string and the bytes are a
// round trip away, so a tile's `src` is set here. What each fetch answered is
// kept in the surface's states (core/attachmentStates.js), and the tile is
// redrawn from there: the same markup the next repaint will ask for.

import { ATTACHMENT_BODY_MAX_BYTES } from "./cacheThresholds.js";
import { downloadAttachment, revealForKeyboard, wireDownloadChip } from "./attachmentDownload.js";
import { attachmentOfChip, attachmentOfTile, attachmentTileHtml, OPENS_PREVIEW } from "./attachmentTiles.js";
import { recordConnectionDiagnostic } from "./connectionDiagnostics.js";
import { patchElement } from "./domPatch.js";
import { attachMediaSource, createMediaBody, prepareLargeMediaBody, releaseMediaSource } from "./mediaBlob.js";
import { mediaFailure, undecodableMedia, WAITING } from "./mediaPlaceholder.js";
import { paintKeepingPlaceAround } from "./paintKeepingPlace.js";
import { openAttachmentLightbox } from "./threadAttachmentLightbox.js";

const FIGURE = ".thread-attachment-figure";
const MEDIA = "img.thread-attachment-image, video.thread-attachment-video";
const mediaIn = (figure) => figure.querySelector(MEDIA);

const elementOf = (doc, html) => {
  const template = doc.createElement("template");
  template.innerHTML = html;
  return template.content.firstElementChild;
};

/** Whether redrawing a tile would change it. Its bytes are not in the markup,
 *  so the media element is compared by the place it takes. */
const drawnAs = (figure, next) => figure.className === next.className
  && figure.querySelector("figcaption").isEqualNode(next.querySelector("figcaption"))
  && mediaIn(figure).getAttribute("style") === mediaIn(next).getAttribute("style");

/** The row of tiles scrolls sideways, so the scroller to hold is above it. */
const keepPlaceAroundRow = (figure, paint) => paintKeepingPlaceAround(figure.closest(".thread-attachments") || figure, paint);

/** Where the start of a large file is kept, apart from the whole of it. */
const firstPartOf = (path) => `${path}\0first`;
const heldAs = (path, how) => (how?.firstPart ? firstPartOf(path) : path);

async function bodyFrom(answer, signal) {
  const onBlob = () => { if (!signal.aborted) answer.onBlob?.(); };
  if (answer.body) {
    onBlob();
    return answer.body;
  }
  const body = createMediaBody(answer.pages || [answer.content_b64 || ""], answer.mime, onBlob);
  await prepareLargeMediaBody(body);
  return body;
}

/** The attachment body for a path: held, on its way already, or asked for. One
 *  every caller has left keeps nothing. */
const reading = (states, load) => (path, how) => states.loadAttachment(heldAs(path, how), async (signal) => {
  const answer = await load(path, { ...how, signal });
  const body = await bodyFrom(answer, signal);
  signal.throwIfAborted();
  body.stored = Boolean(answer.stored);
  const value = { mime: answer.mime, size: answer.size, body, partial: Boolean(answer.partial) };
  states.rememberAttachment(heldAs(path, how), value);
  return value;
}, how?.signal);

/**
 * Fill every tile under `root`, and make each one open. `load(path, how)`
 * answers the bytes; `how.fresh` asks for them past any copy already kept,
 * for a Retry. `keepPlace(figure, paint)` runs a paint that changes a tile's
 * height without moving the reader. `openerFor(path)` answers how to open the
 * whole file for a save, or null where it is saved by pages.
 * `deferredDetails` matches disclosures whose previews load when opened.
 */
export function wireAttachmentTiles(root, load, states, { keepPlace = keepPlaceAroundRow, openerFor = () => null, deferredDetails } = {}) {
  if (!root) return;
  const attachmentFor = reading(states, load);
  const downloads = { read: attachmentFor, load, active: states.active, held: states.attachment, openerFor, signal: states.attachmentSignal };
  const figuresOf = (path) => [...root.querySelectorAll(FIGURE)].filter((figure) => attachmentOfTile(figure).path === path);

  const wireRetry = (figure) => {
    const retry = figure.querySelector(".media-card-retry");
    if (retry) retry.onclick = () => retryTile(figure);
  };

  /** Draw a path's tiles as what is now known about it. */
  const redraw = (path) => figuresOf(path).forEach((figure) => {
    const attachment = attachmentOfTile(figure);
    const next = elementOf(figure.ownerDocument, attachmentTileHtml(attachment, states.tileState(attachment)));
    if (!drawnAs(figure, next)) keepPlace(figure, () => patchElement(figure, next));
    wireRetry(figure);
  });

  /// Which failure this was. A refusal is final and no repaint asks again. A
  /// wire that was not there refused nothing, so the tile waits and the path
  /// is asked for again once the computer is back (#30).
  const failed = (path, error) => {
    const failure = mediaFailure(error);
    const waiting = failure === WAITING;
    // Recorded, because "my attachments show unavailable" turns entirely on
    // which of the two this was. A tile the reader says is wrong is then one
    // line in Settings → Diagnostics.
    recordConnectionDiagnostic(states.ownerId || "attachments", "attachment-failed", {
      state: waiting ? "deferred" : "refused",
      refusal: (error && error.message) || String(error || ""),
    });
    if (waiting) states.deferAttachment(path);
    else states.failAttachment(path, failure);
    redraw(path);
  };

  const showing = (element) => {
    states.showAttachment(element.dataset.attachmentPath, { width: element.naturalWidth, height: element.naturalHeight });
    redraw(element.dataset.attachmentPath);
  };
  /// A video played from the bridge stopped for a reason of the bridge's or the
  /// wire's. What was opened is let go of, so the next ask opens the file anew.
  const lost = (path, error) => {
    states.retryAttachment(path);
    failed(path, error);
  };
  const watch = (element) => {
    // Properties, so wiring the same element again does not stack listeners.
    element.onload = () => showing(element);
    element.onerror = () => {
      if (!element.isConnected || !element.hasAttribute("src")) return;
      const { attachmentPath: path } = element.dataset;
      states.failAttachment(path, undecodableMedia(element.tagName === "VIDEO" ? "video" : "image"));
      redraw(path);
    };
  };

  const attach = (element, { body, mime }) => {
    // A video that stays on the bridge is read by the open player alone, and
    // its tile keeps the play mark it had.
    if (!element?.isConnected || body.createUrl) return;
    watch(element);
    attachMediaSource(element, body, mime);
    // A video says nothing until it is asked to play on some phones, and its
    // tile is a play mark on a dark card until its frame arrives.
    if (element.tagName === "VIDEO") showing(element);
  };

  /// A repaint kept this element and its source. It is drawn as shown already,
  /// unless these states are newer than the picture.
  const alreadyFilled = (element) => {
    const loaded = element.tagName === "VIDEO" || (element.complete && element.naturalWidth);
    if (loaded && element.closest(FIGURE).querySelector(".media-card")) showing(element);
  };

  const fetchInto = (element, path, how) => attachmentFor(path, how).then(
    (attachment) => attach(element, attachment),
    (error) => { if (!states.attachmentSignal.aborted) failed(path, error); },
  );

  const fill = (element) => {
    const { attachmentPath: path } = element.dataset;
    if (element.hasAttribute("src")) return alreadyFilled(element);
    const held = states.attachment(path);
    if (!held) states.hideAttachment(path);
    redraw(path);
    // Refused, or waiting on a wire that is not there: asking again on every
    // repaint would be a request a second and a half for bytes that are not
    // coming back on this one.
    if (states.attachmentSettled(path)) return;
    // Bytes already held are set now, not a promise later: a tile repainted
    // with an empty source has no picture for a frame (#153).
    if (held) attach(element, held);
    else void fetchInto(element, path);
  };

  const retryTile = (figure) => {
    const { path } = attachmentOfTile(figure);
    states.retryAttachment(path);
    const elements = figuresOf(path).map(mediaIn);
    elements.forEach((element) => {
      releaseMediaSource(element);
      element.removeAttribute("src");
    });
    redraw(path);
    // The pressed button is gone with the failed card.
    figure.querySelector(".thread-attachment-preview").focus({ preventScroll: true });
    elements.forEach((element) => void fetchInto(element, path, { fresh: true }));
  };

  const fillFigures = (container) => {
    for (const figure of container.querySelectorAll(FIGURE)) {
      wireRetry(figure);
      if (deferredDetails && figure.closest(`${deferredDetails}:not([open])`)) continue;
      if (states.wantsBytes(attachmentOfTile(figure))) fill(mediaIn(figure));
    }
  };
  fillFigures(root);
  if (deferredDetails) root.querySelectorAll(deferredDetails).forEach((details) => {
    details.ontoggle = () => {
      if (details.open) fillFigures(details);
    };
  });

  /// One tile as the lightbox shows it. The source is the bytes already held,
  /// or a fetch, which also fills the thumbnail if there is one.
  const lightboxItem = (preview) => {
    const { attachmentPath: path, attachmentKind: kind } = preview.dataset;
    const figure = preview.closest(FIGURE);
    const { name, size } = figure ? attachmentOfTile(figure) : attachmentOfChip(preview);
    const saveAgain = () => downloadAttachment(downloads, { path, name, size });
    return {
      trigger: preview, path, kind, name, size,
      download: size > ATTACHMENT_BODY_MAX_BYTES || openerFor(path) ? saveAgain : null,
      saveAgain,
      lost: (error) => lost(path, error),
      released: () => states.attachmentReleased(path),
      source: async (how) => {
        if (how?.fresh) [path, firstPartOf(path)].forEach(states.retryAttachment);
        const held = states.attachment(path) || states.attachment(heldAs(path, how));
        if (held) return held;
        try {
          const attachment = await attachmentFor(path, how);
          redraw(path);
          if (figure) attach(mediaIn(figure), attachment);
          return attachment;
        } catch (error) {
          // A preview closed before its file came has not failed.
          if (!how?.signal?.aborted) failed(path, error);
          throw error;
        }
      },
    };
  };

  /// The arrows move through the list the pressed tile is in — one message's
  /// files, one comment's — and nothing past it.
  const openFrom = (preview) => {
    const list = preview.closest(".thread-attachments");
    const previews = list ? [...list.querySelectorAll(OPENS_PREVIEW)] : [preview];
    openAttachmentLightbox(previews.map(lightboxItem), Math.max(0, previews.indexOf(preview)), {
      ...states.ownerId, downloadable: true,
    });
  };
  root.querySelectorAll(OPENS_PREVIEW).forEach((preview) => {
    preview.onfocus = revealForKeyboard;
    preview.onclick = () => openFrom(preview);
  });

  root.querySelectorAll("button.thread-attachment").forEach((chip) => {
    if (!chip.matches(OPENS_PREVIEW)) wireDownloadChip(chip, downloads);
  });
}
