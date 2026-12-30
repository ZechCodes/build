// The kinds of attachment the preview can show, one view for each (#582). The
// lightbox knows only this shape, so a new kind is a new entry here and its
// name in core/attachmentPreviewKinds.js.
//
// A view's `open({ doc, item, kind, body, partial, signal, failed, ...view })`
// answers `{ element, dispose }`, or a promise of it, or null when the bytes are
// not what they claim, or `{ refusal }`, the card that says why not. `failed()`
// says so of an element already given. `signal` fires when the reader leaves
// before it is open. An optional `mounted()` runs only on the live stage.
// `reading` fills the screen with the view, for one that is read.
// A file over `limit` bytes is asked for its first part only, which arrives as
// `partial`; a view without a limit always gets the whole file. One over
// `largest` is not asked for at all, and `tooLarge` stands in its place.

import { bindVideoPlayer, videoPlayerHtml } from "./videoPlayer.js";
import { openDocument } from "./documentPreview.js";
import { ICON_FILE_CODE, ICON_FILE_TEXT, ICON_IMAGE } from "./icons.js";
import { loadChunk } from "./loadChunk.js";
import { attachMediaSource, releaseMediaSource } from "./mediaBlob.js";
import { failedMedia, undecodableMedia } from "./mediaPlaceholder.js";

/** How much of a document is rendered: what Files reads of one. */
export const PREVIEW_MAX_BYTES = 1_048_576;

/** The largest PDF that is opened. A phone holds it twice while it is read. */
export const PDF_MAX_BYTES = 33_554_432;

const PDF_NOT_LOADED = Object.freeze({ phase: "failed", reason: "The PDF viewer could not be loaded" });

/** Nothing a PDF needs is loaded before one is opened. */
const openPdf = (opening) => loadChunk("pdfPreview", () => import("./pdfPreview.js"))
  .then(({ openPdfPreview }) => openPdfPreview(opening))
  .catch(() => ({ refusal: PDF_NOT_LOADED }));

function openImage({ doc, item, body, failed }) {
  const element = doc.createElement("img");
  element.className = "thread-lightbox-image";
  element.alt = item.name || "";
  element.onerror = () => failed();
  attachMediaSource(element, body);
  return { element, dispose: () => releaseMediaSource(element) };
}

function openVideo({ doc, item, body, failed }) {
  const template = doc.createElement("template");
  template.innerHTML = videoPlayerHtml("thread-lightbox-video");
  const element = template.content.firstElementChild;
  const video = element.querySelector("video");
  video.setAttribute("aria-label", item.name || "Video");
  video.onerror = () => failed();
  return {
    element,
    mounted: () => attachMediaSource(video, body, body.mime, bindVideoPlayer),
    dispose: () => releaseMediaSource(video),
  };
}

const documentView = (label, icon) => ({
  label, icon, reading: true, limit: PREVIEW_MAX_BYTES, undecodable: undecodableMedia("document"), open: openDocument,
});

const VIEWS = {
  image: {
    label: "Image preview",
    icon: ICON_IMAGE,
    undecodable: undecodableMedia("image"),
    open: openImage,
  },
  video: {
    label: "Video",
    icon: ICON_IMAGE,
    undecodable: undecodableMedia("video"),
    open: openVideo,
  },
  markdown: documentView("Markdown preview", ICON_FILE_TEXT),
  html: documentView("HTML preview", ICON_FILE_CODE),
  code: documentView("Code preview", ICON_FILE_CODE),
  text: documentView("Text preview", ICON_FILE_TEXT),
  pdf: {
    label: "PDF preview",
    icon: ICON_FILE_TEXT,
    reading: true,
    largest: PDF_MAX_BYTES,
    tooLarge: failedMedia("This PDF is too large to preview"),
    undecodable: undecodableMedia("document"),
    open: openPdf,
  },
};

export const attachmentView = (kind) => VIEWS[kind] || VIEWS.image;
