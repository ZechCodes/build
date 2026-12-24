import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { waitForAsync } from "./asyncPageWait.mjs";
import { SHELL_HTML, SHELL_STYLES, openFile } from "./filesExplorerSeed.mjs";
import { serveHtmlPreviewShell } from "./htmlPreviewShellFixture.mjs";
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

async function withDiskFiles(check, tracked = true, shellAvailable = true) {
  const dir = await mkdtemp(join(tmpdir(), "build-preview-refresh-"));
  try {
    const write = (path, text) => writeFile(join(dir, path), text);
    await Promise.all([write("page.html", heading("First HTML")), write("notes.md", "# First Markdown"), write("code.txt", "First source")]);
    await withLayoutPage(async ({ page, basePath }) => {
      if (shellAvailable) await serveHtmlPreviewShell(page);
      else await page.route("**/html-preview-shell-v*.html", (route) => route.abort("internetdisconnected"));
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
      await check({ page, basePath, write, push, interceptRead: (callback) => { holdRead = callback; } });
    }, { width: 1024, height: 768 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const expectText = (locator, text) => expect.poll(() => locator.textContent({ timeout: 800 }), { timeout: 2500 }).toBe(text);
const frameHeading = (page) => page.frameLocator("iframe.fhtml-shell").frameLocator("iframe").locator("h1");
const fallbackHeading = (page) => page.frameLocator("iframe.fhtml-static").frameLocator("iframe").locator("h1");
const cacheEntityId = `project:${JSON.stringify([scope.project_id, scope.source_id, scope.source_path])}`;
const cacheAddress = (kind, sub) => ({ deviceId, entityId: cacheEntityId, kind, sub });
const readRecord = (page, address) => page.evaluate((key) => window.__layoutModules.cache.readCached(key), address);
const waitForInvalidation = (page, path, previous = null) => waitForAsync(page, async ({ address, previous }) => {
  const { readCached, recordWriteOf } = window.__layoutModules.cache;
  const record = await readCached(address);
  return record?.value.stale && recordWriteOf(record) !== previous;
}, { address: cacheAddress("file", path), previous }, { timeout: 2500 });
const setHidden = (page, value) => page.evaluate((hidden) => {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}, value);

async function expectSoftText(locator, text) {
  await locator.filter({ hasText: text }).waitFor({ timeout: 1500 }).catch(() => {});
  expect.soft(await locator.textContent({ timeout: 800 })).toBe(text);
}

it("refreshes project-source previews when scoped sync is unavailable", async () => {
  await withDiskFiles(async ({ page, basePath, write, push }) => {
    await openFile(page, "page.html");
    await expectText(frameHeading(page), "First HTML");
    await write("page.html", heading("Second HTML"));
    await push("page.html");
    await expectSoftText(frameHeading(page), "Second HTML");
    await page.locator('[data-file-mode="source"]').click();
    expect.soft(await page.locator(".fsrc-code").textContent()).toBe(heading("Second HTML"));
    await page.locator('[data-file-mode="preview"]').click();
    expect.soft(await frameHeading(page).textContent()).toBe("Second HTML");

    await openFile(page, "notes.md");
    await expectText(page.locator(".file-reading-layer .plan h1"), "First Markdown");
    await write("notes.md", "# Second Markdown");
    await push("notes.md");
    await expectSoftText(page.locator(".plan h1"), "Second Markdown");

    await openFile(page, "code.txt");
    await expectText(page.locator(".file-reading-layer .fsrc-code"), "First source");
    await write("code.txt", "Second source");
    await push("code.txt");
    await expectSoftText(page.locator(".fsrc-code"), "Second source");

    await openFile(page, "page.html");
    await expectText(frameHeading(page), "Second HTML");
    await page.reload();
    await mountDiskFiles(page, basePath, false);
    await expectText(frameHeading(page), "Second HTML");
  }, false);
}, 30_000);

it("refreshes held HTML in the script-free fallback when the shell is unavailable", async () => {
  await withDiskFiles(async ({ page, write, push }) => {
    await openFile(page, "page.html");
    await expectText(fallbackHeading(page), "First HTML");
    await write("page.html", heading("Second fallback HTML"));
    expect(await push("page.html")).toBe(true);
    await expectText(fallbackHeading(page), "Second fallback HTML");
    expect(await page.locator("iframe.fhtml-static").count()).toBe(1);
  }, true, false);
}, 30_000);

it("keeps the newest HTML bytes when a second hint arrives during a refresh", async () => {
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
      const before = await readRecord(page, cacheAddress("file", "page.html"));
      await write("page.html", heading("Latest HTML"));
      expect(await push("page.html")).toBe(true);
      await waitForInvalidation(page, "page.html", before.write);
      releaseMiddle.resolve();
      await latestRead.promise;
      await expectText(frameHeading(page), "First HTML");
      releaseLatest.resolve();
      await expectText(frameHeading(page), "Latest HTML");
      await page.locator('[data-file-mode="source"]').click();
      await expectText(page.locator(".file-reading-layer .fsrc-code"), heading("Latest HTML"));
      await write("page.html", heading("HTML while in Source"));
      expect(await push("page.html")).toBe(true);
      await expectText(page.locator(".file-reading-layer .fsrc-code"), heading("HTML while in Source"));
      await page.locator('[data-file-mode="preview"]').click();
      await expectText(frameHeading(page), "HTML while in Source");
    } finally { releaseMiddle.resolve(); releaseLatest.resolve(); }
  });
}, 30_000);

it("shows the cached HTML on reopen while refreshing an invalidated file", async () => {
  await withDiskFiles(async ({ page, basePath, write, push, interceptRead }) => {
    await openFile(page, "page.html");
    await expectText(frameHeading(page), "First HTML");
    await openFile(page, "notes.md");
    await write("page.html", heading("While closed"));
    expect(await push("page.html")).toBe(true);
    await waitForInvalidation(page, "page.html");

    await page.reload();
    await mountDiskFiles(page, basePath);
    const reading = Promise.withResolvers(), release = Promise.withResolvers();
    interceptRead((path) => {
      if (path !== "page.html") return;
      reading.resolve();
      return release.promise;
    });
    try {
      await page.locator('.frow[data-path="page.html"]').dblclick();
      await reading.promise;
      await expectText(frameHeading(page), "First HTML");
      expect(await page.locator(".fpdoc .throbber, .fpdoc .fpidle-error").count()).toBe(0);
      release.resolve();
      await expectText(frameHeading(page), "While closed");
    } finally { release.resolve(); }
  });
}, 30_000);

it("refreshes an open preview when the browser returns after a hidden filesystem change", async () => {
  await withDiskFiles(async ({ page, write, push }) => {
    await openFile(page, "page.html");
    await expectText(frameHeading(page), "First HTML");
    await setHidden(page, true);
    await write("page.html", heading("While hidden"));
    expect(await push("page.html")).toBe(true);
    await waitForInvalidation(page, "page.html");
    expect(await frameHeading(page).textContent()).toBe("First HTML");
    await setHidden(page, false);
    await expectText(frameHeading(page), "While hidden");
  }, false);
}, 30_000);

it("refreshes a first read superseded by a hint while the browser was hidden", async () => {
  await withDiskFiles(async ({ page, write, push, interceptRead }) => {
    const first = Promise.withResolvers(), release = Promise.withResolvers();
    interceptRead((path, bytes) => {
      if (path !== "page.html" || bytes !== heading("First HTML")) return;
      first.resolve();
      return release.promise;
    });
    try {
      await page.locator('.frow[data-path="page.html"]').dblclick();
      await first.promise;
      await setHidden(page, true);
      await write("page.html", heading("Updated during first read"));
      expect(await push("page.html")).toBe(true);
      await expect.poll(async () => (await readRecord(page, cacheAddress("tree", "")))?.value.stale).toBe(true);
      release.resolve();
      await expect.poll(async () => Boolean(await readRecord(page, cacheAddress("file", "page.html")))).toBe(true);
      await setHidden(page, false);
      await expectText(frameHeading(page), "Updated during first read");
    } finally { release.resolve(); }
  }, false);
}, 30_000);

it("honors confirmed Reload through a newer cache result and coalesces file hints", async () => {
  await withDiskFiles(async ({ page, write, push, interceptRead }) => {
    const path = "page.html";
    await openFile(page, path);
    await page.locator('[data-file-mode="edit"]').click();
    await page.locator(".file-editor").fill("Draft to discard");
    await write(path, heading("External change"));
    expect(await push(path)).toBe(true);
    await expectText(page.locator(".file-save-status"), "File changed on disk");

    const background = Promise.withResolvers(), releaseBackground = Promise.withResolvers();
    const reload = Promise.withResolvers(), releaseReload = Promise.withResolvers();
    let backgroundReads = 0;
    interceptRead((name, bytes) => {
      if (name !== path) return;
      if (bytes === heading("Manual reload")) { reload.resolve(); return releaseReload.promise; }
      backgroundReads++;
      if (bytes === heading("First hint")) { background.resolve(); return releaseBackground.promise; }
    });
    const changed = async (text) => {
      const before = await readRecord(page, cacheAddress("file", path));
      await write(path, heading(text));
      expect(await push(path)).toBe(true);
      await waitForInvalidation(page, path, before.write);
    };

    try {
      await changed("First hint");
      await background.promise;
      await write(path, heading("Manual reload"));
      await page.locator(".file-reload").click();
      await page.locator("[data-confirm-ok]").click();
      await reload.promise;
      await changed("Second hint");
      await changed("Latest hint");
      releaseBackground.resolve();
      await expectText(frameHeading(page), "Latest hint");
      expect(backgroundReads).toBe(2);
      releaseReload.resolve();
      await expectText(frameHeading(page), "Latest hint");
    } finally { releaseBackground.resolve(); releaseReload.resolve(); }
  });
}, 30_000);

it("keeps a draft through later refreshes when a confirmed Reload fails", async () => {
  await withDiskFiles(async ({ page, write, push, interceptRead }) => {
    const path = "page.html";
    await openFile(page, path);
    await page.locator('[data-file-mode="edit"]').click();
    const editor = page.locator(".file-editor");
    const status = page.locator(".file-save-status");
    await editor.fill("Draft to keep after failed reload");
    await write(path, heading("External change"));
    expect(await push(path)).toBe(true);
    await expectText(status, "File changed on disk");

    interceptRead(() => { throw new Error("Reload read failed"); });
    await page.locator(".file-reload").click();
    await page.locator("[data-confirm-ok]").click();
    await expect.poll(() => status.textContent(), { timeout: 2500 }).toContain("Reload read failed");
    expect(await editor.inputValue()).toBe("Draft to keep after failed reload");

    interceptRead(null);
    const newest = heading("Unrelated later change");
    await write(path, newest);
    expect(await push(path)).toBe(true);
    await expect.poll(async () => {
      const record = await readRecord(page, cacheAddress("file", path));
      return record?.value.file?.content_b64;
    }).toBe(Buffer.from(newest).toString("base64"));
    await expectText(status, "File changed on disk");
    expect(await editor.inputValue()).toBe("Draft to keep after failed reload");
  });
}, 30_000);
