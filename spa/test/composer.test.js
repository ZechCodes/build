// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  ATTACHMENT_MAX_BYTES,
  LARGE_PASTE_CHARS,
  composerHtml,
  fileDropTargetAt,
  fileDropTargetWithin,
  formatAttachmentSize,
  mountComposerAttachments,
  paintPrimaryButton,
  pasteIntent,
  sendControlHtml,
} from "../src/core/composer.js";
import { transferFile } from "../src/core/fileTransfer.js";
import { createChatRepository } from "../src/core/chatRepository.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { readUiRecord } from "../src/core/localUiStore.js";
import { previewRemove, removeTile, tileName, tileNames, tileNote } from "./composerTiles.js";

const IDS = { input: "ti", send: "ts", hint: "th" };
const MARKUP_IDS = { inputId: "ti", sendId: "ts", hintId: "th", placeholder: "Say something…" };

const mount = (options = {}) => {
  document.body.innerHTML = `<div id="host">${composerHtml({ ...MARKUP_IDS, attachable: true })}</div>`;
  const host = document.querySelector("#host");
  const uploads = [];
  const controller = mountComposerAttachments(host, {
    ids: IDS,
    upload: (file, contentBase64) => {
      uploads.push({ file, contentBase64 });
      return Promise.resolve({
        name: file.name,
        path: `.build/attachments/abc-${file.name}`,
        mime: file.type || "application/octet-stream",
        size: file.size,
      });
    },
    ...options,
  });
  return { host, controller, uploads };
};

const pasteOf = (data) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  event.clipboardData = { files: [], items: [], getData: () => "", ...data };
  return event;
};

const fileItem = (file) => ({ kind: "file", type: file.type, getAsFile: () => file });

const dragOf = (kind, { files = [], types = ["Files"] } = {}) => {
  const event = new Event(kind, { bubbles: true, cancelable: true });
  event.dataTransfer = { files, items: [], types };
  return event;
};

const dropOf = (files) => dragOf("drop", { files });

/** Resolve every microtask the FileReader + upload chain queues. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("what a paste means", () => {
  it("hands a short paste back to the browser untouched", () => {
    expect(pasteIntent({ files: [], items: [], getData: () => "one line" })).toEqual({
      files: [],
      asFile: null,
    });
  });

  it("turns a wall of text into a file, because a composer is not a document", () => {
    const wall = "x".repeat(LARGE_PASTE_CHARS + 1);
    expect(pasteIntent({ files: [], items: [], getData: () => wall })).toEqual({
      files: [],
      asFile: wall,
    });
  });

  it("takes the files when the clipboard holds any, whatever text rides along", () => {
    const png = new File(["png"], "screenshot.png", { type: "image/png" });
    const intent = pasteIntent({ files: [png], items: [], getData: () => "screenshot.png" });
    expect(intent.files).toEqual([png]);
    expect(intent.asFile).toBe(null);
  });

  it("keeps the distinct file in a mixed clipboard with identical file metadata", () => {
    const options = { type: "image/png", lastModified: 1700000000000 };
    const one = new File(["one"], "image.png", options);
    const two = new File(["two"], "image.png", options);
    const intent = pasteIntent({
      files: [one],
      items: [fileItem(one), fileItem(two)],
    });
    expect(intent.files).toHaveLength(2);
    expect(intent.files[0]).toBe(one);
    expect(intent.files[1]).toBe(two);
  });

  it("keeps two different files pasted together", () => {
    const one = new File(["a"], "a.png", { type: "image/png" });
    const two = new File(["bb"], "b.png", { type: "image/png" });
    const intent = pasteIntent({
      files: [one],
      items: [{ kind: "file", type: "image/png", getAsFile: () => two }],
      getData: () => "",
    });
    expect(intent.files).toEqual([one, two]);
  });

  it("finds an image pasted as a clipboard item rather than a file", () => {
    const png = new File(["png"], "image.png", { type: "image/png" });
    const intent = pasteIntent({
      files: [],
      items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
      getData: () => "",
    });
    expect(intent.files).toEqual([png]);
  });
});

describe("attaching", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it.each(["files", "items", "mixed"])("uploads the pasted images exposed through %s", async (source) => {
    const options = { type: "image/png", lastModified: 1700000000000 };
    const one = new File(["one"], "image.png", options);
    const two = new File(["two"], "image.png", options);
    const data = {
      files: source === "items" ? [] : [one],
      items: source === "files" ? [] : [fileItem(one), fileItem(two)],
      getData: () => "image.png",
    };
    const { host, controller, uploads } = mount();
    const event = pasteOf(data);
    const input = host.querySelector("#ti");
    input.dispatchEvent(event);
    const expected = source === "files" ? ["one"] : ["one", "two"];

    expect(event.defaultPrevented).toBe(true);
    expect(input.value).toBe("");
    expect(host.querySelectorAll(".composer-chip")).toHaveLength(expected.length);
    await vi.waitFor(() => expect(controller.attachments()).toHaveLength(expected.length));
    expect(uploads.map(({ contentBase64 }) => atob(contentBase64)).sort()).toEqual(expected);
  });

  it("keeps a huge paste out of the textarea and sends it as a file", async () => {
    const { host, controller, uploads } = mount();
    const input = host.querySelector("#ti");
    const wall = "y".repeat(LARGE_PASTE_CHARS + 40);

    const event = pasteOf({ getData: () => wall });
    input.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(input.value).toBe("");
    expect(uploads).toHaveLength(1);
    expect(uploads[0].file.name).toBe("pasted-text-1.txt");
    expect(atob(uploads[0].contentBase64)).toBe(wall);
    expect(controller.attachments()).toHaveLength(1);
    expect(tileNames(host)).toEqual(["pasted-text-1.txt"]);
  });

  it("attaches a dropped file and clears the drop state", async () => {
    const { host, controller } = mount();
    const png = new File(["binary"], "diagram.png", { type: "image/png" });

    host.dispatchEvent(dragOf("dragover"));
    expect(host.querySelector(".composer").classList.contains("is-dropping")).toBe(true);

    host.dispatchEvent(dropOf([png]));
    await settle();

    expect(host.querySelector(".composer").classList.contains("is-dropping")).toBe(false);
    expect(controller.attachments().map((a) => a.name)).toEqual(["diagram.png"]);
  });

  it("finds a mounted drop target in the conversation or at a composer control", () => {
    const { host } = mount();
    const composer = host.querySelector(".composer");
    const target = fileDropTargetWithin(document.body);

    expect(target.element).toBe(composer);
    expect(fileDropTargetAt(host.querySelector("#tiattach button"))).toBe(target);
    expect(fileDropTargetAt(document.body)).toBeNull();
    host.hidden = true;
    expect(fileDropTargetWithin(document.body)).toBeNull();
    expect(fileDropTargetAt(composer)).toBeNull();
    host.hidden = false;
    host.remove();
    expect(fileDropTargetAt(composer)).toBeNull();
  });

  it("puts a handled drop in the existing tray once and focuses the draft at its original selection", async () => {
    const { host, controller, uploads } = mount();
    const input = host.querySelector("#ti");
    input.value = "Keep my draft";
    input.setSelectionRange(1, 5);
    const target = fileDropTargetWithin(host);
    expect(target.setHighlight(true)).toBe(true);
    expect(target.element.classList.contains("is-dropping")).toBe(true);
    host.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      target.drop(event.dataTransfer.files);
    }, { capture: true, once: true });

    input.dispatchEvent(dropOf([new File(["saved"], "saved.txt")]));

    expect(target.element.classList.contains("is-dropping")).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("Keep my draft");
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 5]);
    await vi.waitFor(() => expect(controller.attachments()).toHaveLength(1));
    expect(uploads).toHaveLength(1);
  });

  it.each(["paused", "read-only", "disabled"])("reports a file drop refused by a %s composer", async (mode) => {
    const onError = vi.fn();
    const { host, controller, uploads } = mount({ onError, accepting: () => mode !== "paused" });
    const input = host.querySelector("#ti");
    input.readOnly = mode === "read-only";
    input.disabled = mode === "disabled";
    const target = fileDropTargetWithin(host);
    const event = dropOf([new File(["file"], "file.txt")]);

    expect(target.setHighlight(true)).toBe(false);
    input.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.lastCall[0]).toMatch(/attach/i);
    expect(document.activeElement).not.toBe(input);
    expect(controller.isEmpty()).toBe(true);
    await settle();
    expect(uploads).toHaveLength(0);
  });

  it("leaves a non-file drag and drop over the composer to the browser", () => {
    const { host, controller } = mount();
    const transfer = { types: ["text/plain"] };
    for (const kind of ["dragenter", "dragover", "drop"]) {
      const event = dragOf(kind, transfer);
      host.querySelector("#ti").dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(host.querySelector(".composer").classList.contains("is-dropping")).toBe(false);
    }
    expect(controller.isEmpty()).toBe(true);
  });

  it("refuses a file past the limit before spending time reading it", async () => {
    const errors = [];
    const { host, controller, uploads } = mount({ onError: (message) => errors.push(message) });
    const huge = new File(["x"], "huge.bin");
    Object.defineProperty(huge, "size", { value: ATTACHMENT_MAX_BYTES + 1 });

    host.dispatchEvent(dropOf([huge]));
    await settle();

    expect(uploads).toHaveLength(0);
    expect(controller.attachments()).toEqual([]);
    expect(errors.join(" ")).toContain("huge.bin");
  });

  it("starts a 1 GiB upload without reading it inline and cancels it through the chip", async () => {
    const file = { name: "recording.mov", size: 1024 ** 3, type: "video/quicktime" };
    const upload = vi.fn(() => new Promise(() => {}));
    const { host, controller } = mount({ upload });
    controller.addFiles([file]);
    await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
    const [sent, base64, transfer] = upload.mock.calls[0];
    expect(sent).toBe(file);
    expect(base64).toBeUndefined();
    const chip = host.querySelector(".composer-chip.uploading");
    chip.click();
    transfer.onProgress(file.size / 4);
    expect(chip.textContent).toContain("25%");
    expect(document.querySelector(".composer-file-note").textContent).toContain("25%");
    const cancel = document.querySelector('[data-file-action="remove"]');
    expect(cancel.textContent).toBe("Cancel");
    cancel.click();
    expect(transfer.signal.aborted).toBe(true);
    expect(controller.isEmpty()).toBe(true);
  });

  it.each(["remove", "clear", "retry"])("keeps a failed partial until the user chooses %s", async action => {
    vi.useFakeTimers();
    try {
      const file = { name: "clip.mov", size: 6 * 1024 ** 2, type: "video/quicktime" };
      const draft = "Keep my message";
      const key = crypto.randomUUID();
      const callRpc = vi.fn(async (method, input) => {
        if (method === "fs.uploadAbort") return {};
        if (input.resume_only) return { upload_id: "held" };
        throw new Error("session closed");
      });
      callRpc.uploadParameters = vi.fn(async params => ({ ...params, resume_key: key }));
      const params = { attachment: { project_id: "project" }, name: file.name, size: file.size };
      const { host, controller } = mount({
        upload: (file, _, transfer) => transferFile(file, params, { ...transfer, callRpc }),
      });
      host.querySelector("#ti").value = draft;
      controller.addFiles([file]);
      await vi.advanceTimersByTimeAsync(65_000);
      expect(controller.hasFailed()).toBe(true);
      expect(callRpc).toHaveBeenCalledTimes(9);
      const tile = host.querySelector(".composer-chip.failed");
      if (action === "retry") {
        callRpc.mockResolvedValueOnce({ completed: { ...file, path: "saved" } });
        tile.click();
        document.querySelector('[data-file-action="retry"]').click();
        await vi.advanceTimersByTimeAsync(1);
        expect(controller.attachments()[0].path).toBe("saved");
        expect(callRpc.uploadParameters).toHaveBeenCalledOnce();
        controller.clear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(callRpc).toHaveBeenLastCalledWith("fs.uploadBegin", { ...params, resume_key: key });
      } else {
        if (action === "remove") removeTile(tile);
        else controller.clear();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(callRpc.mock.calls.slice(9)).toEqual([
          ["fs.uploadBegin", { ...params, resume_key: key, resume_only: true }],
          ["fs.uploadAbort", { upload_id: "held" }],
        ]);
      }
      expect(host.querySelector("#ti").value).toBe(draft);
      expect(controller.isEmpty()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("drops an attachment the reviewer removed", async () => {
    const { host, controller } = mount();
    host.dispatchEvent(dropOf([new File(["a"], "a.txt"), new File(["b"], "b.txt")]));
    await settle();

    removeTile(host.querySelector(".composer-chip"));
    expect(controller.attachments().map((a) => a.name)).toEqual(["b.txt"]);
    expect(host.querySelectorAll(".composer-chip")).toHaveLength(1);
  });

  it("reports a failed chip until it is removed, even with a ready file", async () => {
    const { host, controller } = mount({
      upload: (file) =>
        file.name === "bad.txt"
          ? Promise.reject(new Error("relay down"))
          : Promise.resolve({ name: file.name, path: `.build/attachments/x-${file.name}`, mime: "text/plain", size: 1 }),
    });

    host.dispatchEvent(dropOf([new File(["a"], "bad.txt"), new File(["b"], "good.txt")]));
    await settle();

    expect(controller.attachments().map((a) => a.name)).toEqual(["good.txt"]);
    expect(tileName(host.querySelector(".composer-chip.failed"))).toBe("bad.txt");
    expect(controller.busy()).toBe(false);
    expect(controller.hasFailed()).toBe(true);
    removeTile(host.querySelector(".composer-chip.failed"));
    expect(controller.hasFailed()).toBe(false);
    expect(controller.attachments().map((a) => a.name)).toEqual(["good.txt"]);
  });

  describe("a staged picture", () => {
    const png = (name = "shot.png") => new File(["png"], name, { type: "image/png" });
    const lightbox = () => document.querySelector(".thread-lightbox");
    // jsdom has no object URLs.
    beforeEach(() => {
      URL.createObjectURL = vi.fn(() => "blob:shot");
      URL.revokeObjectURL = vi.fn();
    });
    afterEach(() => {
      delete URL.createObjectURL;
      delete URL.revokeObjectURL;
    });
    const popover = () => document.querySelector(".composer-file-popover");
    const closeLightbox = async () => {
      document.querySelector(".thread-lightbox-close").click();
      await vi.waitFor(() => expect(lightbox()).toBeNull());
    };

    it("opens its preview on one press and gives the focus back", async () => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png()]));
      await settle();
      const tile = host.querySelector(".composer-chip");

      tile.click();
      expect(lightbox().getAttribute("aria-label")).toBe("Image preview: shot.png");
      expect(popover()).toBeNull();
      await vi.waitFor(() => expect(lightbox().querySelector("img").src).toBe("blob:shot"));
      expect(URL.createObjectURL.mock.calls[0][0].name).toBe("shot.png");
      await closeLightbox();
      expect(document.activeElement).toBe(tile);
      expect(controller.attachments()).toHaveLength(1);
    });

    it("falls back to the picture icon when its bytes cannot be opened", async () => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png()]));
      await settle();
      host.querySelector("img.composer-chip-thumb").dispatchEvent(new Event("error"));

      const tile = host.querySelector(".composer-chip");
      expect(tile.querySelector("img")).toBeNull();
      expect(tile.querySelector(".composer-chip-glyph")).not.toBeNull();
      expect(tile.getAttribute("aria-label")).toContain("This picture can’t be opened");
      expect(controller.attachments()).toHaveLength(1);
    });

    const closed = () => vi.waitFor(() => expect(lightbox()).toBeNull());
    const names = (controller) => controller.attachments().map((a) => a.name);
    const field = (host) => host.querySelector("#ti");

    it("has no control beside its tile", async () => {
      const { host } = mount();
      host.dispatchEvent(dropOf([png("one.png"), png("two.png")]));
      await settle();
      expect([...host.querySelectorAll(".composer-tray button")].map(tileName)).toEqual(["one.png", "two.png"]);
    });

    it("is removed from its preview, alone, and the field takes the focus", async () => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png("one.png"), png("two.png"), png("three.png")]));
      await settle();
      host.querySelectorAll(".composer-chip")[1].click();
      expect(previewRemove().getAttribute("aria-label")).toBe("Remove two.png");
      previewRemove().click();
      previewRemove()?.click();
      expect(names(controller)).toEqual(["one.png", "three.png"]);
      await closed();
      expect(names(controller)).toEqual(["one.png", "three.png"]);
      expect(document.activeElement).toBe(field(host));
    });

    it.each([
      ["Close", () => document.querySelector(".thread-lightbox-close").click()],
      ["Escape", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
      ["the backdrop", () => document.querySelector(".modal-scrim").click()],
    ])("stays staged when %s closes its preview", async (_way, close) => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png()]));
      await settle();
      host.querySelector(".composer-chip").click();
      close();
      await closed();
      expect(names(controller)).toEqual(["shot.png"]);
    });

    it.each([
      ["lands", (upload) => upload.resolve({ name: "one.png", path: "p", mime: "image/png", size: 3 })],
      ["fails", (upload) => upload.reject(new Error("relay down"))],
    ])("is still the one removed when its upload %s under the preview", async (_how, finish) => {
      const uploads = {};
      const { host, controller } = mount({
        upload: (file) => new Promise((resolve, reject) => { uploads[file.name] = { resolve, reject }; }),
      });
      host.dispatchEvent(dropOf([png("one.png"), png("two.png")]));
      await settle();
      host.querySelector(".composer-chip").click();
      finish(uploads["one.png"]);
      await settle();
      previewRemove().click();
      await closed();
      expect(tileNames(host)).toEqual(["two.png"]);
      expect(controller.hasFailed()).toBe(false);
      expect(document.activeElement).toBe(field(host));
    });

    it("does not come back when its upload lands after it was removed", async () => {
      let land;
      const { host, controller } = mount({ upload: () => new Promise((resolve) => { land = resolve; }) });
      host.dispatchEvent(dropOf([png()]));
      await settle();
      host.querySelector(".composer-chip").click();
      previewRemove().click();
      land({ name: "shot.png", path: "p", mime: "image/png", size: 3 });
      await settle();
      await closed();
      expect(controller.isEmpty()).toBe(true);
    });

    it("takes its preview with it when the draft is sent", async () => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png()]));
      await settle();
      host.querySelector(".composer-chip").click();
      controller.clear();
      await closed();
    });

    it.each([
      ["its composer was drawn again", (host) => host.replaceChildren()],
      ["its composer was locked", (host) => { host.querySelector(".composer-chip").disabled = true; }],
    ])("is left alone when %s under the preview", async (_why, change) => {
      const { host, controller } = mount();
      host.dispatchEvent(dropOf([png()]));
      await settle();
      host.querySelector(".composer-chip").click();
      change(host);
      previewRemove().click();
      await closed();
      expect(names(controller)).toEqual(["shot.png"]);
    });

    it("stays open while its upload settles, then focuses the tile drawn since", async () => {
      let land;
      const { host } = mount({ upload: () => new Promise((resolve) => { land = resolve; }) });
      host.dispatchEvent(dropOf([png()]));
      await settle();
      const uploading = host.querySelector(".composer-chip.uploading");
      uploading.click();
      land({ name: "shot.png", path: "p", mime: "image/png", size: 3 });
      await settle();

      expect(lightbox()).not.toBeNull();
      expect(uploading.isConnected).toBe(false);
      await closeLightbox();
      expect(document.activeElement).toBe(host.querySelector(".composer-chip.ready"));
    });

    it("keeps the error, retry and removal together when its upload failed", async () => {
      const { host, controller } = mount({ upload: () => Promise.reject(new Error("relay down")) });
      host.dispatchEvent(dropOf([png()]));
      await settle();
      const tile = host.querySelector(".composer-chip.failed");

      expect(tileNote(tile)).toBe("relay down");
      tile.click();
      const actions = [...document.querySelectorAll(".composer-file-popover:not([inert]) [data-file-action]")];
      expect(actions.map((button) => button.textContent)).toEqual(["Preview", "Try again", "Remove"]);

      actions[0].click();
      expect(previewRemove().getAttribute("aria-label")).toBe("Remove shot.png");
      previewRemove().click();
      await closed();
      expect(host.querySelector("#ti")).toBe(document.activeElement);
      expect(controller.isEmpty()).toBe(true);
    });
  });

  it.each(["notes.txt", "clip.mp4"])("still opens the popover for %s", async (name) => {
    const { host } = mount();
    host.dispatchEvent(dropOf([new File(["x"], name, { type: name.endsWith("mp4") ? "video/mp4" : "text/plain" })]));
    await settle();
    const tile = host.querySelector(".composer-chip");
    tile.click();
    expect(document.querySelector(".composer-file-popover")).not.toBeNull();
    expect(document.querySelector(".thread-lightbox")).toBeNull();
  });

  it("is busy until every upload has landed", async () => {
    let release;
    const { host, controller } = mount({
      upload: (file) =>
        new Promise((resolve) => {
          release = () => resolve({ name: file.name, path: "p", mime: "text/plain", size: 1 });
        }),
    });

    host.dispatchEvent(dropOf([new File(["a"], "slow.txt")]));
    await settle();
    expect(controller.busy()).toBe(true);
    expect(host.querySelector(".composer-chip.uploading")).toBeTruthy();

    release();
    await settle();
    expect(controller.busy()).toBe(false);
  });

  it("survives the thread repainting underneath it", async () => {
    // The surfaces rebuild the whole timeline on their poll, so a tray that
    // lived only in the DOM would drop the reviewer's files mid-sentence.
    let pending = [];
    const options = {
      readAttachments: () => pending,
      writeAttachments: (next) => {
        pending = next;
      },
    };
    const first = mount(options);
    first.host.dispatchEvent(dropOf([new File(["a"], "kept.png", { type: "image/png" })]));
    await settle();
    expect(first.controller.attachments()).toHaveLength(1);

    const second = mount(options);
    expect(second.controller.attachments().map((a) => a.name)).toEqual(["kept.png"]);
    expect(second.host.querySelectorAll(".composer-chip")).toHaveLength(1);
  });

  it("persists an upload that completes after the composer remounts", async () => {
    let release;
    const repository = createChatRepository({ scope: { key: "device-a" }, call: vi.fn() });
    const chat = repository.controller({ entityId: "run-1", agentId: "agent-1", conversationId: "thread-1" });
    const upload = (file) => new Promise((resolve) => {
      release = () => resolve({ name: file.name, path: "stored/slow.txt", mime: "text/plain", size: 1 });
    });
    const first = mount({ ...chat.bindDraft(), upload });
    first.host.dispatchEvent(dropOf([new File(["a"], "slow.txt")]));
    await settle();
    expect(chat.readAttachments()[0].status).toBe("uploading");

    mount({ ...chat.bindDraft(), upload });
    release();
    await settle();

    expect(chat.readAttachments()[0].status).toBe("ready");
    expect(chat.readAttachments()[0].descriptor.path).toBe("stored/slow.txt");
  });

  it("keeps an active upload through its own cache readback and accepts completion", async () => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
    let release;
    const repository = createChatRepository({ scope: { deviceId: "device-held-upload" }, call: vi.fn() });
    const chat = repository.controller({ entityId: "run-1", agentId: "agent-1", conversationId: "thread-1" });
    const announced = vi.fn();
    chat.subscribe(announced);
    const { host } = mount({
      ...chat.bindDraft(),
      upload: (file) => new Promise((resolve) => {
        release = () => resolve({ name: file.name, path: "stored/held.txt", mime: "text/plain", size: 1 });
      }),
    });
    host.dispatchEvent(dropOf([new File(["a"], "held.txt", { type: "text/plain" })]));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const address = { deviceId: "device-held-upload", entityId: "thread-1", kind: "ui-draft", sub: "chat:agent:run-1:agent-1" };
    await vi.waitFor(async () => expect((await readUiRecord(address))?.value.attachments[0].status).toBe("failed"));
    await vi.waitFor(() => expect(announced).toHaveBeenCalled());
    expect(chat.readAttachments()[0]).toMatchObject({ name: "held.txt", status: "uploading" });
    expect(chat.readAttachments()[0].pending).toBeInstanceOf(Promise);
    release();
    await vi.waitFor(() => expect(chat.readAttachments()[0].status).toBe("ready"));
    await vi.waitFor(async () => expect((await readUiRecord(address))?.value.attachments[0].status).toBe("ready"));
    repository.dispose();
  });

  it("does not let an old upload completion replace a newer attachment draft", async () => {
    let release;
    const repository = createChatRepository({ scope: { key: "device-a" }, call: vi.fn() });
    const chat = repository.controller({ entityId: "run-1", agentId: "agent-1", conversationId: "thread-1" });
    const first = mount({
      ...chat.bindDraft(),
      upload: (file) => new Promise((resolve) => {
        release = () => resolve({ name: file.name, path: "stored/old.txt", mime: "text/plain", size: 1 });
      }),
    });
    first.host.dispatchEvent(dropOf([new File(["a"], "old.txt")]));
    await settle();
    chat.writeAttachments([{ name: "new.txt", path: "stored/new.txt", status: "ready" }]);

    release();
    await settle();

    expect(chat.readAttachments().map((entry) => entry.name)).toEqual(["new.txt"]);
  });
});

describe("size for a human", () => {
  it("reads at a glance", () => {
    expect(formatAttachmentSize(0)).toBe("0 B");
    expect(formatAttachmentSize(999)).toBe("999 B");
    expect(formatAttachmentSize(2048)).toBe("2 KB");
    expect(formatAttachmentSize(1_500_000)).toBe("1.5 MB");
  });
});

describe("the primary button", () => {
  // The icon eases in when Send becomes Stop, never as the page first paints.
  it("marks the button as swapped only when a painted action changes", () => {
    const host = document.createElement("div");
    host.innerHTML = sendControlHtml({ sendId: "s" });
    const button = host.firstElementChild;
    const send = { action: "send", label: "Send message", disabled: true };
    paintPrimaryButton(button, send);
    expect(button.dataset.swapped).toBeUndefined();
    expect(button.disabled).toBe(true);
    paintPrimaryButton(button, { action: "stop-agent", label: "Stop agent", disabled: false });
    expect(button.dataset.swapped).toBe("");
    expect(button.getAttribute("aria-label")).toBe("Stop agent");
    expect(button.innerHTML).toContain("lucide-square");
    expect(host.firstElementChild).toBe(button);
  });
});
