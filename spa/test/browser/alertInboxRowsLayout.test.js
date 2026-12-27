// A "?" on an Inbox heading always has a row beneath it that explains it
// (#578): a task at Alerts is listed for its question, and a muted task's
// question adds nothing until agents pass it up to the user (#579). Drawn from the cache at phone and desktop widths.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertOf } from "../alertsFixture.js";
import { groupInboxBy, projectGroup } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
  rail: "src/core/inboxShell.js", theme: "src/core/theme.js", alerts: "src/core/alertCache.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const VIEWPORTS = [{ name: "phone", width: 390, height: 844, hasTouch: true }, { name: "desktop", width: 1280, height: 800 }];
const task = (id, number, title, level, over = {}) => ({ id, project_id: "Site", number, title, level, watched: level === "messages",
  state: "open", status: "in_progress", last_comment_at: "2026-12-25T05:00:00Z", ...over });
const TASKS = [task("task-asks", 12, "Preview databases", "alerts"), task("task-quiet", 13, "Tidy the footer", "alerts"), task("task-muted", 14, "Muted work", "muted")];
const asks = (taskId) => alertOf({ id: `al-${taskId}`, source: { kind: "task", task_id: taskId, comment_id: `tc-${taskId}` },
  place: { project_id: "Site", task_ids: [taskId] } });

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); }, 60_000);
afterAll(() => session?.close());

const writeAlerts = (page, alerts, revision) => page.evaluate(([alerts, revision]) =>
  window.__layoutModules.alerts.writeOpenAlerts("device", { alerts, revision }), [alerts, revision]);

const writeTasks = (page, tasks) => page.evaluate((tasks) => {
  const { tracker } = window.__layoutModules;
  return tracker.writeTasksRecord("device", "Site", tracker.tasksRecord(tasks, []));
}, tasks);

async function mount(page, basePath, { theme, mobile, tasks = TASKS, alerts, agents = [] }) {
  await open(page, basePath, theme);
  await page.evaluate(async (agents) => {
    const { cache, alerts: alertCache } = window.__layoutModules;
    await alertCache.rememberAlertSupport("device", { alerts: { v1: true } });
    const projects = [{ id: "Site", name: "Site", project_id: "Site", projectKey: "device/Site", deviceId: "device", entity_id: "run-Site" }];
    const items = [{ kind: "branch", project_id: "Site", deviceId: "device", projectKey: "device/Site", run_id: "run-Site",
      agents: [{ id: "agent-1", name: "Site chat", watched: true, level: "messages", provider: "codex_app_server", unread_count: 0 }, ...agents] }];
    await cache.writeCached({ kind: "projects", deviceId: "device", entityId: "" }, projects);
    await cache.writeCached({ kind: "workspaces", deviceId: "device", entityId: "" }, []);
    await cache.writeCached({ kind: "feed", deviceId: "device", entityId: "" }, { items, runs: [], projects, workspaces: [] });
  }, agents);
  await writeTasks(page, tasks);
  await writeAlerts(page, alerts, 1);
  await start(page);
  if (mobile) await page.locator("#inbox-open").click();
  await page.mouse.move(0, 0);
}

async function open(page, basePath, theme) {
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate((theme) => {
    const { app, theme: themes } = window.__layoutModules;
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: "device", name: "Laptop" }], deviceFilter: null, selectedDeviceId: "device" });
    themes.applyTheme(theme);
  }, theme);
}

/** The Inbox as the cache alone has it. */
async function start(page) {
  await page.evaluate(async () => {
    await window.__layoutModules.rail.initInboxRail();
    await window.__layoutModules.feed.startFeed();
  });
}

const taskRow = (page, title) => page.locator(".conversation-row").filter({ hasText: title });
const heading = (page) => projectGroup(page, "device/Site").locator(".conversation-heading");
/** The heading speaks for its rows only while they are folded away (#639). */
const fold = (page) => heading(page).click();
const marks = (locator) => expect.poll(() => locator.locator(".conversation-count.alert-ask").allTextContents());

describe.each(VIEWPORTS)("on a $name", ({ name, ...viewport }) => {
  const mobile = viewport.width < 900;

  it.each(["light", "dark"])("a heading's question leads to its task's row in %s", (theme) => session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, { theme, mobile, alerts: [asks("task-asks"), asks("task-muted")] });
    await groupInboxBy(page, "projects");
    await taskRow(page, "Preview databases").waitFor();
    await marks(taskRow(page, "Preview databases")).toEqual(["?"]);
    await marks(taskRow(page, "Tidy the footer")).toEqual([]);
    expect(await taskRow(page, "Muted work").count()).toBe(0);
    await marks(heading(page)).toEqual([]);
    await fold(page);
    await marks(heading(page)).toEqual(["?"]);
    expect(await heading(page).locator(".conversation-count").getAttribute("aria-label")).toContain("1 question");
    await captureLayout(page, `alert-heading-${name}-${theme}.png`);
    await groupInboxBy(page, "inbox");
    expect(await page.locator("#group-unread .conversation-row").allTextContents()).toEqual([expect.stringContaining("Preview databases")]);
    // Muting it takes the row and the heading's mark away together.
    await writeTasks(page, [task("task-asks", 12, "Preview databases", "muted"), ...TASKS.slice(1)]);
    await groupInboxBy(page, "projects");
    await marks(heading(page)).toEqual([]);
    await fold(page);
    await taskRow(page, "Tidy the footer").waitFor();
    expect(await taskRow(page, "Preview databases").count()).toBe(0);
  }, viewport), 40_000);

  it.each(["light", "dark"])("lists a muted task and a muted agent for what was passed up from them, until it ends, in %s", (theme) => session.withPage(async ({ page, basePath }) => {
    const surfaced = [{ agent_id: "agent-lead", name: "Site lead", at: "2026-12-25T05:10:00Z" }];
    const fromTask = { ...asks("task-muted"), surfaced };
    const fromAgent = alertOf({ id: "al-agent", kind: "update", surfaced,
      source: { kind: "agent", entity_id: "run-Site", agent_id: "agent-muted", message_id: "m-1" }, place: { project_id: "Site", agent_id: "agent-muted" } });
    const muted = { watched: false, level: "muted", provider: "claude", unread_count: 6 };
    const agents = [{ ...muted, id: "agent-muted", name: "Link checker" }, { ...muted, id: "agent-lead", name: "Site lead" }];
    const listed = async () => {
      await marks(taskRow(page, "Muted work")).toEqual(["?"]);
      await expect.poll(() => taskRow(page, "Link checker").locator(".conversation-count.alert-update").allTextContents()).toEqual(["!"]);
      expect(await taskRow(page, "Site lead").count()).toBe(0);
    };
    await mount(page, basePath, { theme, mobile, agents, alerts: [fromTask, fromAgent] });
    await groupInboxBy(page, "inbox");
    await listed();
    expect(await page.locator("#group-unread .conversation-row").count()).toBe(2);
    await captureLayout(page, `alert-passed-up-inbox-${name}-${theme}.png`);
    // The cache alone brings the rows back, before any machine answers.
    await page.reload();
    await open(page, basePath, theme);
    await start(page);
    // The open phone panel is restored with its rows, before any interaction.
    if (mobile) expect(await page.locator("#inbox-open").getAttribute("aria-expanded")).toBe("true");
    await listed();
    await groupInboxBy(page, "projects");
    await listed();
    await fold(page);
    expect(await heading(page).locator(".conversation-count").getAttribute("aria-label")).toContain("1 question");
    await fold(page);
    // One is answered, the other withdrawn: each row goes with its alert.
    await page.evaluate((alerts) => window.__layoutModules.alerts.writeAlerts("device", alerts),
      [{ ...fromTask, revision: fromTask.revision + 100, state: "answered" }]);
    await expect.poll(() => taskRow(page, "Muted work").count()).toBe(0);
    await writeAlerts(page, [], 1e6);
    await expect.poll(() => taskRow(page, "Link checker").count()).toBe(0);
    await fold(page);
    await marks(heading(page)).toEqual([]);
  }, viewport), 40_000);

  it("shows nothing for a question an agent holds until it reaches the user", () => session.withPage(async ({ page, basePath }) => {
    const held = { ...asks("task-asks"), holder: { kind: "agent", agent_id: "agent-1" } };
    await mount(page, basePath, { theme: "light", mobile, alerts: [held] });
    await groupInboxBy(page, "projects");
    await taskRow(page, "Preview databases").waitFor();
    await marks(page.locator(".inbox-scroll")).toEqual([]);
    await writeAlerts(page, [asks("task-asks")], 2);
    await marks(taskRow(page, "Preview databases")).toEqual(["?"]);
    await fold(page);
    await marks(heading(page)).toEqual(["?"]);
  }, viewport), 40_000);
});
