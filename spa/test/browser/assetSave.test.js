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
