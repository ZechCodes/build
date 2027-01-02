// Files previews and edits over the bridge's authorized asset GET.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { assetServer, signInDevice } from "./assetServer.mjs";
import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { SHELL_HTML, SHELL_STYLES, openFile, row } from "./filesExplorerSeed.mjs";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const MIB = 1024 * 1024;
const deviceId = "asset-device";
const scope = { project_id: "preview-project", source_id: "docs", source_path: "/workspace/docs" };
const entityId = `project:${JSON.stringify([scope.project_id, scope.source_id, scope.source_path])}`;
const server = assetServer();
const recording = await readFile(new URL("../../../design/landing-review/devices-2025/desktop-animatic.webm", import.meta.url));
const picture = await readFile(new URL("../../../design/tasks-dashboard/tasks111-desktop-dark.png", import.meta.url));
// Valid media with trailing padding, so no large file is checked in.
const LARGE = Buffer.concat([recording, Buffer.alloc(12 * MIB)]);
const LARGE_PICTURE = Buffer.concat([picture, Buffer.alloc(3 * MIB)]);

let session;
let read;
let fileRanges;
let writes;
beforeAll(async () => { session = await openLayoutSession({ plugins: [downloadWorker, server.plugin] }); });
afterAll(async () => { await session?.close(); });
beforeEach(() => {
  read = [];
  fileRanges = [];
  writes = [];
  server.requests.length = 0;
  server.files.clear();
  server.files.set("clip.webm", { bytes: LARGE, etag: '"v1"', mime: "video/webm" });
  server.files.set("photo.png", { bytes: LARGE_PICTURE, etag: '"p1"', mime: "image/png" });
});

const asked = (path) => server.requests.filter((request) => request.path === path);
const video = (page) => page.locator("video.fmedia");
const canShowFrame = (page) => page.waitForFunction(() =>
  document.querySelector("video.fmedia")?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
const pictureShown = (page) => page.waitForFunction(() => document.querySelector("img.fimg")?.naturalWidth > 0);
const recordOf = (page, sub, kind = "file") => page.evaluate((address) => window.__layoutModules.cache.readCached(address),
  { deviceId, entityId, kind, sub });
const streamOf = (page, sub) => recordOf(page, sub, "file-stream");
const reconnectWithoutStreams = (page) => page.evaluate((deviceId) => {
  window.__layoutModules.contexts.adoptDeviceSession({ deviceId, call: async () => {}, close() {} });
}, deviceId);
const playsFromPages = async (page) => {
  await page.waitForFunction(() => document.querySelector("video.fmedia")?.src.startsWith("blob:"));
  await canShowFrame(page);
  expect(read).toContain("clip.webm");
};

/** Count in `bodyBytes` what the page reads of the assets it opens. */
const countBodyBytes = (page) => page.evaluate((deviceId) => {
  const { assets } = window.__layoutModules.contexts.contextFor(deviceId).session;
  const open = assets.open;
  window.bodyBytes = 0;
  assets.open = async (...asked) => {
    const asset = await open(...asked);
    const counted = new TransformStream({ transform(part, out) { window.bodyBytes += part.byteLength; out.enqueue(part); } }, undefined, { highWaterMark: 0 });
    return { ...asset, stream: asset.stream.pipeThrough(counted) };
  };
}, deviceId);

const withFiles = ({ worker = true, streams = true, pushes = false } = {}, check) => session.withPage(async ({ page, basePath }) => {
  page.setDefaultTimeout(10_000);
  await page.exposeFunction("diskRpc", async (method, { path, range, content_b64, expected_revision }) => {
    if (method === "fs.tree") return { path, entries: [...server.files.keys()].map((name) => ({ name, kind: "file" })) };
    if (method === "fs.write") {
      const file = server.files.get(path);
      expect(expected_revision).toBe(createHash("sha256").update(file.bytes).digest("hex"));
      file.bytes = Buffer.from(content_b64, "base64");
      file.revision = createHash("sha256").update(file.bytes).digest("hex");
      writes.push({ path, bytes: file.bytes });
      return { path, mime: file.mime, size: file.bytes.length, revision: file.revision, content_b64,
        editable: true, encoding: "utf-8" };
    }
    if (method !== "fs.read") throw new Error(`Unexpected RPC ${method}`);
    read.push(path);
    fileRanges.push({ path, range });
    const { bytes, mime, etag, rpcMime = mime, rpcVersion = etag, revision, held, afterProbe, readError } = server.files.get(path);
    await held;
    if (!range && readError) throw new Error(readError);
    const { offset = 0, bytes: count = bytes.length } = range || {};
    const part = bytes.subarray(offset, offset + count);
    if (range?.offset === 0 && range.bytes === 4096) afterProbe?.();
    return { path, mime: rpcMime, size: bytes.length, offset, total: bytes.length, next_offset: offset + part.length, of: etag,
      version: etag, content_b64: part.toString("base64"), truncated: false,
      ...(range && { range: { offset, end: offset + part.length, total: bytes.length, version: rpcVersion } }),
      ...(!range && revision && { revision, editable: true, encoding: "utf-8" }) };
  });
  await mountLayout(page, SHELL_HTML, { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, {
    files: "src/views/files.js", lifetime: "src/core/cacheLifetime.js", scope: "src/core/cacheScope.js", events: "src/core/changeEvents.js", cache: "src/core/localCache.js",
    requests: "src/core/assetRequests.js", contexts: "src/core/deviceContexts.js",
  }, basePath);
  if (worker) await useDownloadWorker(page);
  if (streams) await signInDevice(page);
  if (streams) await countBodyBytes(page);
  await page.evaluate(async ({ deviceId, scope, pushes }) => {
    const { files, scope: { scopeFor }, events } = window.__layoutModules;
    const subscriptions = new Map();
    const callRpc = async (method, params) => {
      if (method === "session.hello") return { api_version: "3.52.0", push_events: true,
        capabilities: ["bodies.pages", "changes.subscriptions", "changes.filesHints", "changes.projectSources"],
        changes: { subscriptions: true, mode: "subscriptions", kinds: ["files", "files.hints"], batch_ms: { min: 1000, max: 600000 } } };
      if (method === "changes.subscribe") {
        subscriptions.set(params.subscription_id, params);
        return { subscription_id: params.subscription_id, watch: "live" };
      }
      if (method === "changes.unsubscribe") {
        subscriptions.delete(params.subscription_id);
        return { ok: true };
      }
      return window.diskRpc(method, params);
    };
    if (pushes) await events.greetBridge(callRpc, { deviceId });
    window.mountFiles = () => {
      window.view?.dispose?.();
      window.view = files.renderFilesTab(document.querySelector("#tabbody"), { scope, callRpc, cacheScope: scopeFor(deviceId) });
    };
    window.pushFile = (path) => {
      const subscription = [...subscriptions.values()].find((entry) => entry.scope?.kind === "project_source");
      if (!subscription) return false;
      events.dispatchChangeEvent({ type: "changes", subscription_id: subscription.subscription_id,
        items: [{ project_source: scope, files: { paths: [path], truncated: false } }] }, deviceId);
      return true;
    };
    window.mountFiles();
    if (pushes) await events.subscriptionsSettled();
  }, { deviceId, scope, pushes });
  await check(page);
}, { width: 1024, height: 768 });

it("uses a pinned asset for editable text and preserves its exact write revision", async () => {
  const bytes = Buffer.from("An editor line with café and CRLF.\r\n".repeat(2000));
  const revision = createHash("sha256").update(bytes).digest("hex");
  const rpcVersion = "file:version:1";
  const etag = `"${createHash("sha256").update(rpcVersion).digest("hex")}"`;
  server.files.set("notes.txt", { bytes, etag, mime: "application/octet-stream", rpcMime: "text/plain", rpcVersion });
  await withFiles({}, async (page) => {
    await openFile(page, "notes.txt");
    await page.waitForFunction(() => document.querySelector(".fsrc")?.textContent.includes("café"));
    expect(fileRanges).toEqual([{ path: "notes.txt", range: { offset: 0, bytes: 4096 } }]);
    expect(asked("notes.txt")).toEqual([{ path: "notes.txt", range: undefined, ifMatch: etag }]);
    const { value: { file } } = await recordOf(page, "notes.txt");
    expect(file).toMatchObject({ mime: "text/plain", editable: true, encoding: "utf-8", revision,
      content_b64: bytes.toString("base64") });
    await page.getByRole("tab", { name: "Edit", exact: true }).click();
    expect(await page.getByRole("tab", { name: "Edit", exact: true }).getAttribute("aria-selected")).toBe("true");
  });
});

it("pages a large text preview through pinned asset ranges", async () => {
  const bytes = Buffer.from(("Large text " + "é".repeat(510) + "\n").repeat(1200));
  server.files.set("large.txt", { bytes, etag: '"text-pages"', mime: "text/plain" });
  await withFiles({}, async (page) => {
    await openFile(page, "large.txt");
    await page.waitForFunction(() => document.querySelector(".fsrc")?.textContent.includes("Large text"));
    expect(fileRanges).toEqual([{ path: "large.txt", range: { offset: 0, bytes: 4096 } }]);
    expect(asked("large.txt")[0]).toEqual({ path: "large.txt", range: "bytes=0-262143", ifMatch: '"text-pages"' });
    const { value: { file } } = await recordOf(page, "large.txt");
    expect(file).toMatchObject({ paged: true, editable: false, of: '"text-pages"', size: bytes.length });
    expect(file.content_b64).toBeUndefined();
  });
});

for (const replacement of ["assets", "paging"]) {
  it(`continues a held text preview after reconnect with ${replacement}`, async () => {
    const prefixSize = 262144;
    const prefix = Buffer.alloc(prefixSize, 97);
    for (let offset = 255; offset < prefixSize; offset += 256) prefix[offset] = 10;
    const distinct = "Continuation after reconnect";
    const bytes = Buffer.concat([prefix, Buffer.from(distinct + "\n"), Buffer.alloc(MIB, 98)]);
    const rpcVersion = "plain-file:unchanged-version";
    const etag = `"${createHash("sha256").update(rpcVersion).digest("hex")}"`;
    const path = "continuation.txt";
    server.files.set(path, { bytes, mime: "application/octet-stream", rpcMime: "text/plain", etag, rpcVersion });
    await withFiles({}, async (page) => {
      await openFile(page, path);
      expect((await recordOf(page, path)).value.file.of).toBe(rpcVersion);
      expect(asked(path)).toEqual([{ path, range: "bytes=0-262143", ifMatch: etag }]);
      await page.evaluate((deviceId) => {
        window.__layoutModules.contexts.contextFor(deviceId).session.assets.open = () => {
          throw new Error("The previous opening closed.");
        };
      }, deviceId);
      if (replacement === "assets") await signInDevice(page);
      else {
        await reconnectWithoutStreams(page);
        await page.evaluate((deviceId) => window.__layoutModules.events.greetBridge(async () => ({}), {
          deviceId,
          receivedGreeting: { api_version: "3.52.0", capabilities: ["bodies.pages"] },
        }), deviceId);
      }
      await page.locator(".fpmore").scrollIntoViewIfNeeded();
      await page.locator(".fpmore").click();
      await page.getByText(distinct, { exact: true }).waitFor();
      const pages = fileRanges.slice(1);
      const ranges = asked(path).slice(1);
      if (replacement === "paging") {
        expect(ranges).toEqual([]);
        expect(pages[0]?.range.offset).toBe(prefixSize);
        expect(pages.every(({ range }) => range?.offset >= prefixSize)).toBe(true);
      } else {
        expect(pages).toEqual([]);
        expect(ranges[0]?.range).toBe("bytes=262144-524287");
        expect(ranges.every(({ range, ifMatch }) => !range?.startsWith("bytes=0-") && ifMatch === etag)).toBe(true);
      }
    });
  });
}

it("updates the size of an open metadata-only PDF on a file push", async () => {
  const path = "paper.pdf";
  server.files.set(path, { bytes: Buffer.from("pdf"), etag: '"small-pdf"', rpcVersion: "pdf:small", mime: "application/pdf" });
  await withFiles({ pushes: true }, async (page) => {
    await openFile(page, path);
    expect(await page.locator(".fpsize").textContent()).toBe("3 bytes");
    expect((await recordOf(page, path)).value.file.of).toBe("pdf:small");
    server.files.set(path, { bytes: Buffer.from("larger pdf"), etag: '"larger-pdf"', rpcVersion: "pdf:larger", mime: "application/pdf" });
    expect(await page.evaluate((path) => window.pushFile(path), path)).toBe(true);
    await page.getByText("10 bytes", { exact: true }).waitFor();
    expect((await recordOf(page, path)).value.file.of).toBe("pdf:larger");
    expect(asked(path)).toEqual([]);
  });
});

it("keeps the JSON editor read on a connection without asset streams", async () => {
  server.files.set("legacy.txt", { bytes: Buffer.from("Legacy text"), etag: '"old"', mime: "text/plain", revision: "legacy-rev" });
  await withFiles({ streams: false, worker: false }, async (page) => {
    await openFile(page, "legacy.txt");
    const edit = page.getByRole("tab", { name: "Edit", exact: true });
    await edit.click();
    expect(await edit.getAttribute("aria-selected")).toBe("true");
    expect(fileRanges).toEqual([{ path: "legacy.txt", range: undefined }]);
    expect(asked("legacy.txt")).toEqual([]);
    expect((await recordOf(page, "legacy.txt")).value.file.revision).toBe("legacy-rev");
  });
});

const logText = (firstLine) => firstLine + "\n" + ("Long line of log output. ".repeat(19) + "\n").repeat(2500);

const textVersion = (name, text, options = {}) => {
  const rpcVersion = `text:${name}`;
  const etag = `"${createHash("sha256").update(rpcVersion).digest("hex")}"`;
  return { bytes: Buffer.from(text), mime: "text/plain", rpcVersion, etag, ...options };
};

it.each([
  { name: "streamed CRLF and BOM", before: "\ufefffirst\r\nsecond café\r\nlast\r\n", after: "\ufefffirst\r\nsecond café!\r\nlast\r\n" },
  { name: "JSON CRLF and BOM", before: "\ufefffirst\r\nsecond café\r\nlast\r\n", after: "\ufefffirst\r\nsecond café!\r\nlast\r\n", streams: false },
  { name: "mixed endings", before: "first\r\nsecond café\nlast\r\n", after: "first\r\nsecond café!\nlast\r\n" },
  { name: "plain LF without a trailing newline", before: "first\nsecond café\nlast", after: "first\nsecond café!\nlast" },
])("saves the exact file bytes after one edit ($name)", async ({ before, after, streams = true }) => {
  const path = "endings.txt";
  const revision = createHash("sha256").update(before).digest("hex");
  server.files.set(path, textVersion("endings", before, { revision }));
  await withFiles({ streams, worker: false }, async (page) => {
    await openFile(page, path);
    await page.getByRole("tab", { name: "Edit", exact: true }).click();
    const edit = page.locator(".file-editor");
    const initial = before.replace(/^\ufeff/, "").replaceAll("\r\n", "\n");
    expect(await edit.inputValue()).toBe(initial);
    const end = initial.indexOf("café") + "café".length;
    await edit.evaluate((field, end) => field.setSelectionRange(end, end), end);
    await page.keyboard.insertText("!");
    await page.locator(".file-save").click();
    await page.locator(".file-dirty").waitFor({ state: "hidden" });
    expect(writes).toEqual([{ path, bytes: Buffer.from(after) }]);
  });
});

it.each([
  { name: "Enter", before: "a\rb\rc\n", caret: 5, key: "Enter", after: "a\rb\rc\r\n\n" },
  { name: "Delete", before: "a\rb\nc", caret: 2, key: "Delete", after: "a\r\n\nc" },
])("saves every break shown when a lone CR lands before an LF ($name)", async ({ before, caret, key, after }) => {
  const path = "lone.txt";
  server.files.set(path, textVersion("lone", before));
  await withFiles({ worker: false }, async (page) => {
    await openFile(page, path);
    await page.getByRole("tab", { name: "Edit", exact: true }).click();
    await page.locator(".file-editor").evaluate((field, caret) => field.setSelectionRange(caret, caret), caret);
    await page.keyboard.press(key);
    await page.locator(".file-save").click();
    await page.locator(".file-dirty").waitFor({ state: "hidden" });
    expect(writes).toEqual([{ path, bytes: Buffer.from(after) }]);
  });
});

it("keeps mixed endings attached to the surviving lines across two saves", async () => {
  const path = "mixed.txt";
  server.files.set(path, textVersion("mixed", "start\r\nsame\nsame\r\nfinish"));
  await withFiles({ worker: false }, async (page) => {
    await openFile(page, path);
    await page.getByRole("tab", { name: "Edit", exact: true }).click();
    const editor = page.locator(".file-editor");
    // Delete the first of two identical lines. The one left has CRLF.
    await editor.evaluate((field) => field.setSelectionRange(6, 11));
    await page.keyboard.press("Delete");
    await page.locator(".file-save").click();
    await page.locator(".file-dirty").waitFor({ state: "hidden" });
    expect(writes[0]?.bytes).toEqual(Buffer.from("start\r\nsame\r\nfinish"));

    // Save took the focus.
    await editor.focus();
    await editor.evaluate((field) => field.setSelectionRange(field.value.length, field.value.length));
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("added");
    await page.locator(".file-save").click();
    await page.locator(".file-dirty").waitFor({ state: "hidden" });
    expect(writes.map(({ bytes }) => bytes)).toEqual([
      Buffer.from("start\r\nsame\r\nfinish"),
      Buffer.from("start\r\nsame\r\nfinish\r\nadded"),
    ]);
  });
});

it("checks the version again when a text file changes before the stream opens", async () => {
  const path = "moved.txt";
  const newer = textVersion("new", "New text");
  const older = textVersion("old", "Old text", { afterProbe: () => server.files.set(path, newer) });
  server.files.set(path, older);
  await withFiles({}, async (page) => {
    await openFile(page, path);
    await page.getByText("New text", { exact: true }).waitFor();
    expect(fileRanges.map(({ range }) => range)).toEqual(Array(2).fill({ offset: 0, bytes: 4096 }));
    expect(asked(path).map(({ ifMatch }) => ifMatch)).toEqual([older.etag, newer.etag]);
  });
});

const changingText = (path, { readError } = {}) => {
  const versions = [];
  const rewrite = () => {
    const version = textVersion(versions.length, `Version ${versions.length}`, { afterProbe: rewrite, readError });
    versions.push(version);
    server.files.set(path, version);
  };
  rewrite();
  return versions;
};

it("reads through JSON after three version conflicts", async () => {
  const path = "changing.txt";
  const versions = changingText(path);
  await withFiles({}, async (page) => {
    await openFile(page, path);
    await page.getByText("Version 3", { exact: true }).waitFor();
    expect(fileRanges.map(({ range }) => range)).toEqual([...Array(3).fill({ offset: 0, bytes: 4096 }), undefined]);
    expect(asked(path).map(({ ifMatch }) => ifMatch)).toEqual(versions.slice(0, 3).map(({ etag }) => etag));
  });
});

it("offers Retry when the file keeps changing and JSON fails", async () => {
  const path = "retry.txt";
  changingText(path, { readError: "Transient RPC failure" });
  await withFiles({}, async (page) => {
    await row(page, path).dblclick();
    await page.getByText("Could not read this file.", { exact: true }).waitFor();
    expect(asked(path)).toHaveLength(3);
    expect(fileRanges.at(-1)).toEqual({ path, range: undefined });
    server.files.set(path, textVersion("stable", "Readable again"));
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.getByText("Readable again", { exact: true }).waitFor();
  });
});

it("recovers when an open large text file changes again during a scroll restart", async () => {
  const path = "rewritten.txt";
  const initial = textVersion("initial", logText("First log"));
  const latest = textVersion("latest", logText("Latest log"));
  const intermediate = textVersion("intermediate", logText("Intermediate log"), {
    afterProbe: () => server.files.set(path, latest),
  });
  server.files.set(path, initial);
  await withFiles({}, async (page) => {
    await openFile(page, path);
    await page.getByText("First log", { exact: true }).waitFor();
    server.files.set(path, intermediate);
    await page.locator(".fpmore").scrollIntoViewIfNeeded();
    await page.getByText("Latest log", { exact: true }).waitFor({ state: "attached" });
    expect((await recordOf(page, path)).value.file.of).toBe(latest.rpcVersion);
    expect(fileRanges.map(({ range }) => range)).toEqual(Array(3).fill({ offset: 0, bytes: 4096 }));
    expect(asked(path).slice(0, 4).map(({ range, ifMatch }) => [range, ifMatch])).toEqual([
      ["bytes=0-262143", initial.etag],
      ["bytes=262144-524287", initial.etag],
      ["bytes=0-262143", intermediate.etag],
      ["bytes=0-262143", latest.etag],
    ]);
  });
});

it("can restart a large preview after a refused restart", async () => {
  const path = "restart.txt";
  server.files.set(path, textVersion("first", logText("First log")));
  await withFiles({}, async (page) => {
    await openFile(page, path);
    await page.getByText("First log", { exact: true }).waitFor();
    const denied = textVersion("denied", logText("Denied log"), {
      afterProbe: () => { denied.refusal = [403, "access_denied"]; },
    });
    server.files.set(path, denied);
    const refusal = page.waitForResponse((response) => response.url().endsWith("/v1/assets") && response.status() === 403);
    await page.locator(".fpmore").scrollIntoViewIfNeeded();
    await refusal;
    expect(fileRanges.map(({ range }) => range)).toEqual(Array(2).fill({ offset: 0, bytes: 4096 }));
    server.files.set(path, textVersion("allowed", logText("Readable log")));
    await page.locator(".fpmore").click();
    await page.getByText("Readable log", { exact: true }).waitFor({ state: "attached" });
    expect(fileRanges.map(({ range }) => range)).toEqual(Array(3).fill({ offset: 0, bytes: 4096 }));
  });
});

it("plays a large video from its first parts and seeks to 70%, keeping none of it", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    await video(page).evaluate(async (element) => {
      element.currentTime = element.duration * 0.7;
      await new Promise((resolve) => element.addEventListener("seeked", resolve, { once: true }));
    });
    const ranged = asked("clip.webm").filter(({ range }) => range);
    expect(ranged.length).toBeGreaterThan(0);
    expect(ranged.every(({ ifMatch }) => ifMatch === '"v1"')).toBe(true);
    expect(read).toEqual([]);
    const { value } = await streamOf(page, "clip.webm");
    expect(value.file).toMatchObject({ size: LARGE.length, mime: "video/webm", streamed: true, of: '"v1"' });
    expect(value.file.content_b64).toBeUndefined();
    expect((await recordOf(page, "clip.webm")).value.file).toBeUndefined();
  });
});

it("shows a large picture from one GET, and paints it from the cache after", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "photo.png");
    await pictureShown(page);
    expect(asked("photo.png")).toHaveLength(1);
    expect((await recordOf(page, "photo.png")).value.file).toMatchObject({ paged: true, of: '"p1"' });
    server.files.get("photo.png").held = new Promise(() => {});
    await page.evaluate(() => window.mountFiles());
    await openFile(page, "photo.png");
    await pictureShown(page);
    expect(read).toEqual([]);
  });
});

it("downloads a kept picture again only once it has changed", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "photo.png");
    await pictureShown(page);
    const sent = () => page.evaluate(() => window.bodyBytes);
    const reopened = async (reads) => {
      await page.evaluate(() => window.mountFiles());
      await openFile(page, "photo.png");
      await expect.poll(() => asked("photo.png").length).toBe(reads);
      await pictureShown(page);
    };
    const first = await sent();
    const before = (await recordOf(page, "photo.png")).value;
    await reopened(2);
    await expect.poll(async () => (await recordOf(page, "photo.png")).value.openedAt).toBeGreaterThan(before.openedAt);
    expect((await recordOf(page, "photo.png")).value.file).toEqual(before.file);
    expect(await sent()).toBe(first);
    server.files.set("photo.png", { bytes: LARGE_PICTURE, etag: '"p2"', mime: "image/png" });
    await reopened(3);
    await expect.poll(async () => (await recordOf(page, "photo.png")).value.file.of).toBe('"p2"');
    expect(await sent()).toBe(first + LARGE_PICTURE.length);
    expect(read).toEqual([]);
  });
});

it("reads a replaced video again when asked, and never mixes the two", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    server.files.set("clip.webm", { bytes: LARGE, etag: '"v2"', mime: "video/webm" });
    await video(page).evaluate((element) => { element.currentTime = element.duration * 0.7; element.load(); });
    await page.locator(".fpreview .media-card-retry, .media-card-retry").click();
    await canShowFrame(page);
    expect((await streamOf(page, "clip.webm")).value.file.of).toBe('"v2"');
  });
});

it("does not read another way what the bridge refuses", async () => {
  Object.assign(server.files.get("clip.webm"), { refusal: [403, "access_denied"] });
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm").catch(() => {});
    await page.locator('.media-card[data-media-phase="failed"]').waitFor();
    expect(read).toEqual([]);
  });
});

it("loads the video whole where no worker can stream it", async () => {
  await withFiles({ worker: false }, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    expect(await video(page).getAttribute("src")).toMatch(/^blob:/);
    expect(asked("clip.webm")).toHaveLength(1);
  });
});

it("reads through the bridge's own call where it has no asset GET", async () => {
  await withFiles({ streams: false }, async (page) => {
    await openFile(page, "photo.png");
    await pictureShown(page);
    expect(read.length).toBeGreaterThan(0);
    expect(server.requests).toEqual([]);
  });
});

it("shows a held video again after the worker is gone", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: null } });
      window.mountFiles();
    });
    await openFile(page, "clip.webm");
    await page.waitForFunction(() => document.querySelector("video.fmedia")?.src.startsWith("blob:"));
    await canShowFrame(page);
  });
});

it("reads a held video by pages once reconnected without streams", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    await reconnectWithoutStreams(page);
    await page.evaluate(() => window.mountFiles());
    await openFile(page, "clip.webm");
    await playsFromPages(page);
  });
});

it("turns an open video to pages when its connection comes back without streams", async () => {
  await withFiles({}, async (page) => {
    // Everything past the first part waits, and is lost with the connection.
    await page.evaluate((deviceId) => {
      const { assets } = window.__layoutModules.contexts.contextFor(deviceId).session;
      const { open } = assets;
      const lost = new Promise((_, reject) => { window.loseConnection = () => reject(new Error("connection lost")); });
      assets.open = (locator, how) => (how?.range?.start > 0 ? lost : open(locator, how));
    }, deviceId);
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    await reconnectWithoutStreams(page);
    await page.evaluate(() => window.loseConnection());
    await playsFromPages(page);
  });
});

it("reads the next file while the reads of two left behind are still held", async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  for (const name of ["one.png", "two.png"]) server.files.set(name, { bytes: LARGE_PICTURE, etag: `"${name}"`, mime: "image/png", held });
  await withFiles({}, async (page) => {
    try {
      for (const name of ["one.png", "two.png"]) {
        await page.locator(`.frow[data-path="${name}"]`).dblclick();
        await expect.poll(() => asked(name).length).toBe(1);
      }
      await openFile(page, "photo.png");
      await pictureShown(page);
      expect(asked("photo.png")).toHaveLength(1);
    } finally { release(); }
  });
});

it("leaves a video another tab changed since to that tab's copy", async () => {
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    // As an app from before streaming keeps a small body it read since.
    await page.evaluate(({ address, content_b64, size }) => window.__layoutModules.cache.writeCached(address, {
      openedAt: Date.now(), file: { path: "clip.webm", mime: "video/webm", size, truncated: false, content_b64, revision: "older-app" },
    }), { address: { deviceId, entityId, kind: "file", sub: "clip.webm" }, content_b64: LARGE.subarray(0, 1000).toString("base64"), size: 1000 });
    server.files.get("clip.webm").held = new Promise(() => {});
    await page.evaluate(() => window.mountFiles());
    await openFile(page, "clip.webm");
    await page.waitForFunction(() => document.querySelector(".fpsize")?.textContent === "1000 bytes");
  });
});

it("never goes back to the copy a streamed video replaced", async () => {
  const file = server.files.get("clip.webm");
  file.bytes = recording;
  await withFiles({}, async (page) => {
    await openFile(page, "clip.webm");
    await canShowFrame(page);
    Object.assign(file, { bytes: LARGE, etag: '"v2"' });
    await page.evaluate(() => window.mountFiles());
    await openFile(page, "clip.webm");
    await page.waitForFunction(() => document.querySelector("video.fmedia")?.src.includes("/.media/"));
    await page.evaluate(async ({ deviceId, entityId }) => {
      for (const path of ["1.webm", "2.webm", "3.webm", "4.webm", "5.webm"]) {
        await window.__layoutModules.lifetime.cacheFileBody({ deviceId, entityId, path, written: null,
          file: { path, streamed: true, mime: "video/webm", size: 9e6, of: '"new"', truncated: false, editable: false } });
      }
    }, { deviceId, entityId });
    await expect.poll(() => streamOf(page, "clip.webm")).toBeUndefined();
    expect(await recordOf(page, "clip.webm")).toBeUndefined();
    expect(await page.locator(".fpsize").innerText()).toBe(`${LARGE.length} bytes`);
  });
});

/** Open clip.webm and hold its first answer, of v1, while `during` runs and
 *  the file on disk becomes v2. */
const answeringLate = (during) => async (page) => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  server.files.set("clip.webm", { bytes: recording, etag: '"v1"', mime: "video/webm", held });
  try {
    await page.locator('.frow[data-path="clip.webm"]').dblclick();
    await expect.poll(() => asked("clip.webm").length).toBe(1);
    server.files.set("clip.webm", { bytes: LARGE, etag: '"v2"', mime: "video/webm" });
    await during(page);
  } finally { release(); }
};
const v2 = { path: "clip.webm", streamed: true, mime: "video/webm", size: LARGE.length, of: '"v2"', truncated: false, editable: false };
const keep = (page, files) => page.evaluate(async ({ deviceId, entityId, files }) => {
  for (const file of files) await window.__layoutModules.lifetime.cacheFileBody({ deviceId, entityId, path: file.path, file });
}, { deviceId, entityId, files });
const evict = (page, kinds) => page.evaluate(async ({ deviceId, entityId, kinds }) => {
  await window.__layoutModules.cache.deleteCached(kinds.map((kind) => ({ deviceId, entityId, kind, sub: "clip.webm" })));
}, { deviceId, entityId, kinds });
const sizeShown = (page) => page.locator(".fpsize").innerText();

for (const kinds of [["file"], ["file", "file-stream"]]) {
  it(`reads a video again when a newer copy came and went (${kinds}) during its read`, async () => {
    await withFiles({}, async (page) => {
      await answeringLate(async () => {
        await keep(page, [v2]);
        await canShowFrame(page);
        await evict(page, kinds);
        await expect.poll(() => recordOf(page, "clip.webm")).toBeUndefined();
      })(page);
      await expect.poll(async () => (await recordOf(page, "clip.webm"))?.value.streamed).toBe(true);
      expect((await streamOf(page, "clip.webm")).value.file.of).toBe('"v2"');
      expect(await sizeShown(page)).toBe(`${LARGE.length} bytes`);
      expect(asked("clip.webm").filter(({ range }) => !range)).toHaveLength(2);
    });
  });
}

it("reads a video once when only a leftover of it is evicted during the read", async () => {
  await withFiles({}, async (page) => {
    await keep(page, [v2]);
    await evict(page, ["file"]);
    await answeringLate(() => evict(page, ["file-stream"]))(page);
    let file;
    await expect.poll(async () => {
      file = (await recordOf(page, "clip.webm"))?.value.file;
      return file;
    }, { timeout: 10_000 }).toBeTruthy();
    expect(file.of).toBe('"v1"');
    expect(asked("clip.webm")).toHaveLength(1);
  });
});

for (const kinds of [["file"], ["file", "file-stream"]]) {
  it(`plays a held video by pages though it is evicted (${kinds}) during the first read`, async () => {
    let release;
    await withFiles({}, async (page) => {
      await openFile(page, "clip.webm");
      await canShowFrame(page);
      server.files.get("clip.webm").held = new Promise((resolve) => { release = resolve; });
      try {
        await reconnectWithoutStreams(page);
        await page.evaluate(() => window.mountFiles());
        await expect.poll(() => read.length).toBe(1);
        await evict(page, kinds);
      } finally { release(); }
      await playsFromPages(page);
    });
  });
}

it("says so when a video's copy goes during its second read too, and stops", async () => {
  const release = [];
  const hold = () => { server.files.get("clip.webm").held = new Promise((resolve) => { release.push(resolve); }); };
  hold();
  await withFiles({}, async (page) => {
    try {
      await page.locator('.frow[data-path="clip.webm"]').dblclick();
      for (const nth of [0, 1]) {
        await expect.poll(() => asked("clip.webm").length).toBe(nth + 1);
        await page.evaluate(({ deviceId, entityId }) => window.__layoutModules.cache.writeCached(
          { deviceId, entityId, kind: "file", sub: "clip.webm" }, { streamed: true, openedAt: 1 }), { deviceId, entityId });
        await evict(page, ["file"]);
        hold();
        release[nth]();
      }
      await page.waitForFunction(() => /did not finish loading|Couldn.t load|Retry/i.test(document.querySelector("#tabbody").textContent));
      expect(asked("clip.webm")).toHaveLength(2);
    } finally { release.forEach((go) => go()); }
  });
});

it("previews and downloads the selected desktop workspace source when two roots share a filename", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, SHELL_HTML, { basePath, styles: SHELL_STYLES });
    await loadBrowserModules(page, {
      files: "src/views/files.js", roots: "src/core/filesRoots.js", scope: "src/core/cacheScope.js",
      desktop: "src/core/httpDesktopEndpoint.js", requests: "src/core/assetRequests.js", contexts: "src/core/deviceContexts.js",
    }, basePath);
    const expected = await page.evaluate(() => {
      const { files, roots, scope, desktop, requests, contexts } = window.__layoutModules;
      const deviceId = "desktop-workspace";
      const workspaceRoots = roots.workspaceFilesRoots({
        entity_id: "workspace-conversation",
        directories: [{ source_id: "code", is_git: true }, { source_id: "docs", is_git: false }],
      }, "workspace");
      const picture = (color) => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
        const context = canvas.getContext("2d");
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return canvas.toDataURL("image/png").split(",")[1];
      };
      const bodies = { code: picture("red"), docs: picture("blue") };
      const held = new Map();
      const ok = (value) => ({ ok: true, value });
      window.desktopLocators = [];
      const endpoint = desktop.createDesktopHttpEndpoint({ identity: { handle: "native" }, api: {
        assetStream: 1,
        assetOpen(_handle, id, locator) {
          window.desktopLocators.push(locator);
          const { kind, workspace_id, source_id, path, ...extra } = locator;
          if (kind !== "file" || workspace_id !== "workspace" || !Object.hasOwn(bodies, source_id)
              || path !== "photo.png" || Object.keys(extra).length) return { ok: false, error: { code: "invalid_params" } };
          const bytes = Uint8Array.fromBase64(bodies[source_id]);
          const etag = source_id === "code" ? "a" : "b";
          held.set(id, bytes);
          return ok({ status: 200, length: bytes.length, headers: {
            "Content-Length": String(bytes.length), "Content-Type": "image/png", ETag: '"' + etag.repeat(64) + '"',
          } });
        },
        assetRead(id) {
          const bytes = held.get(id);
          held.delete(id);
          return ok({ bytes, done: true });
        },
        assetClose(id) { held.delete(id); return ok(); },
        assetSave() { throw new Error("A small download should use the download manager"); },
      } });
      const call = async (method, { path }) => {
        if (method !== "fs.tree") throw new Error(`Unexpected RPC ${method}`);
        return { path, entries: [{ name: "photo.png", kind: "file" }] };
      };
      contexts.adoptDeviceSession({ deviceId, call, close() {}, assets: requests.createAssetStreams({
        lifetime: new AbortController().signal,
        fetchAsset: (headers, signal, wanted) => endpoint.fetchAsset({}, headers, signal, wanted),
      }) });
      files.renderFilesTab(document.querySelector("#tabbody"), {
        roots: workspaceRoots, callRpc: call, cacheScope: scope.scopeFor(deviceId), layoutEntityId: "workspace",
      });
      return { bodies, scopes: workspaceRoots.map((root) => root.scope) };
    });
    expect(expected.scopes).toEqual([
      { workspace_id: "workspace", source_id: "code", entity_id: "workspace-conversation" },
      { workspace_id: "workspace", source_id: "docs" },
    ]);
    expect(expected.bodies.code).not.toBe(expected.bodies.docs);
    for (const [source, body] of Object.entries(expected.bodies)) {
      const row = page.locator(`[data-root="${source}"] .frow[data-path="photo.png"]`);
      const locator = { kind: "file", workspace_id: "workspace", source_id: source, path: "photo.png" };
      await row.dblclick();
      await expect.poll(() => page.evaluate(() => window.desktopLocators.at(-1))).toEqual(locator);
      await pictureShown(page);
      await expect.poll(() => page.locator("img.fimg").evaluate(async (image) =>
        new Uint8Array(await (await fetch(image.currentSrc)).arrayBuffer()).toBase64())).toBe(body);

      const opened = await page.evaluate(() => window.desktopLocators.length);
      await row.click({ button: "right" });
      const saving = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "Download", exact: true }).click();
      const saved = await saving;
      expect(saved.suggestedFilename()).toBe("photo.png");
      expect((await readFile(await saved.path())).toString("base64")).toBe(body);
      expect(await page.evaluate((opened) => window.desktopLocators.slice(opened), opened)).toEqual([locator]);
    }
  }, { width: 1024, height: 768 });
});
