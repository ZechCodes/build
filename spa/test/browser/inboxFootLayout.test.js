// The Inbox ends at its last part, above the shared app bar on phones.
// App settings and the mark for a waiting bridge update are the connection
// button's. Measured in Chromium on the production page and sheet.

import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { SIDE_PANEL_AGENTS, inboxChatRow, mountSidePanel, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

const RING = { ring: "src/connectionStatus.js", updates: "src/core/bridgeUpdates.js" };
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups(RING) }); }, 30_000);
afterAll(async () => { await session?.close(); });

const MANY_AGENTS = [...SIDE_PANEL_AGENTS, ...Array.from({ length: 22 }, (_, index) => `worker-${index + 1}`)];
const HOME_BAR = 34;
const UPDATE = { running_version: "0.2.0", development_build: false, update_available: true, can_install: true,
  latest_release: { version: "0.3.0" }, state: "available" };
const PHONE = { layout: "phone", width: 390, height: 844, preferred: null };
const FLOATING = { layout: "floating", width: 760, height: 820, preferred: "workspace" };
const DOCKED = { layout: "docked", width: 1280, height: 820, preferred: "one" };
const COLUMNS = { layout: "columns", width: 1400, height: 820, preferred: "two" };
const LAYOUTS = [PHONE, FLOATING, DOCKED, COLUMNS];

const settle = (page) => page.evaluate(() =>
  Promise.all(document.getAnimations().filter((effect) => effect.effect.getComputedTiming().iterations !== Infinity)
    .map((effect) => effect.finished.catch(() => {})))
    .then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))));

async function mount(page, basePath, { preferred }, { offer = false, homeBar = 0, theme = "light" } = {}) {
  // What the browser says of notifications decides the offer (core/pushPrompt.js).
  await page.evaluate((permission) => {
    class Asked { static permission = permission; }
    Object.defineProperty(window, "Notification", { configurable: true, value: Asked });
    window.PushManager ??= class {};
    if (!("serviceWorker" in navigator)) Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: {} });
  }, offer ? "default" : "denied");
  if (homeBar) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: homeBar } });
  }
  await mountSidePanel(page, basePath, { preferred, motion: "reduce", agentIds: MANY_AGENTS, modules: RING });
  await page.evaluate((theme) => {
    document.documentElement.dataset.theme = theme;
    window.__layoutModules.ring.mountConnectionStatus();
  }, theme);
  if (await page.locator("#inbox-open").isVisible()) await page.locator("#inbox-open").click();
  await inboxChatRow(page);
  await settle(page);
}

const setCaptures = (page, shown) => page.evaluate((shown) => {
  const host = document.querySelector("#compose-recovery");
  host.hidden = !shown;
  host.querySelector("ul").innerHTML = shown ? '<li><a href="#/capture/one">Route this failed capture</a></li>' : "";
}, shown);

const setDevices = (page, devices) => page.evaluate(async (devices) => {
  const { cache, ring, app } = window.__layoutModules;
  await cache.writeCached(cache.DEVICES_ADDRESS, devices);
  app.App.devices = devices;
  ring.mountConnectionStatus();
}, devices);

/** Runs in the page: how far each part of the Inbox's end stands from its own edge and from the window's. */
function readEnd() {
  const rail = document.querySelector("#inbox-rail");
  const parts = [...rail.children].filter((node) => node.getClientRects().length);
  const bar = parts.at(-1);
  const above = parts.at(-2);
  const { top, bottom } = bar.getBoundingClientRect();
  const heading = [...document.querySelectorAll("#inbox-list .inbox-anchored .conversation-heading")]
    .filter((node) => node.getClientRects().length).at(-1);
  return {
    last: bar.className, above: above.id, gap: top - above.getBoundingClientRect().bottom,
    toRail: rail.getBoundingClientRect().bottom - bottom, toWindow: innerHeight - bottom,
    headingGap: heading ? top - heading.getBoundingClientRect().bottom : null,
  };
}

for (const size of LAYOUTS) {
  it(`ends the ${size.layout} Inbox with the space bar`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, size);
      await captureLayout(page, `inbox-end-${size.layout}.png`);
      const list = await page.evaluate(readEnd);
      expect(list).toMatchObject({ last: "space-bar", above: "inbox-list", gap: 0 });
      expect((await page.locator(".space-bar").boundingBox()).height).toBe(size.layout === "phone" ? 40 : 30);
      expect(list.toRail).toBeCloseTo(0, 0);
      expect(list.headingGap).toBeCloseTo(0, 0);
      await setCaptures(page, true);
      expect(await page.evaluate(readEnd)).toMatchObject({ last: "space-bar", above: "compose-recovery" });
      const recovery = await page.evaluate(readEnd);
      expect(recovery.gap).toBeGreaterThanOrEqual(4);
      expect(recovery.gap).toBeLessThanOrEqual(10);
    }, size);
  });

  it(`keeps the end of the ${size.layout} Inbox clear of the home bar, once`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, size, { offer: true, homeBar: HOME_BAR });
      await captureLayout(page, `inbox-end-${size.layout}-offer-home-bar.png`);
      const ends = [await page.evaluate(readEnd)];
      await setCaptures(page, true);
      ends.push(await page.evaluate(readEnd));
      await setCaptures(page, false);
      await page.locator("[data-push-dismiss]").click();
      await page.locator("#push-prompt").waitFor({ state: "hidden" });
      await settle(page);
      ends.push(await page.evaluate(readEnd));
      expect(ends.map(({ above }) => above)).toEqual(["push-prompt", "compose-recovery", "inbox-list"]);
      const clearance = HOME_BAR + (size.layout === "phone" ? 45 : 0);
      for (const { last, toWindow } of ends) {
        expect(last).toBe("space-bar");
        expect(toWindow, last).toBeGreaterThanOrEqual(clearance);
        expect(toWindow, last).toBeLessThanOrEqual(clearance + 14);
      }
      // The last group keeps the same clearance, not a second one of its own.
      expect(ends[2].headingGap).toBeCloseTo(0, 0);

      if (size.layout === "phone") {
        expect(ends[2].toRail).toBeCloseTo(0, 0);
        expect(ends[2].toWindow).toBeCloseTo(clearance, 0);
      }
    }, size);
  });
}

it.each(["light", "dark"].flatMap((theme) => [PHONE, DOCKED].map((size) => ({ ...size, theme }))))(
  "stands the notification offer clear of the $layout Inbox's edge in $theme", async ({ theme, ...size }) => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, size, { theme, offer: true });
      await captureLayout(page, `inbox-offer-${size.layout}-${theme}.png`);
      const end = await page.evaluate(readEnd);
      expect(end).toMatchObject({ last: "space-bar", above: "push-prompt" });
      expect(end.gap).toBeGreaterThanOrEqual(8);
      expect(end.gap).toBeLessThanOrEqual(12);
      await page.locator("[data-push-dismiss]").click();
      await page.locator("#push-prompt").waitFor({ state: "hidden" });
      await captureLayout(page, `inbox-plain-${size.layout}-${theme}.png`);
    }, size);
  });

const NARROW_FLOATING = { ...FLOATING, width: 521 };
it.each([
  { state: "a phone, once its full-screen Inbox is closed", size: PHONE, close: "#inbox-header [data-panel-close]" },
  { state: "the floating Inbox open", size: NARROW_FLOATING },
  { state: "the floating Inbox collapsed", size: FLOATING, close: "#inbox-open" },
  { state: "the Inbox docked", size: DOCKED },
  { state: "two columns", size: COLUMNS },
  { state: "no devices", size: DOCKED, devices: [] },
  { state: "every device offline", size: PHONE, close: "#inbox-header [data-panel-close]", devices: [{ id: "panel-device", name: "Laptop", status: "offline" }] },
])("reaches App settings from the connection button with $state", async ({ size, close, devices }) => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, size);
    if (devices) await setDevices(page, devices);
    if (close) await page.locator(close).click();
    await settle(page);
    await page.locator("#connection-status-button").click({ timeout: 5000 });
    await page.getByRole("button", { name: "App settings" }).click({ timeout: 5000 });
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/account/settings");
  }, size);
});

it.each(["light", "dark"].flatMap((theme) => [PHONE, DOCKED].map((size) => ({ ...size, theme }))))(
  "marks the connection button when a bridge update waits, $layout in $theme", async ({ theme, ...size }) => {
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, size, { theme });
      if (size.layout === "phone") await page.locator("#inbox-header [data-panel-close]").click();
      const button = page.locator("#connection-status-button");
      await setDevices(page, [{ id: "panel-device", name: "Laptop", status: "online" }]);
      // A session that can answer, so the ring counts the device as connected.
      await page.evaluate(() => {
        const { contexts, ring } = window.__layoutModules;
        contexts.adoptDeviceSession({ deviceId: "panel-device", call: () => new Promise(() => {}), close() {} });
        ring.mountConnectionStatus();
      });
      await expect.poll(() => button.getAttribute("aria-label")).toBe("Connected to 1 device");
      const before = await button.getAttribute("aria-label");
      expect(await button.locator(".bridge-update-dot").count()).toBe(0);
      await page.evaluate((update) => window.__layoutModules.updates.rememberBridgeUpdateStatus("panel-device", update), UPDATE);
      await button.locator(".bridge-update-dot").waitFor({ timeout: 5000 });
      await settle(page);
      await captureLayout(page, `connection-update-${size.layout}-${theme}.png`);
      expect(await button.getAttribute("aria-label")).toBe(`${before}; bridge update available`);
      const marks = await button.evaluate((node) => {
        const box = (part) => part.getBoundingClientRect().toJSON();
        const range = document.createRange();
        range.selectNodeContents(node.querySelector(".connection-centre"));
        return { ring: box(node), dot: box(node.querySelector(".bridge-update-dot")), count: box(range), view: box(document.querySelector("#view")) };
      });
      expect(marks.dot.width).toBe(8);
      // On the ring's lower corner: off the count, and off the Dev bubble's corner above it.
      expect(marks.dot.left).toBeGreaterThanOrEqual(marks.count.right);
      expect(marks.dot.top).toBeGreaterThanOrEqual(marks.ring.top + marks.ring.height / 2);
      expect(marks.dot.bottom + 2).toBeLessThanOrEqual(size.layout === "phone" ? size.height : marks.view.bottom);
      expect(marks.dot.right).toBeLessThanOrEqual(marks.ring.right);
    }, size);
  });
