import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SHELL_HTML, SHELL_STYLES, openFile } from "./filesExplorerSeed.mjs";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const deviceId = "preview-device";
const scope = { project_id: "preview-project", source_id: "docs", source_path: "/workspace/docs" };
const heading = (text) => `<h1>${text}</h1>`;
const mimes = { "page.html": "text/html", "notes.md": "text/markdown", "code.txt": "text/plain" };
const modules = { files: "src/views/files.js", scope: "src/core/cacheScope.js", events: "src/core/changeEvents.js",
  registry: "src/core/scopedSyncRegistry.js", cache: "src/core/localCache.js" };

async function mountDiskFiles(page, basePath, tracked = true) {
  await mountLayout(page, SHELL_HTML, { basePath, styles: SHELL_STYLES });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ deviceId, scope, tracked }) => {
    const { files, scope: { scopeFor }, events, registry } = window.__layoutModules;
    if (tracked) registry.registerScopedSync({ deviceId, scope: registry.deviceSyncScope() });
    const subscriptions = new Map();
    const callRpc = (method, params) => {
      if (method === "session.hello") return Promise.resolve({ api_version: "3.52.0", push_events: true,
        capabilities: ["changes.subscriptions", "changes.filesHints", "changes.projectSources",
          "sync.device", "sync.projectTasks", "sync.task"],
        events: ["changes"], changes: { subscriptions: true, mode: "subscriptions",
          kinds: ["state", "files", "files.hints"], batch_ms: { min: 1000, max: 600000 } } });
      if (method === "changes.subscribe") {
        subscriptions.set(params.subscription_id, params);
        return Promise.resolve({ subscription_id: params.subscription_id, watch: "live" });
      }
      if (method === "changes.unsubscribe") {
        subscriptions.delete(params.subscription_id);
        return Promise.resolve({ ok: true });
      }
      return window.diskRpc(method, params);
    };
    await events.greetBridge(callRpc, { deviceId });
    window.mountPreview = () => files.renderFilesTab(document.querySelector("#tabbody"), {
      scope, callRpc, cacheScope: scopeFor(deviceId),
    });
    window.view = window.mountPreview();
    await events.subscriptionsSettled();
    window.pushFile = (path) => {
      const subscription = [...subscriptions.values()].find((entry) => entry.scope?.kind === "project_source");
      if (!subscription) return false;
      events.dispatchChangeEvent({ type: "changes", subscription_id: subscription.subscription_id,
        items: [{ project_source: scope, files: { paths: [path], truncated: false } }] }, deviceId);
      return true;
    };
  }, { deviceId, scope, tracked });
}

async function withDiskFiles(check, tracked = true) {
  const dir = await mkdtemp(join(tmpdir(), "build-preview-refresh-"));
  try {
    const write = (path, text) => writeFile(join(dir, path), text);
    await Promise.all([write("page.html", heading("First HTML")), write("notes.md", "# First Markdown"), write("code.txt", "First source")]);
    await withLayoutPage(async ({ page, basePath }) => {
      let holdRead;
      await page.exposeFunction("diskRpc", async (method, { path }) => {
        if (method === "fs.tree") return { path, entries: (await readdir(dir)).map((name) => ({ name, kind: "file" })) };
        if (method !== "fs.read") throw new Error(`Unexpected RPC ${method}`);
        const bytes = await readFile(join(dir, path));
        const content_b64 = bytes.toString("base64");
        const gate = holdRead?.(path, bytes.toString());
        if (gate) await gate;
        return { path, size: bytes.length, mime: mimes[path], content_b64, revision: content_b64, editable: true };
      });
      await mountDiskFiles(page, basePath, tracked);
      const push = (path) => page.evaluate((name) => window.pushFile(name), path);
      await check({ page, write, push, interceptRead: (callback) => { holdRead = callback; } });
    }, { width: 1024, height: 768 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const expectText = (locator, text) => expect.poll(() => locator.textContent({ timeout: 800 }), { timeout: 2500 }).toBe(text);
const frameHeading = (page) => page.frameLocator("iframe.fhtml").locator("h1");

it("refreshes an open HTML preview when project-source hints arrive outside the sync owner", async () => {
  await withDiskFiles(async ({ page, write, push }) => {
    await openFile(page, "page.html");
    await expectText(frameHeading(page), "First HTML");
    await write("page.html", heading("Second HTML"));
    await push("page.html");
    await expectText(frameHeading(page), "Second HTML");
  }, false);
}, 30_000);

it("keeps the newest HTML bytes when two agent writes arrive during overlapping reads", async () => {
  await withDiskFiles(async ({ page, write, push, interceptRead }) => {
    await openFile(page, "page.html");
    await expectText(frameHeading(page), "First HTML");
    const middleRead = Promise.withResolvers();
    const latestRead = Promise.withResolvers();
    const releaseMiddle = Promise.withResolvers();
    const releaseLatest = Promise.withResolvers();
    interceptRead((path, text) => {
      if (path !== "page.html") return;
      if (text === heading("Middle HTML")) { middleRead.resolve(); return releaseMiddle.promise; }
      if (text === heading("Latest HTML")) { latestRead.resolve(); return releaseLatest.promise; }
    });
    try {
      await write("page.html", heading("Middle HTML"));
      expect(await push("page.html")).toBe(true);
      await middleRead.promise;
      await write("page.html", heading("Latest HTML"));
      expect(await push("page.html")).toBe(true);
      await latestRead.promise;
      releaseMiddle.resolve();
      // Waiting on the listing RPC or the push does not settle an fs.read.
      // Let the earlier answer finish its cache admission before the latest.
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 120)));
      releaseLatest.resolve();
      await expectText(frameHeading(page), "Latest HTML");
      await page.locator('[data-file-mode="source"]').click();
      await expectText(page.locator(".file-reading-layer .fsrc-code"), heading("Latest HTML"));
      await page.locator('[data-file-mode="preview"]').click();
      await expectText(frameHeading(page), "Latest HTML");
      await openFile(page, "notes.md");
      await expectText(page.locator(".file-reading-layer .plan h1"), "First Markdown");
      await write("notes.md", "# Second Markdown");
      expect(await push("notes.md")).toBe(true);
      await expectText(page.locator(".file-reading-layer .plan h1"), "Second Markdown");
      await openFile(page, "code.txt");
      await expectText(page.locator(".file-reading-layer .fsrc-code"), "First source");
      await write("code.txt", "Second source");
      expect(await push("code.txt")).toBe(true);
      await expectText(page.locator(".file-reading-layer .fsrc-code"), "Second source");
      await openFile(page, "page.html");
      await expectText(frameHeading(page), "Latest HTML");
    } finally { releaseMiddle.resolve(); releaseLatest.resolve(); }
  });
}, 30_000);
