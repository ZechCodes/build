/** @vitest-environment jsdom */
// A PDF in the attachment preview (#583), over a stand-in for PDF.js: what is
// read and when, what each failure says, how many pages there are and how far
// in they are. What the real one draws is test/browser/attachmentPdfPreview.test.js.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
const opened = vi.hoisted(() => []);
let answer;
vi.mock("../src/core/pdfLibrary.js", () => ({
  PdfWorkerMissing: class extends Error {},
  openPdf: vi.fn((bytes) => {
    const task = { bytes, promise: answer(), destroy: vi.fn(async () => {}) };
    opened.push(task);
    return task;
  }),
}));

import { PDF_MAX_BYTES } from "../src/core/attachmentViews.js";
import { openPdf } from "../src/core/pdfLibrary.js";
import { PDF_MAX_PAGES } from "../src/core/pdfPreview.js";
import { openAttachmentLightbox } from "../src/core/threadAttachmentLightbox.js";

const pdfOf = (numPages) => ({
  numPages,
  getPage: vi.fn(async () => ({
    getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
    cleanup: () => {},
  })),
});
class Unseen {
  observe() {}
  disconnect() {}
}
vi.stubGlobal("IntersectionObserver", Unseen);
vi.stubGlobal("ResizeObserver", Unseen);
const named = (name) => Object.assign(new Error(name), { name });

let lightbox, trigger, source;
const open = (over = {}, others = []) => {
  source = vi.fn(async () => ({ body: { pages: [btoa("%PDF-1.7")], mime: "application/pdf", onBuilt() {} } }));
  lightbox = openAttachmentLightbox([
    { trigger, path: "/store/paper.pdf", kind: "pdf", name: "paper.pdf", size: 2048, source, ...over }, ...others,
  ], 0, { downloadable: true });
};
const dialog = () => document.querySelector(".thread-lightbox");
const inDialog = (selector) => dialog()?.querySelector(selector);
const says = async (words) => {
  await vi.waitFor(() => expect(inDialog(".media-card-state")?.textContent).toBe(words));
  expect(inDialog(".thread-lightbox-download"), "Download is there").toBeTruthy();
};
const zoomLevel = () => inDialog(".pdf-zoom-level").textContent;
const button = (name) => inDialog(`button[aria-label^="${name}"]`);

beforeEach(() => {
  opened.length = 0;
  openPdf.mockClear();
  answer = async () => pdfOf(12);
  document.body.innerHTML = '<button id="chip">paper.pdf</button>';
  trigger = document.querySelector("#chip");
});
afterEach(async () => {
  lightbox?.close();
  await vi.waitFor(() => expect(dialog()).toBeNull());
});

describe("a PDF that opens", () => {
  it("shows its name, its pages and how many there are", async () => {
    open();
    await vi.waitFor(() => expect(inDialog(".pdf-count")?.textContent).toBe("Page 1 of 12"));
    expect(dialog().getAttribute("aria-label")).toBe("PDF preview: paper.pdf");
    expect(inDialog(".attachment-document-name").textContent).toBe("paper.pdf");
    const pages = [...dialog().querySelectorAll(".pdf-page")];
    expect(pages).toHaveLength(12);
    expect(pages[2].getAttribute("aria-label")).toBe("Page 3");
  });

  it("zooms by steps, stops at both ends, and goes back to the width of the screen", async () => {
    open();
    await vi.waitFor(() => expect(inDialog(".pdf-zoom-level")).toBeTruthy());
    expect(zoomLevel()).toBe("100%");
    button("Zoom in").click();
    expect(zoomLevel()).toBe("125%");
    for (let press = 0; press < 12; press += 1) button("Zoom in").click();
    expect(zoomLevel()).toBe("400%");
    expect(button("Zoom in").getAttribute("aria-disabled")).toBe("true");
    inDialog(".pdf-zoom-level").click();
    expect(zoomLevel()).toBe("100%");
    expect(button("Zoom in").getAttribute("aria-disabled")).toBe("false");
    for (let press = 0; press < 12; press += 1) button("Zoom out").click();
    expect(zoomLevel()).toBe("50%");
    expect(button("Zoom out").getAttribute("aria-disabled")).toBe("true");
  });

  it("shows the first pages of one with too many, and says so", async () => {
    answer = async () => pdfOf(PDF_MAX_PAGES + 500);
    open();
    await vi.waitFor(() => expect(dialog().querySelectorAll(".pdf-page")).toHaveLength(PDF_MAX_PAGES));
    expect(inDialog(".attachment-document-notice").textContent)
      .toBe("Showing the first 1,000 of 1,500 pages. Download the file to see all of it.");
  });

  it("lets go of the file when it is closed", async () => {
    open();
    await vi.waitFor(() => expect(inDialog(".pdf-page")).toBeTruthy());
    expect(opened[0].destroy).not.toHaveBeenCalled();
    lightbox.close();
    await vi.waitFor(() => expect(opened[0].destroy).toHaveBeenCalled());
  });

  it("stops reading one that is closed before it opens", async () => {
    answer = () => new Promise(() => {});
    open();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    lightbox.close();
    await vi.waitFor(() => expect(opened[0].destroy).toHaveBeenCalled());
  });

  it("stops reading one the reader stepped past", async () => {
    answer = () => new Promise(() => {});
    open({}, [{ trigger, path: "/store/b", kind: "image", name: "b.png", source: async () => null }]);
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    inDialog(".thread-lightbox-next").click();
    expect(opened[0].destroy).toHaveBeenCalled();
  });
});

describe("a PDF that does not", () => {
  it.each([
    ["PasswordException", "This PDF is password-protected"],
    ["InvalidPDFException", "This PDF is damaged and can’t be opened"],
    ["UnknownErrorException", "This PDF is damaged and can’t be opened"],
  ])("says why after %s, and lets go of it", async (name, words) => {
    answer = async () => { throw named(name); };
    open();
    await says(words);
    expect(button("Retry"), "it would fail again").toBeNull();
    expect(opened[0].destroy).toHaveBeenCalled();
  });

  it("says that one without a page it can read is damaged", async () => {
    answer = async () => ({ numPages: 0, getPage: async () => { throw named("Error"); } });
    open();
    await says("This PDF is damaged and can’t be opened");
  });

  it("does not read one over the limit until it is downloaded", async () => {
    open({ size: PDF_MAX_BYTES + 1 });
    // As long as the record says, without making that many bytes.
    source.mockImplementation(async () => ({ body: { blob: { size: PDF_MAX_BYTES + 1 } } }));
    await says("This PDF is too large to preview");
    expect(source).not.toHaveBeenCalled();
    URL.createObjectURL = () => "blob:test/1";
    URL.revokeObjectURL = () => {};
    const saved = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    inDialog(".thread-lightbox-download").click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalled());
    expect(source).toHaveBeenCalledTimes(1);
    expect(openPdf).not.toHaveBeenCalled();
    saved.mockRestore();
  });

  it("does not open one that turns out to be over the limit", async () => {
    open({ size: undefined });
    source.mockImplementation(async () => ({ body: { blob: { arrayBuffer: async () => new ArrayBuffer(PDF_MAX_BYTES + 1) } } }));
    await says("This PDF is too large to preview");
    expect(openPdf).not.toHaveBeenCalled();
  });
});
