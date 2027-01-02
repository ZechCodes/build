// The device menu's readings and a device's overview in Chromium: both layouts,
// the keyboard path in and Back, and what stands while a device is away, has an
// older bridge, or is being measured again.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import partial from "../../../fixtures/api/device-metrics/partial.json" with { type: "json" };
import { historyReply } from "../metricHistorySeed.mjs";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const DEVICES = [
  { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" },
  { id: "laptop", name: "Laptop with a rather long name that has to give way", fingerprint: "EEFF0011", status: "offline" },
];
const DRIVES = [
  { id: "drv_system", label: "System drive", status: "ok", used_bytes: 410e9, available_bytes: 90e9, total_bytes: 500e9 },
  { id: "drv_projects", label: "Projects drive", status: "ok", used_bytes: 1.9e12, available_bytes: 0.1e12, total_bytes: 2e12 },
  { id: "drv_archive", label: "Archive drive", status: "slow", used_bytes: null, available_bytes: null, total_bytes: null },
];
const reading = {
  ...partial,
  disks: { ...partial.disks, partial: false, drives: DRIVES.map((drive) => ({ ...drive, sampled_at: drive.used_bytes ? partial.now : null })) },
};
const PROJECTS = [
  { project_id: "docs", name: "Docs", path: "/home/dev/projects/docs", base_branch: "main", isolation_effective: "worktree", is_git: true },
  { project_id: "engine", name: "Engine", path: "/home/dev/projects/a-long-folder-name/engine", base_branch: "main", isolation_effective: "worktree", is_git: true },
];

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => { await session?.close(); });

/** The app over a cache an earlier visit filled. `live` devices answer. */
async function openApp(page, basePath, {
  theme = "light", hash = "#/inbox", serves = ["device.metrics"], cached = true, live = false, readAgo = 4000, cachedReading = reading,
} = {}) {
  page.setDefaultTimeout(15_000);
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: DEVICES } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js", rail: "src/core/inboxShell.js",
    toolbar: "src/core/toolbar.js", contexts: "src/core/deviceContexts.js", metrics: "src/core/deviceMetrics.js",
    history: "src/core/deviceMetricHistory.js",
    support: "src/core/deviceMethodSupport.js", records: "src/core/settingsRecords.js", feed: "src/core/taskFeed.js", merge: "src/core/feedMerge.js",
  }, basePath);
  await page.evaluate(async ({ devices, theme, hash, serves, cached, live, readAgo, reading, projects }) => {
    const { app, cache, ring, rail, toolbar, contexts, metrics, support, records, feed, merge } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    history.replaceState(null, "", hash);
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    app.App.devices = devices;
    if (serves) for (const { id } of devices) await support.rememberDeviceMethodSupport(id, serves);
    if (cached) {
      await metrics.writeDeviceMetrics("workstation", reading, Date.now() - readAgo);
      await cache.writeCached(records.deviceProjectsAddress("workstation"), projects);
      const agent = (id, working) => ({ id, conversation_id: `c-${id}`, working });
      const run = { kind: "branch", run_id: "r1", entity_id: "r1", project_id: "docs", title: "Rewrite the guide", agents: [agent("a", true), agent("b", false)] };
      const snapshot = merge.liveFeedSnapshot({ items: [run], runs: [run] }, { projects },
        { workspaces: [{ workspace_id: "w1", project_id: "docs", status: "ready", entity_id: "r1", name: "Guide" }] }, "workstation");
      for (const [kind, value] of [["projects", snapshot.projects], ["workspaces", snapshot.workspaces], ["feed", snapshot]]) {
        await cache.writeCached({ deviceId: "workstation", entityId: "", kind }, value);
      }
    }
    window.__asked = [];
    if (live) {
      const call = async (method) => {
        window.__asked.push(method);
        if (method === "device.metrics") return { ...reading, cpu: { ...reading.cpu, busy_percent: 40 + window.__asked.filter((name) => name === method).length } };
        if (method === "project.list") return { projects };
        return {};
      };
      contexts.adoptDeviceSession({ deviceId: "workstation", call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
    }
    await feed.startFeed();
    ring.mountConnectionStatus();
    app.initRouter();
    app.App.gated = false;
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices: DEVICES, theme, hash, serves, cached, live, readAgo, reading: cachedReading, projects: PROJECTS });
}

const OVERVIEW = "#/device/workstation/overview";
const hashIs = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, hash);
const focused = (page, selector) => page.waitForFunction((wanted) => document.activeElement?.matches(wanted), selector);
const menuRow = (page, id) => page.locator(`.connection-menu [data-device="${id}"]`);
const openMenu = async (page) => {
  await page.locator("#connection-status-button").click();
  await menuRow(page, "workstation").waitFor();
};

async function expectFits(page, selectors) {
  const wide = await page.evaluate((wanted) => [document.documentElement, ...document.querySelectorAll(wanted)]
    .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1)
    .map((element) => `${element.className || element.tagName} ${element.scrollWidth} > ${element.clientWidth}`), selectors);
  expect(wide).toEqual([]);
}

it.each([390, 1280])("shows cached processor readings and history at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const cachedReading = {
      ...reading,
      cpu_temperature: { celsius: 48, limit_celsius: 85, sampled_at: reading.now },
      cpu_clock: { fastest_mhz: 4210, average_mhz: 3250, sampled_at: reading.now },
    };
    await openApp(page, basePath, { serves: ["device.metrics", "device.metrics_history"], cachedReading });
    await page.evaluate(async (reply) => {
      const { cache, history } = window.__layoutModules;
      await cache.writeCached(history.metricHistoryAddress("workstation", "24h"), { reply, problem: "" });
    }, historyReply({ processor: true }));

    await openMenu(page);
    const row = menuRow(page, "workstation");
    await row.getByText("48 °C", { exact: false }).waitFor({ timeout: 5000 });
    expect(await row.textContent()).toContain("4.21 GHz fastest · 3.25 GHz average");
    await expectFits(page, ".connection-menu");
    await captureLayout(page, `processor-menu-${width}.png`);

    await page.locator('[data-device-overview="workstation"]').click();
    await hashIs(page, OVERVIEW);
    const dashboard = page.locator(".device-dashboard");
    const temperature = dashboard.locator('[data-reading="cpu_temperature"]');
    await temperature.getByText("48 °C", { exact: true }).waitFor();
    expect(await temperature.textContent()).toContain("Sensor limit 85 °C");
    const clock = dashboard.locator('[data-reading="cpu_clock"]');
    expect(await clock.textContent()).toMatch(/4\.21 GHz\s+Fastest core · 3\.25 GHz average/);
    await expectFits(page, "#view, .device-dashboard, .device-dashboard *");
    await captureLayout(page, `processor-readings-${width}.png`);

    const temperatureChart = dashboard.locator(".mh-chart").filter({ has: page.getByRole("heading", { name: "CPU temperature" }) });
    await temperatureChart.getByText("70 °C", { exact: true }).waitFor();
    expect(await temperatureChart.locator(".mh-readout").textContent()).toMatch(/Average .*°C, highest .*°C/);
    const clockChart = dashboard.locator(".mh-chart").filter({ has: page.getByRole("heading", { name: "CPU clock speed" }) });
    expect(await clockChart.locator(".mh-top").textContent()).toContain("4.5 GHz");
    await expectFits(page, ".metric-history, .mh-chart");
    await temperatureChart.evaluate((chart) => chart.scrollIntoView({ block: "start" }));
    await captureLayout(page, `processor-history-${width}.png`);

    await clockChart.locator("summary").click();
    expect(await clockChart.locator("tbody tr").first().innerText()).toContain("975 MHz");
    expect(await clockChart.locator("tbody tr").first().innerText()).toContain("4.21 GHz");
    expect(await page.evaluate(() => window.__asked)).toEqual([]);
  }, { width, height: 900, hasTouch: width <= 760 });
}, 45_000);

const LOOKS = [320, 390, 760, 761, 1280].flatMap((width) => ["light", "dark"].map((theme) => ({ width, theme })));

it.each(LOOKS)("shows the last readings in the menu and all of them on the overview at $width px in $theme", async ({ width, theme }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { theme });
    await openMenu(page);
    const row = menuRow(page, "workstation");
    await row.getByText("Projects drive").waitFor();
    expect(await row.textContent()).toMatch(/CPU\s*12%[\s\S]*Mem\s*20\/63 GB[\s\S]*Disk\s*95%\s*Projects drive\s*1 other drive has no reading/);
    expect(await menuRow(page, "laptop").textContent()).toContain("No reading yet");
    await expectFits(page, ".connection-menu");
    await captureLayout(page, `device-menu-readings-${width}-${theme}.png`);

    await page.locator('[data-device-overview="workstation"]').click();
    await hashIs(page, OVERVIEW);
    await page.locator(".device-dashboard").getByText("1 agent running · 1 workspace").waitFor();
    const text = await page.locator(".device-dashboard").innerText();
    for (const drive of DRIVES) expect(text).toContain(drive.label);
    expect(text).toContain("1.9 TB used, 100 GB free");
    expect(text).toContain("Drive is responding slowly");
    expect(text).toContain("1 agent running · 1 workspace");
    expect(text).not.toMatch(/Docs|Engine|undefined|NaN|\b0%/);
    await expectFits(page, "#view, .device-dashboard, .device-dashboard *");
    await captureLayout(page, `device-overview-${width}-${theme}.png`);
  }, { width, height: 900, hasTouch: width <= 760 });
}, 60_000);

it.each([390, 1280])("says an offline device's reading age once in the menu and on the overview at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { theme: "dark", readAgo: 12 * 60_000 });
    await openMenu(page);
    const row = menuRow(page, "workstation");
    await row.getByText("No updates for 12 minutes").waitFor();
    expect(await row.locator(".connection-reading-values").count()).toBe(0);
    await captureLayout(page, `device-menu-offline-age-${width}.png`);
    await page.locator('[data-device-overview="workstation"]').click();
    await page.locator(".device-reading-age").getByText("Last reading 12 min ago").waitFor();
    expect((await page.locator(".device-dashboard").innerText()).match(/min ago/g)).toHaveLength(1);
  }, { width, height: 900, hasTouch: width <= 760 });
}, 60_000);

it.each([390, 1280])("opens the overview and its settings by keyboard, and Back restores each place at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath);
    await page.locator("#connection-status-button").focus();
    await page.keyboard.press("Enter");
    await menuRow(page, "workstation").waitFor();
    await page.locator('[data-device-overview="workstation"]').focus();
    await page.keyboard.press("Enter");
    await hashIs(page, OVERVIEW);
    await page.locator("#connection-device-menu").waitFor({ state: "hidden" });
    await focused(page, "[data-dashboard-title]");
    await page.locator("#device-dashboard-settings").focus();
    const outline = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    expect(outline).not.toBe("none");
    await page.keyboard.press("Enter");
    await page.locator("#device-settings-title").waitFor({ state: "attached" });
    await page.goBack();
    await hashIs(page, OVERVIEW);
    await focused(page, "#device-dashboard-settings");
    await page.goBack();
    await hashIs(page, "#/inbox");
    await focused(page, "#connection-status-button");
  }, { width, height: 900, hasTouch: width <= 760 });
}, 30_000);

it("stands from the cache after a cold load with the device away, and links on to its settings", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: OVERVIEW });
    await page.locator('[data-reading="cpu"]').waitFor();
    expect(await page.locator('[data-reading="cpu_temperature"], [data-reading="cpu_clock"]').count()).toBe(0);
    expect(await page.locator("[data-device-connection]").textContent()).toBe("Offline");
    await page.locator("#device-dashboard-settings").click();
    await hashIs(page, "#/device/workstation/settings");
  }, { width: 390, height: 900, hasTouch: true });
}, 30_000);

it.each([390, 1280])("asks for a newer bridge instead of showing numbers it cannot have at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { serves: ["tasks.list"], cached: false, live: true });
    await openMenu(page);
    await menuRow(page, "workstation").getByText("Update the bridge to see usage").waitFor();
    await captureLayout(page, `device-menu-old-bridge-${width}.png`);
    await page.locator('[data-device-overview="workstation"]').click();
    await page.locator(".device-dashboard").getByText("Update the bridge to see usage").waitFor();
    await captureLayout(page, `device-overview-old-bridge-${width}.png`);
    expect(await page.evaluate(() => window.__asked.filter((method) => method === "device.metrics"))).toEqual([]);
  }, { width, height: 900, hasTouch: width <= 760 });
}, 30_000);

it("measures again only while the menu or the overview is open, keeping focus", async () => {
  await session.withPage(async ({ page, basePath }) => {
    const asked = () => page.evaluate(() => window.__asked.filter((method) => method === "device.metrics").length);
    await openApp(page, basePath, { live: true });
    expect(await asked()).toBe(0);
    await openMenu(page);
    const link = page.locator('[data-device-overview="workstation"]');
    await link.focus();
    await menuRow(page, "workstation").getByText("CPU 41%").waitFor();
    await menuRow(page, "workstation").getByText("CPU 42%").waitFor();
    await focused(page, '[data-device-overview="workstation"]');
    await page.keyboard.press("Escape");
    const shut = await asked();
    await page.waitForTimeout(5500);
    expect(await asked()).toBe(shut);
    await page.evaluate((hash) => { location.hash = hash; }, OVERVIEW);
    await page.locator('[data-reading="cpu"]').getByText(`${40 + shut + 1}%`).waitFor();
    await captureLayout(page, "device-overview-live-1280.png");
    expect(await page.evaluate(() => window.__asked.filter((method) => /disk|size/.test(method)))).toEqual([]);
  }, { width: 1280, height: 900 });
}, 45_000);

it("stays usable at 200% zoom, with 44px targets on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: OVERVIEW });
    await page.locator('[data-reading="cpu"]').waitFor();
    await expectFits(page, "#view, .device-dashboard, .device-dashboard *");
    const small = await page.locator(".device-dashboard :is(a, button):visible").evaluateAll((controls) => controls
      .filter((control) => control.getBoundingClientRect().height < 43.5)
      .map((control) => `${control.textContent.trim()} ${control.getBoundingClientRect().height}`));
    expect(small).toEqual([]);
    await captureLayout(page, "device-overview-zoom-200.png");
  }, { width: 640, height: 450, deviceScaleFactor: 2, hasTouch: true });
}, 30_000);

/** How many charts each range's cached history draws, so the page tells which one it shows. */
const CHARTS = { "24h": 3, "7d": 1, "30d": 2 };

async function seedHistory(page) {
  const replies = Object.entries(CHARTS).map(([range, charts]) => {
    const reply = historyReply({ range });
    return [range, { ...reply, series: reply.series.slice(0, charts) }];
  });
  await page.evaluate(async (replies) => {
    const { cache, history } = window.__layoutModules;
    for (const [range, reply] of replies) await cache.writeCached(history.metricHistoryAddress("workstation", range), { reply, problem: "" });
  }, replies);
}

/** The address, the pressed button and the charts all name `range`, in one section. */
async function showsRange(page, range, hash) {
  await page.waitForFunction(({ range, hash, charts }) => location.hash === hash
    && document.querySelectorAll(".metric-history").length === 1
    && document.querySelector('.mh-ranges [aria-pressed="true"]')?.dataset.range === range
    && document.querySelectorAll(".mh-chart").length === charts, { range, hash, charts: CHARTS[range] });
}

it.each([390, 1280])("keeps the history's range in the address through Back, Forward and a pasted link at %s px", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { serves: ["device.metrics", "device.metrics_history"] });
    await seedHistory(page);
    const paste = (hash) => page.evaluate((next) => { location.hash = next; }, hash);
    const mark = () => page.evaluate(() => { document.querySelector(".metric-history").dataset.marked = ""; });
    const marked = () => page.locator(".metric-history[data-marked]").count();
    await paste(OVERVIEW);
    await showsRange(page, "24h", OVERVIEW);
    await expectFits(page, "#view, .device-dashboard, .metric-history, .mh-chart");
    await page.locator(".metric-history").evaluate((section) => section.scrollIntoView({ block: "start" }));
    await captureLayout(page, `device-overview-history-${width}.png`);

    await mark();
    await page.locator('.mh-ranges [data-range="7d"]').click();
    await showsRange(page, "7d", `${OVERVIEW}?range=7d`);
    expect(await marked()).toBe(1);

    await page.goBack();
    await showsRange(page, "24h", OVERVIEW);
    expect(await marked()).toBe(0);
    await page.goForward();
    await showsRange(page, "7d", `${OVERVIEW}?range=7d`);
    await mark();
    await paste(`${OVERVIEW}?range=30d`);
    await showsRange(page, "30d", `${OVERVIEW}?range=30d`);
    expect(await marked()).toBe(0);
    await page.goBack();
    await showsRange(page, "7d", `${OVERVIEW}?range=7d`);
    await page.goBack();
    await showsRange(page, "24h", OVERVIEW);
    await page.goBack();
    await hashIs(page, "#/inbox");
  }, { width, height: 900, hasTouch: width <= 760 });
}, 45_000);

it.each(LOOKS.filter(({ width }) => width === 320 || width === 1280))(
  "keeps wide device readings on one line at $width px in $theme", async ({ width, theme }) => {
    await session.withPage(async ({ page, basePath }) => {
      const cachedReading = {
        ...reading,
        cpu: { ...reading.cpu, busy_percent: 100 },
        cpu_temperature: { celsius: 100, sampled_at: reading.now },
        cpu_clock: { fastest_mhz: 5750, average_mhz: 3200, sampled_at: reading.now },
        memory: { ...reading.memory, used_bytes: 128 * 1024 ** 3, total_bytes: 256 * 1024 ** 3 },
        disks: { drives: [{ ...reading.disks.drives[0], available_bytes: 0 }] },
      };
      await openApp(page, basePath, { theme, cachedReading });
      await openMenu(page);
      const row = menuRow(page, "workstation");
      const groups = row.locator(".connection-reading-values [title]");
      await groups.first().waitFor();
      expect(await groups.locator("[aria-hidden]").allTextContents().then((values) => values.map((value) => value.trim())))
        .toEqual(["100% 100° 5.8 GHz", "128/256 GB", "100%"]);
      await expectFits(page, ".connection-menu, .connection-device-readings, .connection-reading-values");
      const boxes = await groups.evaluateAll((nodes) => nodes.map((node) => {
        const { x, y, height } = node.getBoundingClientRect();
        return { x, y, height };
      }));
      expect(boxes).toHaveLength(3);
      expect(boxes[0].x).toBe((await row.locator(".mt").boundingBox()).x);
      expect(new Set(boxes.map(({ y }) => y)).size).toBe(1);
      expect(boxes[0].height).toBeLessThan(22);
      await captureLayout(page, `device-menu-wide-${width}-${theme}.png`);
      await groups.last().click();
      await hashIs(page, OVERVIEW);
    }, { width, height: 900, hasTouch: width === 320 });
  }, 30_000);
