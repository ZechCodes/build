// What stands round any document in the attachment preview: its name and size,
// the controls for it, a line of notice, and the part that scrolls (#582).

import { esc } from "./text.js";
import { formatAttachmentSize } from "./composer.js";

/** The part of the preview that scrolls and takes the keyboard. */
export const DOCUMENT_BODY = ".attachment-document-body";

const sizeHtml = (size) => (size ? `<span class="attachment-document-size">${esc(formatAttachmentSize(size))}</span>` : "");

/** `controlsHtml` is markup of the caller's own. Answers the frame, its
 *  scrolling body, and `notice(text)`. */
export function documentFrame(doc, item, controlsHtml = "") {
  const name = item.name || "attachment";
  const element = doc.createElement("section");
  element.className = "attachment-document";
  element.innerHTML = `<header class="attachment-document-head">
      <p class="attachment-document-title"><span class="attachment-document-name" title="${esc(name)}">${esc(name)}</span>${sizeHtml(item.size)}</p>
      <div class="attachment-document-controls">${controlsHtml}</div>
    </header>
    <p class="attachment-document-notice" hidden></p>
    <div class="attachment-document-body" tabindex="0" role="region" aria-label="${esc(name)}"></div>`;
  const noticeLine = element.querySelector(".attachment-document-notice");
  return {
    element,
    body: element.querySelector(DOCUMENT_BODY),
    notice(text) {
      noticeLine.textContent = text;
      noticeLine.hidden = false;
    },
  };
}
