// The button that jumps to the closest unread or alert in the Inbox grouped by
// project (#541), drawn from the cache at desktop and phone widths. The choice
// is test/inboxJumpTarget.test.js.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  rail: "src/core/inboxShell.js", inbox: "src/core/inboxView.js", theme: "src/core/theme.js", alerts: "src/core/alertCache.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const VIEWPORTS = [{ name: "phone", width: 390, height: 844, hasTouch: true }, { name: "desktop", width: 1280, height: 800 }];
const PROJECTS = ["Build", "Notes", "Site"];
const ROWS = 14;

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(() => session?.close());

const asks = (agentId) => alertOf({ source: { kind: "agent", agent_id: agentId, message_id: `message-${agentId}` },
  place: { project_id: agentId.split("-")[0], agent_id: agentId } });

/** Write the whole feed: 14 rows a project, `unread` by agent id ("Notes-3"). */
const write = (page, unread) => page.evaluate(async ({ unread, PROJECTS, ROWS }) => {
  const { cache } = window.__layoutModules;
  const deviceId = "device";
  const projects = PROJECTS.map((id) => ({ id, name: id, project_id: id, projectKey: `${deviceId}/${id}`, deviceId, entity_id: `run-${id}` }));
  const items = projects.map((project) => ({ kind: "branch", project_id: project.id, deviceId, projectKey: project.projectKey, run_id: project.entity_id,
    agents: Array.from({ length: ROWS }, (_, index) => ({ id: `${project.id}-${index}`, name: `${project.id} chat ${index}`, watched: true,
      provider: index % 2 ? "claude_adk" : "codex_app_server", unread_count: unread[`${project.id}-${index}`] || 0,
      last_message_at: new Date(window.__seededAt - (index + 1) * 60_000).toISOString() })) }));
  await cache.writeCached({ kind: "projects", deviceId, entityId: "" }, projects);
  await cache.writeCached({ kind: "workspaces", deviceId, entityId: "" }, []);
  await cache.writeCached({ kind: "feed", deviceId, entityId: "" }, { items, runs: [], projects, workspaces: [] });
}, { unread, PROJECTS, ROWS });

async function mount(page, basePath, { unread = {}, alerts = [], mobile, theme = "light", motion = "reduce" }) {
  await page.emulateMedia({ reducedMotion: motion });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async ({ alerts, theme }) => {
    const { app, theme: themes, alerts: alertCache } = window.__layoutModules;
    window.__seededAt = Date.now();
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: "device", name: "Laptop" }], deviceFilter: null, selectedDeviceId: "device" });
    themes.applyTheme(theme);
    await alertCache.rememberAlertSupport("device", { alerts: { v1: true } });
    await alertCache.writeOpenAlerts("device", { alerts, revision: 1 });
  }, { alerts, theme });
  await write(page, unread);
  await page.evaluate(async () => {
    await window.__layoutModules.rail.initInboxRail();
    await window.__layoutModules.feed.startFeed();
  });
  if (mobile) await page.locator("#inbox-open").click();
  await groupInboxBy(page, "projects");
  await projectGroup(page, "device/Site").locator(".conversation-row").last().waitFor({ state: "attached" });
  await page.mouse.move(0, 0);
}

const jump = (page) => page.locator(".inbox-jump");
const bubble = (page) => jump(page).locator(".conversation-count").textContent();
const row = (page, id) => page.locator(".conversation-row").filter({ has: page.getByText(id.replace("-", " chat "), { exact: true }) });
const scrollTop = (page) => page.locator(".inbox-scroll").evaluate((scroll) => scroll.scrollTop);
const names = (page) => expect.poll(() => jump(page).evaluateAll((all) => all.filter((one) => !one.hidden).map((one) => one.getAttribute("aria-label"))));

/** Scroll until the row stands at the middle of the list. */
const showRow = (page, id) => row(page, id).evaluate((element) => {
  const scroll = element.closest(".inbox-scroll");
  scroll.scrollTop += element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - scroll.clientHeight / 2;
});

/** Where an element stands inside the list's visible box. */
const within = (locator) => locator.evaluate((element) => {
  const view = document.querySelector(".inbox-scroll").getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return { above: box.top - view.top, below: view.bottom - box.bottom, height: box.height, middle: (box.left + box.right - view.left - view.right) / 2 };
});

/** The whole row is on screen, and the button at `edge` does not cover it. */
async function expectClear(page, id, edge) {
  const [box, button] = await Promise.all([within(row(page, id)), within(jump(page))]);
  expect(box.above).toBeGreaterThanOrEqual(0);
  expect(box.below).toBeGreaterThanOrEqual(0);
  if (edge) expect(box[edge]).toBeGreaterThanOrEqual(button[edge] + button.height);
}

describe.each(VIEWPORTS)("on a $name", ({ name, ...viewport }) => {
  const mobile = viewport.width < 900;
  const withInbox = (seed, check) => () => session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, { mobile, ...seed });
    await check(page);
  }, viewport);

  it("leads down to the next one, then back up, one button at a time", withInbox({ unread: { "Build-1": 2, "Notes-6": 4, "Notes-13": 1 } }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    const place = await within(jump(page));
    expect(place.below).toBeCloseTo(10, 0);
    expect(Math.abs(place.middle)).toBeLessThan(2);
    expect(place.height).toBeGreaterThanOrEqual(mobile ? 44 : 32);
    expect(await bubble(page)).toBe("4");
    await jump(page).click();
    await expectClear(page, "Notes-6", "below");
    await expect.poll(() => bubble(page)).toBe("1");
    await jump(page).click();
    // Nothing is left below: the closest one out of view is now behind.
    await names(page).toEqual(["Jump to next unread above"]);
    await expectClear(page, "Notes-13", "above");
    expect((await within(jump(page))).above).toBeCloseTo(10, 0);
    // One at a time, up to the first.
    for (let left = 2; left && await jump(page).getAttribute("data-edge") === "above"; left -= 1) await jump(page).click();
    await names(page).toEqual(["Jump to next unread below"]);
    await expectClear(page, "Build-1", "below");
    expect(await page.locator(".conversation-row [aria-current]").count()).toBe(0);
  }), 40_000);

  it("follows the scroll to whichever is closest", withInbox({ unread: { "Build-0": 7, "Site-13": 9 } }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    await showRow(page, "Build-12");
    await names(page).toEqual(["Jump to next unread above"]);
    await showRow(page, "Site-4");
    await names(page).toEqual(["Jump to next unread below"]);
  }), 40_000);

  it("ignores a collapsed project, and one whose entries are all in view", withInbox({ unread: { "Build-1": 2, "Site-5": 4 }, alerts: [asks("Site-8")] }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    const heading = projectGroup(page, "device/Site").locator(".conversation-heading");
    await heading.click();
    expect(await heading.locator(".conversation-count").textContent()).toBe("?4");
    await page.locator(".inbox-scroll").evaluate((scroll) => { scroll.scrollTop = 0; });
    await names(page).toEqual([]);
    await showRow(page, "Notes-4");
    await names(page).toEqual(["Jump to next unread above"]);
  }), 40_000);

  it("goes when the last one is read, and keeps the keyboard in the list", withInbox({ unread: { "Site-3": 1 } }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    await jump(page).focus();
    await write(page, {});
    await names(page).toEqual([]);
    expect(await page.evaluate(() => document.activeElement.className)).toContain("conversation-heading");
    await write(page, { "Site-3": 1 });
    await names(page).toEqual(["Jump to next unread below"]);
    await jump(page).focus();
    await page.keyboard.press("Enter");
    await names(page).toEqual([]);
    expect(await page.evaluate(() => document.activeElement.textContent)).toContain("Site chat 3");
  }), 40_000);

  it("leads to an alert's row, and nowhere for one that no row of an open project shows", withInbox({ alerts: [asks("Site-gone")] }, async (page) => {
    await names(page).toEqual([]);
    const heading = projectGroup(page, "device/Site").locator(".conversation-heading");
    expect(await heading.locator(".conversation-count").count()).toBe(0);
    await heading.evaluate((button) => button.click());
    await expect.poll(() => heading.locator(".conversation-count").allTextContents()).toEqual(["?"]);
    await heading.evaluate((button) => button.click());
    await page.evaluate((alerts) => window.__layoutModules.alerts.writeOpenAlerts("device", { alerts, revision: 2 }), [asks("Site-1")]);
    await expect.poll(() => row(page, "Site-1").locator(".conversation-count").count()).toBe(1);
    await showRow(page, "Site-1");
    await page.locator(".inbox-scroll").evaluate((scroll) => { scroll.scrollTop += 60; });
    await showRow(page, "Site-13");
    await names(page).toEqual(["Jump to next question above"]);
    await jump(page).click();
    await expectClear(page, "Site-1", null);
  }), 40_000);

  it("scrolls smoothly to its entry, through a paint on the way", withInbox({ unread: { "Site-10": 3 }, motion: "no-preference" }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    const from = await scrollTop(page);
    // Every step of the way meets a paint, which holds the reader's place.
    await page.locator(".inbox-scroll").evaluate((scroll) => {
      window.__tops = [];
      scroll.addEventListener("scroll", () => {
        window.__tops.push(scroll.scrollTop);
        window.__layoutModules.inbox.mountInboxList();
      });
    });
    await jump(page).click();
    await names(page).toEqual([]);
    await expectClear(page, "Site-10", null);
    const tops = await page.evaluate(() => window.__tops);
    expect(tops.length).toBeGreaterThan(2);
    expect(tops).toEqual([from, ...tops].sort((one, other) => one - other).slice(1));
  }), 40_000);

  it("stands in no other layout", withInbox({ unread: Object.fromEntries(Array.from({ length: ROWS }, (_, index) => [`Site-${index}`, 1])) }, async (page) => {
    await names(page).toEqual(["Jump to next unread below"]);
    await groupInboxBy(page, "inbox");
    await page.locator("#group-unread .conversation-row").first().waitFor();
    expect(await page.locator(".inbox-scroll").evaluate((scroll) => scroll.scrollHeight > scroll.clientHeight)).toBe(true);
    await names(page).toEqual([]);
    await groupInboxBy(page, "projects");
    await names(page).toEqual(["Jump to next unread below"]);
    expect(await scrollTop(page)).toBe(0);
  }), 40_000);

  it.each(["light", "dark"])("tells a question from an unread in %s", (theme) => session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, { mobile, theme, unread: { "Build-2": 3 }, alerts: [asks("Notes-9")] });
    await names(page).toEqual(["Jump to next question below"]);
    const appearance = (locator) => locator.evaluate((bubble) => {
      const { backgroundColor, width, height } = getComputedStyle(bubble);
      return { backgroundColor, width, height };
    });
    expect(await appearance(jump(page).locator(".conversation-count"))).toEqual(await appearance(row(page, "Notes-9").locator(".conversation-count")));
    await captureLayout(page, `inbox-jump-${name}-${theme}-below.png`);
    await page.locator(".inbox-scroll").evaluate((scroll) => { scroll.scrollTop = 260; });
    await names(page).toEqual(["Jump to next unread above"]);
    expect(await appearance(jump(page).locator(".conversation-count"))).toEqual(await appearance(row(page, "Build-2").locator(".conversation-count")));
    await captureLayout(page, `inbox-jump-${name}-${theme}-above.png`);
  }, viewport), 40_000);
});
