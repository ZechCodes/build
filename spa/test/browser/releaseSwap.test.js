import { gzipSync } from "node:zlib";
import { build } from "vite";
import { beforeAll, afterAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { reportPdf } from "../pdfFixtures.mjs";

let session, first, second;
const origin = "https://build.fixture.test";
const updated = "Build was updated. Reload to continue.";

// Exercise the real entry and its import sites without a live, paired device.
// Changing the shell changes the hashes of the chunks that import it too.
async function release(version) {
  const bundle = await build({
    logLevel: "silent", build: { write: false },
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
          window.views = { openAttachmentLightbox, mountTerminalPane };`;
      },
      augmentChunkHash(chunk) {
        if (chunk.moduleIds.some(id => id.endsWith("/src/app.js") || id.endsWith("/src/core/deviceContexts.js"))) return version;
      },
    }],
  });
  return new Map(bundle.output.map(asset => [asset.fileName, asset.type === "chunk" ? asset.code : asset.source]));
}

beforeAll(async () => {
  first = await release("one");
  second = await release("two");
  session = await openLayoutSession();
});
afterAll(async () => { await session?.close(); });

async function boot(page, failOnce) {
  let assets = first;
  const requests = [];
  await page.context().unrouteAll();
  await page.addInitScript(() => {
    const waiting = [];
    window.requestIdleCallback = fn => waiting.push(fn);
    window.idle = () => waiting.splice(0).forEach(fn => fn({ timeRemaining: () => 50 }));
  });
  await page.route(origin + "/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/devices") return route.fulfill({ json: { devices: [] } });
    const name = url.pathname === "/app/" ? "index.html" : url.pathname.replace("/app/static/", "");
    const body = assets.get(name);
    if (/\.(m?js|css)$/.test(name)) requests.push(name);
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
  expect(await page.locator(".inbox-create").count(), await page.locator("#notices").allTextContents().then(t => t.join(""))).toBe(1);
  await page.locator(".task-compose-body textarea").waitFor();
};

it("opens the editors, diagrams, terminal and PDF for the first time after a release", async () => {
  await session.withPage(async ({ page }) => {
    const { requests, swap } = await boot(page);
    const cold = requests.length;
    await page.evaluate(() => window.idle());
    await page.waitForLoadState("networkidle");
    const warm = requests.slice(cold);
    const bytes = warm.reduce((sum, name) => sum + gzipSync(first.get(name)).length, 0);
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
    expect(requests.slice(start)).toEqual([]);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML("beforeend", '<div class="md-mermaid"><pre><code>graph LR\\nA-->B</code></pre></div>');
    });
    await page.locator(".md-mermaid svg").first().waitFor({ state: "attached" });
    await page.evaluate(async () => {
      const host = document.body.appendChild(document.createElement("div"));
      const noop = async () => {};
      const pane = await window.views.mountTerminalPane(host, { attach: noop, input: noop, resize: noop });
      pane.dispose();
      host.remove();
    });
    await page.evaluate(data => {
      const source = async () => ({ body: { pages: [data], mime: "application/pdf", onBuilt() {} } });
      window.views.openAttachmentLightbox([{ trigger: document.body, kind: "pdf", name: "notes.pdf", source }], 0);
    }, reportPdf(1).toString("base64"));
    await page.locator(".pdf-page canvas").waitFor();
    expect(requests.filter(name => !second.has(name) && name.startsWith("assets/") && !warm.includes(name)
      && requests.indexOf(name) >= start)).toEqual([]);
    expect(await page.getByText(updated).count()).toBe(0);
  }, { width: 390 });
});

it.each([404, 503])("retries a transient %i before idle", async status => {
  await session.withPage(async ({ page }) => {
    const { requests } = await boot(page, status);
    await openTask(page);
    expect(requests.filter(name => name.startsWith("assets/inboxCreate-"))).toHaveLength(2);
    expect(await page.getByText(updated).count()).toBe(0);
  });
});

it.each([390, 1280])("offers a deliberate reload for a missing chunk at %ipx", async width => {
  await session.withPage(async ({ page }) => {
    const { swap } = await boot(page);
    swap();
    await page.evaluate(() => window.create("task"));
    expect(await page.getByText(updated, { exact: true }).count()).toBe(1);
    expect(await page.locator("body").textContent()).not.toMatch(/dynamically imported|\.js\b|Could not open the editor/);
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await captureLayout(page, `reload-${width}-${theme}.png`);
    }
    await Promise.all([page.waitForEvent("load"), page.getByRole("button", { name: "Reload", exact: true }).click()]);
    await openTask(page);
  }, { width, height: 844 });
});
