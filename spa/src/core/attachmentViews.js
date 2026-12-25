// The kinds of attachment the preview can show, one view for each (#582). The
// lightbox knows only this shape, so a new kind is a new entry here and its
// name in core/attachmentPreviewKinds.js.
//
// A view's `open({ doc, item, kind, body, partial, limit, failed })` answers
// `{ element, dispose }`, or a promise of it, or null when the bytes are not
// what they claim. `failed()` says so of an element already given. `reading`
// fills the screen with the view, for one that is read rather than looked at.
// A file over `limit` bytes is asked for its first part only, which arrives as
// `partial`; a view without a limit always gets the whole file.

import { openDocument } from "./documentPreview.js";
import { ICON_FILE_CODE, ICON_FILE_TEXT, ICON_IMAGE } from "./icons.js";
import { attachMediaSource, releaseMediaSource } from "./mediaBlob.js";
import { undecodableMedia } from "./mediaPlaceholder.js";

/** How much of a document is rendered: what Files reads of one. */
export const PREVIEW_MAX_BYTES = 1_048_576;

const openMedia = (tag, className, attributesOf) => ({ doc, item, body, failed }) => {
  const element = doc.createElement(tag);
  element.className = className;
  Object.entries(attributesOf(item)).forEach(([name, value]) => element.setAttribute(name, value));
  element.onerror = failed;
  attachMediaSource(element, body);
  return { element, dispose: () => releaseMediaSource(element) };
};

const documentView = (label, icon) => ({
  label, icon, reading: true, limit: PREVIEW_MAX_BYTES, undecodable: undecodableMedia("document"), open: openDocument,
});

const VIEWS = {
  image: {
    label: "Image preview",
    icon: ICON_IMAGE,
    undecodable: undecodableMedia("image"),
    open: openMedia("img", "thread-lightbox-image", (item) => ({ alt: item.name || "" })),
  },
  video: {
    label: "Video",
    icon: ICON_IMAGE,
    undecodable: undecodableMedia("video"),
    open: openMedia("video", "thread-lightbox-video", (item) => ({
      controls: "", playsinline: "", preload: "metadata", "aria-label": item.name || "video",
    })),
  },
  markdown: documentView("Markdown preview", ICON_FILE_TEXT),
  html: documentView("HTML preview", ICON_FILE_CODE),
  code: documentView("Code preview", ICON_FILE_CODE),
  text: documentView("Text preview", ICON_FILE_TEXT),
};

export const attachmentView = (kind) => VIEWS[kind] || VIEWS.image;
