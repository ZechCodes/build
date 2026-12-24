// Installing Rift from the real device settings page (#179), against a fixture
// bridge: nothing is downloaded, and each device answers only for itself.

import { expect, it } from "vitest";
import offered from "../../../fixtures/api/v1/bridge.rift_install_status.json";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const OFFER = offered.result;
const CHECK_FAILED = { ...OFFER, state: "check_failed", action: "check", error: "Rift did not answer" };
const LAYOUT = "Rift requires the project to be a standalone Git repository, not a linked worktree";
const SIZES = [{ label: "desktop", width: 1280, height: 820 }, { label: "phone", width: 390, height: 760 }];
const MODULES = {
  app: "src/app.js", contexts: "src/core/deviceContexts.js",
  cache: "src/core/localCache.js", page: "src/views/deviceSettingsPage.js",
  events: "src/core/changeEvents.js",
};

/** Two machines, each a script of install answers the test can move along. */
function standUp(page, status) {
  return page.evaluate(async (first) => {
    const { app, contexts, cache, page, events } = window.__layoutModules;
    const names = { laptop: "Laptop", studio: "Studio Mac" };
    const devices = Object.entries(names).map(([id, name]) => ({ id, name, status: "online", fingerprint: "fixture-key" }));
    app.App.devices = devices;
    app.App.gated = false;
    history.replaceState(null, "", "#/device/laptop/settings/isolation");
    app.initRouter();
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    const greeting = { api_version: "3.57.0", capabilities: ["rift.install"], bridge_epoch: "fixture" };
    window.__bridges = {};
    for (const { id } of devices) {
      const bridge = window.__bridges[id] = {
        status: { ...first }, refusal: "", held: null, calls: [],
        settings: {
          projects_dir: "/home/ada/Projects", default_harness: "claude", agent_modes: {}, isolation: "worktree",
          isolation_available: { rift: false, reason: first.project_reason || "Rift CLI was not found on this device" },
        },
      };
      const answers = {
        "session.hello": () => greeting,
        "project.list": () => ({ projects: [] }),
        "models.list": () => ({ default_provider: "claude", providers: [] }),
        "bridge.update_status": () => ({ state: "idle", running_version: "0.2.0" }),
        "bridge.rift_install_status": () => bridge.status,
        "bridge.install_rift": async () => {
          if (bridge.held) await bridge.held;
          if (bridge.refusal) throw new Error(bridge.refusal);
          return bridge.status;
        },
      };
      contexts.adoptDeviceSession({
        deviceId: id, close() {}, peer() {}, onCarrier() {}, onPush() {},
        call: async (method, params) => {
          bridge.calls.push([method, params]);
          return structuredClone(await (answers[method] || (() => bridge.settings))());
        },
      });
    }
    void page.renderDeviceSettingsPage();
    // The page is already open when the machines say what they can do.
    for (const { id } of devices) await events.greetBridge(async () => greeting, { deviceId: id });
  }, status);
}

async function withDevices(size, status, check) {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div id="shell"><div id="view"><div id="view-body"><main id="root"></main></div></div></div><div id="scrim"></div>', { basePath });
    await loadBrowserModules(page, MODULES, basePath);
    await standUp(page, status);
    await page.locator("[data-rift=action]:visible").waitFor();
    await check(page);
  }, size);
}

const says = (page, text) => page.locator("[data-rift=message]", { hasText: text }).waitFor();
const reach = (page, device, change) => page.evaluate(([id, next]) => {
  Object.assign(window.__bridges[id], next);
}, [device, change]);
const sent = (page, device, method) => page.evaluate(([id, name]) => window.__bridges[id].calls
  .filter(([called]) => called === name).map(([, params]) => params), [device, method]);
const choice = (page) => page.locator("[data-isolation=select]").evaluate((select) => ({
  value: select.value, rift: !select.querySelector("[value=rift]").disabled,
}));
async function capture(page, name) {
  await page.locator("[data-rift=panel]").scrollIntoViewIfNeeded();
  await captureLayout(page, name);
}
const installRequest = (action) => ({ device_id: "laptop", version: OFFER.version, action });

for (const { label, ...size } of SIZES) {
  it(`installs on the named device and enables Rift without a reload on ${label}`, async () => {
    await withDevices(size, OFFER, async (page) => {
      await says(page, "Copy-on-write support will be checked");
      await capture(page, `rift-offer-${label}.png`);
      await page.evaluate(() => { window.__samePage = true; });

      await page.locator("[data-rift=action]").click();
      const dialog = page.locator("#confirm-scrim");
      expect(await dialog.textContent()).toContain(`Install Rift ${OFFER.version} on Laptop?`);
      const fits = await dialog.locator("[data-confirm-ok]").evaluate((button) => button.getBoundingClientRect().right <= innerWidth);
      expect(fits).toBe(true);
      await page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
      await captureLayout(page, `rift-confirm-${label}.png`);
      await page.locator("[data-confirm-cancel]").click();
      await dialog.waitFor({ state: "detached" });
      expect(await sent(page, "laptop", "bridge.install_rift")).toEqual([]);

      await reach(page, "laptop", { status: { ...OFFER, action: null, state: "downloading" } });
      await page.locator("[data-rift=action]").click();
      await page.locator("[data-confirm-ok]").click();
      await says(page, "Downloading Rift");
      expect(await page.locator("[data-rift=action]").isVisible()).toBe(false);
      await capture(page, `rift-progress-${label}.png`);

      await page.evaluate(() => {
        const { laptop } = window.__bridges;
        laptop.settings = { ...laptop.settings, isolation_available: { rift: true, reason: null } };
        laptop.status = { ...laptop.status, state: "installed" };
      });
      await says(page, "Your work isolation setting has not changed.");
      await page.waitForFunction(() => !document.querySelector("[data-isolation=select] [value=rift]").disabled);
      expect(await choice(page)).toEqual({ value: "worktree", rift: true });
      expect(await page.evaluate(() => window.__samePage)).toBe(true);
      expect(await sent(page, "laptop", "bridge.install_rift")).toEqual([installRequest("install")]);
      expect(await sent(page, "laptop", "settings.set")).toEqual([]);
      const overflow = await page.locator("[data-rift=panel]").evaluate((panel) => panel.getBoundingClientRect().right - innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await capture(page, `rift-installed-${label}.png`);
    });
  }, 60_000);

  it(`names the project that rules Rift out before and after installing on ${label}`, async () => {
    await withDevices(size, { ...OFFER, project_reason: LAYOUT }, async (page) => {
      await says(page, "Installing Rift won’t make it available here yet.");
      await capture(page, `rift-project-offer-${label}.png`);
      await reach(page, "laptop", { status: { ...OFFER, project_reason: LAYOUT, action: null, state: "installed" } });
      await page.locator("[data-rift=action]").click();
      expect(await page.locator("#confirm-scrim").textContent()).toContain(LAYOUT);
      await page.evaluate(() => Promise.allSettled(document.getAnimations().map((animation) => animation.finished)));
      await captureLayout(page, `rift-project-confirm-${label}.png`);
      await page.locator("[data-confirm-ok]").click();

      await says(page, "is installed, but it isn’t available here.");
      expect(await shown(page)).toMatchObject({ detail: `${LAYOUT}.`, error: "", action: null, choice: "worktree", riftDisabled: true });
      await capture(page, `rift-project-installed-${label}.png`);
    });
  }, 60_000);

  it(`checks the same device again and leaves the choice alone on ${label}`, async () => {
    await withDevices(size, CHECK_FAILED, async (page) => {
      await says(page, "Rift is installed. Build couldn’t verify it.");
      await capture(page, `rift-check-failed-${label}.png`);
      await page.locator("[data-rift=action]", { hasText: "Check again" }).click();
      await page.waitForFunction(() => window.__bridges.laptop.calls.some(([method]) => method === "bridge.install_rift"));

      expect(await sent(page, "laptop", "bridge.install_rift")).toEqual([installRequest("check")]);
      expect(await sent(page, "studio", "bridge.install_rift")).toEqual([]);
      expect(await page.locator("#confirm-scrim").count()).toBe(0);
      expect(await choice(page)).toEqual({ value: "worktree", rift: false });
    });
  }, 60_000);

  it(`explains a vanished install and asks afresh before installing on ${label}`, async () => {
    await withDevices(size, CHECK_FAILED, async (page) => {
      await reach(page, "laptop", { status: OFFER, refusal: "Rift on this device has changed since you asked" });
      await page.evaluate(() => {
        window.__bridges.laptop.settings.isolation_available = { rift: false, reason: "The Rift file has gone" };
      });
      await page.locator("[data-rift=action]", { hasText: "Check again" }).click();
      await says(page, "Rift is no longer installed on this device.");
      await page.locator("[data-isolation=lock]", { hasText: "The Rift file has gone" }).waitFor();
      await capture(page, `rift-removed-${label}.png`);

      await page.locator("[data-rift=action]", { hasText: "Install Rift…" }).click();
      await page.locator("[data-confirm-cancel]").click();
      await page.locator("#confirm-scrim").waitFor({ state: "detached" });
      expect(await sent(page, "laptop", "bridge.install_rift")).toEqual([installRequest("check")]);
      expect(await sent(page, "laptop", "settings.set")).toEqual([]);
      expect((await choice(page)).value).toBe("worktree");
    });
  }, 60_000);
}

/** Everything the open device page says about its own Rift and preference. */
const shown = (page) => page.evaluate(() => {
  const part = (name) => document.querySelector(`[data-rift=${name}]`);
  const select = document.querySelector("[data-isolation=select]");
  return {
    message: part("message").textContent, detail: part("detail").textContent, error: part("error").textContent,
    action: part("action").hidden ? null : part("action").textContent,
    choice: select.value, riftDisabled: select.querySelector("[value=rift]").disabled,
  };
});

for (const { outcome, change } of [
  { outcome: "a refused check", change: { refusal: "Rift on this device has changed since you asked", status: OFFER } },
  { outcome: "a finished check", change: { status: { ...OFFER, action: null, state: "installed" } } },
]) {
  it(`discards ${outcome} that answers after switching to another device`, async () => {
    await withDevices(SIZES[0], CHECK_FAILED, async (page) => {
      await reach(page, "studio", { status: { ...OFFER, state: "failed", error: "The download was interrupted" } });
      await page.evaluate(() => {
        window.__bridges.laptop.held = new Promise((resolve) => { window.__release = resolve; });
      });
      await page.locator("[data-rift=action]", { hasText: "Check again" }).click();
      await page.waitForFunction(() => window.__bridges.laptop.calls.some(([method]) => method === "bridge.install_rift"));

      await page.locator("#device-settings-choice").click();
      await page.locator('a[data-settings-device="studio"]').click();
      await says(page, "Rift was not installed.");
      await page.waitForFunction(() => document.querySelector("[data-isolation=select]").value === "worktree");
      const before = await shown(page);
      expect(before).toEqual({
        message: "Rift was not installed.", detail: "The download was interrupted.", error: "",
        action: "Try again…", choice: "worktree", riftDisabled: true,
      });
      const saved = await page.evaluate(() => structuredClone(window.__bridges.studio.settings));
      const asked = (await sent(page, "laptop", "bridge.rift_install_status")).length;

      await reach(page, "laptop", change);
      await page.evaluate(() => window.__release());
      await page.waitForTimeout(300);

      expect(await shown(page)).toEqual(before);
      expect(await page.evaluate(() => window.__bridges.studio.settings)).toEqual(saved);
      expect((await sent(page, "laptop", "bridge.rift_install_status")).length).toBe(asked);
      for (const method of ["bridge.install_rift", "settings.set"]) expect(await sent(page, "studio", method)).toEqual([]);
    });
  }, 60_000);
}
