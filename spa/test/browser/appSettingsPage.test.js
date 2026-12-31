// The App settings page in Chromium: its two layouts, its keyboard path and its
// way back, measured at the widths where the layout changes.
import serviceContract from "../../../fixtures/api/voice/services.json";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { downloadsPayload } from "../downloadsFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const DEVICES = [
  { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" },
  { id: "laptop", name: "Laptop with a rather long name", fingerprint: "EEFF0011", status: "offline" },
];

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => { await session?.close(); });

/** The app with no device answering: standing in the shell, or on the gate. */
async function openApp(page, basePath, { devices = DEVICES, theme = "light", hash = "#/inbox", gated = false, accountId, modules = {} } = {}) {
  page.setDefaultTimeout(15_000); // inside the test's own limit, so a failure names its step
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  await page.route("**/app/downloads", (route) => route.fulfill({ json: downloadsPayload() }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    app: "src/app.js", gate: "src/views/gate.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
    rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js",
    ...modules,
  }, basePath);
  await page.evaluate(async ({ devices, theme, hash, gated, accountId }) => {
    const { app, gate, cache, ring, rail, toolbar } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    if (accountId) {
      const meta = document.createElement("meta");
      meta.name = "build-account-id";
      meta.content = accountId;
      document.head.append(meta);
    }
    history.replaceState(null, "", hash);
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    app.App.devices = devices;
    ring.mountConnectionStatus();
    app.initRouter();
    if (gated) return gate.boot();
    app.App.gated = false;
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices, theme, hash, gated, accountId });
}

const heading = (page, name) => page.getByRole("heading", { level: 1, name, exact: true });
const hashIs = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, hash);
const focused = (page, selector) => page.waitForFunction((wanted) => document.activeElement?.matches(wanted), selector);

async function expectNoSidewaysScroll(page) {
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".app-settings-frame, .app-settings-index, .app-settings-detail")]
    .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1)
    .map((element) => `${element.className || element.tagName} ${element.scrollWidth} > ${element.clientWidth}`));
  expect(wide).toEqual([]);
}

const WIDTHS = [320, 390, 760, 761, 1280];
it.each(WIDTHS.flatMap((width) => ["light", "dark"].map((theme) => ({ width, theme }))))(
  "lays the page out at $width px in $theme", async ({ width, theme }) => {
    await session.withPage(async ({ page, basePath }) => {
      const phone = width <= 760;
      await openApp(page, basePath, { theme, hash: "#/account/settings" });
      await heading(page, phone ? "App settings" : "Account").waitFor();
      expect(await page.locator(".app-settings-index").isVisible()).toBe(true);
      expect(await page.locator(".app-settings-detail").isVisible()).toBe(!phone);
      await expectNoSidewaysScroll(page);
      await captureLayout(page, `app-settings-index-${width}-${theme}.png`);

      const categories = await page.locator("[data-settings-section]:not([hidden])").evaluateAll((links) => links.map((link) => link.dataset.settingsSection));
      expect(categories).toHaveLength(11);
      for (const category of categories) {
        await page.evaluate((section) => window.__layoutModules.app.go({ name: "account", page: "settings", section }), category);
        await hashIs(page, `#/account/settings/${category}`);
        await page.locator(`[data-settings-section="${category}"][aria-current="page"]`).waitFor({ state: "attached" });
        expect(await page.locator(".app-settings-detail").isVisible()).toBe(true);
        expect(await page.locator(".app-settings-index").isVisible()).toBe(!phone);
        await expectNoSidewaysScroll(page);
      }
      await page.evaluate(() => window.__layoutModules.app.go({ name: "account", page: "settings", section: "devices" }));
      await page.locator("#adddev").waitFor();
      await captureLayout(page, `app-settings-devices-${width}-${theme}.png`);
    }, { width, height: 800, hasTouch: width < 760 });
  }, 60_000);

it.each([390, 1280])("returns with Back through the index to the page left, focus restored, at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath);
    const ring = page.locator("#connection-status-button");
    await ring.click();
    await page.getByRole("button", { name: "App settings" }).click();
    await hashIs(page, "#/account/settings");
    await page.locator('[data-settings-section="downloads"]').click();
    await hashIs(page, "#/account/settings/downloads");
    await heading(page, "Downloads").waitFor();
    await focused(page, "#app-settings-heading");
    await page.goBack();
    await hashIs(page, "#/account/settings");
    await focused(page, '[data-settings-section="downloads"]');
    await page.goBack();
    await hashIs(page, "#/inbox");
    await focused(page, "#connection-status-button");
  }, { width, height: 800, hasTouch: width < 760 });
}, 30_000);

it("opens the bare link on the index and a category link on its category after a cold load", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/devices" });
    await heading(page, "Devices & keys").waitFor();
    await page.getByRole("link", { name: "All App settings" }).click();
    await heading(page, "App settings").waitFor();
    await focused(page, '[data-settings-section="devices"]');
    await page.getByRole("link", { name: "Back", exact: true }).click();
    await hashIs(page, "#/inbox");
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

it("searches and opens a setting with the keyboard alone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings" });
    const field = page.getByLabel("Search App settings");
    await field.focus();
    await page.keyboard.type("dark");
    await page.getByText("1 setting found").waitFor();
    await captureLayout(page, "app-settings-search-1280.png");
    await page.keyboard.press("Tab");
    await focused(page, "[data-setting-result]");
    await page.keyboard.press("Enter");
    await heading(page, "Appearance").waitFor();
    await focused(page, "#themepick button");
    const outline = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    expect(outline).not.toBe("none");
  }, { width: 1280, height: 800 });
}, 30_000);

it.each([390, 1280])("opens with no devices, and over every device being offline, at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { devices: [], gated: true });
    await page.locator("#ocode").waitFor();
    await page.locator("#connection-status-button").click();
    await page.getByRole("button", { name: "App settings" }).waitFor();
    await captureLayout(page, `device-menu-no-devices-${width}.png`);
    await page.getByRole("button", { name: "App settings" }).click();
    await hashIs(page, "#/account/settings");
    await page.locator('[data-settings-section="downloads"]').click();
    await heading(page, "Downloads").waitFor();
    await expectNoSidewaysScroll(page);
    const [frame, view] = await Promise.all([".app-settings-frame", "#view"].map((selector) => page.locator(selector).boundingBox()));
    expect(Math.abs(frame.y + frame.height - view.y - view.height), "the page fills the frame").toBeLessThan(2);
    await captureLayout(page, `app-settings-no-devices-${width}.png`);
    await page.locator("[data-settings-return]").click();
    await page.locator("#ocode").waitFor();
  }, { width, height: 800, hasTouch: width < 760 });
}, 30_000);

const deviceHeading = (page, name) => page.locator("#device-settings-title", { hasText: `${name} settings` });
const deviceSettingsPage = (page) => page.locator("#device-settings-heading");

async function openDeviceFromMenu(page) {
  await page.locator("#connection-status-button").click();
  await page.locator('.connection-menu [data-device="workstation"]').getByRole("button").first().click();
  await deviceHeading(page, "Workstation").waitFor({ state: "attached" });
}

const choice = (page) => page.locator("[data-settings-switch] > button");

async function choose(page, option) {
  await choice(page).click();
  await page.locator(`[data-settings-scopes] ${option}`).click();
}

async function followAppSettingsLink(page) {
  await choose(page, '[data-settings-scope="app"]');
  await hashIs(page, "#/account/settings");
  await page.locator("#app-settings-title").waitFor({ state: "attached" });
}

const DEVICE_RETURNS = {
  "browser Back": (page) => page.goBack(),
  "the page's Back": (page) => page.locator("[data-settings-return]").click(),
  "the page's Back from a category": async (page) => {
    await page.locator('[data-settings-section="downloads"]').click();
    await heading(page, "Downloads").waitFor();
    await page.locator("[data-settings-return]").click();
  },
};

it.each([390, 1280].flatMap((width) => Object.keys(DEVICE_RETURNS).map((way) => ({ width, way }))))(
  "returns from App settings to the device it was opened from by $way at $width px", async ({ width, way }) => {
    await session.withPage(async ({ page, basePath }) => {
      await openApp(page, basePath);
      await openDeviceFromMenu(page);
      // One device's settings lead to another's on the same entry.
      const entries = await page.evaluate(() => history.length);
      await choose(page, '[data-settings-device="laptop"]');
      await hashIs(page, "#/device/laptop/settings");
      expect(await page.evaluate(() => history.length)).toBe(entries);
      await followAppSettingsLink(page);
      await DEVICE_RETURNS[way](page);
      await hashIs(page, "#/device/laptop/settings");
      await focused(page, "#device-settings-choice");
      await captureLayout(page, `device-settings-returned-${width}.png`);
      await page.locator("[data-settings-return]").click();
      await hashIs(page, "#/inbox");
      expect(await deviceSettingsPage(page).count()).toBe(0);
      await focused(page, "#connection-status-button");
    }, { width, height: 800, hasTouch: width < 760 });
  }, 30_000);

it.each([390, 1280])("returns through a device opened from an App settings category at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings/devices" });
    await page.getByRole("link", { name: "Settings for Workstation" }).click();
    await hashIs(page, "#/device/workstation/settings");
    await followAppSettingsLink(page);
    await page.goBack();
    await focused(page, "#device-settings-choice");
    await page.locator("[data-settings-return]").click();
    await heading(page, "Devices & keys").waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Settings for Workstation");
  }, { width, height: 800, hasTouch: width < 760 });
}, 30_000);

it("opens an offline device's settings from the menu", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath);
    await page.locator("#connection-status-button").click();
    await page.getByRole("button", { name: "App settings" }).waitFor();
    await captureLayout(page, "device-menu-offline-1280.png");
    await page.locator('.connection-menu [data-device="workstation"]').getByRole("button").first().click();
    await deviceSettingsPage(page).waitFor();
    expect(await page.locator("#device-settings-status").textContent()).toContain("last saved settings");
    await choose(page, '[data-settings-scope="app"]');
    await heading(page, "Account").waitFor();
  }, { width: 1280, height: 800 });
}, 30_000);

const DEVICE_LOOKS = [[320, "dark"], [390, "dark"], [390, "light"], [760, "dark"], [761, "dark"], [1280, "dark"], [1280, "light"]];

it.each(DEVICE_LOOKS)("fits a device's index and every category at %s px in %s", async (width, theme) => {
  await session.withPage(async ({ page, basePath }) => {
    const phone = width <= 760;
    await openApp(page, basePath, { theme, hash: "#/device/workstation/settings" });
    await deviceHeading(page, "Workstation").waitFor({ state: "attached" });
    expect(await page.locator(".app-settings-index").isVisible()).toBe(true);
    expect(await page.locator(".app-settings-detail").isVisible()).toBe(!phone);
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `device-settings-index-${width}-${theme}.png`);
    const categories = await page.locator("[data-settings-section]").evaluateAll((links) => links.map((link) => link.dataset.settingsSection));
    expect(categories).toHaveLength(13);
    for (const section of categories) {
      await page.evaluate((id) => { location.hash = `#/device/workstation/settings/${id}`; }, section);
      await page.locator(`[data-settings-section="${section}"][aria-current="page"]`).waitFor({ state: "attached" });
      expect(await page.locator("[data-settings-category]:visible").count(), section).toBeGreaterThan(0);
      expect(await page.locator("[data-settings-category]:visible").evaluateAll((hosts) => [...new Set(hosts.map((host) => host.dataset.settingsCategory))])).toEqual([section]);
      await expectNoSidewaysScroll(page);
    }
    await page.evaluate(() => { location.hash = "#/device/workstation/settings/agents"; });
    await page.locator("#defaultharness").waitFor();
    await captureLayout(page, `device-settings-agents-${width}-${theme}.png`);
  }, { width, height: 800, hasTouch: width < 760 });
}, 60_000);

it("finds a device setting with the keyboard and lands on its control", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/device/workstation/settings" });
    await page.getByLabel("Search Workstation settings").focus();
    await page.keyboard.type("rename");
    await page.getByText("1 setting found").waitFor();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await hashIs(page, "#/device/workstation/settings/general");
    await focused(page, "#device-label");
    await page.goBack();
    await hashIs(page, "#/device/workstation/settings");
  }, { width: 1280, height: 800 });
}, 30_000);

it("stays usable at 200% zoom and with reduced motion", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    // Browser zoom halves the CSS viewport and doubles the pixel ratio.
    await openApp(page, basePath, { hash: "#/account/settings/new-work" });
    await heading(page, "New work").waitFor();
    await expectNoSidewaysScroll(page);
    const moving = await page.evaluate(() => [...document.querySelectorAll(".app-settings-frame *")]
      .filter((element) => parseFloat(getComputedStyle(element).transitionDuration) > 0.01).map((element) => element.outerHTML.slice(0, 80)));
    expect(moving).toEqual([]);
    await captureLayout(page, "app-settings-zoom-200.png");
  }, { width: 640, height: 400, deviceScaleFactor: 2 });
}, 30_000);

it("gives every link and control on a phone a 44px target and a name", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings" });
    await heading(page, "App settings").waitFor();
    await choice(page).tap();
    await page.locator("[data-settings-scopes]").waitFor();
    const small = await page.locator(".app-settings-index :is(a, input, button), [data-settings-return]").evaluateAll((controls) => controls
      .filter((control) => control.getClientRects().length && control.getBoundingClientRect().height < 43.5)
      .map((control) => `${control.textContent.trim() || control.id} ${control.getBoundingClientRect().height}`));
    expect(small).toEqual([]);
    await choice(page).tap();
    await page.locator('[data-settings-section="new-work"]').click();
    await heading(page, "New work").waitFor();
    const fields = await page.locator(".app-settings-detail select:visible").evaluateAll((selects) => selects.map((select) => select.getBoundingClientRect().height));
    expect(fields.length).toBeGreaterThan(0);
    expect(Math.min(...fields)).toBeGreaterThanOrEqual(43.5);
    const unnamed = await page.locator(".app-settings-frame :is(a, button, input, select)").evaluateAll((controls) => controls
      .filter((control) => !control.textContent.trim() && !control.labels?.length && !control.getAttribute("aria-label")).map((control) => control.outerHTML));
    expect(unnamed).toEqual([]);
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

const SWITCH_LOOKS = [[320, "dark"], [390, "dark"], [390, "light"], [761, "dark"], [1280, "dark"], [1280, "light"]];

it.each(SWITCH_LOOKS)("switches from a dropdown above the search at %s px in %s", async (width, theme) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { theme, hash: "#/device/workstation/settings" });
    const list = page.locator("[data-settings-scopes]");
    const search = page.getByRole("searchbox", { name: "Search Workstation settings" });
    await search.waitFor();
    expect(await search.getAttribute("placeholder")).toBe("Search Workstation settings");
    expect(await page.locator("[role=search] label").count()).toBe(0);
    expect(await choice(page).innerText()).toMatch(/Workstation\s+offline/);
    expect(await list.isVisible()).toBe(false);
    const [button, field] = await Promise.all([choice(page).boundingBox(), search.boundingBox()]);
    expect(field.y - button.y - button.height).toBeGreaterThanOrEqual(4);
    expect(field.y - button.y - button.height).toBeLessThan(20);
    expect([button.x, button.width, button.height]).toEqual([field.x, field.width, field.height]);
    await captureLayout(page, `settings-switch-closed-${width}-${theme}.png`);

    await choice(page).click();
    await list.waitFor();
    expect(await list.getByRole("link").count()).toBe(3);
    await expectNoSidewaysScroll(page);
    const covered = await list.getByRole("link").evaluateAll((links) => links.filter((link) => {
      const { x, y, width: wide, height } = link.getBoundingClientRect();
      return !link.contains(document.elementFromPoint(x + wide / 2, y + height / 2));
    }).length);
    expect(covered, "every option can be pressed").toBe(0);
    await captureLayout(page, `settings-switch-open-${width}-${theme}.png`);

    await page.keyboard.press("Escape");
    await list.waitFor({ state: "hidden" });
    await page.keyboard.press("ArrowDown");
    await focused(page, '[data-settings-device="workstation"]');
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await hashIs(page, "#/device/laptop/settings");
    await deviceHeading(page, "Laptop with a rather long name").waitFor({ state: "attached" });
    expect(await list.isVisible()).toBe(false);
    await expectNoSidewaysScroll(page);
  }, { width, height: 800, hasTouch: width < 760 });
}, 30_000);

it("offers App alone, and says so, when no device is paired", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { devices: [], hash: "#/account/settings" });
    await choice(page).click();
    await page.locator("[data-settings-scopes]").getByText("No paired devices").waitFor();
    expect(await page.locator("[data-settings-scopes] a").count()).toBe(1);
    await captureLayout(page, "settings-switch-no-devices-390.png");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.locator("[data-settings-scopes]").waitFor({ state: "hidden" });
  }, { width: 390, height: 800, hasTouch: true });
}, 30_000);

it.each([1280, 375])("edits Voice agent settings from the cache at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    const accountId = "00000000-0000-4000-8000-000000000001";
    const [workstation, laptop] = DEVICES;
    const transport = { source: "hosted", origin: "https://voice.example.test", rtc_allowed: false, assignment_revision: 1 };
    await openApp(page, basePath, {
      hash: "#/device/workstation/settings", accountId, devices: [{ ...workstation, transport }, laptop],
      modules: {
        controller: "src/core/voiceAgent/controller.js", runtime: "src/core/voiceAgent/runtime.js",
        connections: "src/core/httpConnections.js",
        support: "src/core/voiceAgent/support.js",
      },
    });
    await followAppSettingsLink(page);
    await page.locator('[data-settings-section="voice-agent"]').click();
    await hashIs(page, "#/account/settings/voice-agent");
    await heading(page, "Voice agent").waitFor();
    await page.evaluate(async () => {
      const { cache, connections, runtime, support } = window.__layoutModules;
      const model = "EdgeIn-Omni-2B-INT8";
      await cache.writeCached({ deviceId: "workstation", entityId: "", kind: "voice-provider" }, { adapter: "edgeinstant", model });
      await cache.writeCached(support.voiceControlsAddress("workstation"), { model });
      globalThis.requestedMicrophones = 0;
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        value: async () => { globalThis.requestedMicrophones++; },
      });
      await connections.restoreHttpConnections();
      runtime.mountVoiceRuntime();
    });
    const voice = page.getByLabel("Enable experimental voice");
    const device = page.getByLabel("Device", { exact: true });
    const model = page.getByLabel("Service", { exact: true });
    expect(await voice.isChecked()).toBe(false);
    const warning = await voice.evaluate((input) =>
      input.getAttribute("aria-describedby").split(" ").map((id) => document.getElementById(id).textContent).join(" "));
    expect(warning).toContain("could pose as it and hear you");
    expect(await page.evaluate(() => window.__layoutModules.controller.voiceController.state().canStart)).toBe(false);
    await device.selectOption("workstation");
    await model.selectOption({ label: "EdgeIn-Omni-2B-INT8" });
    const rows = ["Look things up", "Open pages", "Create a task", "Change task status", "Assign a task", "Message an agent",
      "Answer an approval request", "Submit a review verdict"];
    for (const [index, label] of rows.entries()) {
      const select = page.getByLabel(label, { exact: true });
      expect(await select.locator("option").allTextContents()).toEqual(["Always", "Ask", "Never"]);
      expect(await select.inputValue()).toBe(index < 2 ? "always" : "ask");
    }
    for (const label of ["Approval requests", "Blocked and failed work", "Ready for review", "Finished work"]) {
      const select = page.getByLabel(label, { exact: true });
      expect(await select.locator("option").allTextContents()).toEqual(["Spoken", "Off"]);
      expect(await select.inputValue()).toBe("spoken");
    }
    await page.getByText("Approval requests also covers questions agents ask you.").waitFor();
    await voice.check();
    await page.getByLabel("Message an agent", { exact: true }).selectOption("never");
    await page.getByLabel("Finished work", { exact: true }).selectOption("off");
    await expectNoSidewaysScroll(page);
    expect(await page.getByRole("button", { name: "Save", exact: true }).count()).toBe(0);
    const focus = page.getByLabel("Message an agent", { exact: true });
    await focus.focus();
    await page.evaluate(() => { location.hash = "#/account/settings/account"; });
    await heading(page, "Account").waitFor();
    expect(await voice.count()).toBe(0);
    await page.evaluate(() => { location.hash = "#/account/settings/voice-agent"; });
    await page.waitForFunction(() => document.querySelector("#voice-permission-message")?.value === "never");
    expect(await voice.isChecked()).toBe(true);
    expect(await page.getByLabel("Look things up", { exact: true }).inputValue()).toBe("always");
    expect(await page.getByLabel("Finished work", { exact: true }).inputValue()).toBe("off");
    expect(await page.getByLabel("Ready for review", { exact: true }).inputValue()).toBe("spoken");
    await page.locator(".app-settings-detail").evaluate((detail) => { detail.scrollTop = 0; });
    await captureLayout(page, `voice-agent-settings-${width}.png`);
    await page.locator("#voice-update-finished").scrollIntoViewIfNeeded();
    await captureLayout(page, `voice-agent-spoken-updates-${width}.png`);
    expect(await device.inputValue()).toBe("workstation");
    expect(await model.locator("option:checked").textContent()).toBe("EdgeIn-Omni-2B-INT8");
    expect(await page.getByLabel("Message an agent", { exact: true }).inputValue()).toBe("never");
    await page.waitForFunction(() => window.__layoutModules.controller.voiceController.state().canStart);
    // The cache can offer the provider even when its authenticated Opening has ended.
    const error = await page.evaluate(async () => {
      const { voiceController } = window.__layoutModules.controller;
      await voiceController.start({ destination: voiceController.state().destination });
      return voiceController.state().error;
    });
    expect(error).toBe("voice_unanswered");
    expect(await page.evaluate(() => globalThis.requestedMicrophones)).toBe(0);
    await voice.uncheck();
    await page.waitForFunction(() => !window.__layoutModules.controller.voiceController.state().enabled);
  }, { width, height: width === 375 ? 1320 : 1080, hasTouch: width === 375 });
}, 40_000);

const voiceAccount = "00000000-0000-4000-8000-000000002043";
const voiceModules = {
  inventory: "src/core/voiceAgent/serviceList.js", settings: "src/core/voiceAgent/settings.js",
  account: "src/core/settingsAccount.js", contexts: "src/core/deviceContexts.js",
};

async function cachedVoiceServices(page, snapshot) {
  await page.evaluate(async ({ snapshot, id }) => {
    const { cache, inventory } = window.__layoutModules;
    await cache.writeCached(inventory.voiceServicesAddress(id, "workstation"), {
      ...snapshot, registry: true, selectable: true, tools: true, announcements: true,
    });
  }, { snapshot, id: voiceAccount });
}

it.each([390, 1280])("picks and enables a cached service while offline at %s px without opening the mic", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings/voice-agent", accountId: voiceAccount, modules: voiceModules });
    await cachedVoiceServices(page, serviceContract.list.result);
    await page.evaluate(() => {
      window.voiceMicRequests = 0;
      navigator.mediaDevices.getUserMedia = () => { window.voiceMicRequests += 1; throw new Error("Unexpected microphone request"); };
    });
    const computer = page.getByLabel("Device", { exact: true });
    const service = page.getByLabel("Service", { exact: true });
    const enabled = page.getByLabel("Enable experimental voice");
    const [desk, lab] = serviceContract.list.result.services;
    await expect.poll(() => computer.locator('option[value="workstation"]').isDisabled()).toBe(false);
    await computer.selectOption("workstation");
    await expect.poll(() => service.locator("option").allTextContents()).toEqual(expect.arrayContaining([
      expect.stringMatching(/Desk voice \(desk\) · Ready/),
      expect.stringMatching(/Desk voice \(lab\) · Not running/),
      "Synthetic EdgeIn · Unchecked",
    ]));
    const key = (row) => JSON.stringify(["workstation", row.id, row.binding]);
    await service.selectOption(key(desk));
    await enabled.check();
    await page.getByLabel("Message an agent").selectOption("never");
    await expect.poll(() => page.evaluate(async () => {
      const { settings, account } = window.__layoutModules;
      return (await settings.readVoiceSettings(account.captureSettingsAccount())).permissions.message;
    })).toBe("never");
    expect(await page.getByText("A slow microphone, such as some Bluetooth headsets, can still send the last moment of a mute.", { exact: true }).isVisible()).toBe(true);
    expect(await page.getByText("Private socket.", { exact: false }).isVisible()).toBe(true);
    expect(await page.locator("#voice-agent-readiness").textContent()).toMatch(/^Ready · checked/);
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `voice-picker-${width === 390 ? "phone" : "desktop"}.png`);

    await service.selectOption(key(lab));
    await expect.poll(() => enabled.isChecked()).toBe(false);
    await expect.poll(() => page.getByLabel("Message an agent").inputValue()).toBe("ask");
    const source = page.getByLabel("Copy permissions from");
    await source.selectOption(key(desk));
    await page.getByRole("button", { name: "Copy permissions", exact: true }).click();
    await expect.poll(() => page.getByLabel("Message an agent").inputValue()).toBe("never");
    expect(await enabled.isChecked()).toBe(false);

    const changed = { ...serviceContract.list.result, revision: 8,
      services: [{ ...desk, state: "incompatible" }, ...serviceContract.list.result.services.slice(2)] };
    await cachedVoiceServices(page, changed);
    await page.getByText("The saved service is unavailable.", { exact: false }).first().waitFor();
    await expect.poll(() => service.locator("option:checked").textContent()).toContain("Desk voice (lab) (unavailable)");
    await expect.poll(() => page.locator("#voice-agent-enable-reason").textContent()).toContain("saved service is unavailable");
    expect(await service.locator("option").filter({ hasText: "Incompatible" }).isDisabled()).toBe(true);
    await cachedVoiceServices(page, { ...changed, revision: 9, registration_error: true, services: [] });
    await expect.poll(() => page.locator("#voice-agent-provider-note").textContent()).toContain("Build can’t read the voice settings on this device");
    expect(await enabled.isDisabled()).toBe(true);
    await expectNoSidewaysScroll(page);
    await page.locator(".app-settings-detail").evaluate((detail) => { detail.scrollTop = 0; });
    await captureLayout(page, `voice-picker-unreadable-${width === 390 ? "phone" : "desktop"}.png`);
    expect(await page.evaluate(() => window.voiceMicRequests)).toBe(0);
  }, { width, height: width === 390 ? 1140 : 1260, hasTouch: width === 390 });
}, 40_000);

it("checks readiness on explicit Refresh while disabled and shows results from a partial list", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings/voice-agent", accountId: voiceAccount, modules: voiceModules });
    const snapshot = serviceContract.list.result;
    await cachedVoiceServices(page, { ...snapshot,
      services: snapshot.services.map((row) => ({ ...row, state: "unchecked", checked_at: null })) });
    await page.evaluate((snapshot) => {
      const { contexts } = window.__layoutModules;
      const epoch = { bridge_epoch: snapshot.bridge_epoch };
      window.voiceChecks = [];
      const session = { deviceId: "workstation", close() {}, bridgeEpoch: { current: () => epoch },
        voiceOffered: () => ({ services: true, controls: 2 }),
        call(method, params) {
          if (method !== "voice.services.list") return Promise.resolve({});
          window.voiceChecks.push(params.check);
          return Promise.resolve({ ...snapshot, revision: snapshot.revision + 1 });
        },
      };
      const context = contexts.adoptDeviceSession(session);
      contexts.adoptBridgeSelection(context, { version: "3.81.0" }, { capabilities: { writes: { epoch: true } } },
        contexts.greetingInFlight(context));
    }, snapshot);
    await page.getByLabel("Device", { exact: true }).selectOption("workstation");
    expect(await page.getByLabel("Enable experimental voice").isChecked()).toBe(false);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.voiceChecks)).toContain(true);
    await expect.poll(() => page.getByLabel("Service", { exact: true }).locator("option").allTextContents())
      .toEqual(expect.arrayContaining([expect.stringContaining("Ready"), "Synthetic EdgeIn · Unchecked"]));
  });
}, 30_000);

it("shows a failed settings save beside the changed control", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings/voice-agent", accountId: voiceAccount, modules: voiceModules });
    await page.getByLabel("Approval requests").waitFor();
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name === "build-ui" && key.includes("voice-agent")) {
          IDBObjectStore.prototype.put = put;
          throw new DOMException("Fixture write refused", "QuotaExceededError");
        }
        return put.call(this, value, key);
      };
    });
    const control = page.getByLabel("Approval requests", { exact: true });
    await control.selectOption("off");
    const row = page.locator(".voice-permission-row").filter({ has: control });
    await expect.poll(() => row.getByRole("status").textContent()).toContain("This change could not be saved");
    expect(await control.inputValue()).toBe("spoken");
  });
}, 30_000);

it("follows another tab’s selection and immediate permission edits", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const setup = { hash: "#/account/settings/voice-agent", accountId: voiceAccount, modules: voiceModules };
    await openApp(page, basePath, setup);
    await cachedVoiceServices(page, serviceContract.list.result);
    const service = (tab) => tab.getByLabel("Service", { exact: true });
    const message = (tab) => tab.getByLabel("Message an agent", { exact: true });
    const [desk, lab] = serviceContract.list.result.services
      .map(({ id, binding }) => JSON.stringify(["workstation", id, binding]));
    await page.getByLabel("Device", { exact: true }).selectOption("workstation");
    await service(page).selectOption(desk);
    await message(page).selectOption("never");

    const second = await page.context().newPage();
    try {
      await second.goto(page.url().split("#")[0]);
      await openApp(second, basePath, setup);
      await expect.poll(() => service(second).inputValue()).toBe(desk);
      await expect.poll(() => message(second).inputValue()).toBe("never");
      await service(second).selectOption(lab);
      await expect.poll(() => service(page).inputValue()).toBe(lab);
      await expect.poll(() => message(page).inputValue()).toBe("ask");
      await message(second).selectOption("always");
      await expect.poll(() => message(page).inputValue()).toBe("always");
      await service(page).selectOption(desk);
      await expect.poll(() => message(second).inputValue()).toBe("never");
    } finally {
      await second.close();
    }
  }, { width: 1280, height: 800 });
}, 50_000);
