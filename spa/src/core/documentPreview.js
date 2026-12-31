// A markdown, HTML, code or text attachment in the preview (#582). Each kind
// names the ways it can be read; the renderers are the ones Files and reviews
// use, and HTML runs only in their sandboxed shell.

import { base64OfBytes } from "./base64.js";
import { formatAttachmentSize } from "./composer.js";
import { provideCopyText, sourceButtonsHtml } from "./copyButton.js";
import { documentFrame } from "./documentFrame.js";
import { bindHtmlPreviews, htmlPreviewHtml } from "./filePreview.js";
import { fileModeTrayHtml } from "./fileViewer.js";
import { langForPath } from "./highlight.js";
import { markdownHtml } from "./markdown.js";
import { mediaBodyBytes } from "./mediaBlob.js";
import { numberedSource, plainText } from "./progressiveSource.js";

/** The most markdown that is rendered. It comes out ten times its size as a
 *  page, which over this holds a phone up for seconds; the source is drawn a
 *  part at a time and does not. */
export const MARKDOWN_MAX_BYTES = 262_144;

const nothing = () => {};

const elementWith = (scroller, className, html) => {
  const element = scroller.ownerDocument.createElement("div");
  element.className = className;
  element.innerHTML = html;
  return element;
};

/** Ways to read a document: `(scroller, { text, bytes, item })` answers the
 *  element to show and how to let go of it. */
const READINGS = {
  markdown: (scroller, { text, item }) => ({
    element: elementWith(scroller, "plan markdown", markdownHtml(text, { taskLabelScope: `attachment-${item.path}` })),
    dispose: nothing,
  }),
  html(scroller, { bytes }) {
    // Listening before the frame is on the page, or it could be ready unheard.
    const element = scroller.ownerDocument.createElement("div");
    element.className = "attachment-page";
    const dispose = bindHtmlPreviews(element);
    element.innerHTML = htmlPreviewHtml(base64OfBytes(bytes));
    return { element, dispose };
  },
  source: (scroller, { text, item }) => numberedSource(scroller, text, langForPath(item.name || item.path)),
  text: (scroller, { text }) => plainText(scroller, text),
};

/** What each kind opens as, and its source. */
const KINDS = {
  markdown: { preview: READINGS.markdown, source: READINGS.source },
  html: { preview: READINGS.html, source: READINGS.source },
  code: { source: READINGS.source },
  text: { source: READINGS.text },
};

/** The text these bytes are, or null when they are not text. `cut` bytes may
 *  end inside a character. */
export function textOfBytes(bytes, { cut = false } = {}) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return null;
  }
}

/** What there is to show, or null: the whole file, or its start when it is
 *  over the limit. */
async function readDocument({ body, partial, limit }) {
  const whole = await mediaBodyBytes(body);
  const cut = Boolean(partial) || whole.length > limit;
  const bytes = whole.length > limit ? whole.subarray(0, limit) : whole;
  const text = textOfBytes(bytes, { cut });
  return text === null ? null : { text, bytes, cut, total: whole.length };
}

const cutNotice = ({ bytes, total }, size) =>
  `Showing the first ${formatAttachmentSize(bytes.length)} of ${formatAttachmentSize(Math.max(size || 0, total))}. Download the file to see all of it.`;

/** The ways this file can be read, and what to say when one is left out. The
 *  start of a file is not a page or a document, so it is only source. */
function readingsFor(kind, material, size) {
  const { source, ...rendered } = KINDS[kind];
  if (material.cut) return { readings: { source }, notice: cutNotice(material, size) };
  if (kind === "markdown" && material.bytes.length > MARKDOWN_MAX_BYTES) {
    return { readings: { source }, notice: "This file is too large to show formatted, so this is its source." };
  }
  return { readings: { ...rendered, source } };
}

/** Show one reading at a time in the frame. Each is made when it is first
 *  asked for, and kept, so switching back finds the reader's place. */
function readingSwitch(frame, readings, material) {
  const made = new Map();
  const places = new Map();
  const { body, element: root } = frame;
  let showing;
  const makeOf = (mode) => {
    if (!made.has(mode)) {
      const reading = readings[mode](body, material);
      made.set(mode, reading);
      body.append(reading.element);
    }
    return made.get(mode);
  };
  return {
    show(mode) {
      places.set(showing, body.scrollTop);
      showing = mode;
      const current = makeOf(mode);
      made.forEach((reading) => { reading.element.hidden = reading !== current; });
      root.dataset.reading = mode;
      root.querySelectorAll(".attachment-document-action").forEach((button) => { button.hidden = mode !== "source"; });
      root.querySelectorAll("[data-file-mode]").forEach((tab) => {
        const active = tab.dataset.fileMode === mode;
        tab.classList.toggle("active", active);
        tab.setAttribute("aria-selected", String(active));
      });
      body.scrollTop = places.get(mode) || 0;
    },
    dispose: () => made.forEach((reading) => reading.dispose()),
  };
}

/** Open a document for the preview, or answer null for bytes that are not
 *  what the file's name says. */
export async function openDocument({ doc, item, kind, ...source }) {
  const material = await readDocument(source);
  if (!material) return null;
  const { readings, notice } = readingsFor(kind, material, item.size);
  const modes = Object.keys(readings);
  const frame = documentFrame(doc, item, fileModeTrayHtml(modes, modes[0]) + sourceButtonsHtml({ cut: material.cut, wraps: kind !== "text" }));
  frame.element.dataset.kind = kind;
  if (notice) frame.notice(notice);
  provideCopyText(frame.element.querySelector(".md-code-copy"), () => material.text);

  const reading = readingSwitch(frame, readings, { ...material, item });
  frame.element.querySelectorAll("[data-file-mode]").forEach((tab) => {
    tab.onclick = () => reading.show(tab.dataset.fileMode);
  });
  reading.show(modes[0]);
  return { element: frame.element, dispose: reading.dispose };
}
