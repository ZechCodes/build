// The App settings page in Chromium: its two layouts, its keyboard path and its
// way back, measured at the widths where the layout changes.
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
async function openApp(page, basePath, { devices = DEVICES, theme = "light", hash = "#/inbox", gated = false } = {}) {
  page.setDefaultTimeout(15_000); // inside the test's own limit, so a failure names its step
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  await page.route("**/app/downloads", (route) => route.fulfill({ json: downloadsPayload() }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    app: "src/app.js", gate: "src/views/gate.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
    rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js",
  }, basePath);
  await page.evaluate(async ({ devices, theme, hash, gated }) => {
    const { app, gate, cache, ring, rail, toolbar } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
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
  }, { devices, theme, hash, gated });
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

      const categories = await page.locator("[data-settings-section]").evaluateAll((links) => links.map((link) => link.dataset.settingsSection));
      expect(categories).toHaveLength(9);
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

const deviceDialog = (page) => page.getByRole("dialog", { name: "Device settings" });
const appSettingsFrame = (page) => page.locator("[data-settings-frame]");

async function openDeviceFromMenu(page) {
  await page.locator("#connection-status-button").click();
  await page.locator('.connection-menu [data-device="workstation"]').getByRole("button").first().click();
  await deviceDialog(page).waitFor();
}

async function followAppSettingsLink(page) {
  await deviceDialog(page).getByRole("link", { name: "App settings" }).click();
  await deviceDialog(page).waitFor({ state: "detached" });
  await hashIs(page, "#/account/settings");
  await appSettingsFrame(page).waitFor();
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
      await deviceDialog(page).locator('[data-settings-device="laptop"]').click();
      await hashIs(page, "#/device/laptop/settings");
      expect(await page.evaluate(() => history.length)).toBe(entries);
      await followAppSettingsLink(page);
      await DEVICE_RETURNS[way](page);
      await hashIs(page, "#/device/laptop/settings");
      await deviceDialog(page).waitFor();
      await focused(page, "[data-settings-app]");
      expect(await appSettingsFrame(page).count(), "Inbox stands under the device again").toBe(0);
      await captureLayout(page, `device-settings-returned-${width}.png`);
      await page.locator("[data-settings-close]").click();
      await deviceDialog(page).waitFor({ state: "detached" });
      await hashIs(page, "#/inbox");
      await focused(page, "#connection-status-button");
    }, { width, height: 800, hasTouch: width < 760 });
  }, 30_000);

it.each([390, 1280])("returns through a device opened from an App settings category at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: "#/account/settings/devices" });
    const row = page.getByRole("link", { name: "Settings for Workstation" });
    await row.click();
    await deviceDialog(page).waitFor();
    await followAppSettingsLink(page);
    await page.goBack();
    await deviceDialog(page).waitFor();
    await focused(page, "[data-settings-app]");
    await page.keyboard.press("Escape");
    await deviceDialog(page).waitFor({ state: "detached" });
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
    const dialog = page.getByRole("dialog", { name: "Device settings" });
    await dialog.waitFor();
    await dialog.getByRole("link", { name: "App settings" }).click();
    await dialog.waitFor({ state: "detached" });
    await heading(page, "Account").waitFor();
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
    const small = await page.locator(".app-settings-index :is(a, input), [data-settings-return]").evaluateAll((controls) => controls
      .filter((control) => control.getClientRects().length && control.getBoundingClientRect().height < 43.5)
      .map((control) => `${control.textContent.trim() || control.id} ${control.getBoundingClientRect().height}`));
    expect(small).toEqual([]);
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
