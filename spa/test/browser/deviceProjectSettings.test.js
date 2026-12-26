// The projects in a device's settings, and one project's settings open there,
// in Chromium: both layouts, the dropdown, the keyboard, and the way back.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import partial from "../../../fixtures/api/device-metrics/partial.json" with { type: "json" };
import { captureLayout, loadBrowserModules, mountLayout, useLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const DEVICES = [
  { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "offline" },
  { id: "laptop", name: "Laptop", fingerprint: "EEFF0011", status: "offline" },
];
const project = (id, name, path, extra) => ({
  project_id: id, name, path, base_branch: "main", isolation: null, isolation_default: "worktree", isolation_effective: "worktree",
  isolation_available: { rift: true }, is_git: true,
  sources: [{ id: `${id}-code`, name, mount: name, path, is_git: true, base_branch: "main", remote: `git@example.test:dev/${id}.git` }], ...extra,
});
const PROJECTS = [
  project("docs", "Docs", "/home/dev/projects/docs"),
  project("engine", "Engine", "/home/dev/projects/a-long-folder-name-that-has-to-wrap-somewhere/engine"),
  project("old", "Old site", "/home/dev/projects/old-site", { archived_at: "2026-01-02T00:00:00Z" }),
];
const LIST = "#/device/workstation/settings/projects";
const DOCS = `${LIST}/docs`;
const PAGES = ["general", "sources", "workspaces", "agent-defaults", "secrets", "webhooks", "lifecycle"];
const session = await useLayoutSession();

/** The app over what an earlier visit read, with no device answering. */
async function openApp(page, basePath, { hash, theme = "light", projects = PROJECTS }) {
  page.setDefaultTimeout(15_000);
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: DEVICES } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js", rail: "src/core/inboxShell.js",
    toolbar: "src/core/toolbar.js", metrics: "src/core/deviceMetrics.js", support: "src/core/deviceMethodSupport.js",
    records: "src/core/settingsRecords.js", feed: "src/core/taskFeed.js", merge: "src/core/feedMerge.js",
    environments: "src/core/environmentSupport.js", webhooks: "src/core/webhookCache.js",
  }, basePath);
  await page.evaluate(async ({ devices, theme, hash, projects, reading }) => {
    const { app, cache, ring, rail, toolbar, metrics, support, records, feed, merge, environments, webhooks } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    // Secrets are shown only to the account that is signed in.
    document.head.append(Object.assign(document.createElement("meta"), { name: "build-account-id", content: "11111111-1111-4111-8111-111111111111" }));
    history.replaceState(null, "", hash);
    await cache.writeCached(cache.DEVICES_ADDRESS, devices);
    app.App.devices = devices;
    await support.rememberDeviceMethodSupport("workstation", ["device.metrics"]);
    await metrics.writeDeviceMetrics("workstation", reading, Date.now() - 4000);
    await cache.writeCached(environments.environmentSupportAddress("workstation"), { projectRename: true, archive: true, deleteProject: true });
    await cache.writeCached(webhooks.webhookSupportAddress("workstation"), { supported: true });
    if (projects) {
      await cache.writeCached(records.deviceProjectsAddress("workstation"), projects);
      for (const each of projects) await cache.writeCached(records.projectSettingsAddress("workstation", each.project_id), each);
      const agent = (id, working) => ({ id, conversation_id: `c-${id}`, working });
      const run = { kind: "branch", run_id: "r1", entity_id: "r1", project_id: "docs", title: "Rewrite the guide", agents: [agent("a", true)] };
      const snapshot = merge.liveFeedSnapshot({ items: [run], runs: [run] }, { projects },
        { workspaces: [{ workspace_id: "w1", project_id: "docs", status: "ready", entity_id: "r1", name: "Guide" }] }, "workstation");
      for (const [kind, value] of [["projects", snapshot.projects], ["workspaces", snapshot.workspaces], ["feed", snapshot]]) {
        await cache.writeCached({ deviceId: "workstation", entityId: "", kind }, value);
      }
    }
    await feed.startFeed();
    ring.mountConnectionStatus();
    app.initRouter();
    app.App.gated = false;
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { devices: DEVICES, theme, hash, projects, reading: partial });
}

const hashIs = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, hash);
const focused = (page, selector) => page.waitForFunction((wanted) => document.activeElement?.matches(wanted), selector);
const headed = (page, text) => page.waitForFunction((wanted) => document.querySelector("#device-settings-heading")?.textContent === wanted, text);
const row = (page, id) => page.locator(`a.projrow[href="${LIST}/${id}"]`);
const pageButton = (page) => page.locator("#device-project-page");
const index = (page) => page.locator(".app-settings-index");

async function expectNoSidewaysScroll(page) {
  const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".app-settings-frame, .app-settings-frame *")]
    .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== "hidden"
      && !element.matches("input, select, .sr-only"))
    .map((element) => `${element.className || element.tagName} ${element.scrollWidth} > ${element.clientWidth}`));
  expect(wide).toEqual([]);
}

const LOOKS = [320, 390, 1440].flatMap((width) => ["light", "dark"].map((theme) => ({ width, theme })));

it.each(LOOKS)("lists the projects and lays out every page of one at $width px in $theme", ({ width, theme }) => session.withPage(async ({ page, basePath }) => {
  const phone = width <= 760;
  await openApp(page, basePath, { hash: LIST, theme });
  await headed(page, "Projects");
  await row(page, "docs").getByText("1 agent running · 1 workspace").waitFor();
  expect(await row(page, "docs").textContent()).toMatch(/\/home\/dev\/projects\/docs[\s\S]*main · Git worktree[\s\S]*1 source/);
  expect(await row(page, "old").textContent()).toContain("Archived");
  expect(await index(page).isVisible()).toBe(!phone);
  await expectNoSidewaysScroll(page);
  await captureLayout(page, `device-projects-${width}-${theme}.png`);

  await row(page, "docs").click({ position: { x: 4, y: 4 } });
  await hashIs(page, DOCS);
  await headed(page, "Docs: General");
  await page.getByLabel("Project name").waitFor();
  expect(await index(page).isVisible()).toBe(!phone);
  expect(await page.locator('[data-settings-section="projects"]').getAttribute("aria-current")).toBe("true");
  expect(await page.getByRole("link", { name: "All projects" }).isVisible()).toBe(true);
  await pageButton(page).click();
  const links = page.locator("#device-project-pages a");
  expect(await links.count()).toBe(PAGES.length);
  await expectNoSidewaysScroll(page);
  if (phone) {
    const heights = await links.evaluateAll((all) => all.map((link) => link.getBoundingClientRect().height));
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(43.5);
  }
  await captureLayout(page, `device-project-menu-${width}-${theme}.png`);
  await pageButton(page).click();

  for (const id of PAGES.slice(1)) {
    await pageButton(page).click();
    await page.locator(`#device-project-page-${id}`).click();
    await hashIs(page, `${DOCS}/${id}`);
    expect(await page.locator("[data-project-page]:visible").getAttribute("data-project-page")).toBe(id);
    await expectNoSidewaysScroll(page);
    await captureLayout(page, `device-project-${id}-${width}-${theme}.png`);
  }
}, { width, height: 900, hasTouch: width <= 760 }), 60_000);

it.each([390, 1440])("goes page, project, list with Back by keyboard, focus restored, at %s px", (width) => session.withPage(async ({ page, basePath }) => {
  await openApp(page, basePath, { hash: LIST });
  await row(page, "engine").focus();
  await page.keyboard.press("Enter");
  await headed(page, "Engine: General");
  await focused(page, "#device-settings-heading");
  await pageButton(page).focus();
  await page.keyboard.press("ArrowDown");
  await focused(page, "#device-project-page-general");
  await page.keyboard.press("ArrowDown");
  await focused(page, "#device-project-page-sources");
  await page.keyboard.press("Enter");
  await headed(page, "Engine: Sources");
  await page.goBack();
  await headed(page, "Engine: General");
  await page.goBack();
  await headed(page, "Projects");
  await focused(page, `a.projrow[href="${LIST}/engine"]`);
  await page.goForward();
  await headed(page, "Engine: General");
  await page.goForward();
  await headed(page, "Engine: Sources");
}, { width, height: 900, hasTouch: width <= 760 }), 30_000);

it("says a list nobody has read is unread, and a read one with nothing in it is empty", async () => {
  for (const [projects, text, shot] of [[null, "haven’t been read", "unread"], [[], "No projects yet.", "empty"]]) {
    await session.withPage(async ({ page, basePath }) => {
      await openApp(page, basePath, { hash: LIST, projects });
      await page.locator("#projlist").getByText(text).waitFor();
      await captureLayout(page, `device-projects-${shot}.png`);
    }, { width: 390, height: 800, hasTouch: true });
  }
}, 30_000);

it("shows metrics without a list of projects in the device's dialog", () => session.withPage(async ({ page, basePath }) => {
  await openApp(page, basePath, { hash: "#/device/workstation/overview" });
  await page.locator('[data-reading="cpu"]').waitFor();
  await page.locator(".device-dialog").getByText("1 agent running · 1 workspace").waitFor();
  expect(await page.locator(".device-dialog").textContent()).not.toMatch(/Docs|Engine/);
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect.getTiming().iterations !== Infinity)
    .map((animation) => animation.finished.catch(() => {}))));
  await captureLayout(page, "device-metrics-1440.png");
}, { width: 1440, height: 1500 }), 30_000);

it("sends the old link to a device's list to its settings", () => session.withPage(async ({ page, basePath }) => {
  await openApp(page, basePath, { hash: "#/device/workstation/projects" });
  await headed(page, "Projects");
  await hashIs(page, LIST);
}, { width: 1440, height: 900 }), 30_000);
