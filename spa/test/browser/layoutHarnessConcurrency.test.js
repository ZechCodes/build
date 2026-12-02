import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { loadBrowserModules, openLayoutSession, withLayoutPage } from "./layoutHarness.mjs";

it.each(["modules", "error"])("waits for this import when a previous %s result is present", async (stale) => {
  const plugin = {
    name: "delayed-layout-module",
    resolveId(id) { if (id.endsWith("/test/slow-loader-fixture.js")) return id; },
    load(id) {
      if (id.endsWith("/test/slow-loader-fixture.js")) return "await new Promise(resolve => setTimeout(resolve, 250)); export const ready = true;";
    },
  };
  await withLayoutPage(async ({ page, basePath }) => {
    await page.evaluate((stale) => {
      window.__layoutModules = stale === "modules" ? { previous: {} } : undefined;
      window.__layoutModuleError = stale === "error" ? "Previous import failed" : undefined;
    }, stale);
    await loadBrowserModules(page, { replacement: "test/slow-loader-fixture.js" }, basePath);
    expect(await page.evaluate(() => window.__layoutModules.replacement.ready)).toBe(true);
    expect(await page.evaluate(() => Object.keys(window.__layoutModules))).toEqual(["replacement"]);
  }, { plugins: [plugin] });
}, 30_000);

it("draws native frames and accepts a normal click with the inherited session environment", async () => {
  const inheritedWayland = process.env.WAYLAND_DISPLAY;
  await withLayoutPage(async ({ page }) => {
    await page.evaluate(() => {
      const button = document.createElement("button");
      button.textContent = "Frame pending";
      button.onclick = () => { button.dataset.clicked = "true"; };
      document.body.appendChild(button);
      requestAnimationFrame(() => { button.textContent = "Frame ready"; });
    });
    const button = page.getByRole("button");
    await expect.poll(() => button.textContent(), { timeout: 2000 }).toBe("Frame ready");
    await button.click({ timeout: 2000 });
    expect(await button.getAttribute("data-clicked")).toBe("true");
  });
  expect(process.env.WAYLAND_DISPLAY).toBe(inheritedWayland);
});

it("isolates concurrent layout servers' dependency caches", async () => {
  const cacheDirs = [];
  let ready = 0;
  let release;
  const bothReady = new Promise((resolve) => { release = resolve; });
  const loadApp = (plugins) => withLayoutPage(async ({ page, basePath, cacheDir }) => {
    cacheDirs.push(cacheDir);
    ready += 1;
    if (ready === 2) release();
    await bothReady;
    await loadBrowserModules(page, { app: "src/app.js" }, basePath);
    expect(await page.evaluate(() => Boolean(window.__layoutModules?.app))).toBe(true);
  }, { plugins });

  await Promise.all([loadApp([]), loadApp([deviceShim])]);
  expect(cacheDirs).toHaveLength(2);
  expect(new Set(cacheDirs).size).toBe(2);
}, 60_000);

it("starts each page with empty storage even at the same layout origin", async () => {
  const modules = { app: "src/appState.js" };
  for (const moduleGroups of [[], [Object.values(modules)]]) {
    const session = await openLayoutSession({ moduleGroups });
    try {
      const first = await session.withPage(async ({ page, basePath }) => {
        await loadBrowserModules(page, modules, basePath);
        const route = await page.evaluate(() => {
          const { App } = window.__layoutModules.app;
          const initialRoute = App.route;
          App.route = { name: "previous-page" };
          localStorage.setItem("layout-fixture", "previous page");
          return initialRoute;
        });
        return { origin: new URL(page.url()).origin, route };
      });
      await session.withPage(async ({ page, basePath }) => {
        expect(new URL(page.url()).origin).toBe(first.origin);
        expect(await page.evaluate(() => localStorage.getItem("layout-fixture"))).toBeNull();
        await loadBrowserModules(page, modules, basePath);
        expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual(first.route);
      });
    } finally {
      await session.close();
    }
  }
}, 30_000);

it("reuses the default fixture's server without sharing page storage", async () => {
  const first = await withLayoutPage(async ({ page, cacheDir }) => {
    await page.evaluate(() => localStorage.setItem("layout-fixture", "previous page"));
    return { cacheDir, origin: new URL(page.url()).origin };
  });
  await withLayoutPage(async ({ page, cacheDir }) => {
    expect(cacheDir).toBe(first.cacheDir);
    expect(new URL(page.url()).origin).toBe(first.origin);
    expect(await page.evaluate(() => localStorage.getItem("layout-fixture"))).toBeNull();
  });
}, 30_000);

it("can load the linked transport even before the SPA module graph", async () => {
  const entry = fileURLToPath(import.meta.resolve("@build/secure-transport")).replaceAll("\\", "/");
  const transport = `@fs/${entry.replace(/^\//, "")}`;
  await withLayoutPage(async ({ page, basePath }) => {
    await loadBrowserModules(page, { transport }, basePath);
    expect(await page.evaluate(() => typeof window.__layoutModules.transport.sealSecretUpload)).toBe("function");
  });
}, 30_000);
