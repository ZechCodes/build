// BUILD_UPLOAD_MEMORY=1 ../scripts/heavy-build.sh --short-test test/browser/uploadMemory.test.js
// Use a disk-backed File from this checkout. Neither Node nor the page
// constructs a file-sized buffer, even while setting the picker.
import { randomFillSync } from "node:crypto";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBrowserModules, withLayoutPage } from "./layoutHarness.mjs";

const MiB = 1024 ** 2;
const size = 384 * MiB + 17;

it.runIf(process.env.BUILD_UPLOAD_MEMORY === "1")("bounds peak Chromium heap and ArrayBuffer storage during a 384 MiB upload", async () => {
  const folder = await mkdtemp(join(process.env.BUILD_UPLOAD_DIRECTORY || process.cwd(), ".upload-memory-"));
  try {
    const path = join(folder, "screen.mp4");
    const file = await open(path, "wx");
    try {
      const block = Buffer.alloc(MiB);
      for (let offset = 0; offset < size; offset += MiB) {
        await file.writeFile(randomFillSync(block.subarray(0, Math.min(MiB, size - offset))));
      }
    } finally { await file.close(); }
    await withLayoutPage(async ({ page, basePath }) => {
      await loadBrowserModules(page, { uploads: "src/core/fileTransfer.js" }, basePath);
      await page.evaluate(() => {
        const input = document.createElement("input");
        input.type = "file";
        document.body.append(input);
      });
      await page.locator("input[type=file]").setInputFiles(path);
      const client = await page.context().newCDPSession(page);
      const usage = async () => {
        const { usedSize, backingStorageSize } = await client.send("Runtime.getHeapUsage");
        return usedSize + backingStorageSize;
      };
      const baseline = await usage();
      let peak = baseline;
      await page.exposeFunction("sampleMemory", async () => { peak = Math.max(peak, await usage()); });
      const transfer = latency => page.evaluate(async latency => {
        const started = performance.now();
        let longestGap = 0;
        let last = started;
        const beat = () => {
          const now = performance.now();
          longestGap = Math.max(longestGap, now - last);
          last = now;
        };
        const pulse = setInterval(beat, 50);
        const file = document.querySelector("input").files[0];
        let received = 0;
        const callRpc = async (method, params) => {
          if (latency) await new Promise(resolve => setTimeout(resolve, latency));
          if (method === "fs.uploadBegin") return { upload_id: "u", chunk_bytes: 4194304 };
          if (method === "fs.uploadFinish") return { size: received };
          if (method !== "fs.uploadChunk" || params.offset !== received) throw new Error("Unexpected upload call");
          const bytes = atob(params.content_b64).length;
          if (bytes > 1048576) throw new Error("Unexpected chunk size");
          received += bytes;
          await window.sampleMemory();
          return { received };
        };
        const result = await window.__layoutModules.uploads.transferFile(file, { parent: "", name: file.name, size: file.size },
          { callRpc, signal: new AbortController().signal, onProgress() {} });
        clearInterval(pulse);
        beat();
        return { ...result, longestGap, elapsed: performance.now() - started };
      }, latency);
      const samples = [];
      for (const latency of [0, 100]) {
        peak = baseline;
        const result = await transfer(latency);
        const rate = size / MiB / (result.elapsed / 1000);
        samples.push({ latency, ...result, MiBperSecond: rate, peak, baseline });
        expect(result.size).toBe(size);
        expect(peak - baseline).toBeLessThan(160 * MiB);
        expect(result.longestGap).toBeLessThan(1000);
      }
      const evidence = JSON.stringify(samples, null, 2);
      process.stdout.write(evidence + "\n");
      if (process.env.BUILD_UPLOAD_RESULTS) await writeFile(process.env.BUILD_UPLOAD_RESULTS, evidence + "\n");
    }, { width: 390, height: 844, hasTouch: true });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 120_000);
