import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";
import reading from "../../../fixtures/api/device-metrics/partial.json";

const modules = {
  metrics: "src/core/deviceMetrics.js", account: "src/core/accountUsage.js",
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
    plan: { id: "invite_preview", name: "Invite-only alpha", invite_preview: true, turn_limit_bytes: 10e9, tunnel_limit: 3 },
    turn: { ...estimate, estimated: true, reset_at: "2027-01-01T00:00:00Z" },
    tunnels: { count, device_ids: devices.slice(0, count).map(({ id }) => id), updated_at: updated },
    history: bytes === null ? [previous] : [estimate, previous],
  };
}

async function openApp(page, basePath, { theme, bytes, count, state }) {
  page.setDefaultTimeout(10_000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.setFixedTime(new Date(updated));
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices } }));
  const usage = accountUsage(bytes, count);
  if (state === "at-limit") usage.turn.decision = "limit";
  if (state === "near-limit") usage.turn.decision = "warning";
  if (state === "stale") usage.turn.status = "stale";
  await page.route("**/api/usage", (route) => route.fulfill(state === "offline" ? { status: 503 } : { json: usage }));
  await mountLayout(page, body, { basePath });
  await page.evaluate(() => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="build-account-id" content="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee">');
  });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ devices, theme, reading }) => {
    const { app, cache, ring, rail, toolbar } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    history.replaceState(null, "", "#/inbox");
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    if (reading) await window.__layoutModules.metrics.writeDeviceMetrics(devices[0].id, reading);
    app.App.devices = devices;
    ring.mountConnectionStatus();
    app.initRouter();
    app.App.gated = false;
    await rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices, theme, reading: state === "offline" ? null : reading });
}

async function checkLayout(page, selector, name) {
  const overflow = await page.locator(selector).evaluate((node) => [node, ...node.querySelectorAll("*")]
    .filter((part) => !part.matches(".sr-only") && part.clientWidth && part.scrollWidth > part.clientWidth + 1)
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
  if (state === "at-limit") {
    expect(text).toContain("At limit");
    expect(text).toContain("monthly TURN limit");
  }
  if (state === "stale") expect(text).toContain("Out of date");
  if (state === "over-limit") expect(text).toMatch(/over limit/i);
  if (state === "low") expect(text).not.toMatch(/near limit|over limit/i);
}

const cases = [
  { state: "low", bytes: 1.2e9, count: 1, width: 1440, theme: "light" },
  { state: "near-limit", bytes: 9.2e9, count: 2, width: 320, theme: "dark" },
  { state: "at-limit", bytes: 10e9, count: 2, width: 390, theme: "light" },
  { state: "over-limit", bytes: 12.5e9, count: 2, width: 1440, theme: "dark" },
  { state: "unavailable", bytes: null, count: 1, width: 320, theme: "light" },
  { state: "stale", bytes: 2e9, count: 1, width: 390, theme: "dark" },
];

const fixtures = process.env.BUILD_LAYOUT_SCREENSHOTS
  ? cases.flatMap(sample => [1440, 390, 320].flatMap(width => ["light", "dark"].map(theme => ({ ...sample, width, theme }))))
  : cases;

async function checkStrip(usage, fixture) {
  const [turn, tunnels] = await usage.locator(".usage-line").evaluateAll(lines => lines.map(line => line.getBoundingClientRect()));
  expect(turn.y).toBe(tunnels.y);
  expect(turn.right).toBeLessThan(tunnels.x);
  expect(turn.width).toBeCloseTo(tunnels.width, 0);
  if (fixture.state === "low") expect((await usage.boundingBox()).height).toBeLessThanOrEqual(64);
  const menu = usage.page().locator("#connection-device-menu");
  const name = await usage.ariaSnapshot();
  expect(name).toMatch(/button "Open Insights.*TURN.*Tunnels/);
  expectUsage(name, fixture);
  expect(name).not.toContain("›");
  expect((await usage.boundingBox()).y).toBeLessThan((await menu.locator("[data-device]").first().boundingBox()).y);
  expect(await menu.innerText()).toMatch(/CPU 12%.*Mem.*Disk/s);
}

async function checkPanels(insights, touch) {
  const [turn, tunnels, info, history] = await insights.locator("section, [role=note]")
    .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  if (touch) expect(tunnels.top).toBeGreaterThan(turn.bottom);
  else {
    expect(tunnels.top).toBe(turn.top);
    expect(tunnels.left).toBeGreaterThan(turn.right);
  }
  expect(info.top).toBeGreaterThanOrEqual(Math.max(turn.bottom, tunnels.bottom));
  expect(history.top).toBeGreaterThan(info.bottom);
  const note = insights.getByRole("note");
  expect(await note.innerText()).toContain("Invite-only alpha");
  expect(await note.locator("svg").count()).toBe(1);
}

it.each(fixtures)("opens Insights at $width px in $theme with $state usage", async (fixture) => {
  const { state, width, theme } = fixture;
  const name = `usage-${state}-${width}-${theme}`;
  const touch = width < 600;
  await withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, fixture);
    const ring = page.locator("#connection-status-button");
    if (touch) await ring.tap();
    else await ring.press("Enter");
    const usage = page.locator("#connection-device-menu .connection-usage");
    await usage.waitFor();
    expectUsage(await usage.innerText(), fixture);
    await checkStrip(usage, fixture);
    await checkLayout(page, "#connection-device-menu", `${name}-menu.png`);
    if (touch) await usage.tap();
    else {
      await page.keyboard.press("Tab");
      expect(await usage.evaluate((button) => button === document.activeElement)).toBe(true);
      await page.keyboard.press("Tab");
      expect(await page.locator(":focus").getAttribute("data-device-overview")).toBeTruthy();
      await page.keyboard.press("Shift+Tab");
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
    expect(detail).toContain("These limits are for the invite-only alpha and may change.");
    await checkPanels(insights, touch);
    // Include the monthly estimate below the fold in narrow review captures.
    if (touch && process.env.BUILD_LAYOUT_SCREENSHOTS) await page.setViewportSize({ width, height: 1100 });
    await checkLayout(page, ".usage-insights", `${name}-page.png`);
    await page.goBack();
    await page.waitForFunction(() => location.hash === "#/inbox" && document.activeElement?.id === "connection-status-button");
  }, { width, height: 900, hasTouch: touch });
}, 30_000);

it("keeps the same menu width when a single unavailable line gives way to long readings", async () => {
  await withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { theme: "light", state: "offline" });
    await page.locator("#connection-status-button").press("Enter");
    const menu = page.locator("#connection-device-menu");
    const strip = menu.getByRole("button", { name: /Insights.*Usage unavailable/ });
    await strip.waitFor();
    expect((await strip.boundingBox()).height).toBeLessThanOrEqual(48);
    await checkLayout(page, "#connection-device-menu", "usage-offline-menu.png");
    const { width } = await menu.boundingBox();
    const usage = accountUsage(10e9, 1);
    usage.plan.tunnel_limit = Number.MAX_SAFE_INTEGER;
    usage.turn.decision = "limit";
    await page.route("**/api/usage", route => route.fulfill({ json: usage }));
    await page.evaluate(() => window.__layoutModules.account.refreshAccountUsage());
    await menu.getByText(/1 of 9007199254740991/).waitFor();
    expect((await menu.boundingBox()).width).toBe(width);
    await checkLayout(page, "#connection-device-menu", "usage-long-menu.png");
  });
}, 30_000);
