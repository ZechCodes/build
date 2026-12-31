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
const QUEUED = ["one", "two", "three"].map((name) => (
  file(`/store/${name}.bin`, `${name}.bin`, "application/octet-stream", pattern(6 * MIB))));
const SMALL = ["four", "five", "six"].map((name) => (
  file(`/store/${name}.bin`, `${name}.bin`, "application/octet-stream", pattern(4096))));
const LOG = file("/store/run.txt", "run.txt", "text/plain", Buffer.from("line\n".repeat(200)));
const FILES = [NOTES, PAGE, LOG, ARCHIVE, PICTURE, ...QUEUED, ...SMALL];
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
 *  again with nothing held in memory, and `sizes` recorded for its files. */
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
      thread(attachments) {
        const state = thread.createThreadState({ ownerId: "run" });
        root.innerHTML = thread.threadHtml({ items: [{ type: "message", data: {
          id: "m", sequence: 1, role: "agent", body: "Files", created_at: "2026-01-01T00:00:00Z", attachments,
        } }] }, { threadState: state });
        window.__release = () => state.dispose();
        thread.wireThreadAttachments(root, (path, how) => pages.fetchThreadAttachment(call, "run", path, true, identity, how), state,
          { openerFor: (path) => streams.assetOpener(deviceId, streams.threadAttachmentAsset(identity, path)) });
      },
      task(attachments) {
        window.__tiles?.dispose();
        window.__tiles = taskTiles.createTaskAttachmentTiles({ deviceId, taskId: "task", call, root: () => root });
        root.innerHTML = tiles.attachmentListHtml(attachments, { stateOf: window.__tiles.stateOf });
        window.__tiles.wire();
        window.__release = () => window.__tiles.dispose();
      },
    };
    window.__reopen = (sizes = {}) => open[surface](attachments.map((one) => ({ ...one, size: sizes[one.path] ?? one.size })));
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

const reopen = (page, { path }, size) => page.evaluate((sizes) => window.__reopen(sizes), { [path]: size });
const longer = ({ bytes }) => Buffer.concat([bytes, Buffer.from("more")]);
const settledChip = (page, { path }) => page.waitForFunction(
  (wanted) => !document.querySelector(`button[data-attachment-path="${wanted}"]`).hasAttribute("aria-busy"), path);
const openPreview = async (page) => {
  await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
  await chip(page, PICTURE).click();
  await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage img")?.naturalWidth > 0);
};
const previewDownload = (page) => page.locator(".thread-lightbox-download");
/** Open a file's preview and press Download before anything can show in it. */
const downloadEarly = (page, { path }) => page.evaluate((path) => {
  document.querySelector(`#surface button[data-attachment-path="${path}"]`).click();
  document.querySelector(".thread-lightbox-download").click();
}, path);

it.each(SURFACES)("saves nothing of a %s file the bridge answers short, and asks once", async (surface) => {
  await withSurface(surface, async (page) => {
    const downloads = [];
    page.on("download", (download) => downloads.push(download));
    await reopen(page, NOTES, NOTES.bytes.length + 4);
    await chip(page, NOTES).click();
    await settledChip(page, NOTES);
    await page.getByText("The attachment changed. Try downloading it again.").waitFor({ state: "attached" });
    expect(asked(NOTES)).toHaveLength(1);

    await reopen(page, PICTURE, PICTURE.bytes.length + 4);
    await openPreview(page);
    const before = asked(PICTURE).length;
    await previewDownload(page).click();
    await page.waitForFunction(() => !document.querySelector(".thread-lightbox-download").hasAttribute("aria-busy"));
    expect(asked(PICTURE)).toHaveLength(before + 1);
    expect(downloads).toEqual([]);
  });
});

it("saves the bridge's bytes in place of a stored task file of another length", async () => {
  await withSurface("task", async (page) => {
    await saves(page, NOTES, () => chip(page, NOTES).click());
    const whole = { ...NOTES, bytes: longer(NOTES) };
    server.files.get(NOTES.path).bytes = whole.bytes;
    await reopen(page, NOTES, whole.bytes.length);
    await saves(page, whole, () => chip(page, NOTES).click());
    expect(asked(NOTES)).toHaveLength(2);
  });
});

it("saves the bridge's bytes in place of a stored task picture its preview shows", async () => {
  await withSurface("task", async (page) => {
    await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
    const whole = { ...PICTURE, bytes: longer(PICTURE) };
    server.files.get(PICTURE.path).bytes = whole.bytes;
    await reopen(page, PICTURE, whole.bytes.length);
    await openPreview(page);
    expect(asked(PICTURE), "the preview shows the stored copy").toHaveLength(1);
    await saves(page, whole, () => previewDownload(page).click());
    expect(asked(PICTURE)).toHaveLength(2);
  });
});

it.each(SURFACES)("asks once when Download is pressed before a %s document arrives short", async (surface) => {
  await withSurface(surface, async (page) => {
    const downloads = [];
    page.on("download", (download) => downloads.push(download));
    await reopen(page, LOG, LOG.bytes.length + 4);
    await downloadEarly(page, LOG);
    await page.getByText("The attachment changed. Try downloading it again.").waitFor({ state: "attached" });
    expect(asked(LOG)).toHaveLength(1);
    expect(downloads).toEqual([]);
  });
});

it("saves the bridge's bytes when Download is pressed before a stored task document shows", async () => {
  await withSurface("task", async (page) => {
    await chip(page, LOG).click();
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage")?.textContent.includes("line"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".thread-lightbox"));
    // Long enough now for its preview to ask for the first part alone.
    const whole = { ...LOG, bytes: pattern(3 * MIB) };
    server.files.get(LOG.path).bytes = whole.bytes;
    await reopen(page, LOG, whole.bytes.length);
    await saves(page, whole, () => downloadEarly(page, LOG));
    expect(asked(LOG)).toHaveLength(2);
  });
});

it.each(SURFACES.flatMap((surface) => [[surface, "large", QUEUED], [surface, "small", SMALL]]))(
  "ends the running saves of a released %s's %s files, and never asks for a queued one", async (surface, _, files) => {
    let answer;
    const held = new Promise((resolve) => { answer = resolve; });
    files.forEach(({ path }) => { server.files.get(path).held = held; });
    await withSurface(surface, async (page) => {
      const downloads = [];
      page.on("download", (download) => downloads.push(download));
      await page.waitForFunction(() => document.querySelector("img.thread-attachment-image")?.naturalWidth > 0);
      await page.evaluate(() => { window.dispatched = []; });
      for (const one of files) await chip(page, one).click();
      await page.waitForFunction(() => window.dispatched.length === 2);
      await page.evaluate(() => window.__release());
      await page.waitForFunction(() => window.dispatched.every((signal) => signal.aborted));
      answer();
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => window.dispatched.length)).toBe(2);
      expect(asked(files[2])).toEqual([]);
      // Chromium lists a large save once its stream begins, and drops it here.
      for (const download of downloads) expect(await download.failure()).toBeTruthy();
    }).finally(answer);
  });

/** Offer a picker whose file already says "old" and whose last write waits. */
const pickHeldFile = (page, size) => page.evaluate(async (size) => {
  const root = await navigator.storage.getDirectory();
  const target = await root.getFileHandle("chosen.bin", { create: true });
  const first = await target.createWritable();
  await first.write("old");
  await first.close();
  window.__chosen = async () => { const kept = await target.getFile(); return kept.size === 3 ? kept.text() : kept.size; };
  window.showSaveFilePicker = async () => ({
    async createWritable() {
      const output = await target.createWritable();
      let written = 0;
      const settle = (how) => async () => { await output[how](); window.__settled = how; };
      return {
        async write(bytes) {
          written += bytes.length;
          await output.write(bytes);
          if (written === size) await new Promise((resolve) => { window.__finishWrite = resolve; });
        },
        close: settle("close"), abort: settle("abort"),
      };
    },
  });
}, size);

it.each([
  ["the reader signs out", "__signOut", "abort", "old"],
  ["its owner is released", "__release", "abort", "old"],
  ["nothing ends", null, "close", 6 * MIB],
].flatMap((row) => SURFACES.map((surface) => [surface, ...row])))("settles a chosen %s file when %s during its last write", async (surface, _, ending, how, kept) => {
  const [one] = QUEUED;
  await withSurface(surface, async (page) => {
    await pickHeldFile(page, one.bytes.length);
    await chip(page, one).click();
    await page.waitForFunction(() => window.__finishWrite);
    await page.evaluate((ending) => { if (ending) window[ending](); window.__finishWrite(); }, ending);
    await page.waitForFunction(() => window.__settled);
    expect(await page.evaluate(() => window.__settled)).toBe(how);
    expect(await page.evaluate(() => window.__chosen())).toBe(kept);
  });
});
