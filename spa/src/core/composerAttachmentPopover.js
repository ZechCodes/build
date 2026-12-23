// What a file's tile opens. A picture opens straight into its preview (#297).
// Any other file, and a picture whose upload failed, opens a popover: its name,
// how its upload stands, and what can be done with it — look at it, try the
// upload again, or take it off.

import { attachmentKind, attachmentNote } from "./composer.js";
import { openComposerPopover } from "./composerPopover.js";
import { mediaBodyOfBlob } from "./mediaBlob.js";
import { esc } from "./text.js";
import { openAttachmentLightbox } from "./threadAttachmentLightbox.js";

const VIEWABLE = new Set(["image", "video"]);

const bytesOfDataUrl = (dataUrl) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (character) => character.charCodeAt(0));

// A draft restored from the cache has the picture's data URL but not its File.
const blobOf = (entry) => entry.file || (entry.dataUrl && new Blob([bytesOfDataUrl(entry.dataUrl)], { type: entry.mime }));

const hasBody = (entry) => !!(entry.file || entry.dataUrl);

/** Whether a press on the entry's tile goes straight to the picture. A failed
 *  upload has an error to read and a retry to offer first. */
export const opensPreview = (entry) =>
  attachmentKind(entry.name, entry.mime) === "image" && entry.status !== "failed" && hasBody(entry);

/** Show the entry's picture or video. `tileOf()` finds its tile as it stands
 *  now: an upload that settles meanwhile redraws the tray under the preview,
 *  and the focus goes back to the tile drawn last. */
export function openAttachmentPreview(tileOf, entry, { onClose } = {}) {
  openAttachmentLightbox([{
    get trigger() { return tileOf(); },
    path: entry.descriptor?.path || entry.name,
    kind: attachmentKind(entry.name, entry.mime),
    name: entry.name,
    source: () => ({ body: mediaBodyOfBlob(blobOf(entry)), mime: entry.mime }),
  }], 0, { onClose });
}

const ACTIONS = [
  { id: "preview", label: "Preview", applies: (entry) => VIEWABLE.has(attachmentKind(entry.name, entry.mime)) && hasBody(entry) },
  { id: "retry", label: "Try again", applies: (entry) => entry.status === "failed" && !!entry.file },
  { id: "remove", label: "Remove", applies: () => true },
];

export function openAttachmentPopover(tile, entry, { onRemove, onRetry, onClose }) {
  const buttons = ACTIONS.filter(({ applies }) => applies(entry))
    .map(({ id, label }) => `<button type="button" class="btn mini" data-file-action="${id}">${label}</button>`)
    .join("");
  const popover = openComposerPopover({
    anchor: tile,
    label: entry.name,
    className: "composer-file-popover",
    html: `<p class="composer-file-name">${esc(entry.name)}</p>
      <p class="composer-file-note${entry.status === "failed" ? " failed" : ""}">${esc(attachmentNote(entry))}</p>
      <div class="composer-file-actions">${buttons}</div>`,
    onClose,
  });
  const run = { preview: () => openAttachmentPreview(() => tile, entry), retry: onRetry, remove: onRemove };
  popover.element.addEventListener("click", ({ target }) => {
    const action = target.closest("[data-file-action]")?.dataset.fileAction;
    if (!action) return;
    popover.close(true);
    run[action]();
  });
  return popover;
}
