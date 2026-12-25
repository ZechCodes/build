// The Device dialog in Chromium: that it fits and scrolls within itself on wide
// and narrow screens, keeps the keyboard, and leaves the project under it with
// its draft, its scroll and its focus.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import partial from "../../../fixtures/api/device-metrics/partial.json" with { type: "json" };
import { historyReply } from "../metricHistorySeed.mjs";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1].replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
const DEVICE = { id: "workstation", name: "Workstation", fingerprint: "AABBCCDD", status: "online" };
const PROJECTS = Array.from({ length: 24 }, (_, index) => ({
  project_id: `p${index}`, name: `Project ${index}`, path: `/home/dev/projects/project-${index}`,
  base_branch: "main", isolation_effective: "worktree", is_git: true,
  sources: [{ id: "code", name: "Code", path: `/home/dev/projects/project-${index}`, is_git: true, base_branch: "main" }],
}));
const FILES = Array.from({ length: 80 }, (_, index) => ({
  path: `src/file-${index}.js`, staged: "none", index_status: "M", worktree_status: "M", content_key: `k${index}`, added: 1, deleted: 1,
}));
const STATUS = {
  branch: "feature", status_key: "s1", files: FILES, stat: { files_changed: 80, insertions: 80, deletions: 80 },
  repo_state: "clean", ahead: 0, behind: 0, stash_count: 0,
};
const patchOf = ({ path }) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old wording\n+new wording\n`;
const DIFF = {
  patch: FILES.map(patchOf).join(""),
  files: FILES.map((file) => ({ path: file.path, content_key: file.content_key, patch: patchOf(file), truncated: false })),
};
const HELLO = { api_version: "3.24.0", capabilities: ["device.metrics", "device.metrics_history", "git.projectSources", "fs.projectSources"] };
const HISTORY = historyReply();
const OVERVIEW = "#/device/workstation/overview";
const PROJECT = "#/device/workstation/project/p0/changes?source=code";
const PHONE = { width: 390, height: 844, hasTouch: true };
const DESKTOP = { width: 1280, height: 800 };

let session;
beforeAll(async () => { session = await openLayoutSession(); }, 30_000);
afterAll(async () => { await session?.close(); });

async function openApp(page, basePath, { hash = "#/inbox", theme = "light", historyRead = true } = {}) {
  page.setDefaultTimeout(15_000);
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [DEVICE] } }));
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    app: "src/app.js", cache: "src/core/localCache.js", ring: "src/connectionStatus.js", rail: "src/core/inboxShell.js",
    toolbar: "src/core/toolbar.js", contexts: "src/core/deviceContexts.js", metrics: "src/core/deviceMetrics.js",
    history: "src/core/deviceMetricHistory.js", support: "src/core/deviceMethodSupport.js", records: "src/core/settingsRecords.js", feed: "src/core/taskFeed.js",
    changes: "src/core/projectChangesSupport.js", sheets: "src/core/sheetDismiss.js",
    directory: "src/core/directoryScope.js", merge: "src/core/feedMerge.js",
    adapter: "src/core/bridgeApi/v1/index.js", events: "src/core/changeEvents.js",
  }, basePath);
  await page.evaluate(async ({ device, projects, status, diff, hello, reading, past, historyRead, hash, theme }) => {
    const { app, cache, ring, rail, toolbar, contexts, metrics, history: metricHistory, support, records, feed, changes, sheets, directory, merge, adapter, events } = window.__layoutModules;
    document.documentElement.dataset.theme = theme;
    history.replaceState(null, "", hash);
    await cache.writeCached(cache.DEVICES_ADDRESS, [device]);
    app.App.devices = [device];
    await support.rememberDeviceMethodSupport(device.id, ["device.metrics", "device.metrics_history"]);
    window.__landHistory = () => cache.writeCached(metricHistory.metricHistoryAddress(device.id, "24h"), { reply: past, problem: "" });
    if (historyRead) await window.__landHistory();
    await metrics.writeDeviceMetrics(device.id, reading, Date.now() - 4000);
    await cache.writeCached(records.deviceProjectsAddress(device.id), projects);
    await cache.writeCached({ deviceId: device.id, entityId: "", kind: "projects" },
      projects.map((project) => merge.stampProject(project, device.id)));
    // The project's own checkout, as an earlier visit left it.
    const [source] = projects[0].sources;
    const entityId = directory.directoryCacheId({ project_id: projects[0].project_id, source_id: source.id, source_path: source.path });
    await cache.writeCached({ deviceId: device.id, entityId, kind: "status" }, status);
    await cache.writeCached({ deviceId: device.id, entityId, kind: "log" }, { commits: [] });
    const replies = {
      "device.metrics": reading, "project.list": { projects }, "git.status": status, "git.log": { commits: [] },
      "git.diff": diff, "session.hello": hello, "git.refs": { current: { name: "feature", kind: "branch" }, refs: [] },
    };
    // An unread history stays unread until the test lands it.
    const call = async (method) => method === "device.metrics_history"
      ? (historyRead ? past : new Promise(() => {})) : replies[method] || {};
    const context = contexts.adoptDeviceSession({
      deviceId: device.id, call, close() {}, peer() {}, onCarrier() {}, onPush() {},
    });
    contexts.adoptBridgeSelection(context, { version: "3.21.0" }, adapter.create(call, hello));
    await events.greetBridge(call, { deviceId: device.id });
    await changes.rememberProjectChangesSupport(device.id, { git: { projectSources: true }, projects: {} });
    // As src/main.js does, which this harness does not run.
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") sheets.requestSheetDismiss(); });
    await feed.startFeed();
    ring.mountConnectionStatus();
    app.initRouter();
    app.App.gated = false;
    rail.initInboxRail();
    toolbar.initToolbar();
    app.render();
  }, { device: DEVICE, projects: PROJECTS, status: STATUS, diff: DIFF, hello: HELLO, reading: partial, past: HISTORY, historyRead, hash, theme });
}

/** The project page with its diffs landed, so nothing in it is still growing on
 *  its own. It draws from records it reads first, dialog over it or not. */
const projectDrawn = (page) => page.waitForFunction(() => {
  const scroller = document.querySelector("#root .cdetail-host");
  return scroller?.textContent.includes("new wording") && scroller.scrollHeight > scroller.clientHeight + 200;
});

async function openProject(page, basePath, name, options) {
  await openApp(page, basePath, { hash: PROJECT, ...options });
  const draft = page.locator("#root .csinput");
  await draft.waitFor().then(() => projectDrawn(page)).catch(async (error) => {
    await captureLayout(page, `device-dialog-project-missing-${name}.png`);
    throw new Error(`${error.message}\n${await page.locator("#root").innerHTML()}`.slice(0, 6000));
  });
  return draft;
}

const hashIs = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, hash);
const dialogOf = (page) => page.getByRole("dialog", { name: "Workstation" });
const opened = async (page) => {
  await dialogOf(page).waitFor();
  await page.locator('.device-dialog [data-dashboard-project="p23"]').waitFor({ state: "attached" });
  await page.waitForFunction(() => document.querySelector("#device-dialog-scrim").getAnimations({ subtree: true })
    .every((animation) => animation.playState === "finished"));
};
const openFromMenu = async (page) => {
  await page.locator("#connection-status-button").click();
  await page.locator('[data-device-overview="workstation"]').click();
  await opened(page);
};
const box = (page, selector) => page.locator(selector).evaluate((element) => {
  const { top, left, right, bottom, width, height } = element.getBoundingClientRect();
  return { top, left, right, bottom, width, height };
});

const chartsDrawn = (page) => page.waitForFunction(() => document.querySelectorAll(".device-dialog .mh-chart").length === 3);
/** Where the focused control is against what the dialog's scroller shows of its
 *  content, once layout has had a few frames to settle. */
const focusInView = (page) => page.evaluate(async () => {
  for (let frame = 0; frame < 4; frame += 1) await new Promise(requestAnimationFrame);
  const scroller = document.querySelector("[data-dashboard-body]");
  const port = scroller.getBoundingClientRect();
  const control = document.activeElement.getBoundingClientRect();
  return {
    id: document.activeElement.id,
    scrolls: scroller.scrollHeight > scroller.clientHeight + 200,
    above: Math.max(0, Math.round(port.top - control.top)),
    below: Math.max(0, Math.round(control.bottom - port.bottom)),
    onTop: document.activeElement.contains(document.elementFromPoint(control.left + control.width / 2, control.top + control.height / 2)),
    around: [document.scrollingElement, document.querySelector("#device-dialog-scrim"), document.querySelector(".device-dialog")]
      .map((element) => element.scrollTop),
  };
});
const IN_VIEW = { scrolls: true, above: 0, below: 0, onTop: true, around: [0, 0, 0] };
const LAST_SETTINGS = '.device-dialog a.projsettings[href*="/p23/"]';

const LOOKS = [
  { name: "desktop", ...DESKTOP }, { name: "wide", width: 1920, height: 1080 }, { name: "short", width: 1280, height: 420 },
  { name: "phone", ...PHONE }, { name: "small-phone", width: 320, height: 568, hasTouch: true },
].flatMap((look) => ["light", "dark"].map((theme) => ({ ...look, theme })));

it.each(LOOKS)("fits a $name screen in $theme and scrolls within itself", async ({ name, theme, ...viewport }) => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { theme });
    await openFromMenu(page);
    const dialog = await box(page, ".device-dialog");
    const phone = viewport.width <= 760;
    if (phone) expect(dialog).toMatchObject({ top: 0, left: 0, width: viewport.width, height: viewport.height });
    else {
      expect(dialog.width).toBeLessThanOrEqual(960);
      expect(dialog.top).toBeGreaterThanOrEqual(15);
      expect(dialog.bottom).toBeLessThanOrEqual(viewport.height - 15);
    }
    await captureLayout(page, `device-dialog-${name}-${theme}.png`);

    const reach = await page.evaluate(() => {
      const scroller = document.querySelector("[data-dashboard-body]");
      const overflowing = scroller.scrollHeight > scroller.clientHeight;
      scroller.scrollTop = scroller.scrollHeight;
      const last = scroller.querySelector("#newrepo").getBoundingClientRect();
      const wide = [...document.querySelectorAll(".device-dialog, .device-dialog *")]
        .filter((element) => element.clientWidth && element.scrollWidth > element.clientWidth + 1).map((element) => element.className || element.tagName);
      return { overflowing, last: last.bottom, page: document.scrollingElement.scrollTop, wide };
    });
    expect(reach).toMatchObject({ overflowing: true, page: 0, wide: [] });
    expect(reach.last).toBeLessThanOrEqual(dialog.bottom);
    // Scrolled to its end, the way out and the way to settings are still there.
    for (const selector of ["[data-device-dialog-close]", "#device-dashboard-settings"]) {
      const control = await box(page, selector);
      expect(control.top).toBeGreaterThanOrEqual(dialog.top);
      expect(control.right).toBeLessThanOrEqual(dialog.right);
      if (phone) expect(control.height).toBeGreaterThanOrEqual(43.5);
    }
    const [close, title] = [await box(page, "[data-device-dialog-close]"), await box(page, "#device-dialog-title")];
    expect(close.left).toBeGreaterThanOrEqual(title.right - 1);
    await captureLayout(page, `device-dialog-${name}-${theme}-end.png`);
    await page.locator("[data-device-dialog-close]").click();
    await dialogOf(page).waitFor({ state: "detached" });
    await hashIs(page, "#/inbox");
  }, viewport);
}, 60_000);

it.each([["phone", PHONE], ["desktop", DESKTOP]])("leaves a project's draft, scroll and focus as they were on a %s", async (name, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    const draft = await openProject(page, basePath, `draft-${name}`);
    await draft.fill("Half a commit message");
    const place = () => page.evaluate(() => ({
      same: window.__field === document.querySelector("#root .csinput"),
      draft: document.querySelector("#root .csinput").value,
      scroll: window.__scroller.scrollTop,
      caret: window.__field.selectionStart,
    }));
    await page.evaluate(() => {
      window.__field = document.querySelector("#root .csinput");
      window.__field.setSelectionRange(4, 4);
      window.__scroller = document.querySelector("#root .cdetail-host");
      window.__scroller.scrollTop = 160;
    });
    const before = await place();
    expect(before).toMatchObject({ same: true, scroll: 160, caret: 4 });

    await openFromMenu(page);
    expect(await place()).toEqual(before);
    await captureLayout(page, `device-dialog-over-project-${name}.png`);
    await page.keyboard.press("Escape");
    await dialogOf(page).waitFor({ state: "detached" });
    await hashIs(page, PROJECT);
    expect(await place()).toEqual(before);
    await page.waitForFunction(() => document.activeElement?.id === "connection-status-button");

    // A link opens it from wherever the reader was, and focus goes back there.
    await draft.focus();
    await page.evaluate((hash) => { location.hash = hash; }, OVERVIEW);
    await opened(page);
    await page.goBack();
    await dialogOf(page).waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement === window.__field);
    expect(await place()).toEqual(before);
  }, viewport);
}, 60_000);

it("keeps Tab inside, both ways, and lets a sheet opened from it close alone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath);
    await openFromMenu(page);
    const inside = () => page.evaluate(() => Boolean(document.activeElement.closest(".device-dialog")));
    await page.locator("[data-device-dialog-close]").focus();
    await page.keyboard.press("Shift+Tab");
    expect(await inside()).toBe(true);
    expect(await page.evaluate(() => document.activeElement.matches("[data-device-dialog-close]"))).toBe(false);
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement.matches("[data-device-dialog-close]"))).toBe(true);

    await page.locator("#newrepo").click();
    await page.waitForFunction(() => document.activeElement !== document.body && !document.activeElement.closest(".device-dialog"));
    // On top, not only open: what is at its middle is the sheet itself.
    expect(await page.locator("#sheet").evaluate((sheet) => {
      const { left, top, width, height } = sheet.getBoundingClientRect();
      return sheet.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    })).toBe(true);
    await captureLayout(page, "device-dialog-add-project.png");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("#scrim").classList.contains("show"));
    await page.waitForTimeout(500); // longer than the dialog takes to close, were it closing
    await dialogOf(page).waitFor();
    expect(await page.evaluate(() => location.hash)).toBe(OVERVIEW);
    await page.keyboard.press("Escape");
    await dialogOf(page).waitFor({ state: "detached" });
    await hashIs(page, "#/inbox");
  }, DESKTOP);
}, 45_000);

it.each([["phone", PHONE], ["desktop", DESKTOP]])("goes on to device and project settings, and Back restores it on the link used, on a %s", async (name, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath, `settings-${name}`);
    await openFromMenu(page);
    for (const settings of ["#device-dashboard-settings", '.device-dialog a.projsettings[href*="/p3/"]']) {
      const id = await page.locator(settings).getAttribute("id");
      await page.locator(settings).click();
      await dialogOf(page).waitFor({ state: "detached" });
      expect(await page.evaluate(() => location.hash)).toContain("settings");
      await page.goBack();
      await hashIs(page, OVERVIEW);
      await opened(page);
      await page.waitForFunction((wanted) => document.activeElement?.id === wanted && document.activeElement.closest(".device-dialog"), id);
    }
    await page.keyboard.press("Escape");
    await dialogOf(page).waitFor({ state: "detached" });
    await hashIs(page, PROJECT);
    await page.locator("#root .csinput").waitFor();
  }, viewport);
}, 60_000);

it.each([["phone", PHONE], ["desktop", DESKTOP]])("shows the last control when Shift+Tab goes round to it, on a %s", async (name, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath, `reverse-tab-${name}`);
    await page.evaluate(() => {
      window.__scroller = document.querySelector("#root .cdetail-host");
      window.__scroller.scrollTop = 160;
    });
    await openFromMenu(page);
    await chartsDrawn(page);
    await page.locator("[data-device-dialog-close]").focus();
    await page.keyboard.press("Shift+Tab");
    expect(await page.evaluate(() => document.activeElement.textContent)).toBe("All environments");
    expect(await focusInView(page)).toMatchObject(IN_VIEW);
    expect(await page.evaluate(() => window.__scroller.scrollTop)).toBe(160);
    await captureLayout(page, `device-dialog-reverse-tab-${name}.png`);
  }, viewport);
}, 60_000);

it.each([["phone", PHONE], ["desktop", DESKTOP]])("shows the last project's settings link again after Back, on a %s", async (name, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath, `last-settings-${name}`);
    const pageScroll = () => page.evaluate(() => document.querySelector("#root .cdetail-host").scrollTop);
    await openFromMenu(page);
    await chartsDrawn(page);
    const id = await page.locator(LAST_SETTINGS).getAttribute("id");
    await page.locator(LAST_SETTINGS).click();
    await dialogOf(page).waitFor({ state: "detached" });
    await page.goBack();
    await opened(page);
    await chartsDrawn(page);
    await projectDrawn(page); // Back draws the page under the dialog too, in its own time
    await page.waitForFunction((wanted) => document.activeElement?.id === wanted, id);
    expect(await focusInView(page)).toMatchObject({ ...IN_VIEW, id });
    await page.locator("#root .cdetail-host").waitFor({ state: "attached" }); // the page behind can land after the dialog
    expect(await pageScroll()).toBe(0); // drawn again at its start, and left there
    await captureLayout(page, `device-dialog-last-settings-${name}.png`);
  }, viewport);
}, 60_000);

it.each([["phone", PHONE], ["desktop", DESKTOP]])("keeps that link in view while the history above it lands, until the reader scrolls, on a %s", async (name, viewport) => {
  await session.withPage(async ({ page, basePath }) => {
    await openProject(page, basePath, `late-history-${name}`, { historyRead: false });
    // Safari doesn't hold a scroller's place when what is above it grows.
    await page.addStyleTag({ content: "[data-dashboard-body] { overflow-anchor: none; }" });
    await openFromMenu(page);
    const id = await page.locator(LAST_SETTINGS).getAttribute("id");
    await page.locator(LAST_SETTINGS).click();
    await dialogOf(page).waitFor({ state: "detached" });
    await page.goBack();
    await opened(page);
    await page.waitForFunction((wanted) => document.activeElement?.id === wanted, id);
    await page.evaluate(() => window.__landHistory());
    await chartsDrawn(page);
    expect(await focusInView(page)).toMatchObject({ ...IN_VIEW, id });

    await page.locator("[data-dashboard-body]").dispatchEvent("wheel");
    const scrolledTo = await page.evaluate(async () => {
      const scroller = document.querySelector("[data-dashboard-body]");
      scroller.scrollTop = 0;
      document.querySelector(".metric-history").style.minHeight = "2000px";
      for (let frame = 0; frame < 4; frame += 1) await new Promise(requestAnimationFrame);
      return scroller.scrollTop;
    });
    expect(scrolledTo).toBe(0);
  }, viewport);
}, 60_000);

it("closes to Inbox when its link opened the app", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await openApp(page, basePath, { hash: OVERVIEW });
    await opened(page);
    await captureLayout(page, "device-dialog-direct-link-phone.png");
    await page.locator("[data-device-dialog-close]").click();
    await dialogOf(page).waitFor({ state: "detached" });
    await hashIs(page, "#/inbox");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route.name)).toBe("inbox");
  }, PHONE);
}, 30_000);
