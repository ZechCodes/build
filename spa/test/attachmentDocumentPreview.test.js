/** @vitest-environment jsdom */
// Markdown, HTML, code and text attachments in the one attachment preview
// (#582): what each opens as, what a file that is not text says, and what a
// file over the limit costs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

import { attachmentListHtml } from "../src/core/attachmentTiles.js";
import { installCopyControls } from "../src/core/copyControls.js";
import { PREVIEW_MAX_BYTES } from "../src/core/attachmentViews.js";
import { MARKDOWN_MAX_BYTES } from "../src/core/documentPreview.js";
import { notifyError } from "../src/core/notify.js";
import { createThreadState, wireThreadAttachments } from "../src/core/thread.js";
import { fetchThreadAttachment } from "../src/core/threadAttachmentPages.js";

const UNSAID = "application/octet-stream";
const posted = (name, content, { mime = UNSAID, size } = {}) => {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : Uint8Array.from(content);
  return { name, path: `/store/${name}`, mime, size: size ?? bytes.length, bytes };
};
const encoded = (bytes) => {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
};

let files, reads, refuse, saved, blobs, state;
const call = async (_method, { path, offset, length }) => {
  reads.push({ path, offset });
  refuse?.();
  const { mime, bytes } = files.find((file) => file.path === path);
  return { path, offset, mime, size: bytes.length, content_b64: encoded(bytes.subarray(offset, offset + length)) };
};
const mount = (...posting) => {
  files = posting;
  document.body.innerHTML = `<div id="list">${attachmentListHtml(files)}</div>`;
  state = createThreadState();
  wireThreadAttachments(document.querySelector("#list"), (path, how) => fetchThreadAttachment(call, "entity", path, true, {}, how), state);
};
const tile = (name) => document.querySelector(`button[data-attachment-kind][data-attachment-path="/store/${name}"]`);
const dialog = () => document.querySelector(".thread-lightbox");
const inDialog = (selector) => dialog()?.querySelector(selector);
const shown = async (selector) => {
  await vi.waitFor(() => expect(inDialog(selector)).toBeTruthy());
  return inDialog(selector);
};
const press = (selector) => inDialog(selector).click();
const textOf = (blob) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.readAsText(blob);
});

beforeEach(() => {
  reads = [];
  refuse = null;
  saved = [];
  blobs = new Map();
  notifyError.mockClear();
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${blobs.size + 1}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
    if (this.download) saved.push({ name: this.download, blob: blobs.get(this.href) });
  });
});
afterEach(async () => {
  inDialog(".thread-lightbox-close")?.click();
  await vi.waitFor(() => expect(dialog()).toBeNull());
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("opening a document", () => {
  it("shows markdown rendered, and its source on a press", async () => {
    mount(posted("plan.md", "# The plan\n\n**Bold** move"));
    tile("plan.md").click();
    expect((await shown(".markdown h1")).textContent).toContain("The plan");
    expect(dialog().getAttribute("aria-label")).toBe("Markdown preview: plan.md");
    expect(inDialog(".attachment-document-name").textContent).toBe("plan.md");
    expect(inDialog(".attachment-document-size").textContent).toBe("25 B");
    expect(inDialog(".md-code-copy.attachment-document-action").hidden, "nothing to copy in a rendered view").toBe(true);

    press('[data-file-mode="source"]');
    expect(inDialog(".fsrc-code").textContent).toBe("# The plan");
    expect(inDialog('[data-file-mode="source"]').getAttribute("aria-selected")).toBe("true");
    expect(inDialog(".markdown").closest("[hidden]"), "the rendered view is put away").toBeTruthy();
    press('[data-file-mode="preview"]');
    expect(inDialog(".markdown").closest("[hidden]")).toBeNull();
  });

  it("shows HTML only inside the sandboxed shell", async () => {
    mount(posted("page.html", "<h1 id='x'>Hi</h1><script>window.pwned = 1</script>"));
    tile("page.html").click();
    const shell = await shown("iframe.fhtml-shell");
    expect(shell.getAttribute("sandbox")).toBe("allow-scripts");
    expect(shell.getAttribute("src")).toBe("/app/static/html-preview-shell-v2.html");
    expect(inDialog("iframe.fhtml-static").getAttribute("sandbox")).toBe("");
    expect(inDialog("#x")).toBeNull();
    press('[data-file-mode="source"]');
    expect(inDialog(".fsrc-code").textContent).toContain("<h1 id='x'>Hi</h1>");
    expect(window.pwned).toBeUndefined();
  });

  it("numbers and highlights code, and copies the whole of it", async () => {
    const uninstall = installCopyControls(document, { clipboard: () => ({ writeText }) });
    const writeText = vi.fn(async () => {});
    const source = Array.from({ length: 5000 }, (_, at) => `const line${at} = "<b>";`).join("\n");
    mount(posted("app.js", source));
    tile("app.js").click();
    await shown(".fsrc-ln");
    expect(inDialog(".fsrc .token.keyword").textContent).toBe("const");
    expect(inDialog(".fsrc b")).toBeNull();
    expect(inDialog(".file-mode-tray"), "code has one view").toBeNull();
    press(".md-code-copy");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(source));
    press(".md-code-wrap");
    expect(document.documentElement.hasAttribute("data-code-wrap")).toBe(true);
    press(".md-code-wrap");
    uninstall();
  });

  it("shows text as it was written, without line numbers", async () => {
    mount(posted("notes.txt", "one  <two>\n  three\n"));
    tile("notes.txt").click();
    expect((await shown(".attachment-text")).textContent).toBe("one  <two>\n  three\n");
    expect(inDialog(".fsrc-ln")).toBeNull();
  });

  it("steps between pictures and documents of one list, past what only downloads", async () => {
    mount(posted("a.png", [1], { mime: "image/png" }), posted("b.zip", [1]), posted("c.txt", "words"));
    tile("c.txt").click();
    await shown(".attachment-text");
    expect(inDialog(".thread-lightbox-count").textContent).toBe("2 of 2");
    press(".thread-lightbox-prev");
    await shown("img");
    expect(dialog().classList.contains("thread-lightbox-reading")).toBe(false);
    press(".thread-lightbox-next");
    await shown(".attachment-text");
    expect(dialog().classList.contains("thread-lightbox-reading")).toBe(true);
  });

  it("gives the focus back to the chip, and keeps the bytes for the next opening", async () => {
    mount(posted("c.txt", "words"));
    tile("c.txt").click();
    await shown(".attachment-text");
    press(".thread-lightbox-close");
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement).toBe(tile("c.txt"));
    tile("c.txt").click();
    await shown(".attachment-text");
    expect(reads).toHaveLength(1);
  });

  it("leaves the focus where it went while the preview was closing", async () => {
    mount(posted("a.txt", "one"));
    document.body.insertAdjacentHTML("beforeend", '<textarea id="next-chat"></textarea>');
    tile("a.txt").click();
    await shown(".thread-lightbox-close");
    press(".thread-lightbox-close");
    document.querySelector("#next-chat").focus();
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement.id).toBe("next-chat");
  });

  it("closes on Back", async () => {
    mount(posted("c.txt", "words"));
    tile("c.txt").click();
    await shown(".attachment-text");
    window.history.back();
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("leaves the arrow keys to the text while it is being read", async () => {
    mount(posted("a.txt", "one"), posted("b.txt", "two"));
    tile("a.txt").click();
    const body = await shown(".attachment-document-body");
    body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(inDialog(".thread-lightbox-count").textContent).toBe("1 of 2");
    inDialog(".thread-lightbox-close").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(inDialog(".thread-lightbox-count").textContent).toBe("2 of 2");
  });
});

describe("a file that is not what its name says", () => {
  it.each([
    ["invalid UTF-8", [0x68, 0x69, 0xff, 0xfe]],
    ["a cut-off character at the end", [0x68, 0xc3]],
    ["zero bytes", [0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]],
  ])("with %s offers only the download", async (_what, bytes) => {
    mount(posted("lies.txt", bytes));
    tile("lies.txt").click();
    const card = await shown(".media-card[data-media-phase='failed']");
    expect(card.textContent).toContain("This file can’t be previewed");
    expect(card.querySelector(".media-card-retry")).toBeNull();
    press(".thread-lightbox-download");
    await vi.waitFor(() => expect(saved.map(({ name }) => name)).toEqual(["lies.txt"]));
    expect(saved[0].blob.size).toBe(bytes.length);
  });
});

describe("a view that breaks on a file", () => {
  it("says so, and still offers the download", async () => {
    mount(posted("odd.txt", "Odd"));
    vi.spyOn(TextDecoder.prototype, "decode").mockReturnValue(5); // has no lines to draw
    tile("odd.txt").click();
    await shown(".media-card[data-media-phase='failed']");
    press(".thread-lightbox-download");
    await vi.waitFor(() => expect(saved.map(({ name }) => name)).toEqual(["odd.txt"]));
  });
});

describe("markdown too large to render", () => {
  it("opens whole, as its source, and says why", async () => {
    mount(posted("long.md", `# Long\n${"word ".repeat(MARKDOWN_MAX_BYTES / 5)}`));
    tile("long.md").click();
    await shown(".fsrc-ln");
    expect(inDialog(".attachment-document-notice").textContent).toBe("This file is too large to show formatted, so this is its source.");
    expect(inDialog(".file-mode-tray")).toBeNull();
    expect(inDialog(".markdown")).toBeNull();
  });
});

describe("a file over the limit", () => {
  // Cut inside a two-byte character, which must not read as a broken file.
  const big = () => posted("big.md", `# Big\n${"a".repeat(PREVIEW_MAX_BYTES - 7)}é${"b".repeat(1_000_000)} tail`);

  it("reads only its first part, shows that as source and says so", async () => {
    mount(big());
    tile("big.md").click();
    await shown(".fsrc-ln");
    expect(reads).toHaveLength(1);
    expect(inDialog(".attachment-document-notice").textContent).toBe("Showing the first 1.0 MB of 2.0 MB. Download the file to see all of it.");
    expect(inDialog(".file-mode-tray")).toBeNull();
    expect(inDialog(".markdown")).toBeNull();
  });

  it("downloads the whole file, once", async () => {
    const file = big();
    mount(file);
    tile("big.md").click();
    await shown(".fsrc-ln");
    press(".thread-lightbox-download");
    press(".thread-lightbox-download");
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].blob.size).toBe(file.bytes.length);
    expect((await textOf(saved[0].blob)).endsWith("b tail")).toBe(true);
    expect(inDialog(".fsrc-ln"), "the preview stays").toBeTruthy();
  });

  it("says when the rest could not be fetched", async () => {
    mount(big());
    tile("big.md").click();
    await shown(".fsrc-ln");
    refuse = () => { throw new Error("The file could not be read"); };
    press(".thread-lightbox-download");
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not download big.md", "The file could not be read"));
    expect(inDialog(".thread-lightbox-download").hasAttribute("aria-busy")).toBe(false);
  });

  it("cuts a whole file too, when nothing said how big it was", async () => {
    const file = big();
    mount({ ...file, size: 0 });
    tile("big.md").click();
    await shown(".attachment-document-notice:not([hidden])");
    expect(inDialog(".markdown")).toBeNull();
  });
});

describe("a document whose computer is away", () => {
  it("waits, and opens once the computer is back", async () => {
    mount(posted("c.txt", "words"));
    refuse = () => { throw new Error("your device went offline"); };
    tile("c.txt").click();
    await shown(".media-card[data-media-phase='waiting']");
    refuse = null;
    state.retryDeferredAttachments();
    await shown(".attachment-text");
  });

  it("offers Retry after a refusal", async () => {
    mount(posted("c.txt", "words"));
    refuse = () => { throw new Error("The disk is on fire"); };
    tile("c.txt").click();
    const retry = await shown(".media-card-retry");
    refuse = null;
    retry.click();
    await shown(".attachment-text");
  });
});
