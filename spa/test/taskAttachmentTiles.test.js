// @vitest-environment jsdom
// A task's attachment tiles (#461): a picture nothing could be asked for waits
// for the computer, and is asked for again as soon as it answers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { attachmentListHtml } from "../src/core/attachmentTiles.js";
import { wipeCache } from "../src/core/localCache.js";
import { createTaskAttachmentTiles } from "../src/core/taskAttachmentTiles.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const SHOT = { path: "/store/a.png", name: "a.png", mime: "image/png", size: 3 };
const bytes = { path: SHOT.path, mime: "image/png", size: 3, content_b64: btoa("abc") };
const host = () => document.querySelector("#host");
const figure = () => host().querySelector("figure");
const phase = () => host().querySelector(".media-card")?.dataset.mediaPhase;

let away;
let moved;
const watch = {
  away: () => away,
  reconnecting: () => away,
  moved: (listener) => { moved = listener; return () => { moved = null; }; },
};
let tiles;
let call;
const mount = () => {
  tiles = createTaskAttachmentTiles({
    deviceId: "dev-1", taskId: "task-1", call: (...args) => call(...args), root: host, watch,
  });
  repaint();
};
const repaint = () => {
  host().innerHTML = attachmentListHtml([SHOT], { stateOf: tiles.stateOf });
  tiles.wire();
};

beforeEach(async () => {
  await wipeCache();
  away = false;
  moved = null;
  document.body.innerHTML = '<div id="host"></div>';
});
afterEach(() => tiles.dispose());

describe("a task's attachment tiles", () => {
  it("wait for the computer, and are filled once it answers", async () => {
    call = vi.fn(async () => { throw new Error("your device went offline"); });
    mount();
    await vi.waitFor(() => expect(phase()).toBe("waiting"));
    repaint();
    expect(phase(), "a repaint draws the same card").toBe("waiting");
    expect(call).toHaveBeenCalledTimes(1);

    call = vi.fn(async () => bytes);
    tiles.reachable();
    await vi.waitFor(() => expect(host().querySelector("img").getAttribute("src")).toMatch(/^blob:/));
    host().querySelector("img").dispatchEvent(new Event("load"));
    expect(phase()).toBeUndefined();
  });

  it("are asked for once when the computer comes back", async () => {
    call = vi.fn(async () => { throw new Error("your device went offline"); });
    mount();
    await vi.waitFor(() => expect(phase()).toBe("waiting"));
    call = vi.fn(async () => bytes);
    away = true;
    moved();
    expect(call).not.toHaveBeenCalled();
    away = false;
    moved();
    await vi.waitFor(() => expect(host().querySelector("img").getAttribute("src")).toMatch(/^blob:/));
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("read a failed picture again from Retry", async () => {
    call = vi.fn(async () => { throw new Error("permission denied"); });
    mount();
    await vi.waitFor(() => expect(phase()).toBe("failed"));
    tiles.reachable();
    expect(call, "a refusal is not asked again by itself").toHaveBeenCalledTimes(1);
    call = vi.fn(async () => bytes);
    figure().querySelector(".media-card-retry").click();
    expect(phase()).toBe("loading");
    await vi.waitFor(() => expect(host().querySelector("img").getAttribute("src")).toMatch(/^blob:/));
  });
});
