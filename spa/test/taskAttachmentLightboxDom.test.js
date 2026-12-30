/** @vitest-environment jsdom */
// A task's attachments on its own page (#116): pictures and videos on the
// body and on every comment are thumbnails that open the one lightbox, which
// steps through the list that was pressed, plays a video with its controls,
// and hands focus back to the thumbnail when it closes. The bytes are painted
// from the cache.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { columns, comment, event, task as wireTask } from "./trackerWireFixture.js";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });
import { painted } from "./waits.js";

vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({
    changes: { subscriptions: true, kinds: ["tasks"] },
    tasks: { attachments: true, watching: false },
  }),
  watchChanges: () => ({ dispose: () => {} }),
}));
vi.mock("../src/core/notify.js", () => ({ notifyError: vi.fn() }));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => false, reconnecting: () => false, moved: () => () => {} }),
}));
vi.mock("../src/core/trackerAssigneePicker.js", () => ({
  openAssigneePicker: () => ({ close: () => {}, setCatalog: () => {} }),
}));

const SHOT = { name: "before.png", path: "/store/aa-before.png", mime: "image/png", size: 3 };
const CLIP = { name: "drag.mp4", path: "/store/bb-drag.mp4", mime: "video/mp4", size: 3 };
const LOG = { name: "vitest.log", path: "/store/cc-vitest.log", mime: "text/plain", size: 5 };
const AFTER = { name: "after.png", path: "/store/dd-after.png", mime: "image/png", size: 3 };
const WEBM = { name: "rail.webm", path: "/store/ee-rail.webm", mime: "video/webm", size: 3 };

const BYTES = {
  [SHOT.path]: "AAAA",
  [CLIP.path]: "BBBB",
  [LOG.path]: "Q0NDQ0M=",
  [AFTER.path]: "DDDD",
  [WEBM.path]: "EEEE",
};

let host, call, page, mountTaskPage;

const answer = () => ({
  task: task({ id: "task-1", number: 116, attachments: [SHOT, CLIP, LOG] }),
  timeline: [
    event({ id: "te-1" }),
    comment({ id: "tc-1", body: "After the fix.", attachments: [AFTER, WEBM] }),
  ],
});

const attachmentAnswer = (params) => {
  const known = [SHOT, CLIP, LOG, AFTER, WEBM].find((one) => one.path === params.path);
  return { path: params.path, size: known.size, mime: known.mime, offset: 0, content_b64: BYTES[params.path] };
};

const mount = () => {
  page = mountTaskPage(host, {
    projectId: "proj-1",
    deviceId: "dev-1",
    projectKey: "dev-1|proj-1",
    taskId: "task-1",
    callRpc: call,
    catalog: () => ({ providers: [] }),
    refreshCatalog: async () => ({ providers: [] }),
    feed: () => ({ workspaces: [], items: [] }),
    navigate: vi.fn(),
  });
  return page;
};

const bodyList = () => host.querySelector(".task-page-attachments");
const commentList = () => host.querySelector(".task-comment-attachments");
const lightbox = () => document.querySelector(".thread-lightbox");
const filename = () => lightbox().querySelector(".thread-lightbox-filename");
const press = (key, target = document) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));

const openedOn = async (preview) => {
  preview.focus();
  preview.click();
  await vi.waitFor(() => expect(lightbox()?.querySelector(".thread-lightbox-stage img, .thread-lightbox-stage video")).toBeTruthy());
};

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  const trackerCache = await import("../src/core/trackerCache.js");
  ({ mountTaskPage } = await import("../src/core/trackerTaskPage.js"));
  await trackerCache.writeTasksRecord("dev-1", "proj-1", { tasks: [], columns: columns() });
  call = vi.fn(async (method, params) => {
    if (method === "tasks.get") return answer();
    if (method === "tasks.attachment") return attachmentAnswer(params);
    return {};
  });
});

afterEach(() => {
  page?.dispose();
  document.querySelectorAll(".modal-scrim").forEach((scrim) => scrim.remove());
});

describe("attachment thumbnails on a task", () => {
  it("draws the body's and each comment's pictures and videos as thumbnails, and other files as chips", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());

    expect(bodyList().querySelector(`img.thread-attachment-image[data-attachment-path="${SHOT.path}"]`)).toBeTruthy();
    const clip = bodyList().querySelector(`video.thread-attachment-video[data-attachment-path="${CLIP.path}"]`);
    expect(clip).toBeTruthy();
    expect(clip.hasAttribute("controls")).toBe(false);
    expect(clip.closest("button").getAttribute("aria-label")).toBe("Play drag.mp4");
    expect(bodyList().querySelector(".thread-attachment-play svg")).toBeTruthy();
    const chip = bodyList().querySelector("button.thread-attachment");
    expect(chip.dataset.attachmentPath).toBe(LOG.path);
    expect(chip.getAttribute("title")).toBe("Open vitest.log");

    expect(commentList().closest(".task-comment-card")).toBeTruthy();
    expect(commentList().querySelectorAll("button.thread-attachment-preview")).toHaveLength(2);

    // The thumbnails fill from the bytes, the frame of a short video included.
    await vi.waitFor(() => {
      expect(bodyList().querySelector("img.thread-attachment-image").getAttribute("src")).toMatch(/^blob:/);
      expect(clip.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(call.mock.calls.filter(([method]) => method === "tasks.attachment")
      .every(([, , options]) => options?.priority === "background")).toBe(true);
  });
});

describe("the lightbox on a task", () => {
  it("opens a picture, steps through that list only with the arrow keys, and closes on Escape with focus on the thumbnail showing", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    const [shot, clip] = bodyList().querySelectorAll("button.thread-attachment-preview");

    await openedOn(shot);
    expect(lightbox().querySelector(".thread-lightbox-stage img").getAttribute("src")).toMatch(/^blob:/);
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("1 of 3");
    expect(filename().textContent).toBe(SHOT.name);
    expect(lightbox().getAttribute("aria-label")).toBe("Image preview: before.png");

    press("ArrowRight");
    await vi.waitFor(() => expect(lightbox().querySelector(".thread-lightbox-stage video")).toBeTruthy());
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("2 of 3");
    expect(filename().textContent).toBe(CLIP.name);

    // The body's list is three long: the comment's files are not in it, and
    // the log is read here like the rest.
    press("ArrowRight");
    await vi.waitFor(() => expect(lightbox().querySelector(".attachment-text")?.textContent).toBe("CCCCC"));
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("3 of 3");
    expect(filename().hidden).toBe(true);
    await vi.waitFor(() => expect(lightbox().querySelector(".attachment-document-name")?.textContent).toBe(LOG.name));
    expect(lightbox().getAttribute("aria-label")).toBe("Text preview: vitest.log");
    press("ArrowRight");
    await vi.waitFor(() => expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("1 of 3"));
    press("ArrowLeft");
    press("ArrowLeft");
    await vi.waitFor(() => expect(lightbox().querySelector(".thread-lightbox-stage video")).toBeTruthy());

    press("Escape");
    await vi.waitFor(() => expect(lightbox()).toBeNull());
    expect(document.activeElement).toBe(clip);
  });

  it("plays a video inline with its controls", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    const webm = commentList().querySelectorAll("button.thread-attachment-preview")[1];

    await openedOn(webm);
    const video = lightbox().querySelector(".thread-lightbox-stage video");
    expect(video.controls).toBe(false);
    expect(video.closest(".video-player").querySelector("button[aria-pressed]")).toBeTruthy();
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("src")).toMatch(/^blob:/);
    expect(lightbox().getAttribute("aria-label")).toBe("Video: rail.webm");

    // The arrows belong to the video while it has focus: they seek, not step.
    const player = video.closest(".video-player");
    player.focus();
    press("ArrowLeft", player);
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("2 of 2");

    // A horizontal drag on a slider scrubs rather than changing attachment.
    const slider = player.querySelector('input[type="range"]');
    for (const [type, clientX] of [["touchstart", 60], ["touchend", 220]]) {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "changedTouches", { value: [{ clientX, clientY: 100 }] });
      slider.dispatchEvent(event);
    }
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("2 of 2");

    video.dispatchEvent(new Event("error"));
    expect(document.activeElement).toBe(lightbox().querySelector(".media-card"));
    press("Escape");
    await vi.waitFor(() => expect(lightbox()).toBeNull());
  });

  it("closes on a press on the backdrop, and focus goes back to the thumbnail", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    const after = commentList().querySelector("button.thread-attachment-preview");

    await openedOn(after);
    const scrim = document.querySelector(".modal-scrim");
    scrim.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.waitFor(() => expect(lightbox()).toBeNull());
    expect(document.activeElement).toBe(after);
  });

  it("steps on a sideways swipe and ignores a vertical one", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    await openedOn(commentList().querySelector("button.thread-attachment-preview"));
    const stage = lightbox().querySelector(".thread-lightbox-stage");
    const touch = (type, x, y, fingers = 1) => {
      const touchEvent = new Event(type, { bubbles: true });
      Object.defineProperty(touchEvent, "touches", { value: Array(fingers).fill({}) });
      Object.defineProperty(touchEvent, "changedTouches", { value: [{ clientX: x, clientY: y }] });
      stage.dispatchEvent(touchEvent);
    };

    touch("touchstart", 300, 200);
    touch("touchend", 290, 40);
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("1 of 2");

    // Two fingers pinch: neither of them swipes.
    touch("touchstart", 300, 200);
    touch("touchstart", 200, 200, 2);
    touch("touchend", 120, 210, 1);
    touch("touchend", 120, 210, 0);
    expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("1 of 2");

    touch("touchstart", 300, 200);
    touch("touchend", 120, 210);
    await vi.waitFor(() => expect(lightbox().querySelector(".thread-lightbox-count").textContent).toBe("2 of 2"));
    await vi.waitFor(() => expect(lightbox().querySelector(".thread-lightbox-stage video")).toBeTruthy());
    expect(filename().textContent).toBe(WEBM.name);
  });

  it("names the loading and failure cards once, then shows the next filename as plain text", async () => {
    const { openAttachmentLightbox } = await import("../src/core/threadAttachmentLightbox.js");
    const name = '<em title="picture">name</em>.png';
    const modal = openAttachmentLightbox([
      { kind: "image", source: async () => null },
      { kind: "image", name, source: async () => ({ pages: ["AAAA"], mime: "image/png" }) },
    ]);
    try {
      const stageName = () => lightbox().querySelector(".media-card-name")?.textContent;
      expect(stageName()).toBe("attachment");
      expect(filename().hidden).toBe(true);
      await vi.waitFor(() => expect(lightbox().querySelector('[data-media-phase="failed"]')).toBeTruthy());
      expect(stageName()).toBe("attachment");
      expect(filename().hidden).toBe(true);
      expect(lightbox().getAttribute("aria-label")).toBe("Image preview: attachment");

      press("ArrowRight");
      expect(stageName()).toBe(name);
      await vi.waitFor(() => expect(filename().hidden).toBe(false));
      expect(filename().textContent).toBe(name);
      expect(filename().title).toBe(name);
      expect(filename().querySelector("em")).toBeNull();
      expect(stageName()).toBeUndefined();
    } finally {
      await modal.close();
    }
  });

  it("keeps Tab inside the lightbox", async () => {
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    await openedOn(bodyList().querySelector("button.thread-attachment-preview"));
    const stops = [...lightbox().querySelectorAll("button")];
    stops.at(-1).focus();
    press("Tab");
    expect(document.activeElement).toBe(stops[0]);
    press("Tab");
    expect(document.activeElement).toBe(stops[1]);
  });

  it("says so in the lightbox when the bytes are refused", async () => {
    call = vi.fn(async (method) => {
      if (method === "tasks.get") return answer();
      if (method === "tasks.attachment") throw new Error("not an attachment on this task");
      return {};
    });
    mount();
    await vi.waitFor(() => expect(commentList()).toBeTruthy());
    const clip = bodyList().querySelectorAll("button.thread-attachment-preview")[1];
    await vi.waitFor(() => expect(clip.closest("figure").classList.contains("unavailable")).toBe(true));
    clip.click();
    await vi.waitFor(() => expect(lightbox()?.querySelector(".media-card-state")?.textContent)
      .toBe("This file no longer exists"));
  });
});

describe("attachment bytes and the cache", () => {
  /** The thumbnail is drawn once its bytes are read and held; under load that
   *  can take longer than a polling wait's one second. */
  const thumbnailPainted = () => bodyList()?.querySelector("img.thread-attachment-image")?.getAttribute("src")?.startsWith("blob:");

  it("paints a revisit's thumbnails from the cache without asking the bridge", async () => {
    mount();
    await painted(thumbnailPainted);
    page.dispose();
    page = null;

    call = vi.fn(async (method) => (method === "tasks.get" ? answer() : new Promise(() => {})));
    mount();
    await painted(thumbnailPainted);
    expect(call.mock.calls.filter(([method]) => method === "tasks.attachment")).toHaveLength(0);
  });

  it("still draws the thumbnails and the lightbox when the cache refuses to keep them", async () => {
    // The page paints; persisting an attachment body is what fails, and the
    // cache stands down for the session the way a full or locked-down
    // IndexedDB makes it.
    const put = IDBObjectStore.prototype.put;
    const refusing = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (value, key) {
      if (String(key).includes("|attachment|")) throw new DOMException("quota", "QuotaExceededError");
      return put.call(this, value, key);
    });
    mount();
    await painted(thumbnailPainted);
    expect(bodyList().querySelector(".thread-attachment-figure.unavailable")).toBeNull();
    await openedOn(commentList().querySelectorAll("button.thread-attachment-preview")[1]);
    expect(lightbox().querySelector(".thread-lightbox-stage video").getAttribute("src")).toMatch(/^blob:/);
    expect(refusing).toHaveBeenCalled();
    refusing.mockRestore();
  });
});
