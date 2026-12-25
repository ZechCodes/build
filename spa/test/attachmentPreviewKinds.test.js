/** @vitest-environment jsdom */
// Which attachments open in the preview, and as what (#582). The bridge sends
// many files as `application/octet-stream`, so the name decides when the type
// says nothing, and a type that is sure of itself wins over a name.

import { describe, expect, it } from "vitest";
import { previewKind } from "../src/core/attachmentPreviewKinds.js";
import { attachmentListHtml } from "../src/core/attachmentTiles.js";

const UNSAID = "application/octet-stream";

describe("previewKind", () => {
  it.each([
    ["plan.md", "text/markdown", "markdown"],
    ["PLAN.MARKDOWN", UNSAID, "markdown"],
    ["plan.md", "", "markdown"],
    ["report.html", UNSAID, "html"],
    ["report.htm", "text/html", "html"],
    ["page", "text/html", "html"],
    ["server.py", UNSAID, "code"],
    ["main.rs", "text/plain", "code"],
    ["data.json", "application/json", "code"],
    ["Dockerfile", "text/plain", "code"],
    ["Makefile", UNSAID, "code"],
    ["trace.log", "text/plain", "text"],
    ["notes.txt", UNSAID, "text"],
    ["rows.csv", "text/csv", "text"],
    ["LICENSE", "text/plain", "text"],
    ["unknown.zzz", "text/plain", "text"],
    ["paper.pdf", "application/pdf", "pdf"],
    ["PAPER.PDF", UNSAID, "pdf"],
    ["scan", "application/pdf", "pdf"],
    // The type is what the bytes are, whatever the name says.
    ["renamed.txt", "application/pdf", "pdf"],
    ["shot.png", "image/png", "image"],
    ["drawn.svg", "image/svg+xml", "image"],
    ["clip.mp4", "video/mp4", "video"],
  ])("%s sent as %s is read as %s", (name, mime, kind) => {
    expect(previewKind({ name, mime })).toBe(kind);
  });

  it.each([
    ["logs.tar.gz", "application/gzip"],
    ["book.xlsx", UNSAID],
    ["letter.docx", UNSAID],
    ["memo.m4a", "audio/mp4"],
    // A type that is sure wins over the name.
    ["renamed.txt", "application/zip"],
    ["renamed.pdf", "application/zip"],
    // Agents' own drawings stay a download, as today.
    ["drawn.svg", UNSAID],
    ["mystery", UNSAID],
    ["shot.png", UNSAID],
    // Files hides what these hold until it is asked, so nothing here shows it.
    [".env", "text/plain"],
    [".env.local", UNSAID],
    ["", ""],
  ])("%s sent as %s is only downloaded", (name, mime) => {
    expect(previewKind({ name, mime })).toBeNull();
  });

  it("reads the name from the path when a file has none", () => {
    expect(previewKind({ path: "/store/aa-server.py", mime: UNSAID })).toBe("code");
  });
});

describe("the chip of a file", () => {
  const chipOf = (attachment) => {
    document.body.innerHTML = attachmentListHtml([attachment]);
    return document.querySelector("button.thread-attachment");
  };

  it("says that it opens, and wears no download mark", () => {
    const chip = chipOf({ name: "plan.md", path: "/store/aa", mime: "text/markdown", size: 2048 });
    expect(chip.getAttribute("aria-label")).toBe("Open plan.md, 2 KB");
    expect(chip.title).toBe("Open plan.md");
    expect(chip.dataset.attachmentKind).toBe("markdown");
    expect(chip.dataset.attachmentSize).toBe("2048");
    expect(chip.getAttribute("aria-haspopup")).toBe("dialog");
    expect(chip.querySelector(".thread-attachment-open svg")).toBeTruthy();
    expect(chip.querySelector(".thread-attachment-download")).toBeNull();
  });

  it("still downloads what cannot be shown", () => {
    const chip = chipOf({ name: "logs.zip", path: "/store/aa", mime: "application/zip", size: 2048 });
    expect(chip.getAttribute("aria-label")).toBe("Download logs.zip, 2 KB");
    expect(chip.dataset.attachmentKind).toBeUndefined();
    expect(chip.querySelector(".thread-attachment-download svg")).toBeTruthy();
  });
});
