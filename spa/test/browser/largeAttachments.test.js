import { expect, it } from "vitest";
import answer from "../../../fixtures/api/v1/tasks.get.json";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

const shell = '<div id="tabbody" class="flush"><div id="task-pane" class="task-surface"></div></div>';
const styles = (basePath) => `@import url("${basePath}src/styles/tasks.css");
  @import url("${basePath}src/styles/surfaces.css");
  html, body { height:100%; margin:0; } body { display:block; } #tabbody { height:100%; }`;

async function mountUpload(page, basePath) {
  await mountLayout(page, shell, { basePath, styles: styles(basePath) });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", contexts: "src/core/deviceContexts.js",
    adapter: "src/core/bridgeApi/v1/index.js", changes: "src/core/changeEvents.js",
  }, basePath);
  await page.evaluate(async (task) => {
    const { cache, taskPage, contexts, adapter, changes } = window.__layoutModules;
    const deviceId = "dev-1";
    const greeting = { api_version: "3.24.0", capabilities: ["fs.uploadBegin", "fs.largeUploads", "tasks.attachments"] };
    const call = async (method) => (method === "session.hello" ? greeting : {});
    const connect = async sessionId => {
      const context = contexts.adoptDeviceSession({ deviceId, sessionId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
      contexts.adoptBridgeSelection(context, { version: greeting.api_version }, adapter.create(call, greeting));
      await changes.greetBridge(call, { deviceId });
    };
    await connect("first");
    await cache.writeTasksRecord(deviceId, "proj-1", { tasks: [task], columns: [] });
    await cache.writeTaskRecord(deviceId, "proj-1", task.id, { task, timeline: [] });
    window.calls = [];
    let attempt = 0;
    const callRpc = async (method, params) => {
      if (method === "fs.uploadBegin") {
        window.calls.push(params);
        attempt++;
        return { upload_id: String(attempt), chunk_bytes: 4 * 1024 ** 2, received: attempt === 2 ? 3 * 1024 ** 2 : 0 };
      }
      if (method === "fs.uploadChunk") {
        const size = atob(params.content_b64).length;
        window.calls.push({ offset: params.offset, size });
        if (attempt === 1 && params.offset >= 2 * 1024 ** 2) {
          return new Promise((_, reject) => {
            window.disconnect = () => {
              reject(new Error("session closed"));
              return connect("replacement");
            };
          });
        }
        if (attempt === 2) throw Object.assign(new Error("Not enough space on this computer. Free at least 26 MiB to upload this file and leave 512 MiB free."), { code: "unavailable" });
        return { received: params.offset + size };
      }
      if (method === "fs.uploadAbort") { window.calls.push("abort"); return {}; }
      if (method === "fs.uploadFinish") return { path: "saved", name: "screen-recording.mp4", size: 6 * 1024 ** 2, mime: "video/mp4" };
      return new Promise(() => {});
    };
    window.uploadPage = taskPage.mountTaskPage(document.querySelector("#task-pane"), {
      deviceId, projectId: "proj-1", projectKey: "dev-1|proj-1", taskId: task.id,
      feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc,
      catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {},
    });
  }, answer.result.task);
}

for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1280, 800]]) {
  it(`keeps a ${label} comment across a failed chunk and retries from the start`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountUpload(page, basePath);
      const field = page.locator("#task-comment");
      const draft = "Here’s the screen recording of the issue.";
      await field.fill(draft);
      await page.locator(".task-composer input[type=file]").evaluate((picker) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(6 * 1024 ** 2)], "screen-recording.mp4", { type: "video/mp4" }));
        picker.files = transfer.files;
        picker.dispatchEvent(new Event("change"));
      });
      await page.waitForFunction(() => !!window.disconnect, null, { timeout: 5000 });
      const [begin, ...chunks] = await page.evaluate(() => window.calls);
      expect(begin).toEqual({
        attachment: { project_id: "proj-1" }, name: "screen-recording.mp4", size: 6 * 1024 ** 2,
        resume_key: expect.any(String), resume_signature: expect.any(String), resume_public_key: expect.any(String),
      });
      expect(chunks).toEqual(Array.from({ length: 3 }, (_, index) => ({ offset: index * 1048576, size: 1048576 })));
      expect(await page.locator(".task-composer button[type=submit]").isDisabled()).toBe(true);
      await page.locator(".composer-chip.uploading").click();
      expect(await page.locator(".composer-file-note").innerText()).toContain("33%");
      await captureLayout(page, `upload-progress-${label}.png`);
      await page.evaluate(() => window.disconnect());
      await page.locator(".composer-chip.failed").click();
      expect(await page.locator(".composer-file-note").innerText()).toContain("Not enough space");
      await captureLayout(page, `upload-error-${label}.png`);
      const [resumed, next, abort] = await page.evaluate(() => window.calls.slice(4));
      expect(resumed).toEqual({ ...begin, resume_signature: expect.any(String) });
      expect(resumed.resume_signature).not.toBe(begin.resume_signature);
      expect(next.offset).toBe(3 * 1024 ** 2);
      expect(abort).toBe("abort");
      await page.locator('[data-file-action="retry"]').click();
      await page.locator(".composer-chip.ready").waitFor();
      expect(await field.inputValue()).toBe(draft);
      expect(await page.evaluate(() => window.calls[7].resume_key)).not.toBe(begin.resume_key);
      expect(await page.evaluate(() => window.calls[8].offset)).toBe(0);
      await page.evaluate(() => window.uploadPage.dispose());
    }, { width, height, hasTouch: label === "phone", plugins: [deviceShim] });
  }, 30_000);
}
