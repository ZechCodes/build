// A PDF in the attachment preview (#583): its pages, how many there are, and
// zoom. Warm the controls and styles, but keep PDF.js and the worker lazy.

import "../styles/pdfPreview.css";
import { documentFrame } from "./documentFrame.js";
import { ICON_ZOOM_IN, ICON_ZOOM_OUT } from "./icons.js";
import { mediaBodyBytes } from "./mediaBlob.js";
import { failedMedia } from "./mediaPlaceholder.js";
import { defineChunk } from "./loadChunk.js";
import { pdfPages } from "./pdfPages.js";
import { pdfZoom } from "./pdfZoom.js";

/** The most pages that are shown. */
export const PDF_MAX_PAGES = 1000;

const loadPdfLibrary = defineChunk("pdfLibrary", () => import("./pdfLibrary.js"), { onDemand: true });

const LOCKED = failedMedia("This PDF is password-protected");
const DAMAGED = failedMedia("This PDF is damaged and can’t be opened");

const refusalFor = (error) => (error?.name === "PasswordException" ? LOCKED : DAMAGED);

const zoomButton = (name, action, icon) =>
  `<button type="button" class="pdf-zoom" data-pdf-zoom="${action}" aria-label="${name}" title="${name}" aria-disabled="false">${icon}</button>`;

const CONTROLS_HTML = `<span class="pdf-count"></span>
  ${zoomButton("Zoom out", "further", ICON_ZOOM_OUT)}
  <button type="button" class="pdf-zoom pdf-zoom-level" data-pdf-zoom="fit" title="Fit to width"></button>
  ${zoomButton("Zoom in", "closer", ICON_ZOOM_IN)}`;

const formatted = (count) => count.toLocaleString("en-US");

/** The document and the size of its first page, which the others are taken to
 *  share. Destroying the task when `signal` fires makes its promise fail. */
async function readPdf(task, signal) {
  const stop = () => void task.destroy();
  signal.addEventListener("abort", stop);
  try {
    const pdf = await task.promise;
    const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
    return { pdf, size: { width, height } };
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

function showPdf({ doc, item }, { pdf, size }) {
  const frame = documentFrame(doc, item, CONTROLS_HTML);
  const { element, body } = frame;
  element.dataset.kind = "pdf";
  const count = Math.min(pdf.numPages, PDF_MAX_PAGES);
  if (count < pdf.numPages) {
    frame.notice(`Showing the first ${formatted(count)} of ${formatted(pdf.numPages)} pages. Download the file to see all of it.`);
  }

  const counter = element.querySelector(".pdf-count");
  const onPage = (number) => {
    const words = `Page ${formatted(number)} of ${formatted(pdf.numPages)}`;
    if (counter.textContent !== words) counter.textContent = words;
  };
  onPage(1);

  const column = body.appendChild(doc.createElement("div"));
  column.className = "pdf-pages";
  const dispose = pdfPages({ scroller: body, column, pdf, count, size, onPage });

  const buttonFor = (action) => element.querySelector(`[data-pdf-zoom="${action}"]`);
  const onZoom = ({ zoom, least, most }) => {
    const percent = `${Math.round(zoom * 100)}%`;
    buttonFor("fit").textContent = percent;
    buttonFor("fit").setAttribute("aria-label", `${percent}, fit to width`);
    // Not `disabled`, which would drop the keyboard's place.
    buttonFor("further").setAttribute("aria-disabled", String(least));
    buttonFor("closer").setAttribute("aria-disabled", String(most));
  };
  const zoom = pdfZoom(body, column, onZoom);
  onZoom({ zoom: 1, least: false, most: false });
  element.querySelectorAll("[data-pdf-zoom]").forEach((button) => {
    button.onclick = () => zoom[button.dataset.pdfZoom]();
  });
  return { element, dispose };
}

/** Open a PDF for the preview, or answer why it stays shut. Fails when it is
 *  the viewer, and not the file, that could not be loaded. */
export async function openPdfPreview({ body, largest, tooLarge, signal, ...place }) {
  const bytes = await mediaBodyBytes(body);
  if (bytes.length > largest) return { refusal: tooLarge };
  if (signal.aborted) return null;
  const { openPdf, PdfWorkerMissing } = await loadPdfLibrary();
  if (signal.aborted) return null;
  const task = openPdf(bytes);
  try {
    const shown = showPdf(place, await readPdf(task, signal));
    return {
      element: shown.element,
      dispose() {
        shown.dispose();
        void task.destroy();
      },
    };
  } catch (error) {
    void task.destroy();
    if (error instanceof PdfWorkerMissing) throw error;
    return { refusal: refusalFor(error) };
  }
}
