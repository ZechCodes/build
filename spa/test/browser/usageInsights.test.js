import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const modules = {
  app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js",
  rail: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js",
};
const { withPage } = await useLayoutSession([], [Object.values(modules)]);
const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const devices = [
  { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" },
  { id: "laptop", name: "Laptop", fingerprint: "EEFF0011", status: "offline" },
];
const updated = "2026-12-18T17:00:00Z";

function accountUsage(bytes, count) {
  const estimate = {
    month: "2026-12", egress_bytes: bytes, status: bytes === null ? "unavailable" : "available",
    updated_at: bytes === null ? null : updated,
    coverage_start: bytes === null ? null : "2026-12-01T00:00:00Z", covered_buckets: bytes === null ? 0 : 5100,
  };
  const previous = {
    month: "2026-11", egress_bytes: 3.5e9, status: "available", updated_at: "2026-12-01T00:00:00Z",
    coverage_start: "2026-11-01T00:00:00Z", covered_buckets: 8640,
  };
  return {
    plan: { id: "invite_preview", name: "Invite preview", invite_preview: true, turn_limit_bytes: 10e9, tunnel_limit: 3 },
    turn: { ...estimate, estimated: true, reset_at: "2027-01-01T00:00:00Z" },
    tunnels: { count, device_ids: devices.slice(0, count).map(({ id }) => id), updated_at: updated },
    history: bytes === null ? [previous] : [estimate, previous],
  };
}

async function openApp(page, basePath, { theme, bytes, count }) {
  page.setDefaultTimeout(10_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.setFixedTime(new Date(updated));
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  await page.route("**/api/usage", (route) => route.fulfill({ json: accountUsage(bytes, count) }));
  await mountLayout(page, body, { basePath });
  await page.evaluate(() => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee">');
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ devices, theme }) => {
    const { app, cache, ring, rail, toolbar } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    history.replaceState(null, "", "#/inbox");
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    app.App.devices = devices;
    ring.mountConnectionStatus();
    app.initRouter();
    app.App.gated = false;
    await rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices, theme });
}

async function checkLayout(page, selector, name) {
  const overflow = await page.locator(selector).evaluate((node) => [node, ...node.querySelectorAll("*")]
    .filter((part) => part.clientWidth && part.scrollWidth > part.clientWidth + 1)
    .map((part) => part.className));
  expect(overflow).toEqual([]);
  await captureLayout(page, name);
}

function expectUsage(text, { state, bytes, count }) {
  expect(text).toMatch(/tunnels/i);
  expect(text).toContain(`${count} of 3`);
  if (bytes === null) expect(text).toMatch(/unavailable/i);
  else expect(text).toContain(`${bytes / 1e9} GB of 10 GB`);
  if (state === "near-limit") expect(text).toMatch(/near limit/i);
  if (state === "over-limit") expect(text).toMatch(/over limit/i);
  if (state === "low") expect(text).not.toMatch(/near limit|over limit/i);
}

it.each([
  { state: "low", bytes: 1.2e9, count: 1, width: 1440, theme: "light" },
  { state: "near-limit", bytes: 9.2e9, count: 2, width: 320, theme: "dark" },
  { state: "over-limit", bytes: 12.5e9, count: 2, width: 1440, theme: "dark" },
  { state: "unavailable", bytes: null, count: 1, width: 320, theme: "light" },
])("opens Insights from the device menu at $width px with $state usage", async (fixture) => {
  const { state, width } = fixture;
  const touch = width === 320;
  await withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, fixture);
    const ring = page.locator("#connection-status-button");
    if (touch) await ring.tap();
    else await ring.press("Enter");
    const usage = page.locator("#connection-device-menu .connection-usage");
    await usage.waitFor();
    expectUsage(await usage.innerText(), fixture);
    await checkLayout(page, "#connection-device-menu", `usage-${state}-menu.png`);
    if (touch) await usage.tap();
    else {
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowUp");
      expect(await usage.evaluate((button) => button === document.activeElement)).toBe(true);
      await page.keyboard.press("Enter");
    }
    await page.getByRole("heading", { name: "Insights", level: 1 }).waitFor();
    expect(new URL(page.url()).hash).toBe("#/account/settings/insights");
    await usage.waitFor({ state: "hidden" });
    const insights = page.locator(".usage-insights");
    await insights.getByText("Workstation", { exact: true }).waitFor();
    const detail = await insights.innerText();
    expectUsage(detail, fixture);
    expect(detail).toContain("3.5 GB");
    expect(detail).toContain("These limits are for the invite preview and may change.");
    await checkLayout(page, ".usage-insights", `usage-${state}-page.png`);
    await page.goBack();
    await page.waitForFunction(() => location.hash === "#/inbox" && document.activeElement?.id === "connection-status-button");
  }, { width, height: 900, hasTouch: touch });
}, 30_000);
