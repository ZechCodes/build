// The tiles a list of attachments is drawn as, wherever one is drawn: under a
// chat message, on a task's body, and under a task's comments (#116).
//
// One markup for all of them, down to the classes and `data-attachment-path`,
// so core/threadAttachments.js fills and opens every one of them the same way
// and the lightbox (core/threadAttachmentLightbox.js) is the only one there is.
//
// Three tiles. A picture is a thumbnail of itself. A video is a thumbnail too:
// its first frame with a play mark over it. Until either has something to show
// it is the placeholder card (core/mediaPlaceholder.js). And everything else is
// a chip, whose mark says what a press does: open the file in the lightbox
// when core/attachmentPreviewKinds.js knows how to show it, or download it.
//
// Pure: HTML in, no DOM.

import { ATTACHMENT_BODY_MAX_BYTES, ATTACHMENT_PAGED_MAX_BYTES } from "./cacheThresholds.js";
import { esc } from "./text.js";
import { attachmentGlyphHtml, formatAttachmentSize, isImageAttachment } from "./composer.js";
import { previewKind } from "./attachmentPreviewKinds.js";
import { ICON_DOWNLOAD, ICON_EYE, ICON_PLAY } from "./icons.js";
import { LOADING, mediaCardHtml } from "./mediaPlaceholder.js";

export const isVideoAttachment = (mime) => String(mime || "").startsWith("video/");

/** Whether a tile is a thumbnail of what it opens. */
export const isMediaAttachment = (mime) => isImageAttachment(mime) || isVideoAttachment(mime);

const captionHtml = (name, size) =>
  `<figcaption><span class="thread-attachment-name">${esc(name)}</span> <span class="thread-attachment-size">${esc(size)}</span></figcaption>`;

/** Until its picture is here, a tile's caption is the placeholder card, with
 *  the picture's button laid over it. The figure keeps the same two children
 *  either way, so a repaint patches one into the other. */
const placeholderHtml = (state, name, size) => mediaCardHtml(state, {
  name, size, tag: "figcaption", classes: { name: "thread-attachment-name", size: "thread-attachment-size" },
});

/** The class a figure carries for each phase. */
const PHASE_CLASS = { ready: "", loading: " loading", waiting: " waiting", failed: " unavailable" };

/** The stylesheet's 320px cap, less the picture's border. */
const IMAGE_MAX_HEIGHT_PX = 318;

/** The place a picture of a known size takes, before it is decoded again. */
const placeStyle = ({ width, height }) => {
  if (!width || !height) return "";
  const shown = Math.round(Math.min(width, (IMAGE_MAX_HEIGHT_PX * width) / height));
  return ` style="width:${shown}px;aspect-ratio:${width} / ${height}"`;
};

/** `muted` and `preload="metadata"` make the frame a picture and nothing
 *  else: the thumbnail never plays, never makes a sound, and asks the element
 *  for no more than the first frame. Playing is the lightbox's. */
const MEDIA_TILES = {
  image: {
    figureClass: "",
    verb: "Open",
    mediaHtml: ({ path, name, state }) =>
      `<img class="thread-attachment-image" data-attachment-path="${path}" alt="${name}"${placeStyle(state)}>`,
  },
  video: {
    figureClass: " thread-attachment-video-figure",
    verb: "Play",
    mediaHtml: ({ path }) => `<video class="thread-attachment-video" data-attachment-path="${path}" muted playsinline preload="metadata" tabindex="-1" aria-hidden="true"></video>
      <span class="thread-attachment-play" aria-hidden="true">${ICON_PLAY}</span>`,
  },
};

const mediaKind = (mime) => (isVideoAttachment(mime) ? "video" : "image");

function mediaTileHtml({ attachment, path, name, size }, state) {
  const kind = mediaKind(attachment.mime);
  const { figureClass, verb, mediaHtml } = MEDIA_TILES[kind];
  const label = attachmentName(attachment);
  return `<figure class="thread-attachment-figure${figureClass}${PHASE_CLASS[state.phase]}" data-attachment-size="${Number(attachment.size) || 0}">
    <button type="button" class="thread-attachment-preview" data-attachment-path="${path}" data-attachment-kind="${kind}" aria-label="${verb} ${name}">
      ${mediaHtml({ path, name, state })}
    </button>
    ${state.phase === "ready" ? captionHtml(label, size) : placeholderHtml(state, label, size)}
  </figure>`;
}

/** The attachment a media tile on the page was drawn from. */
export const attachmentOfTile = (figure) => {
  const { attachmentPath: path, attachmentKind } = figure.querySelector(".thread-attachment-preview").dataset;
  return {
    path,
    mime: `${attachmentKind}/*`,
    name: figure.querySelector(".thread-attachment-name")?.textContent || "",
    size: Number(figure.dataset.attachmentSize) || 0,
  };
};

/** What a press on a chip does. */
const CHIP_ACTIONS = {
  open: ({ kind }) => ({
    verb: "Open",
    attributes: ` data-attachment-kind="${kind}" aria-haspopup="dialog"`,
    markHtml: `<span class="thread-attachment-open" aria-hidden="true">${ICON_EYE}</span>`,
  }),
  download: () => ({
    verb: "Download",
    attributes: "",
    markHtml: `<span class="thread-attachment-download" aria-hidden="true">${ICON_DOWNLOAD}</span>`,
  }),
};

function chipHtml({ attachment, path, name, size }) {
  const kind = attachment.size > ATTACHMENT_PAGED_MAX_BYTES && isMediaAttachment(attachment.mime)
    ? null : previewKind(attachment);
  const { verb, attributes, markHtml } = CHIP_ACTIONS[kind ? "open" : "download"]({ attachment, kind });
  return `<button type="button" class="thread-attachment" data-attachment-path="${path}" data-attachment-name="${name}" data-attachment-size="${Number(attachment.size) || 0}"${attributes} title="${verb} ${name}" aria-label="${verb} ${name}, ${size}">
    ${attachmentGlyphHtml(attachment.name, attachment.mime, "thread-attachment-glyph")}
    <span class="thread-attachment-meta">
      <span class="thread-attachment-name">${name}</span>
      <span class="thread-attachment-size">${size}</span>
    </span>
    ${markHtml}
  </button>`;
}

/** Everything in a list that opens in the lightbox, thumbnail or chip. */
export const OPENS_PREVIEW = "button[data-attachment-kind][data-attachment-path]";

/** The attachment a chip on the page was drawn from. */
export const attachmentOfChip = ({ dataset }) => ({
  path: dataset.attachmentPath, name: dataset.attachmentName || "", size: Number(dataset.attachmentSize) || 0,
});

const attachmentName = (attachment) => attachment.name || attachment.path || "file";

/**
 * One attachment's tile. `state` is what a media tile's bytes are doing, as
 * core/attachmentStates.js answers it, so a repaint of the same list is the
 * same markup. Without one a picture is still loading.
 */
export function attachmentTileHtml(attachment, state = null) {
  const parts = {
    attachment,
    path: esc(attachment.path || ""),
    name: esc(attachmentName(attachment)),
    size: esc(formatAttachmentSize(attachment.size)),
  };
  // A larger picture opens on request. A larger video keeps its play tile.
  const bytes = Number(attachment.size) || 0;
  const thumbnail = isVideoAttachment(attachment.mime)
    ? bytes <= ATTACHMENT_PAGED_MAX_BYTES
    : isImageAttachment(attachment.mime) && bytes <= ATTACHMENT_BODY_MAX_BYTES;
  return thumbnail ? mediaTileHtml(parts, state || LOADING) : chipHtml(parts);
}

/**
 * A list of them, in one row. `stateOf(attachment)` answers each media tile's
 * state; `className` names the surface the row sits on.
 */
export function attachmentListHtml(attachments, { stateOf = () => null, className = "" } = {}) {
  const held = (attachments || []).filter((one) => one && one.path);
  if (!held.length) return "";
  const classes = className ? `thread-attachments ${className}` : "thread-attachments";
  return `<div class="${classes}">${held.map((one) => attachmentTileHtml(one, stateOf(one))).join("")}</div>`;
}
