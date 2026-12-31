import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { assetServer } from "./assetServer.mjs";
import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const key = ({ kind, project_id, asset_id, version }) => [kind, project_id, asset_id, version].join(":");
const server = assetServer({ key });
const address = (id, version = 1) => key({ kind: "project_asset", project_id: "library", asset_id: id, version });
const place = { deviceId: "library-device", projectId: "library" };

function fixture(id, bytes, { version = 1, name = id, mime = "application/octet-stream", servedAs = mime, ...extra } = {}) {
  server.files.set(address(id, version), { bytes, mime: servedAs, etag: `"v${version}"`, ...extra });
  return { asset: { id }, version: { version, file_name: name, mime, size: bytes.length } };
}

let session;
beforeAll(async () => { session = await openLayoutSession({ plugins: [downloadWorker, server.plugin] }); });
afterAll(async () => { await session?.close(); });
beforeEach(() => { server.files.clear(); server.requests.length = 0; });

function withLibrary(check) {
  return session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, "<main id='project'></main>", { basePath });
    await loadBrowserModules(page, {
      actions: "src/core/projectPages/actions.js", contexts: "src/core/deviceContexts.js",
      records: "src/core/projectPages/records.js", streams: "src/core/assetRequests.js",
      support: "src/core/deviceMethodSupport.js",
    }, basePath);
    await useDownloadWorker(page);
    await page.exposeFunction("legacyPage", ({ project_id, asset_id, version, offset, length }) => {
      const file = server.files.get(key({ kind: "project_asset", project_id, asset_id, version }));
      if (!file) throw new Error("Asset unavailable from the paged reader");
      return { asset_id, version, offset, mime: file.mime, size: file.bytes.length,
        content_b64: file.bytes.subarray(offset, offset + length).toString("base64") };
    });
    await page.evaluate(async (place) => {
      const { actions, contexts, streams, support } = window.__layoutModules;
      window.paged = [];
      window.fetches = [];
      window.fetchRanges = [];
      const excluded = new Set();
      const pageReads = new AbortController();
      window.disposeProjectPage = () => pageReads.abort();
      window.removeVersion = (id, version) => {
        excluded.add(`${id}:${version}`);
        window.actions.libraryChanged();
      };
      window.actions = actions.pageActions({ place, anchor: () => document.querySelector("main"),
        isListed: (id, { version }) => !excluded.has(`${id}:${version}`),
        signal: pageReads.signal,
      });
      window.connect = (library) => {
        const opening = new AbortController();
        const assets = streams.createAssetStreams({
          lifetime: opening.signal,
          fetchAsset(headers, signal) {
            window.fetches.push(signal);
            window.fetchRanges.push(headers.Range);
            return fetch("/v1/assets", { headers, signal, cache: "no-store" });
          },
        });
        contexts.adoptDeviceSession({
          deviceId: place.deviceId, assets: { ...assets, library },
          close: () => opening.abort(Object.assign(new Error("This bridge connection has ended."), { code: "scope_ended" })),
          call: async (method, params) => {
            if (method !== "project.asset_read") throw new Error(`Unexpected ${method}`);
            window.paged.push(params.offset);
            return window.legacyPage(params);
          },
        });
      };
      await support.rememberDeviceMethodSupport(place.deviceId, ["project.asset_read"]);
      window.connect(true);
    }, place);
    await check(page);
  }, { width: 1000, height: 760 });
}

const outcome = (page, action, target) => page.evaluate(({ action, target }) =>
  Promise.resolve().then(() => window.actions[action](target)).then(
    (result) => ({ result }), (error) => ({ error: error.message }),
  ), { action, target });

it("saves the selected version in one full GET and pages only on older Openings", async () => {
  const bytes = Buffer.alloc(6 * 1024 * 1024 + 7, 42);
  const old = fixture("large", bytes, { name: "archive.bin" });
  fixture("large", Buffer.from("next"), { name: "archive-v2.bin", version: 2 });
  await withLibrary(async (page) => {
    for (const capability of [true, false]) {
      await page.evaluate((capability) => window.connect(capability), capability);
      const [download, reply] = await Promise.all([page.waitForEvent("download"), outcome(page, "download", old)]);
      expect(reply.error).toBeUndefined();
      expect(download.suggestedFilename()).toBe("archive.bin");
      expect((await buffer(await download.createReadStream())).equals(bytes)).toBe(true);
      expect(server.requests).toEqual([{ path: address("large"), range: undefined, ifMatch: undefined }]);
      expect(await page.evaluate(() => window.paged.length)).toBe(capability ? 0 : 7);
    }
    server.files.delete(address("large"));
    expect((await outcome(page, "download", old)).error).toContain("unavailable from the paged reader");
    expect(server.requests).toHaveLength(1);
  });
}, 30_000);

it("bounds text previews, reuses them from the cache, and leaves active assets inert", async () => {
  const text = fixture("readme", Buffer.from("<script>document.title='ran'</script>".repeat(500)),
    { mime: "text/markdown", servedAs: "application/octet-stream" });
  const svg = fixture("drawing", Buffer.from("<svg onload='alert(1)'/>"),
    { name: "drawing.svg", mime: "image/svg+xml", servedAs: "application/octet-stream" });
  const html = fixture("page", Buffer.from("<script>document.title='ran'</script>"),
    { name: "page.html", mime: "text/html", servedAs: "application/octet-stream" });
  await withLibrary(async (page) => {
    const first = await outcome(page, "preview", text);
    expect(first.result).toMatchObject({ kind: "text", truncated: true });
    expect(first.result.text).toContain("<script>");
    expect(await outcome(page, "preview", text)).toEqual(first);
    for (const item of [svg, html]) {
      expect(await outcome(page, "preview", item)).toEqual({ result: { kind: "none" } });
      expect((await outcome(page, "open", item)).error).toContain("Download it instead");
      const [download] = await Promise.all([page.waitForEvent("download"), outcome(page, "download", item)]);
      expect(download.suggestedFilename()).toBe(item.version.file_name);
    }
    expect(server.requests.map(({ path, range }) => [path, range])).toEqual([
      [address("readme"), "bytes=0-8191"], [address("drawing"), undefined], [address("page"), undefined],
    ]);
    expect(await page.title()).not.toBe("ran");
  });
}, 30_000);

it("opens a large video and seeks with bounded ranges of the exact version", async () => {
  const clip = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
  const video = fixture("clip", Buffer.concat([clip, Buffer.alloc(6 * 1024 * 1024)]), { mime: "video/webm" });
  await withLibrary(async (page) => {
    await outcome(page, "open", video);
    const playing = page.locator(".thread-lightbox-stage video");
    await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video")?.readyState >= 2);
    expect(await playing.getAttribute("src")).toMatch(/^\/app\/\.media\/[\w-]+$/);
    await playing.evaluate((video) => { video.pause(); video.currentTime = video.duration * 0.7; });
    await page.waitForFunction(() => {
      const video = document.querySelector(".thread-lightbox-stage video");
      return video?.readyState >= 2 && !video.seeking && video.currentTime >= video.duration * 0.69;
    });
    expect(server.requests[0]).toEqual({ path: address("clip"), range: undefined, ifMatch: undefined });
    const parts = server.requests.slice(1);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.some(({ range }) => !range.startsWith("bytes=0-"))).toBe(true);
    for (const { path, range, ifMatch } of parts) {
      expect(path).toBe(address("clip"));
      expect(ifMatch).toBe('"v1"');
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range);
      expect(Number(to) - Number(from) + 1).toBeLessThanOrEqual(1024 * 1024);
    }
  });
}, 30_000);

it.each(["connection switch", "catalog eviction"])("ends an active read after %s without caching its result", async (change) => {
  const held = Promise.withResolvers();
  const item = fixture("held", Buffer.from("Text to preview"), { mime: "text/plain", holdBody: held.promise });
  try {
    await withLibrary(async (page) => {
      const reading = outcome(page, "preview", item);
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));
      await page.evaluate((change) => {
        if (change === "connection switch") window.connect(true);
        else window.removeVersion("held", 1);
      }, change);
      expect((await reading).error).toMatch(/connection has ended|no longer lists/);
      held.resolve();
      expect(await page.evaluate(async (place) => ({
        aborted: window.fetches[0].aborted,
        cached: Boolean(await window.__layoutModules.records.heldPreview(place, "held", 1)),
        paged: window.paged,
      }), place)).toEqual({ aborted: true, cached: false, paged: [] });
    });
  } finally {
    held.resolve();
  }
}, 30_000);

it("cancels the reader when a lightbox closes and surfaces a refused stream without paging", async () => {
  const held = Promise.withResolvers();
  const item = fixture("picture", Buffer.from("Synthetic picture body"), { mime: "image/png", holdBody: held.promise });
  try {
    await withLibrary(async (page) => {
      await outcome(page, "open", item);
      await vi.waitFor(() => expect(server.requests).toHaveLength(1));
      await page.locator(".thread-lightbox-close").click();
      await page.waitForFunction(() => window.fetches[0].aborted && !document.querySelector(".thread-lightbox"));
      held.resolve();
      server.files.delete(address("picture"));
      expect((await outcome(page, "download", item)).error).toBeTruthy();
      expect(server.requests).toHaveLength(2);
      expect(await page.evaluate(() => window.paged)).toEqual([]);
    });
  } finally {
    held.resolve();
  }
}, 30_000);

it("refuses a seek from a library video after its first frame and lets a new open use the replacement", async () => {
  const clip = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
  const video = fixture("reconnected", Buffer.concat([clip, Buffer.alloc(6 * 1024 * 1024)]), { mime: "video/webm" });
  await withLibrary(async (page) => {
    const firstFrame = () => page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video")?.readyState >= 2);
    await outcome(page, "open", video);
    await firstFrame();
    const retired = await page.evaluate(async (offset) => {
      const video = document.querySelector(".thread-lightbox-stage video");
      const url = video.src;
      video.pause();
      window.connect(true);
      const atSwitch = window.fetches.length;
      // The player may already have buffered the clip in this loopback test.
      // Ask its worker URL for a seek in the unbuffered tail as well.
      const seek = fetch(url, { headers: { Range: `bytes=${offset}-` } });
      video.currentTime = video.duration * 0.9;
      const { status } = await seek;
      return { status, calls: window.fetches.length - atSwitch };
    }, video.version.size - 4096);
    expect(retired).toEqual({ status: 502, calls: 0 });
    await page.locator(".thread-lightbox-close").click();
    await page.waitForFunction(() => !document.querySelector(".thread-lightbox"));
    await outcome(page, "open", video);
    await firstFrame();
  });
}, 30_000);

it.each(["catalog eviction", "page disposal", "another version removed"])(
  "handles a pending video range when %s occurs after the first frame", async (change) => {
    const clip = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
    const video = fixture("playing", Buffer.concat([clip, Buffer.alloc(6 * 1024 * 1024)]), { mime: "video/webm" });
    fixture("playing", clip, { version: 2, mime: "video/webm" });
    const held = Promise.withResolvers();
    try {
      await withLibrary(async (page) => {
        await outcome(page, "open", video);
        await page.waitForFunction(() => document.querySelector(".thread-lightbox-stage video")?.readyState >= 2);
        const { size } = video.version;
        const range = `bytes=${size - 4096}-${size - 1}`;
        server.files.get(address("playing")).holdBody = held.promise;
        await page.evaluate((range) => {
          const video = document.querySelector(".thread-lightbox-stage video");
          video.pause();
          window.seek = fetch(video.src, { headers: { Range: range } }).then(({ status }) => status);
        }, range);
        await vi.waitFor(() => expect(server.requests).toContainEqual({ path: address("playing"), range, ifMatch: '"v1"' }));

        await page.evaluate((change) => {
          if (change === "page disposal") window.disposeProjectPage();
          else window.removeVersion("playing", change === "catalog eviction" ? 1 : 2);
        }, change);
        const aborted = (range) => window.fetches[window.fetchRanges.indexOf(range)]?.aborted;
        if (change === "another version removed") {
          expect(await page.evaluate(aborted, range)).toBe(false);
          held.resolve();
          expect(await page.evaluate(() => window.seek)).toBe(206);
        } else {
          await page.waitForFunction(aborted, range, { timeout: 2_000 });
          expect(await page.evaluate(() => window.seek)).toBe(502);
        }
      });
    } finally {
      held.resolve();
    }
  }, 30_000,
);
