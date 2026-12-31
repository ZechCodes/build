/** @vitest-environment jsdom */
// Saving a posted attachment (#353): the Download in the lightbox saves the
// item showing, whenever its bytes arrive, and a file's chip saves in one
// press. Neither saves what the reader has moved on from, and neither leaves
// a rejection unhandled.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));

import { safeDownloadName } from "../src/core/attachmentDownload.js";
import { attachmentListHtml } from "../src/core/attachmentTiles.js";
import { notifyError } from "../src/core/notify.js";
import { createThreadState, wireThreadAttachments } from "../src/core/thread.js";
import { openAttachmentLightbox } from "../src/core/threadAttachmentLightbox.js";
import { motionBeat, recordAnimations, settleMotion, stopRecordingAnimations } from "./motionRecorder.js";

const SHOT = { name: "before.png", path: "/store/aa-before.png", mime: "image/png", size: 3, text: "one" };
const CLIP = { name: "drag.mp4", path: "/store/bb-drag.mp4", mime: "video/mp4", size: 3, text: "two" };
const MEMO = { name: "memo.m4a", path: "/store/cc-memo.m4a", mime: "audio/mp4", size: 5, text: "three" };
const FILES = [SHOT, CLIP, MEMO];

let saved, blobs, load;

const answerFor = (path) => {
  const { mime, size, text } = FILES.find((file) => file.path === path);
  // Two pages, so a download that saved only one of them would show.
  return { mime, size, pages: [btoa(text.slice(0, 1)), btoa(text.slice(1))] };
};
const deferred = () => {
  let settle;
  const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  return { promise, ...settle };
};
const turn = () => new Promise((resolve) => setTimeout(resolve, 5));
const lightbox = () => document.querySelector(".thread-lightbox");
const downloadButton = () => lightbox().querySelector(".thread-lightbox-download");
const media = (tag) => lightbox()?.querySelector(`.thread-lightbox-stage ${tag}`);
const savedFiles = () => Promise.all(saved.map(async ({ name, blob }) => ({ name, type: blob.type, text: await textOf(blob) })));
const textOf = (blob) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.readAsText(blob);
});

let state;
const mountList = (files = FILES, options) => {
  document.body.innerHTML = `<div id="list">${attachmentListHtml(files)}</div>`;
  const root = document.querySelector("#list");
  state = createThreadState();
  wireThreadAttachments(root, load, state, options);
  return root;
};

beforeEach(() => {
  saved = [];
  blobs = new Map();
  notifyError.mockClear();
  load = vi.fn(async (path) => answerFor(path));
  let count = 0;
  URL.createObjectURL = (blob) => {
    const url = `blob:test/${++count}`;
    blobs.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = (url) => blobs.delete(url);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
    saved.push({ name: this.download, blob: blobs.get(this.href) });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("the name a download is saved under", () => {
  it.each([
    ["before.png", "before.png"],
    ["Büro plan 2.pdf", "Büro plan 2.pdf"],
    [".env.example", ".env.example"],
    ["../../etc/passwd", "passwd"],
    ["C:\\temp\\report.pdf", "report.pdf"],
    ["invoice\u202Egnp.exe", "invoicegnp.exe"],
    ["line\nbreak.txt", "linebreak.txt"],
    ["..", "attachment"],
    ["", "attachment"],
    [undefined, "attachment"],
  ])("%j is saved as %j", (name, expected) => {
    expect(safeDownloadName(name)).toBe(expected);
  });
});

describe("Download in a posted attachment's preview", () => {
  it("saves the item showing, before and after a step, and stays open", async () => {
    mountList().querySelector("button.thread-attachment-preview").click();
    await vi.waitFor(() => expect(media("img")).toBeTruthy());
    expect(downloadButton().getAttribute("aria-label")).toBe("Download before.png");
    expect(downloadButton().textContent.trim()).toBe("Download");
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));

    lightbox().querySelector(".thread-lightbox-next").click();
    expect(downloadButton().getAttribute("aria-label")).toBe("Download drag.mp4");
    await vi.waitFor(() => expect(media("video")).toBeTruthy());
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(2));

    expect(await savedFiles()).toEqual([
      { name: "before.png", type: "image/png", text: "one" },
      { name: "drag.mp4", type: "video/mp4", text: "two" },
    ]);
    expect(media("video")).toBeTruthy();
    expect(load.mock.calls.filter(([path]) => path === SHOT.path), "the held bytes are reused").toHaveLength(1);
  });

  it("waits for a slow item and saves it once, however often it is pressed", async () => {
    const slow = deferred();
    load = vi.fn(() => slow.promise);
    mountList([SHOT]).querySelector("button.thread-attachment-preview").click();
    downloadButton().click();
    downloadButton().click();
    await turn();
    expect(saved).toHaveLength(0);
    expect(downloadButton().getAttribute("aria-busy")).toBe("true");

    slow.resolve(answerFor(SHOT.path));
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    await turn();
    expect(await savedFiles()).toEqual([{ name: "before.png", type: "image/png", text: "one" }]);
    expect(downloadButton().hasAttribute("aria-busy")).toBe(false);
  });

  it.each([
    ["stepping on", () => lightbox().querySelector(".thread-lightbox-next").click()],
    ["closing", () => lightbox().querySelector(".thread-lightbox-close").click()],
  ])("drops a download still waiting on %s", async (_label, moveOn) => {
    const slow = deferred();
    load = vi.fn((path) => (path === SHOT.path ? slow.promise : Promise.resolve(answerFor(path))));
    mountList().querySelector("button.thread-attachment-preview").click();
    downloadButton().click();
    moveOn();
    slow.resolve(answerFor(SHOT.path));
    await turn();
    expect(saved).toHaveLength(0);
    expect(lightbox()?.querySelector("[aria-busy]") ?? null).toBeNull();
  });

  describe("while the preview is still animating away", () => {
    let animations;
    beforeEach(() => { animations = recordAnimations(); });
    // A case that fails halfway leaves its exit in the shared motion queue.
    afterEach(async () => {
      await settleMotion();
      stopRecordingAnimations();
    });

    const dismissals = [
      ["Close", () => lightbox().querySelector(".thread-lightbox-close").click()],
      ["Escape", () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
      ["a press on the backdrop", () => lightbox().parentElement.click()],
    ];
    const answers = [
      ["arrives", (slow) => slow.resolve(answerFor(SHOT.path))],
      ["fails", (slow) => slow.reject(new Error("Connection lost"))],
    ];
    const cases = dismissals.flatMap(([how, dismiss]) => answers.map(([outcome, answer]) => [how, outcome, dismiss, answer]));

    it.each(cases)("%s drops a waiting download whose file then %s", async (_how, _outcome, dismiss, answer) => {
      const slow = deferred();
      load = vi.fn(() => slow.promise);
      mountList([SHOT]).querySelector("button.thread-attachment-preview").click();
      await settleMotion();
      downloadButton().click();
      expect(downloadButton().getAttribute("aria-busy")).toBe("true");

      const opened = animations.length;
      dismiss();
      await motionBeat();
      const exits = animations.slice(opened);
      expect(exits.length, "the exit is under way").toBeGreaterThan(0);
      const stage = lightbox().querySelector(".thread-lightbox-stage").innerHTML;

      answer(slow);
      await turn();
      expect(exits.some((run) => run.over), "and has not finished").toBe(false);
      expect(saved).toHaveLength(0);
      expect(lightbox().querySelector(".thread-lightbox-stage").innerHTML, "nor does the stage change").toBe(stage);

      await settleMotion();
      expect(lightbox()).toBeNull();
      expect(saved).toHaveLength(0);
    });
  });

  it("saves nothing for an item that will not load, and a later press asks again", async () => {
    let refuse = true;
    const source = vi.fn(async () => {
      if (refuse) throw new Error("Connection lost");
      return { pages: [btoa("o"), btoa("ne")], mime: "image/png" };
    });
    openAttachmentLightbox([{ path: "/store/a.png", kind: "image", name: "a.png", source }], 0, { downloadable: true });
    const note = () => lightbox().querySelector(".media-card-state")?.textContent;
    await vi.waitFor(() => expect(note()).toBe("Could not be loaded"));
    downloadButton().click();
    await vi.waitFor(() => expect(source).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(note()).toBe("Could not be loaded"));
    expect(saved).toHaveLength(0);
    expect(downloadButton().hasAttribute("aria-busy")).toBe(false);

    refuse = false;
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await savedFiles()).toEqual([{ name: "a.png", type: "image/png", text: "one" }]);
    expect(media("img")).toBeTruthy();
  });

  it("shows the card for bytes it cannot show, and still saves them", async () => {
    const source = vi.fn(async () => ({ pages: [btoa("one")], mime: "image/png" }));
    openAttachmentLightbox([{ path: "/store/a.png", kind: "image", name: "a.png", size: 3, source }], 0, { downloadable: true });
    const card = () => lightbox().querySelector(".media-card");
    expect(card().dataset.mediaPhase).toBe("loading");
    await vi.waitFor(() => expect(media("img")).toBeTruthy());
    media("img").dispatchEvent(new Event("error"));
    expect(card().textContent).toContain("This picture can’t be opened");
    expect(card().getAttribute("role")).toBe("alert");
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));

    card().querySelector(".media-card-retry").click();
    expect(source).toHaveBeenLastCalledWith({ signal: expect.any(AbortSignal) });
    await vi.waitFor(() => expect(source).toHaveBeenLastCalledWith({ fresh: true, signal: expect.any(AbortSignal) }));
    expect(document.activeElement).toBe(lightbox().querySelector(".thread-lightbox-close"));
  });

  it("asks again by itself when the computer is back", async () => {
    let back;
    let offline = true;
    const source = async () => {
      if (offline) throw new Error("your device went offline");
      return { pages: [btoa("one")], mime: "image/png" };
    };
    const released = () => new Promise((resolve) => { back = resolve; });
    openAttachmentLightbox([{ path: "/store/a.png", kind: "image", name: "a.png", source, released }], 0, {});
    await vi.waitFor(() => expect(lightbox().querySelector(".media-card-state").textContent).toBe("Waiting for your computer"));
    offline = false;
    back();
    await vi.waitFor(() => expect(media("img")).toBeTruthy());
  });

  it("is not offered for a file still in a draft", () => {
    openAttachmentLightbox([{ path: "a.png", kind: "image", name: "a.png", source: async () => null }], 0, { onRemove() {} });
    expect(downloadButton()).toBeNull();
    expect(lightbox().querySelector(".thread-lightbox-remove")).toBeTruthy();
  });
});

describe("a file that has no preview", () => {
  const chip = (root) => root.querySelector("button.thread-attachment");

  it("shows that it downloads, and audio saves in one press", async () => {
    const root = mountList();
    expect(chip(root).dataset.attachmentPath).toBe(MEMO.path);
    expect(chip(root).getAttribute("aria-label")).toBe("Download memo.m4a, 5 B");
    expect(chip(root).querySelector(".thread-attachment-download svg")).toBeTruthy();
    chip(root).click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await savedFiles()).toEqual([{ name: "memo.m4a", type: "audio/mp4", text: "three" }]);
    expect(lightbox()).toBeNull();
  });

  it("scrolls into view for the keyboard, and stays under a finger or pointer", () => {
    const button = chip(mountList());
    button.scrollIntoView = vi.fn();
    const focusShown = vi.spyOn(button, "matches").mockReturnValue(false);
    button.focus();
    expect(button.scrollIntoView).not.toHaveBeenCalled();
    button.blur();
    focusShown.mockReturnValue(true);
    button.focus();
    expect(focusShown).toHaveBeenCalledWith(":focus-visible");
    expect(button.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest", inline: "nearest" });
  });

  it("saves once while its bytes are on the way", async () => {
    const slow = deferred();
    load = vi.fn(() => slow.promise);
    const root = mountList([MEMO]);
    chip(root).click();
    chip(root).click();
    expect(chip(root).getAttribute("aria-busy")).toBe("true");
    slow.resolve(answerFor(MEMO.path));
    await vi.waitFor(() => expect(chip(root).hasAttribute("aria-busy")).toBe(false));
    expect(saved).toHaveLength(1);
  });

  it("says when it could not be downloaded, and can be pressed again", async () => {
    load = vi.fn().mockRejectedValueOnce(new Error("Connection lost")).mockImplementation(async (path) => answerFor(path));
    const root = mountList([MEMO]);
    chip(root).click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not download memo.m4a", "Connection lost"));
    expect(saved).toHaveLength(0);
    chip(root).click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
  });

  it("saves nothing once its conversation has been let go", async () => {
    const slow = deferred();
    load = vi.fn(() => slow.promise);
    const root = mountList([MEMO]);
    chip(root).click();
    state.dispose();
    slow.resolve(answerFor(MEMO.path));
    await turn();
    expect(saved).toHaveLength(0);
    expect(notifyError).not.toHaveBeenCalled();
  });
});

describe("a body that is not the length on record", () => {
  const CHANGED = "The attachment changed. Try downloading it again.";
  const chip = (root) => root.querySelector("button.thread-attachment");
  const answerOf = ({ mime }, text, more) => ({ mime, size: text.length, pages: [btoa(text)], ...more });
  /** The file as the bridge streams it now, counting how often it is opened. */
  const bridgeWith = ({ mime }, text) => {
    const bytes = new TextEncoder().encode(text);
    return vi.fn(async () => ({
      size: bytes.length, mime,
      stream: new ReadableStream({ start(it) { it.enqueue(bytes); it.close(); } }),
    }));
  };
  const showing = async (file, options) => {
    mountList([file], options).querySelector("button.thread-attachment-preview").click();
    await vi.waitFor(() => expect(media("img")).toBeTruthy());
  };

  it("fails a chip's save without another read when the bridge sent it", async () => {
    load = vi.fn(async () => answerOf(MEMO, "thr"));
    chip(mountList([MEMO])).click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not download memo.m4a", CHANGED));
    expect(load).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
  });

  it("reads a chip's file again when a stored copy answered", async () => {
    load = vi.fn(async () => answerOf(MEMO, "thr", { stored: true }));
    const open = bridgeWith(MEMO, "three");
    chip(mountList([MEMO], { openerFor: () => open })).click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await savedFiles()).toEqual([{ name: "memo.m4a", type: "audio/mp4", text: "three" }]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("saves a chip's file that has no length on record", async () => {
    load = vi.fn(async () => answerOf(MEMO, "thr"));
    chip(mountList([{ ...MEMO, size: undefined }])).click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect((await savedFiles())[0].text).toBe("thr");
  });

  it("fails a preview's waiting save without another read when the bridge sent it", async () => {
    const slow = deferred();
    load = vi.fn(() => slow.promise);
    const open = bridgeWith(SHOT, "one");
    mountList([SHOT], { openerFor: () => open }).querySelector("button.thread-attachment-preview").click();
    downloadButton().click();
    slow.resolve(answerOf(SHOT, "o"));
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not download before.png", CHANGED));
    expect(open).not.toHaveBeenCalled();
    expect(downloadButton().hasAttribute("aria-busy")).toBe(false);

    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await savedFiles()).toEqual([{ name: "before.png", type: "image/png", text: "one" }]);
  });

  it("reads a preview's file again when it shows a stored copy", async () => {
    load = vi.fn(async () => answerOf(SHOT, "o", { stored: true }));
    const open = bridgeWith(SHOT, "one");
    await showing(SHOT, { openerFor: () => open });
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(await savedFiles()).toEqual([{ name: "before.png", type: "image/png", text: "one" }]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(downloadButton().hasAttribute("aria-busy")).toBe(false);
  });

  it("reads ranges for a stored copy where the bridge has no streams", async () => {
    load = vi.fn(async (path, how) => (how?.downloadOffset === undefined
      ? answerOf(SHOT, "o", { stored: true })
      : { path, mime: SHOT.mime, size: 1, version: "v", content_b64: btoa("o") }));
    const sink = { write: vi.fn(), close: vi.fn(), abort: vi.fn(async () => {}) };
    vi.stubGlobal("showSaveFilePicker", async () => ({ createWritable: async () => sink }));
    await showing(SHOT);
    downloadButton().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not download before.png", CHANGED));
    vi.unstubAllGlobals();
    expect(load).toHaveBeenLastCalledWith(SHOT.path, { downloadOffset: 0 });
    expect(sink.close).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
  });

  it("saves a preview's file that has no length on record", async () => {
    load = vi.fn(async () => answerOf(SHOT, "o"));
    await showing({ ...SHOT, size: undefined });
    downloadButton().click();
    await vi.waitFor(() => expect(saved).toHaveLength(1));
  });
});
