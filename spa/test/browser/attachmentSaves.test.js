// Saving a posted file through the tiles that drew it, on a bridge that streams
// files: how many times the file is asked for, and the bytes Chromium saves.

import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { assetServer, signInDevice } from "./assetServer.mjs";
import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { mountLayout, openLayoutSession, loadBrowserModules } from "./layoutHarness.mjs";

const MIB = 1024 * 1024;
const pattern = (size) => Buffer.from(Uint8Array.from({ length: size }, (_, at) => (at * 31) % 251));
const file = (path, name, mime, bytes) => ({ path, name, mime, bytes });
const NOTES = file("/store/notes.bin", "notes.bin", "application/octet-stream", pattern(4096));
const PAGE = file("/store/page.xhtml", "page.xhtml", "application/xhtml+xml", Buffer.from("<script>window.ran = true</script>"));
const ARCHIVE = file("/store/archive.bin", "archive.bin", "application/octet-stream", pattern(12 * MIB));
const PICTURE = file("/store/picture.png", "picture.png", "image/png",
  await readFile(new URL("../../../design/tasks-dashboard/tasks111-desktop-dark.png", import.meta.url)));
const FILES = [NOTES, PAGE, ARCHIVE, PICTURE];
const LOCATORS = {
  thread: { kind: "thread_attachment", entity_id: "run", agent_id: "agent", conversation_id: "conversation", thread_id: "thread" },
  task: { kind: "task_attachment", task_id: "task" },
};
const SURFACES = Object.keys(LOCATORS);

const server = assetServer();
let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [downloadWorker, server.plugin] }); });
afterAll(async () => { await session?.close(); });
beforeEach(() => {
  server.requests.length = 0;
  server.files.clear();
  for (const { path, bytes, mime } of FILES) server.files.set(path, { bytes, mime, etag: '"v1"' });
});

/** One surface's tiles, wired as the app wires them. `__reopen` draws them
 *  again with nothing held in memory. */
async function mountSurface(page, basePath, surface) {
  await mountLayout(page, '<main id="surface"></main>', { basePath, styles: "body{display:block}" });
  await loadBrowserModules(page, {
    thread: "src/core/thread.js", pages: "src/core/threadAttachmentPages.js", streams: "src/core/assetStream.js",
    tiles: "src/core/attachmentTiles.js", taskTiles: "src/core/taskAttachmentTiles.js",
    requests: "src/core/assetRequests.js", contexts: "src/core/deviceContexts.js",
  }, basePath);
  await useDownloadWorker(page);
  await signInDevice(page);
  await page.evaluate(({ surface, attachments }) => {
    const { thread, pages, streams, tiles, taskTiles } = window.__layoutModules;
    const root = document.querySelector("#surface");
    const deviceId = "asset-device";
    window.__paged = [];
    const call = async (method, params) => { window.__paged.push(params.path); throw new Error("No pages in this fixture"); };
    const identity = { entityId: "run", agentId: "agent", conversationId: "conversation", threadId: "thread", deviceId };
    const open = {
      thread() {
        const state = thread.createThreadState({ ownerId: "run" });
        root.innerHTML = thread.threadHtml({ items: [{ type: "message", data: {
          id: "m", sequence: 1, role: "agent", body: "Files", created_at: "2026-01-01T00:00:00Z", attachments,
        } }] }, { threadState: state });
        thread.wireThreadAttachments(root, (path, how) => pages.fetchThreadAttachment(call, "run", path, true, identity, how), state,
          { openerFor: (path) => streams.assetOpener(deviceId, streams.threadAttachmentAsset(identity, path)) });
      },
      task() {
        window.__tiles?.dispose();
        window.__tiles = taskTiles.createTaskAttachmentTiles({ deviceId, taskId: "task", call, root: () => root });
        root.innerHTML = tiles.attachmentListHtml(attachments, { stateOf: window.__tiles.stateOf });
        window.__tiles.wire();
      },
    };
    window.__reopen = open[surface];
    window.__reopen();
  }, { surface, attachments: FILES.map(({ bytes, ...one }) => ({ ...one, size: bytes.length })) });
}

const withSurface = (surface, check) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(15_000);
  const locators = [];
  page.on("request", (request) => {
    const locator = request.headers()["x-build-asset"];
    if (locator) locators.push(JSON.parse(Buffer.from(locator, "base64url")));
  });
  await mountSurface(page, basePath, surface);
  await check(page, locators);
  expect(await page.evaluate(() => window.__paged), "nothing is read by pages").toEqual([]);
}, { width: 1000, height: 760 });

const asked = ({ path }) => server.requests.filter((request) => request.path === path);
const chip = (page, { path }) => page.locator(`#surface button[data-attachment-path="${path}"]`);

async function saves(page, saved, act) {
  const [download] = await Promise.all([page.waitForEvent("download"), act()]);
  expect(download.suggestedFilename()).toBe(saved.name);
  expect((await buffer(await download.createReadStream())).equals(saved.bytes), "the exact bytes").toBe(true);
}

it.each(SURFACES)("saves a small, an untrusted and a large %s file from one GET each", async (surface) => {
  await withSurface(surface, async (page, locators) => {
    for (const one of [NOTES, PAGE, ARCHIVE]) {
      await saves(page, one, () => chip(page, one).click());
      expect(asked(one), one.name).toEqual([{ path: one.path, range: undefined, ifMatch: undefined }]);
      expect(locators.filter(({ path }) => path === one.path)).toEqual([{ ...LOCATORS[surface], path: one.path }]);
    }
    expect(await page.evaluate(() => window.ran)).toBeUndefined();
  });
});

it("saves a stored task file again without asking for it", async () => {
  await withSurface("task", async (page) => {
    await saves(page, NOTES, () => chip(page, NOTES).click());
    await page.evaluate(() => window.__reopen());
    await saves(page, NOTES, () => chip(page, NOTES).click());
    expect(asked(NOTES)).toHaveLength(1);
  });
});

it.each(SURFACES)("saves a %s picture from its preview with the bytes already shown", async (surface) => {
  await withSurface(surface, async (page) => {
    await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
    await chip(page, PICTURE).click();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage img")?.naturalWidth > 0);
    await saves(page, PICTURE, () => page.locator(".thread-lightbox-download").click());
    expect(asked(PICTURE)).toHaveLength(1);
  });
});

it.each(SURFACES)("saves nothing of a %s file whose access was lost", async (surface) => {
  server.files.get(NOTES.path).refusal = [403, "forbidden"];
  await withSurface(surface, async (page) => {
    const downloads = [];
    page.on("download", (download) => downloads.push(download));
    await chip(page, NOTES).click();
    await page.waitForFunction((path) => !document.querySelector(`button[data-attachment-path="${path}"]`).hasAttribute("aria-busy"), NOTES.path);
    expect(downloads).toEqual([]);
    expect(asked(NOTES)).toHaveLength(1);
  });
});
