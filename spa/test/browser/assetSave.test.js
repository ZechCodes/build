import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

const MIB = 1_048_576;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const patterned = (size) => Buffer.from(Uint8Array.from({ length: size }, (_, index) => (index * 31 + (index >> 12)) & 255));

/** Serve `files` from the page's own origin under /saved, count the GETs, and
 *  cut one marked `short` halfway. */
function servedFiles(files) {
  const requests = [];
  const plugin = {
    name: "test-saved-files",
    configureServer(server) {
      server.middlewares.use("/saved", (request, response) => {
        requests.push(request.url);
        const { bytes, short } = files[request.url];
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
        if (!short) return response.end(bytes);
        response.write(bytes.subarray(0, bytes.length / 2), () => setTimeout(() => response.destroy(), 50));
      });
    },
  };
  return { requests, plugin };
}

const save = (page, url, name) => page.evaluate(({ url, name }) => window.__layoutModules.save.saveAsset({
  name,
  open: async ({ signal }) => {
    const response = await fetch(url, { signal });
    return { size: Number(response.headers.get("Content-Length")), mime: response.headers.get("Content-Type"), stream: response.body };
  },
}).then(() => null, (error) => error.message), { url, name });

async function savedBytes(download) {
  const parts = [];
  for await (const part of await download.createReadStream()) parts.push(part);
  return Buffer.concat(parts);
}

const phone = (plugin) => ({ width: 390, height: 844, hasTouch: true, plugins: [downloadWorker, plugin] });

it("saves empty, active, small and large files exactly, with one GET each", async () => {
  const files = {
    "/empty.txt": { bytes: Buffer.alloc(0) },
    "/page.html": { bytes: Buffer.from("<script>document.title='ran'</script>") },
    "/small.bin": { bytes: patterned(3 * MIB + 7) },
    "/large.bin": { bytes: patterned(20 * MIB + 13) },
  };
  const { requests, plugin } = servedFiles(files);
  await withLayoutPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { save: "src/core/assetSave.js" }, basePath);
    await useDownloadWorker(page);
    for (const [path, { bytes }] of Object.entries(files)) {
      const name = path.slice(1);
      const [download, error] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), save(page, `/saved${path}`, name)]);
      expect(error).toBeNull();
      expect(download.suggestedFilename()).toBe(name);
      expect(digest(await savedBytes(download))).toBe(digest(bytes));
    }
    expect(requests).toEqual(Object.keys(files));
    expect(await page.title()).not.toBe("ran");
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
  }, phone(plugin));
}, 40_000);

it("leaves no finished file when a large body is cut short", async () => {
  const { requests, plugin } = servedFiles({ "/large.bin": { bytes: patterned(20 * MIB), short: true } });
  await withLayoutPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { save: "src/core/assetSave.js" }, basePath);
    await useDownloadWorker(page);
    const [download, error] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), save(page, "/saved/large.bin", "large.bin")]);
    expect(error).toBeTruthy();
    expect(await download.failure()).toBeTruthy();
    expect(requests).toEqual(["/large.bin"]);
  }, phone(plugin));
}, 40_000);

/** The bridge's asset GET for one large file and a few pictures. The file's
 *  first body is slow and `cutOnce` drops it partway. */
function assetBridge(file, { cutOnce, picture = patterned(200_000) }) {
  const requests = [];
  let cut = cutOnce;
  const plugin = {
    name: "test-asset-bridge",
    configureServer(server) {
      server.middlewares.use("/asset", async (request, response) => {
        const { path } = JSON.parse(Buffer.from(request.headers["x-build-asset"], "base64url"));
        const { range, "if-match": match } = request.headers;
        requests.push({ path, range, match });
        const bytes = path === "large.bin" ? file : picture;
        const start = Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0);
        response.writeHead(range ? 206 : 200, {
          "Content-Type": "application/octet-stream", "Content-Length": bytes.length - start, ETag: '"v1"',
          ...(range && { "Content-Range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` }),
        });
        for (let at = start; at < bytes.length; at += MIB) {
          if (path === "large.bin" && cut && at >= bytes.length / 2) {
            cut = false;
            return response.destroy();
          }
          response.write(bytes.subarray(at, at + MIB));
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return response.end();
      });
    },
  };
  return { requests, plugin };
}

it.each([
  ["with one GET when nothing interrupts it", false],
  ["without a gap or a repeat when its connection drops", true],
])("saves through the shared client beside a gallery %s", async (_what, cutOnce) => {
  const file = patterned(12 * MIB + 5);
  const { requests, plugin } = assetBridge(file, { cutOnce });
  await withLayoutPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { save: "src/core/assetSave.js", client: "src/core/assetRequests.js" }, basePath);
    await useDownloadWorker(page);
    const [download, outcome] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), page.evaluate(async () => {
      const { save, client } = window.__layoutModules;
      const assets = client.createAssetStreams({
        lifetime: new AbortController().signal, fetchAsset: (headers, signal) => fetch("/asset", { headers, signal }),
      });
      const saving = save.saveAsset({ name: "large.bin", open: (how) => assets.open({ kind: "file", path: "large.bin" }, how) });
      const gallery = Array.from({ length: 6 }, async (_, index) =>
        (await client.assetBytes(await assets.open({ kind: "file", path: `${index}.png` }))).length);
      return { pictures: await Promise.all(gallery), saved: await saving.then(() => true, (error) => error.message) };
    })]);
    expect(outcome).toEqual({ pictures: Array(6).fill(200_000), saved: true });
    expect(digest(await savedBytes(download))).toBe(digest(file));
    const saves = requests.filter(({ path }) => path === "large.bin");
    expect(saves[0]).toEqual({ path: "large.bin", range: undefined, match: undefined });
    expect(saves).toHaveLength(cutOnce ? 2 : 1);
    if (cutOnce) expect(saves[1]).toMatchObject({ range: expect.stringMatching(/^bytes=[1-9]\d*-/), match: '"v1"' });
    expect(requests).toHaveLength(saves.length + 6);
  }, phone(plugin));
}, 40_000);
