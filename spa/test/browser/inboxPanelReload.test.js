import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { ASK_TASK, WATCH_DEVICE, WATCH_PROJECT, mountWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const wide = { width: 1520, height: 840 };
const agent = '#inbox-list .conversation-row[data-kind="chat"] button[data-conversation-key]';
const task = `#inbox-list ${inboxTaskSelector(ASK_TASK)} button[data-conversation-key]`;
const back = page => page.getByRole("button", { name: "Back to Inbox" });
const message = page => page.getByText("Agent response", { exact: true }).first();
const discussion = page => page.locator("#task-chat").getByText("Your next choice", { exact: true }).first();

async function openTask(page) {
  if (!await page.locator(task).isVisible()) await page.locator("[data-inbox-group=idle] .conversation-heading").click();
  await page.locator(task).press("Enter");
}

async function seed(page, basePath) {
  page.setDefaultTimeout(6000);
  await mountWatchedTaskInbox(page, basePath, { agentChat: true, unread: true });
}

// Boot the real gate with only what the previous document left on disk.
async function boot(page, basePath, { closed = false } = {}) {
  await page.route("**/api/devices", route => route.abort());
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, {
    gate: "src/views/gate.js", app: "src/app.js", host: "src/core/conversationHost.js", attention: "src/core/inboxAttention.js",
    cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
  }, basePath);
  return page.evaluate(async closed => {
    const { app, gate } = window.__layoutModules;
    app.initRouter();
    const first = new Promise(resolve => {
      function frame() {
        const panel = document.querySelector("#side-panel");
        const opener = document.querySelector("#inbox-open");
        if (closed && opener.checkVisibility({ visibilityProperty: true })) {
          resolve([opener.title, opener.getAttribute("aria-label"), opener.querySelector("svg").outerHTML]);
          return;
        }
        if (closed || !document.body.dataset.layout || !panel.checkVisibility({ visibilityProperty: true })) {
          requestAnimationFrame(frame);
          return;
        }
        resolve([document.body.dataset.layout, document.body.dataset.panelFace,
          document.querySelector("#conversation-host").dataset.conversation]);
      }
      requestAnimationFrame(frame);
    });
    await gate.boot();
    return first;
  }, closed);
}

async function reload(page, basePath) {
  await page.reload();
  return boot(page, basePath);
}

it("returns to the conversation or Back to Inbox in one column, independently in each tab", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await page.locator(agent).press("Enter");
    await message(page).waitFor();
    expect(await reload(page, basePath)).toEqual(["one", "detail", "agent"]);
    await message(page).waitFor();

    const fresh = await page.context().newPage();
    await fresh.goto(page.url());
    expect(await boot(fresh, basePath)).toEqual(["one", "detail", "agent"]);
    await back(fresh).click();
    expect((await reload(fresh, basePath)).slice(0, 2)).toEqual(["one", "list"]);
    expect(await message(page).isVisible()).toBe(true);
    expect(await reload(page, basePath)).toEqual(["one", "detail", "agent"]);
    // An old tab reloading must not republish its selection as the default.
    const latest = await page.context().newPage();
    await latest.goto(page.url());
    expect((await boot(latest, basePath)).slice(0, 2)).toEqual(["one", "list"]);
  }, wide);
}, 60_000);

it("restores a task beside the list, then falls back when the task disappears", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await page.locator("#inbox-header [data-layout-menu]").press("Enter");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    expect(await reload(page, basePath)).toEqual(["two", "list", "none"]);
    await openTask(page);
    await discussion(page).waitFor();
    expect(await reload(page, basePath)).toEqual(["two", "detail", "task"]);
    await discussion(page).waitFor();
    await page.evaluate(async ([device, project]) => {
      const { tracker } = window.__layoutModules;
      await tracker.writeTasksRecord(device, project, tracker.tasksRecord([], []));
    }, [WATCH_DEVICE, WATCH_PROJECT]);
    expect(await reload(page, basePath)).toEqual(["two", "list", "none"]);
    expect(await page.locator("#inbox-rail").getAttribute("inert")).toBeNull();
  }, wide);
}, 60_000);

it("gives an explicit agent link precedence, remembers Back on that page, and honors a push to the same agent", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await openTask(page);
    await discussion(page).waitFor();
    const hash = `#/device/${WATCH_DEVICE}/project/${WATCH_PROJECT}?agent=watched-project-agent`;
    await page.evaluate(hash => history.replaceState(null, "", hash), hash);
    expect(await reload(page, basePath)).toEqual(["one", "detail", "agent"]);
    await message(page).waitFor();
    await back(page).click();
    expect((await reload(page, basePath)).slice(0, 2)).toEqual(["one", "list"]);
    await page.evaluate(hash => history.replaceState(null, "", hash), hash + "&from=push");
    expect(await reload(page, basePath)).toEqual(["one", "detail", "agent"]);
  }, wide);
}, 60_000);

it("reopens an installed phone app on the chat and remembers closing its floating panel", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await page.locator(agent).tap();
    await message(page).waitFor();
    const fresh = await page.context().newPage();
    await fresh.goto(page.url());
    expect(await boot(fresh, basePath)).toEqual(["workspace", "detail", "agent"]);
    await message(fresh).waitFor();
    await fresh.getByRole("button", { name: "Close chat" }).tap();
    await fresh.reload();
    const [title, label, artwork] = await boot(fresh, basePath, { closed: true });
    expect(title).toMatch(/^Open the chat with Build Builder(,|$)/);
    expect(label).toBe(title);
    const icon = await fresh.locator("#inbox-open svg").elementHandle();
    expect(artwork).toBe(await icon.evaluate(svg => svg.outerHTML));
    expect(await icon.evaluate(svg => {
      window.__layoutModules.attention.publishInboxAttentionCount(3);
      return svg.closest("button")?.getAttribute("aria-label");
    })).toBe("Open the chat with Build Builder, 3 unread notifications");
    expect(await fresh.locator("#side-panel").getAttribute("inert")).not.toBeNull();
    await fresh.locator("#inbox-open").tap();
    await message(fresh).waitFor();
    await back(fresh).tap();
    await fresh.locator("#inbox-header [data-panel-close]").tap();
    expect(await fresh.locator("#inbox-open").getAttribute("title")).toMatch(/^Open the inbox(,|$)/);
    expect(await fresh.locator("#inbox-open svg").evaluate(svg => svg.outerHTML)).not.toBe(artwork);
    await fresh.locator("#inbox-open").tap();
    expect((await reload(fresh, basePath)).slice(0, 2)).toEqual(["workspace", "list"]);
  }, { width: 390, height: 844, hasTouch: true });
}, 60_000);

it("restores the plain tray when the saved agent is gone from the roster", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    const tray = await page.locator("#inbox-open svg").evaluate(svg => svg.outerHTML);
    await page.locator(agent).tap();
    await message(page).waitFor();
    await page.getByRole("button", { name: "Close chat" }).tap();
    expect(await page.locator("#inbox-open svg").evaluate(svg => svg.outerHTML)).not.toBe(tray);
    await page.evaluate(async deviceId => {
      const { cache } = window.__layoutModules;
      const address = { deviceId, entityId: "watched-project-run", kind: "row" };
      const owner = (await cache.readCached(address)).value;
      await cache.writeCached(address, { ...owner, agents: [] });
    }, WATCH_DEVICE);
    await page.reload();
    const [title, label, artwork] = await boot(page, basePath, { closed: true });
    expect(title).toMatch(/^Open the inbox(,|$)/);
    expect(label).toBe(title);
    expect(artwork).toBe(tray);
    await page.locator("#inbox-open").tap();
    await page.locator("#inbox-header").waitFor();
  }, { width: 390, height: 844, hasTouch: true });
}, 60_000);

it("marks a collapsed task on the first frame and drops the mark when the cached task disappears", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    const icon = page.locator("#inbox-open svg");
    const tray = await icon.evaluate(svg => svg.outerHTML);
    await page.locator(agent).tap();
    await message(page).waitFor();
    const robot = await icon.evaluate(svg => svg.outerHTML);
    await back(page).tap();
    await openTask(page);
    await discussion(page).waitFor();
    await page.locator("#task-chat [data-panel-close]").tap();
    const taskIcon = await icon.evaluate(svg => svg.outerHTML);
    expect(new Set([tray, robot, taskIcon]).size).toBe(3);
    await page.reload();
    const [title, label, artwork] = await boot(page, basePath, { closed: true });
    expect(title).toMatch(/^Open task #476(,|$)/);
    expect(label).toBe(title);
    expect(artwork).toBe(taskIcon);
    await page.evaluate(async ([device, project]) => {
      const { tracker } = window.__layoutModules;
      await tracker.writeTasksRecord(device, project, tracker.tasksRecord([], []));
    }, [WATCH_DEVICE, WATCH_PROJECT]);
    await page.locator('#inbox-open[title^="Open the inbox"]').waitFor();
    expect(await icon.evaluate(svg => svg.outerHTML)).toBe(tray);
    await page.locator("#inbox-open").tap();
    await page.locator("#inbox-header").waitFor();
  }, { width: 390, height: 844, hasTouch: true });
}, 60_000);

it("keeps the discussion opened from Projects even if the page behind it names a different chat", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    const hash = `#/device/${WATCH_DEVICE}/project/${WATCH_PROJECT}?agent=watched-project-agent`;
    await page.evaluate(hash => history.replaceState(null, "", hash), hash);
    await reload(page, basePath);
    await message(page).waitFor();
    await page.evaluate(([deviceId, projectId, taskId]) => {
      const projectKey = `${deviceId}/${projectId}`;
      const key = `task:${JSON.stringify([projectKey, taskId])}`;
      window.__layoutModules.host.openConversation({ key, deviceId, projectId, projectKey, taskId, kind: "task" },
        { projectOrigin: { key, projectKey } });
    }, [WATCH_DEVICE, WATCH_PROJECT, ASK_TASK]);
    await discussion(page).waitFor();
    expect(await reload(page, basePath)).toEqual(["one", "detail", "task"]);
    await discussion(page).waitFor();
    expect(new URL(page.url()).hash).toBe(hash);
  }, wide);
}, 60_000);

it("remembers switching to a second agent in the same project's Agents panel", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await seed(page, basePath);
    await page.evaluate(async deviceId => {
      const { cache } = window.__layoutModules;
      const scope = { deviceId, entityId: "watched-project-run" };
      const address = { ...scope, kind: "row" };
      const owner = (await cache.readCached(address)).value;
      const worker = { id: "worker", ordinal: 2, name: "Worker", provider: "codex", state: "live",
        created_by: owner.agents[0].id, working: true, unread_count: 0 };
      await cache.writeCached({ deviceId, entityId: "", kind: "agent-lineage-support" }, { namesMakers: true });
      const roster = { ...owner, agents: [...owner.agents, worker] };
      await cache.writeCached(address, roster);
      await cache.writeCached({ ...scope, kind: "project-agents" }, roster);
      await cache.writeCached({ deviceId, entityId: "", kind: "project-agents-support" }, { projectWorkers: true });
      await cache.writeCached({ ...scope, kind: "thread", sub: worker.id }, {
        items: [{ type: "message", data: { sequence: 1, role: "agent", body: "Worker response" } }], deliveredSequence: 1,
      });
    }, WATCH_DEVICE);
    await page.locator(agent).first().locator(".conversation-name").click();
    await message(page).waitFor();
    await page.locator('[data-floating-panel="subagents"]').click();
    await page.locator('[data-build-agent="worker"]').click();
    const response = page.getByText("Worker response", { exact: true }).first();
    await response.waitFor();
    await reload(page, basePath);
    await response.waitFor();
  }, wide);
}, 60_000);
