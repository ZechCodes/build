// PDF.js, set up to read a stranger's file (#583). Imported only when someone
// opens a PDF, through core/pdfPreview.js.
//
// The worker, the fonts, the character maps and the picture decoders are files
// of our own build. Nothing here draws links, forms or text over a page, so a
// PDF's own scripts and actions have nothing to run in or be pressed on.

import { getDocument, PDFWorker } from "pdfjs-dist/legacy/build/pdf.min.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url&no-inline";

/** A picture inside a page with more pixels than this is left out of it. */
const IMAGE_MAX_PIXELS = 2 ** 26;
/** One decoded to more bytes than this is made smaller first. */
const IMAGE_MAX_BYTES = 2 ** 26;

/** The licences go wherever the files they cover do. */
const urls = import.meta.glob([
  "/node_modules/pdfjs-dist/{,cmaps/,standard_fonts/}LICENSE*",
  "/node_modules/pdfjs-dist/wasm/LICENSE_*{OPENJPEG,JBIG2}",
  "/node_modules/pdfjs-dist/cmaps/*.bcmap",
  "/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}",
  "/node_modules/pdfjs-dist/wasm/{openjpeg,jbig2}.wasm",
], { query: "?url&no-inline", import: "default", eager: true });

const FOLDERS = { cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm" };

/** How PDF.js asks for its data: by the kind of file and its name. */
class BuiltData {
  async fetch({ kind, filename }) {
    const url = urls[`/node_modules/pdfjs-dist/${FOLDERS[kind]}/${filename}`];
    if (!url) throw new Error(`This build has no ${filename}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${filename} could not be loaded`);
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** The worker that reads PDFs could not be loaded: nothing is known of the file. */
export class PdfWorkerMissing extends Error {}

/** Until the worker answers. PDF.js would read the file on the page itself
 *  when its worker fails to load, and a stranger's file must not be read there,
 *  so the worker is started and owned here. */
const started = (thread, signal) => new Promise((resolve, reject) => {
  thread.addEventListener("message", resolve, { once: true });
  thread.addEventListener("error", () => reject(new PdfWorkerMissing()), { once: true });
  signal.addEventListener("abort", () => reject(new Error("Closed")), { once: true });
});

/** How long a worker may take to put its things away. One that a file has sent
 *  round in circles never would. */
const GOODBYE_MS = 1000;
const goodbye = () => new Promise((resolve) => { setTimeout(resolve, GOODBYE_MS); });

/** Start reading a PDF. Takes the bytes over. `promise` is the PDF.js document;
 *  `destroy()` lets go of it and ends the worker. */
export function openPdf(data) {
  const thread = new Worker(workerUrl, { type: "module" });
  const closing = new AbortController();
  let task;
  const read = async () => {
    await started(thread, closing.signal);
    task = getDocument({
      data,
      worker: new PDFWorker({ port: thread }),
      BinaryDataFactory: BuiltData,
      useWorkerFetch: false,
      useSystemFonts: false,
      enableXfa: false,
      maxImageSize: IMAGE_MAX_PIXELS,
      canvasMaxAreaInBytes: IMAGE_MAX_BYTES,
      verbosity: 0,
    });
    return task.promise;
  };
  return {
    promise: read(),
    async destroy() {
      closing.abort();
      await Promise.race([task?.destroy(), goodbye()]);
      thread.terminate();
    },
  };
}
