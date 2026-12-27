// The three bubbles, Needs you and the notification level in a real browser (#425).
// The rules behind them are in test/alertBubbles.test.js, needsYouAlerts.test.js
// and attentionLevel.test.js.

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { task as wireTask } from "../trackerWireFixture.js";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";
import { headerModules, mountTaskHeaderFixture } from "./taskHeaderFixture.mjs";

const inbox = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  rail: "src/core/inboxShell.js", theme: "src/core/theme.js", tracker: "src/core/trackerCache.js", alerts: "src/core/alertCache.js" };
const dashboard = { tracker: "src/core/trackerCache.js", tasksPane: "src/core/trackerTasksPane.js", alerts: "src/core/alertCache.js", store: "src/core/alertStore.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const PROJECT = "Build";
const VIEWPORTS = [{ name: "phone", width: 390, height: 844, hasTouch: true }, { name: "desktop", width: 1280, height: 860 }];

const agentAlert = (agentId, fields) => alertOf({ source: { kind: "agent", agent_id: agentId, message_id: `message-${agentId}` },
  place: { project_id: PROJECT, agent_id: agentId }, ...fields });

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(inbox), Object.values(dashboard), Object.values(headerModules)] }); }, 60_000);
afterAll(() => session?.close());

/** Let what is moving finish, so a capture shows the page as it stands. */
const settled = (page) => page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"
  || animation.effect?.getTiming().iterations === Infinity));
/** Whether a finger on the middle of the element would land on it. */
const isOnTop = (locator) => locator.evaluate((element) => {
  const { left, top, width, height } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
});
const fits = (page, selector) => page.locator(selector).evaluate((element) => element.scrollWidth <= element.clientWidth + 1);

describe.each(VIEWPORTS)("on a $name", ({ name, ...viewport }) => {
  const mobile = viewport.width < 900;

  it("tells an ask, an update and unread messages apart by mark, colour and name", () => session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, body, { basePath });
    await loadBrowserModules(page, inbox, basePath);
    const alerts = [
      agentAlert("asking", { text: "Which database?" }), agentAlert("asking", { kind: "update", text: "Backup finished." }),
      agentAlert("telling", { kind: "update", text: "The preview deploy succeeded." }),
    ];
    await page.evaluate(async ({ alerts, PROJECT, mobile }) => {
      const { app, cache, feed, rail, theme, alerts: alertCache } = window.__layoutModules;
      const deviceId = "device", projectKey = `${deviceId}/${PROJECT}`;
      Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "Laptop" }], deviceFilter: null, selectedDeviceId: deviceId });
      theme.applyTheme(mobile ? "dark" : "light");
      const last_message_at = new Date(Date.now() - 60_000).toISOString();
      const agent = (id, agentName, unread_count) => ({ id, name: agentName, watched: true, level: "messages", provider: "codex_app_server", unread_count, last_message_at });
      const project = { id: PROJECT, project_id: PROJECT, name: PROJECT, projectKey, deviceId, entity_id: "run" };
      const item = { kind: "branch", project_id: PROJECT, deviceId, projectKey, run_id: "run",
        agents: [agent("asking", "Database", 4), agent("telling", "Preview", 1), agent("chatting", "Drafts", 5)] };
      await alertCache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
      await alertCache.writeOpenAlerts(deviceId, { alerts, revision: 1 });
      await cache.writeCached({ kind: "feed", deviceId, entityId: "" }, { items: [item], runs: [], projects: [project], workspaces: [] });
      await cache.writeCached({ kind: "projects", deviceId, entityId: "" }, [project]);
      await cache.writeCached({ kind: "workspaces", deviceId, entityId: "" }, []);
      await rail.initInboxRail();
      await feed.startFeed();
    }, { alerts, PROJECT, mobile });
    if (mobile) await page.locator("#inbox-open").click();
    const bubbles = page.locator("#group-unread .conversation-count");
    await expect.poll(() => bubbles.allTextContents().then((marks) => marks.sort())).toEqual(["!1", "5", "?4"]);

    const shown = await bubbles.evaluateAll((all) => Object.fromEntries(all.map((bubble) =>
      [bubble.textContent, { colour: getComputedStyle(bubble).backgroundColor, name: bubble.getAttribute("aria-label") }])));
    expect(shown["?4"].name).toMatch(/question/i);
    expect(shown["!1"].name).toMatch(/update/i);
    expect(shown["5"].name).toMatch(/5 .*unread/i);
    expect(shown["!1"].colour).not.toBe(shown["5"].colour);
    expect(shown["?4"].colour).not.toBe(shown["!1"].colour);
    // The opener says the same in the same colour, wherever it stands.
    const opener = page.locator(".inbox-open-count");
    expect(await opener.textContent()).toBe("?10");
    expect(await opener.evaluate((bubble) => getComputedStyle(bubble).backgroundColor)).toBe(shown["?4"].colour);
    expect(await fits(page, "#inbox-list")).toBe(true);
    await settled(page);
    await captureLayout(page, `alert-bubbles-${name}.png`);
  }, viewport), 40_000);

  it("lists alerts in Needs you, and answers one whose thread is gone in its row", () => session.withPage(async ({ page, basePath }) => {
    await mountLayout(page, '<main id="tasks"></main>', { basePath,
      styles: `@import url("${basePath}src/styles/tasks.css"); body{display:block;padding:${mobile ? 8 : 24}px} #tasks{max-width:900px;margin:auto}` });
    await loadBrowserModules(page, dashboard, basePath);
    const task = wireTask({ id: "task-finished", project_id: PROJECT, number: 12, title: "Move the billing tables", status: "done", watched: false, level: "muted" });
    const alerts = [
      alertOf({ id: "on-task", title: task.title, source: { kind: "task", task_id: task.id, number: 12, comment_id: "tc-1" },
        place: { project_id: PROJECT, task_ids: [task.id] }, text: "Which tables should move first?" }),
      agentAlert("telling", { id: "news", kind: "update", title: "Preview", text: "The preview deploy succeeded." }),
      agentAlert("gone", { id: "gone", title: "Release helper", text: "Which release should this target?", selection: "multi",
        options: [{ id: "one", label: "The next one" }, { id: "two", label: "The patch release" }],
        detached: { body: "The release branch is **ready**. Which release should this target? The patch release can go out today." } }),
    ];
    await page.evaluate(async ({ alerts, PROJECT, task, mobile }) => {
      document.documentElement.dataset.theme = mobile ? "dark" : "light";
      const { tracker, tasksPane, alerts: alertCache, store } = window.__layoutModules;
      const deviceId = "device", projectKey = `${deviceId}/${PROJECT}`;
      await alertCache.rememberAlertSupport(deviceId, { alerts: { v1: true } });
      await alertCache.writeOpenAlerts(deviceId, { alerts, revision: 1 });
      await store.loadAlerts([deviceId]);
      await tracker.writeTasksRecord(deviceId, PROJECT, tracker.tasksRecord([task], []));
      tasksPane.mountTasksPane(document.querySelector("#tasks"), { deviceId, projectId: PROJECT, projectName: PROJECT, projectKey,
        defaultView: "dashboard", feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc: () => new Promise(() => {}),
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate: () => {} });
    }, { alerts, PROJECT, task, mobile });
    const rows = page.locator('[data-dashboard-section="needsYou"] .task-dashboard-row');
    await expect.poll(() => rows.count()).toBe(3);
    // The finished task the user doesn't follow leads to the comment that asked.
    expect(await rows.filter({ hasText: "Which tables" }).locator("a").getAttribute("href")).toContain("tc-1");

    const gone = rows.filter({ hasText: "Release helper" });
    await gone.locator("[data-alert-expand]").click();
    const card = gone.locator("[data-alert-card]");
    await card.waitFor();
    expect(await card.textContent()).toContain("The patch release can go out today.");
    expect(await card.locator("input[type=checkbox], [role=checkbox]").count()).toBe(2);
    expect(await card.locator("textarea").count()).toBe(1);
    expect(await card.getByRole("button", { name: /clear/i }).count()).toBe(1);
    // The card starts under its row's words, clear of the row.
    const [title, words, row] = await Promise.all([gone.locator(".task-dashboard-title"), card.locator("[data-alert-text]"),
      gone.locator("[data-alert-expand]")].map((part) => part.boundingBox()));
    expect(Math.abs(words.x - title.x)).toBeLessThan(2);
    expect(words.y - (row.y + row.height)).toBeGreaterThan(6);
    expect(await fits(page, "html")).toBe(true);
    await captureLayout(page, `needs-you-${name}.png`);
  }, viewport), 40_000);

  it("offers the level and the alert's panel on the task page, and says how the last one ended", () => session.withPage(async ({ page, basePath }) => {
    const open = alertOf({ id: "page-open", text: "Which layout should the page keep?", source: { kind: "task", comment_id: "tc-page" }, place: { project_id: "" },
      options: [{ id: "one", label: "One column" }, { id: "two", label: "Two columns" }] });
    const ended = { ...open, id: "page-ended", state: "answered", resolution: { by: { kind: "user" }, option_ids: ["two"], text: "Keep it narrow." } };
    await mountTaskHeaderFixture(page, basePath, { alerts: { open, ended } });
    await page.locator(".alert-panel:not([hidden])").waitFor();
    expect(await page.locator(".alert-outcome").textContent()).toBe("Answered · Two columns. Keep it narrow.");
    const level = page.locator("[data-level-menu] button").first();
    expect(await level.getAttribute("aria-label")).toBe("Notify me about: Messages & Alerts");
    expect(await page.locator(".rail-watch").isVisible()).toBe(false);
    await captureLayout(page, `task-page-alerts-${name}.png`);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator("[data-alert-fold]").click();
    expect((await page.locator(".alert-panel").boundingBox()).width).toBeLessThan(100);
    await page.locator("[data-alert-fold]").click();
    await level.click();
    const choices = page.locator("[data-level-menu] .splitmenu [data-action]");
    await choices.first().waitFor();
    expect(await choices.count()).toBe(3);
    await settled(page);
    for (const choice of await choices.all()) expect(await isOnTop(choice)).toBe(true);
    await captureLayout(page, `task-level-${name}.png`);
  }, viewport), 40_000);
});
