// What a file's tile opens: its name, how its upload stands, and what can be
// done with it — look at it, try the upload again, or take it off.

import { attachmentKind, attachmentNote } from "./composer.js";
import { openComposerPopover } from "./composerPopover.js";
import { esc } from "./text.js";
import { openAttachmentLightbox } from "./threadAttachmentLightbox.js";

const VIEWABLE = new Set(["image", "video"]);

const bytesOfDataUrl = (dataUrl) =>
  Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(",") + 1)), (character) => character.charCodeAt(0));

// A draft restored from the cache has the picture's data URL but not its File.
const bodyOf = (entry) => entry.file || (entry.dataUrl && new Blob([bytesOfDataUrl(entry.dataUrl)], { type: entry.mime }));

function preview(tile, entry) {
  openAttachmentLightbox([{
    trigger: tile,
    path: entry.descriptor?.path || entry.name,
    kind: attachmentKind(entry.name, entry.mime),
    name: entry.name,
    source: () => ({ body: bodyOf(entry), mime: entry.mime }),
  }]);
}

const ACTIONS = [
  { id: "preview", label: "Preview", applies: (entry) => VIEWABLE.has(attachmentKind(entry.name, entry.mime)) && !!bodyOf(entry) },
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
  const run = { preview: () => preview(tile, entry), retry: onRetry, remove: onRemove };
  popover.element.addEventListener("click", ({ target }) => {
    const action = target.closest("[data-file-action]")?.dataset.fileAction;
    if (!action) return;
    popover.close(true);
    run[action]();
  });
  return popover;
}
