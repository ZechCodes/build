import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

it("discovers and routes a failed capture from Compose", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, body, { basePath });
    await loadBrowserModules(page, { app: "src/app.js", cache: "src/core/localCache.js",
      feed: "src/core/taskFeed.js", compose: "src/core/composeView.js", contexts: "src/core/deviceContexts.js",
      adapter: "src/core/bridgeApi/v1/index.js" }, basePath);
    await page.evaluate(async () => {
      const { app, cache, feed, compose, contexts, adapter } = window.__layoutModules;
      const deviceId = "capture-editor-device";
      const projectId = "capture-project";
      const projectKey = `${deviceId}/${projectId}`;
      const capture = { id: "editor-capture", text: "Route this failed capture", state: "failed",
        created_at: new Date(Date.now() - 24 * 3600_000).toISOString() };
      Object.assign(app.App, { devices: [{ id: deviceId, name: "Fixture device", status: "online" }],
        route: { name: "inbox" }, selectedDeviceId: deviceId, deviceFilter: null, gated: false });
      window.__reroutes = [];
      window.__captureReads = 0;
      const feedAddress = { deviceId, entityId: "", kind: "feed" };
      const call = async (method, params) => {
        if (method === "capture.get") {
          window.__captureReads++;
          return capture;
        }
        if (method !== "capture.reroute") return {};
        window.__reroutes.push(params);
        await cache.writeCached(feedAddress, { items: [], runs: [] });
        return { ...capture, state: "routed", routing: { project_id: projectId, kind: "branch", target_id: params.branch } };
      };
      const context = contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
      contexts.adoptBridgeSelection(context, { version: "3.21.0" },
        adapter.create(call, { api_version: "3.24.0", capabilities: [] }));
      await cache.writeCached({ deviceId, entityId: "", kind: "projects" },
        [{ id: projectId, project_id: projectId, projectKey, deviceId, name: "Build" }]);
      await cache.writeCached(feedAddress, { items: [{
        kind: "capture", capture_id: capture.id, project_id: projectId, projectKey, deviceId,
        state: capture.state, title: capture.text,
      }], runs: [] });
      app.initRouter();
      compose.initCompose();
      await feed.startFeed();
    });
    const recovery = page.locator("#compose-recovery");
    expect(new URL(page.url()).hash).toBe("");
    expect(await page.evaluate(() => window.__captureReads)).toBe(0);
    await recovery.getByText("Unresolved captures", { exact: true }).click({ timeout: 3000 });
    await recovery.getByRole("link", { name: "Route this failed capture" }).click();
    const surface = page.locator("#capture-page");
    await surface.getByText("Route this failed capture").waitFor();
    await surface.locator('[data-capture-kind="branch"]').click();
    await surface.locator("#capture-branch").fill("build/typed-draft");
    await surface.locator("#capture-route").click();
    await expect.poll(() => page.evaluate(() => window.__reroutes)).toEqual([{
      capture_id: "editor-capture", project_id: "capture-project", kind: "branch", branch: "build/typed-draft",
    }]);
    await recovery.waitFor({ state: "hidden" });
    expect(await recovery.getByRole("link").count()).toBe(0);
  });
}, 20000);
