// #201: on a 320px phone a watched task row with a long title keeps its board
// column readable and its menu reachable, with or without an unread badge.
// The badge only takes room from the title. The task is a made-up one.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { expandInboxGroup, groupInboxBy, inboxTaskSelector, projectGroup } from "./inboxGrouping.mjs";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const DEVICE = "narrow-row-device";
const PROJECT = "narrow-row-project";
const TASK = "narrow-row-task";
const TITLE = "Keep the board column readable beside a very long task title on a narrow phone";
const shell = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8")
  .match(/<body>([\s\S]*)<\/body>/)[1];

async function mountNarrowRow(page, basePath, unread) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, shell, { basePath });
  await loadBrowserModules(page, {
    app: "src/appState.js", cache: "src/core/localCache.js", tracker: "src/core/trackerCache.js",
    feed: "src/core/taskFeed.js", rail: "src/core/inboxShell.js",
  }, basePath);
  await page.evaluate(async ({ deviceId, projectId, taskId, title, unread }) => {
    const { app, cache, tracker, feed, rail } = window.__layoutModules;
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "This computer" }],
      selectedDeviceId: deviceId, deviceFilter: null });
    const project = { id: projectId, project_id: projectId, name: "Build", deviceId, projectKey: `${deviceId}/${projectId}`,
      entity_id: "narrow-project-run" };
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const task = (id, number, over) => ({ id, number, project_id: projectId, state: "open", watched: true,
      body: "", labels: [], priority: "none", assignee: null, trackers: [], read_through: null, unread_count: 0,
      links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null },
      created_by: { kind: "user" }, created_at: at, updated_at: at, ...over });
    const parent = task("narrow-row-parent", 900, { title: "Inbox polish", status: "in_progress", watched: false });
    const child = task(taskId, 901, { title, status: "in_review", assignee: { kind: "user" }, unread_count: unread ? 3 : 0,
      links: { ...parent.links, parent_task_id: parent.id } });
    const address = (kind) => ({ deviceId, entityId: "", kind });
    await cache.writeCached(cache.DEVICES_ADDRESS, app.App.devices);
    await cache.writeCached(address("projects"), [project]);
    await cache.writeCached(address("workspaces"), []);
    await cache.writeCached(address("feed"), { items: [], runs: [], projects: [project], workspaces: [] });
    await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord([parent, child], []));
    await rail.initInboxRail();
    await feed.startFeed();
    document.querySelector("#inbox-open").click(); // a phone's Inbox floats shut: open it as a reader does
  }, { deviceId: DEVICE, projectId: PROJECT, taskId: TASK, title: TITLE, unread });
  await groupInboxBy(page, "projects");
  await expandInboxGroup(projectGroup(page, `${DEVICE}/${PROJECT}`));
  const row = page.locator(`#inbox-list ${inboxTaskSelector(TASK)}`);
  await row.waitFor();
  return row;
}

/** What a reader can see of the row, and whether a press at the menu's middle reaches it.
 *  The line may cut off a trailing fact, but never the board column before it. */
const measure = row => row.evaluate(node => {
  const shownWhole = (element, words) => {
    const text = element.firstChild;
    const start = text.textContent.indexOf(words);
    if (start < 0) return false;
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + words.length);
    const ellipsis = parseFloat(getComputedStyle(element).fontSize); // room the cut's "…" takes
    return range.getBoundingClientRect().right <= element.getBoundingClientRect().right - ellipsis;
  };
  const box = selector => node.querySelector(selector)?.getBoundingClientRect() || null;
  const name = node.querySelector(".conversation-name");
  const context = node.querySelector(".conversation-context");
  const menu = box(".conversation-menu");
  const hit = document.elementFromPoint(menu.x + menu.width / 2, menu.y + menu.height / 2);
  return {
    context: context.textContent,
    statusShown: shownWhole(context, "In review"),
    nameCut: name.scrollWidth > name.clientWidth,
    nameRight: box(".conversation-name").right,
    badge: node.querySelector(".conversation-count")?.textContent || null,
    clocks: node.querySelectorAll("time").length,
    menuReached: node.querySelector(".conversation-menu").contains(hit),
    menuInside: menu.right <= innerWidth && menu.left >= box(".conversation-context").right,
  };
});

it("keeps the status readable and the menu reachable at 320px, with and without an unread badge (#201)", async () => {
  const seen = {};
  for (const unread of [true, false]) {
    await withLayoutPage(async ({ page, basePath }) => {
      const row = await mountNarrowRow(page, basePath, unread);
      seen[unread ? "badge" : "plain"] = await measure(row);
      await captureLayout(page, `inbox-narrow-task-row-${unread ? "with" : "without"}-badge-320.png`);
    }, { width: 320, height: 640, hasTouch: true });
  }
  for (const look of Object.values(seen)) {
    expect(look).toMatchObject({ context: "#900 › #901 · In review · Assigned to you", statusShown: true, nameCut: true,
      clocks: 0, menuReached: true, menuInside: true });
  }
  expect(seen.badge.badge).toBe("3");
  expect(seen.plain.badge).toBeNull();
  // Without a badge the title runs on into the space the badge took.
  expect(seen.plain.nameRight).toBeGreaterThan(seen.badge.nameRight + 10);
}, 60_000);
