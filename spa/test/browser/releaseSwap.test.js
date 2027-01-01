import { gzipSync } from "node:zlib";
import { build } from "vite";
import { beforeAll, afterAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { reportPdf } from "../pdfFixtures.mjs";

let session, first, second;
const origin = "https://build.fixture.test";
const updated = "Build was updated. Reload to continue.";
const unavailable = "Couldn't load this part of Build. Try again in a moment.";

// Exercise the real entry and its import sites without a live, paired device.
// Changing the shell changes the hashes of the chunks that import it too.
async function release(version) {
  const bundle = await build({
    logLevel: "silent", build: { write: false },
    define: { "import.meta.env.VITE_BUILD_VERSION": JSON.stringify(version) },
    plugins: [{
      name: "release-fixture",
      transform(source, id) {
        if (id.endsWith("/src/core/inboxView.js")) return source + `
          window.create = kind => {
            projects = [{id: "project", deviceId: "dev", projectKey: "dev/project", name: "Build"}];
            return openCreateEditor(kind, "dev/project", document.body);
          };`;
        if (id.endsWith("/src/main.js")) return source + `
          import { openAttachmentLightbox } from "./core/threadAttachmentLightbox.js";
          import { mountTerminalPane } from "./terminal/pane.js";
          import { rememberReviewSupport } from "./core/taskReviewSupport.js";
          import * as chunks from "./core/appChunks.js";
          window.views = { openAttachmentLightbox, mountTerminalPane, rememberReviewSupport, chunks };`;
      },
      augmentChunkHash(chunk) {
        if (chunk.moduleIds.some(id => id.endsWith("/src/app.js") || id.endsWith("/src/core/deviceContexts.js"))) return version;
      },
    }],
  });
  const assets = new Map(bundle.output.map(asset => [asset.fileName, asset.type === "chunk" ? asset.code : asset.source]));
  assets.set("version.json", JSON.stringify({ version }));
  return assets;
}

beforeAll(async () => {
  first = await release("one");
  second = await release("two");
  session = await openLayoutSession();
});
afterAll(async () => { await session?.close(); });

async function boot(page, failOnce) {
  let assets = first;
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const requests = [];
  await page.context().unrouteAll();
  await page.addInitScript(() => {
    const waiting = [];
    window.requestIdleCallback = fn => waiting.push(fn);
    window.idle = async () => {
      while (!waiting.length) await new Promise(resolve => requestAnimationFrame(resolve));
      await Promise.all(waiting.splice(0).map(fn => fn({ timeRemaining: () => 50 })));
    };
  });
  await page.route(origin + "/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/devices") return route.fulfill({ json: { devices: [] } });
    if (url.pathname === "/app/downloads") return route.fulfill({ json: { installation_notice: "Development build" } });
    const name = url.pathname === "/app/" ? "index.html" : url.pathname.replace("/app/static/", "");
    const body = assets.get(name);
    if (name.startsWith("assets/") && /\.(m?js|css)$/.test(name)) requests.push(name);
    if (failOnce && name.startsWith("assets/inboxCreate-")) {
      const status = failOnce;
      failOnce = null;
      return route.fulfill({ status, body: "" });
    }
    if (body === undefined) return route.fulfill({ status: 404, body: "" });
    const contentType = /\.m?js$/.test(name) ? "text/javascript" : name.endsWith(".css") ? "text/css"
      : name.endsWith(".html") ? "text/html" : "application/octet-stream";
    return route.fulfill({ body, contentType });
  });
  await page.goto(origin + "/app/");
  await page.getByText("Welcome to Build", { exact: true }).waitFor();
  expect(requests.some(name => name.includes("inboxCreate-"))).toBe(false);
  return { requests, swap() { assets = second; } };
}

const openTask = async page => {
  await page.evaluate(() => window.create("task"));
  const notices = await page.locator("#notices").allTextContents();
  expect(await page.locator(".inbox-create").count(), notices.join("")).toBe(1);
  await page.locator(".task-compose-body textarea").waitFor();
};

const openPdf = page => page.evaluate(data => {
  const source = async () => ({ body: { pages: [data], mime: "application/pdf", onBuilt() {} } });
  window.views.openAttachmentLightbox([{ trigger: document.body, kind: "pdf", name: "notes.pdf", source }], 0);
}, reportPdf(1).toString("base64"));

it("opens the editors, diagrams, terminal and PDF for the first time after a release", async () => {
  await session.withPage(async ({ page }) => {
    const { requests, swap } = await boot(page);
    const cold = requests.length;
    await page.evaluate(() => window.idle());

    const warm = requests.slice(cold);
    const bytes = warm.reduce((sum, name) => sum + gzipSync(first.get(name)).length, 0);
    const editor = warm.find(name => name.startsWith("assets/inboxCreate-"));
    expect(editor).toBeDefined();
    expect(second.has(editor)).toBe(false);
    expect(bytes, warm.join(", ")).toBeLessThan(32 * 1024);
    expect(warm.join(" ")).not.toMatch(/ghostty|mermaid\.core|pdfLibrary|pdf\.worker/);
    swap();
    const start = requests.length;
    await openTask(page);
    await page.keyboard.press("Escape");
    await page.locator(".inbox-create").waitFor({ state: "detached" });
    await page.evaluate(() => window.create("agent"));
    await page.locator(".inbox-create [name=workspace]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".inbox-create").waitFor({ state: "detached" });
    // Also exercise the small entry modules used by voice, HTTPS setup,
    // file uploads and sync. Importing them must not initiate any RPC.
    await page.evaluate(async () => {
      const { chunks, rememberReviewSupport } = window.views;
      await Promise.all(Object.values(chunks).map(load => load()));
      await rememberReviewSupport("dev", { reviews: { pullRequests: true, open: true } });
      const { openWorkspaceReview } = await chunks.loadWorkspaceReview();
      await openWorkspaceReview({ deviceId: "dev", projectId: "project", workspaceId: "work" });
    });
    await page.locator("[data-review-title]").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".workspace-review-modal").waitFor({ state: "detached" });
    expect(requests.slice(start)).toEqual([]);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<div class="md-mermaid"><pre><code>flowchart LR\nStart --> Finish</code></pre></div>');
    });
    await page.locator(".md-mermaid svg").first().waitFor({ state: "attached" });
    await page.evaluate(async () => {
      const host = document.body.appendChild(document.createElement("div"));
      const noop = async () => {};
      const pane = await window.views.mountTerminalPane(host, { attach: noop, input: noop, resize: noop });
      pane.dispose();
      host.remove();
    });
    await openPdf(page);
    await page.locator(".pdf-page canvas").waitFor();
    expect(requests.slice(start).filter(name => !second.has(name))).toEqual([]);
    expect(await page.getByText(updated).count()).toBe(0);
  }, { width: 390 });
});

it("offers Reload after idle if the large PDF library also changed", async () => {
  await session.withPage(async ({ page }) => {
    const { swap } = await boot(page);
    await page.evaluate(() => window.idle());
    swap();
    const attempts = [];
    await page.route(/\/assets\/pdfLibrary-.*\.js/, route => {
      attempts.push(route.request().url());
      return route.fulfill({ status: 404, body: "" });
    });
    await openPdf(page);
    await page.getByText(updated, { exact: true }).waitFor();
    expect(new Set(attempts).size).toBe(2);
    expect(attempts).toHaveLength(2);
    expect(await page.locator("body").textContent()).not.toMatch(/dynamically imported|pdfLibrary-/);
  });
});

it.each([404, 503])("retries a transient %i before idle", async status => {
  await session.withPage(async ({ page }) => {
    const { requests } = await boot(page, status);
    await openTask(page);
    expect(requests.filter(name => name.startsWith("assets/inboxCreate-"))).toHaveLength(2);
    expect(await page.getByText(updated).count()).toBe(0);
  });
});

it.each(["offline", "unchanged"])("lets the user try again without Reload when the version is %s", async state => {
  await session.withPage(async ({ page }) => {
    await boot(page);
    let checks = 0;
    const outage = route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/app/static/version.json") checks++;
      if (state === "offline") return route.abort("internetdisconnected");
      if (path.includes("inboxCreate-")) return route.fulfill({ status: 503, body: "" });
      return route.fallback();
    };
    await page.route(origin + "/**", outage);
    await page.evaluate(() => window.create("task"));
    expect(await page.locator("#verbar").isVisible()).toBe(false);
    expect(await page.getByRole("button", { name: "Reload" }).count()).toBe(0);
    expect(await page.locator("#notices .notice-summary").allTextContents()).toEqual([unavailable]);
    expect(await page.locator("body").textContent()).not.toMatch(/dynamically imported|inboxCreate-/);
    expect(checks).toBe(1);
    await page.unroute(origin + "/**", outage);
    await openTask(page);
  });
});

it("offers one reload if the release wins the race with idle", async () => {
  await session.withPage(async ({ page }) => {
    const { swap, requests } = await boot(page);
    swap();
    await page.evaluate(() => window.create("task"));
    expect(requests.filter(name => name.startsWith("assets/inboxCreate-"))).toHaveLength(2);
    expect(await page.getByText(updated, { exact: true }).count()).toBe(1);
    expect(await page.locator("body").textContent()).not.toMatch(/dynamically imported|\.js\b|Could not open the editor/);
    await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Reload", exact: true }).click()]);
    await openTask(page);
  });
});

it.each([390, 1280])("keeps the draft through the reload offer and explicit reload at %ipx", async width => {
  await session.withPage(async ({ page }) => {
    const { swap } = await boot(page);
    await openTask(page);
    const draft = page.locator(".task-compose-body textarea");
    await page.locator(".task-compose-title").fill("Review the release notes");
    await draft.fill("Check the screenshots before publishing.");
    swap();
    await page.evaluate(() => window.views.chunks.loadWorkspaceReview().catch(() => {}));
    expect(await page.getByText(updated, { exact: true }).count()).toBe(1);
    expect(await draft.inputValue()).toBe("Check the screenshots before publishing.");
    const reload = page.getByRole("button", { name: "Reload", exact: true });
    await reload.click({ trial: true, timeout: 1500 });
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme);
      await captureLayout(page, `reload-${width}-${theme}.png`);
    }
    await draft.fill("Keep this last edit too.");
    await Promise.all([page.waitForEvent("load"), reload.click()]);
    await openTask(page);
    await expect.poll(() => draft.inputValue()).toBe("Keep this last edit too.");
  }, { width, height: 844 });
});

it.each([true, false])("waits for retried PDF styles (recovered=%s)", async recovered => {
  await session.withPage(async ({ page }) => {
    const { swap } = await boot(page);
    let count = 0;
    await page.route(/pdfPreview-.*\.css/, route => {
      count++;
      if (recovered && count === 2) return route.fallback();
      if (count === 2) swap();
      return route.fulfill({ status: 503, body: "" });
    });
    await openPdf(page);
    await page.locator(".pdf-page canvas, .thread-lightbox .media-card-state").first().waitFor();
    await expect.poll(() => count).toBe(2);
    if (recovered) {
      await page.locator(".pdf-page canvas").waitFor();
      expect(await page.getByText(updated).count()).toBe(0);
      return;
    }
    await page.getByText(updated, { exact: true }).waitFor();
    expect(await page.locator(".pdf-page").count()).toBe(0);
    const close = page.locator(".thread-lightbox-close");
    const banner = await page.locator("#verbar").boundingBox();
    expect((await close.boundingBox()).y).toBeGreaterThanOrEqual(banner.y + banner.height);
    await close.click();
  }, { width: 390 });
});
