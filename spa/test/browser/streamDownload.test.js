import { downloadWorker, useDownloadWorker } from "./downloadWorker.mjs";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

it("streams the real download response on a phone viewport without creating a Blob or a cache entry", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { downloads: "src/core/streamDownload.js" }, basePath);
    await useDownloadWorker(page);
    await page.evaluate(() => {
      const csp = document.createElement("meta");
      csp.httpEquiv = "Content-Security-Policy";
      csp.content = "frame-src 'none'";
      document.head.append(csp);
      URL.createObjectURL = () => { throw new Error("Unexpected Blob"); };
      window.reads = [];
    });
    const size = 7 * 1_048_576 + 13;
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 6000 }),
      page.evaluate((size) => window.__layoutModules.downloads.streamDownload("Résumé (1).mp4", size, async (offset) => {
        window.reads.push(offset);
        return new Uint8Array(Math.min(size - offset, 1_048_576)).fill(offset / 1_048_576);
      }), size),
    ]);
    expect(download.suggestedFilename()).toBe("Résumé (1).mp4");
    const hash = createHash("sha256");
    for await (const part of await download.createReadStream()) hash.update(part);
    const expected = createHash("sha256");
    const offsets = [];
    for (let offset = 0; offset < size; offset += 1_048_576) {
      offsets.push(offset);
      expected.update(Buffer.alloc(Math.min(size - offset, 1_048_576), offset / 1_048_576));
    }
    expect(hash.digest("hex")).toEqual(expected.digest("hex"));
    expect(await page.evaluate(() => window.reads)).toEqual(offsets);
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    expect(await page.evaluate(async (url) => (await fetch(url)).status, download.url())).toBe(410);
  }, { width: 390, height: 844, hasTouch: true, plugins: [downloadWorker] });
}, 20_000);
