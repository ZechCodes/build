import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import reviewFixture from "../../../fixtures/api/v1/tasks.review.get.json";
import { chatOverviewModuleGroups, loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { captureLayout, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const projectHash = "#/device/task-opening-device/project/task-opening-project";
const taskHash = `${projectHash}/tasks/task-opening`;
const firstUnreadId = "comment-tc-12";
let session;
// Delay only the secondary terminal support read, leaving the real cached
// console fold and task records available during navigation.
const delayedConsoleSupport = {
  name: "delay-project-console-support",
  transform(code, id) {
    if (!id.endsWith("/src/core/projectTerminalSupport.js")) return;
    return code.replace("async function readProjectTerminalSupport(deviceId) {",
      "async function readProjectTerminalSupport(deviceId) { await window.__delayProjectConsoleSupport;");
  },
};
const taskOpeningModules = {
  theme: "src/core/theme.js", contexts: "src/core/deviceContexts.js", subtasks: "src/core/taskSubtaskSupport.js",
  events: "src/core/changeEvents.js",
  inboxShell: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js", tracker: "src/core/trackerCache.js",
  reviews: "src/core/taskReviewCache.js", reviewReads: "src/core/taskReviewReads.js",
};
beforeAll(async () => { session = await openLayoutSession({ plugins: [delayedConsoleSupport], moduleGroups: chatOverviewModuleGroups(taskOpeningModules).map(Object.values) }); });
afterAll(async () => { await session?.close(); });

async function loadShell(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, shell, { basePath, styles: ".task-comment{min-height:140px}" });
  await loadChatOverviewModules(page, basePath, taskOpeningModules);
}

async function seedTask({ unread, partial = false, review = false, firstVisit = false, longBody = false, forty = false, paged = false, unwatched = false }) {
  const { cache, tracker, reviews, reviewReads } = window.__layoutModules;
  const deviceId = "task-opening-device", projectId = "task-opening-project", taskId = "task-opening";
  const now = new Date().toISOString();
  const project = { id: projectId, project_id: projectId, deviceId, projectKey: `${deviceId}/${projectId}`, name: "Build" };
  const task = { id: taskId, project_id: projectId, number: 1200, title: "Cached task", body: "Task description",
    state: "open", status: "in_progress", priority: "none", watched: true, read_through: unread ? "tc-11" : "tc-30",
    unread_count: unread ? 19 : 0, created_at: now, updated_at: now, created_by: { kind: "user" } };
  if (firstVisit) delete task.read_through;
  if (longBody) task.body = Array.from({ length: 30 }, (_, index) => `Description paragraph ${index + 1}. The task body explains what the reader needs to know before the discussion.`).join("\n\n");
  if (forty) {
    task.title = "Prepare the rollout";
    if (!firstVisit) task.read_through = unread ? "tc-10" : "tc-40";
    task.unread_count = unread ? (firstVisit ? 40 : 30) : 0;
  }
  if (unwatched) { task.watched = false; delete task.unread_count; }
  if (review) task.review_summary = { status: "open", version: 1 };
  const author = { kind: "agent", agent_id: "task-opening-agent" };
  const rolloutNotes = [
    "I checked the rollout plan on a phone. The summary and timing make sense. I added the remaining validation steps to the brief.",
    "The handoff is clear now. I’ll confirm the last verification step after the staging run and record the outcome in this task.",
    "The staging run finished. The page held its place while the screenshots loaded and the latest comment stayed easy to reach.",
  ];
  const comment = (index) => ({ type: "comment", id: `tc-${String(index).padStart(2, "0")}`, author,
    body: forty ? `Update ${index}\n\n${rolloutNotes[index % rolloutNotes.length]}` : `Cached comment ${index}`, created_at: now });
  const timeline = Array.from({ length: forty ? 40 : 29 }, (_, index) => comment(index + (forty ? 1 : 2)));
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [project] });
  await tracker.writeTasksRecord(deviceId, projectId, { tasks: [task], columns: [] });
  const openingRecord = partial ? { task, timeline: timeline.slice(14), has_more: true } : { task, timeline };
  const pagedRecord = paged ? {
    task, timeline: timeline.slice(19), has_more: true, next_cursor: "older-opening-page",
    timeline_incarnation: "opening-test", timeline_read_through: "tc-40",
  } : openingRecord;
  await tracker.writeTaskRecord(deviceId, projectId, taskId, pagedRecord);
  if (paged) window.__olderTaskPage = {
    task, timeline: timeline.slice(0, 19), has_more: false, next_cursor: null, timeline_incarnation: "opening-test",
  };
  if (review) {
    const scope = { deviceId, projectId, taskId };
    const snapshot = { ...review.snapshots[0], number: 2 };
    await reviews.writeReviewRecord(scope, { ...review, task_id: taskId, snapshots: [snapshot] }, 1);
    await cache.writeCached(reviewReads.reviewDiffAddress({ ...scope, snapshot, directory: snapshot.directories[0] }),
      { files: [{ path: "opening.js", status: "M", content_key: "opening" }] });
  }
  window.__confirmTaskRead = async (id) => {
    task.read_through = id;
    await tracker.writeTaskRecord(deviceId, projectId, taskId, { task, timeline });
  };
  window.__publishTaskRows = async (index, prepend, own = false, body) => {
    if (prepend) {
      timeline.unshift(comment(forty ? 0 : 1));
      timeline.find((row) => row.id === "tc-08").body += "\n\n```js\n" + "const value = 1;\n".repeat(42) + "```";
    }
    timeline.push({ ...comment(index), ...(body ? { body } : {}), ...(own ? { author: { kind: "user" } } : {}) });
    // A sync leaves the watch of a press still waiting for its answer alone.
    const held = unwatched && (await cache.readCached(tracker.taskAddress(deviceId, projectId, taskId))).value.task;
    await tracker.writeTaskRecord(deviceId, projectId, taskId, { task: held || task, timeline });
  };
}

async function seedUnwatchedHistory(readThrough) {
  const { cache, tracker } = window.__layoutModules;
  const deviceId = "task-opening-device", projectId = "task-opening-project", taskId = "task-opening";
  const now = new Date().toISOString();
  const project = { id: projectId, project_id: projectId, deviceId, projectKey: `${deviceId}/${projectId}`, name: "Build" };
  const task = { id: taskId, project_id: projectId, number: 1200, title: "Long discussion", body: "Task description",
    state: "open", status: "in_progress", priority: "none", watched: false, read_through: readThrough,
    unread_count: 0, created_at: now, updated_at: now, created_by: { kind: "user" } };
  const timeline = Array.from({ length: 200 }, (_, index) => ({ type: "comment",
    id: `tc-${String(index + 1).padStart(3, "0")}`, author: { kind: "agent", agent_id: "task-opening-agent" },
    body: `Comment ${index + 1}`, created_at: now }));
  const windowAt = (end, before) => ({
    task, timeline: timeline.slice(end - 50, end), has_more: true, next_cursor: before,
    timeline_incarnation: "opening-test", timeline_read_through: "tc-200",
  });
  window.__historyPages = { "before-151": windowAt(150, "before-101"), "before-101": windowAt(100, "before-051") };
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [project] });
  await tracker.writeTasksRecord(deviceId, projectId, { tasks: [task], columns: [] });
  await tracker.writeTaskRecord(deviceId, projectId, taskId, windowAt(200, "before-151"));
}

async function startCachedShell(hash) {
  const { app, cache, contexts, feed, inboxShell, toolbar } = window.__layoutModules;
  app.App.devices = (await cache.readCached(cache.DEVICES_ADDRESS)).value;
  app.App.selectedDeviceId = app.App.devices[0].id;
  contexts.knownDeviceContext(app.App.selectedDeviceId);
  app.App.gated = false;
  await feed.startFeed();
  if (hash) history.replaceState(null, "", hash);
  app.initRouter();
  await inboxShell.initInboxRail();
  await toolbar.initToolbar();
  app.render();
}

async function acknowledgeTaskRead() {
  const { events, contexts } = window.__layoutModules;
  const deviceId = "task-opening-device";
  window.__taskReads = [];
  window.__pageReads = [];
  const call = (method, params) => {
    if (method === "session.hello") return Promise.resolve({
      push_events: false, api_version: "3.24.0", capabilities: ["tasks.watching", "tasks.timelinePaged"],
    });
    if (method === "tasks.get" && params.before === "older-opening-page") {
      window.__pageReads.push(params.before);
      return new Promise((resolve) => { window.__releaseOlder = () => resolve(window.__olderTaskPage); });
    }
    if (method === "tasks.get" && params.before && window.__historyPages) {
      window.__pageReads.push(params.before);
      const older = window.__historyPages[params.before];
      return older ? Promise.resolve(older) : Promise.reject(new Error("Requested history before the read mark"));
    }
    if (method !== "tasks.read_through") return new Promise(() => {});
    window.__taskReads.push(params);
    return Promise.resolve({ task: { read_through: params.event_id } });
  };
  const context = contexts.adoptDeviceSession({ deviceId, call, close() {}, peer() {}, onCarrier() {}, onPush() {} });
  const authority = contexts.greetingInFlight(context);
  await events.greetBridge(call, { deviceId, isCurrent: authority.current, install(selection) {
    const adapter = selection.create(call);
    contexts.adoptBridgeSelection(context, selection, adapter, authority);
    return adapter;
  } });
}

// Sample before navigation so a frame rendered at the task header fails even
// if a later animation frame moves to the right place.
async function observeTaskFrames(page) {
  await page.evaluate(() => {
    window.__taskPosition = () => {
      const pane = document.querySelector("#task-pane");
      const newest = pane?.querySelector("#comment-tc-30");
      if (!newest?.getClientRects().length || getComputedStyle(newest).visibility === "hidden") return null;
      const viewport = pane.getBoundingClientRect();
      const head = pane.querySelector(".task-review-views") || pane.querySelector(".task-page-head");
      const top = Math.max(viewport.top, head?.getBoundingClientRect().bottom ?? viewport.top);
      const line = pane.querySelector(".task-unread-line");
      const lineBox = line?.getBoundingClientRect(), newestBox = newest.getBoundingClientRect();
      const bar = pane.querySelector("[data-task-comment-bar]").getBoundingClientRect();
      return { scrollTop: pane.scrollTop, bottomGap: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
        headerCollapsed: head?.hasAttribute("data-collapsed"),
        paneHeight: pane.clientHeight, consoleHeight: document.querySelector("#console-region").offsetHeight,
        viewportTop: top, viewportBottom: viewport.bottom, newestTop: newestBox.top, newestBottom: newestBox.bottom,
        composerVisible: bar.height > 0 && Math.abs(bar.bottom - viewport.bottom) <= 1, barTop: bar.top, barBottom: bar.bottom,
        lineOffset: lineBox ? lineBox.top - top : null, lineVisible: Boolean(lineBox && lineBox.top >= top && lineBox.bottom <= viewport.bottom),
        nextId: line?.nextElementSibling?.id, newestVisible: newestBox.top >= top && newestBox.bottom <= viewport.bottom };
    };
    window.__firstTaskFrame = new Promise((resolve) => {
      const sample = () => {
        const position = window.__taskPosition();
        if (position) resolve(position);
        else requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
  });
}

const frames = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const position = (page) => page.evaluate(() => window.__taskPosition());

async function growImage(page, basePath, unread) {
  await page.route("**/task-opening-image.svg", (route) => route.fulfill({ contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="620"><rect width="80" height="620"/></svg>' }));
  await page.evaluate(async ({ src, id }) => {
    const image = new Image();
    document.querySelector(`#comment-tc-${id} .task-comment-body`).append(image);
    image.src = src;
    await image.decode();
  }, { src: `${basePath}task-opening-image.svg`, id: unread ? "08" : "28" });
  await frames(page);
}

function expectLanding(current, unread) {
  expect(current.scrollTop).toBeGreaterThan(0);
  if (unread) {
    expect(current.lineVisible, JSON.stringify(current)).toBe(true);
    expect(current.nextId).toBe(firstUnreadId);
  } else {
    expect(current.composerVisible, JSON.stringify(current)).toBe(true);
    expect(current.newestVisible, JSON.stringify(current)).toBe(true);
    expect(current.newestBottom).toBeLessThanOrEqual(current.barTop + 1);
  }
}

/** The grouped Inbox lists a watched task as its own conversation row (#1610);
 *  a read task sits in a folded group the reader opens first. */
async function openInboxTask(page) {
  const task = page.locator(`#inbox-list ${inboxTaskSelector("task-opening")} button[data-conversation-key]`);
  await page.locator("#inbox-list [data-inbox-group] > button").first().waitFor();
  const folded = page.locator('#inbox-list [data-inbox-group]:visible > button[aria-expanded="false"]');
  while (!(await task.count()) && await folded.count()) await folded.first().click();
  expect(await task.count()).toBe(1);
  const origin = await page.evaluate(() => location.hash);
  await task.locator(".conversation-name").click();
  // The inbox opens a discussion in place. The task number changes the route.
  const chat = page.locator("#task-chat");
  await chat.locator("[data-task-chat-title]").filter({ hasText: "Cached task" }).waitFor();
  expect(await page.evaluate(() => location.hash)).toBe(origin);
  expect(await page.locator("#task-pane").count()).toBe(0);
  const number = chat.getByRole("link", { name: "Open #1200 in project" });
  expect(await number.getAttribute("href")).toBe(taskHash);
  await number.click();
}

it.each([
  { route: "inbox", unread: true },
  { route: "inbox", unread: false },
  { route: "search", unread: true },
  { route: "search", unread: false },
  { route: "direct reload", unread: true },
  { route: "direct reload", unread: false },
])("places the first visible cached task frame via $route (unread=$unread)", async ({ route, unread }) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread });
    if (route === "direct reload") {
      await page.evaluate((hash) => history.replaceState(null, "", hash), taskHash);
      await page.reload();
      await loadShell(page, basePath);
    }
    if (route === "inbox") await page.evaluate(startCachedShell, "#/inbox");
    if (route === "search") {
      await page.evaluate(startCachedShell, projectHash);
      await page.locator('[data-filter-menu="status"] .fmenu-press').click();
      await page.locator('[data-filter-menu="status"] [data-value="in_progress"]').click();
      await page.locator("[data-task-search]").fill("#1200");
    }
    await observeTaskFrames(page);
    if (route === "direct reload") await page.evaluate(startCachedShell);
    if (route === "search") await page.locator(".task-row-open").click();
    if (route === "inbox") await openInboxTask(page);
    await page.locator("#comment-tc-30").waitFor();
    const first = await page.evaluate(() => window.__firstTaskFrame);
    expectLanding(first, unread);
    expect(first.headerCollapsed, JSON.stringify(first)).toBe(true);
    expect(await page.evaluate(() => window.__layoutModules.contexts.liveContexts().length)).toBe(0);
    if (route === "inbox" && unread) {
      expect(await page.getByRole("button", { name: /^Jump to unread/ }).count()).toBe(0);
      await captureLayout(page, "task-unread-desktop.png");
    }

    await growImage(page, basePath, unread);
    expectLanding(await position(page), unread);
    if (route === "direct reload") return;
    await page.evaluate(() => window.__publishTaskRows(31, true));
    await page.locator("#comment-tc-31").waitFor();
    await frames(page);
    const landed = await position(page);
    if (unread) expect(Math.abs(landed.lineOffset - first.lineOffset)).toBeLessThanOrEqual(1);
    else expect(landed.bottomGap).toBeLessThanOrEqual(1);

    await page.locator("#task-pane").hover();
    await page.mouse.wheel(0, -400);
    await page.waitForFunction((top) => window.__taskPosition().scrollTop < top, landed.scrollTop);
    await frames(page);
    const readerTop = (await position(page)).scrollTop;
    await page.evaluate(() => window.__publishTaskRows(32, false));
    await page.locator("#comment-tc-32").waitFor();
    await frames(page);
    expect((await position(page)).scrollTop).toBe(readerTop);
    if (route === "search") {
      await page.goBack();
      await page.locator(".task-row-open").waitFor();
      expect(await page.locator("[data-task-search]").inputValue()).toBe("#1200");
      expect(await page.locator('[data-filter-menu="status"] .fmenu-press').textContent()).toContain("In progress");
    }
  }, route === "direct reload" ? { width: 430, height: 900, hasTouch: true } : {});
}, 30_000);

async function seedDashboard() {
  const { tracker, subtasks, theme } = window.__layoutModules;
  theme.applyTheme("light");
  const deviceId = "task-opening-device", projectId = "task-opening-project";
  const row = (number, title, extra = {}) => ({
    number, id: `task-${number}`, project_id: projectId, title, status: "backlog", state: "open",
    labels: [], updated_at: new Date(Date.now() - (739 - number) * 15 * 60_000).toISOString(), ...extra,
  });
  const tasks = [
    row(738, "Check the mobile release notes", { labels: ["release"], status: "ready" }),
    row(737, "Add a keyboard shortcut for task search", { later: true }),
    row(736, "Preview release notes on the project page", { later: true, links: { parent_task_id: "task-731" } }),
    row(735, "Keep the selected project after reload"),
    row(734, "Verify release links", { links: { parent_task_id: "task-731" }, status: "in_progress" }),
    row(733, "Update the installer", { labels: ["release"], status: "in_review", assignee: { kind: "user" } }),
    row(732, "Archive the previous release", { status: "done" }),
    row(731, "Prepare the desktop release", { status: "in_progress" }),
    row(730, "Release the old installer", { state: "closed", status: "closed" }),
  ];
  await subtasks.rememberSubtaskSupport(deviceId, { tasks: { subtasks: true, listSubtasks: true } });
  window.__renameTask = async (title) => {
    tasks[0].title = title;
    await tracker.writeTasksRecord(deviceId, projectId, { tasks, columns: [] });
  };
  await tracker.writeTasksRecord(deviceId, projectId, { tasks, columns: [] });
}

it.each([390, 1280])("searches cached tasks and keeps the current field or menu across repaints at %ipx", async (width) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: false });
    await page.evaluate(seedDashboard);
    await page.evaluate(startCachedShell, projectHash);
    const capture = async (name) => {
      if (!process.env.BUILD_LAYOUT_SCREENSHOTS) return;
      await page.mouse.move(0, 0);
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => window.__layoutModules.theme.applyTheme(theme), theme);
        await frames(page);
        await captureLayout(page, `${name}-${width}-${theme}.png`);
      }
    };
    const search = page.locator("[data-task-search]");
    const status = page.locator('[data-filter-menu="status"]');
    const clear = page.locator("[data-task-filter-clear]");
    const results = page.locator(".task-rows [data-task]");
    const ids = () => results.evaluateAll((rows) => rows.map((row) => row.dataset.task).sort());
    await page.locator('[data-dashboard-tab="backlog"]').click();
    await page.locator('[data-later-row="task-736"]').waitFor();
    expect(await page.locator("[data-task-view]").count()).toBe(0);
    expect(await page.locator("[data-task-new]").isVisible()).toBe(true);
    const later = page.locator('[data-later-row="task-736"]');
    const title = await later.locator(".task-later-link").boundingBox();
    const parent = await later.locator(".task-later-parent").boundingBox();
    const queue = await later.getByRole("button").boundingBox();
    expect(parent.y).toBeGreaterThanOrEqual(title.y + title.height);
    expect(parent.x + parent.width).toBeLessThanOrEqual(queue.x);
    expect(queue.x + queue.width).toBeCloseTo(title.x + title.width);
    expect(parent.y + parent.height / 2).toBeCloseTo(queue.y + queue.height / 2, 0);
    await capture("dashboard");

    await status.locator(".fmenu-press").click();
    await status.locator('[data-value="done"]').click();
    await expect.poll(ids).toEqual(["task-732"]);
    expect(await search.inputValue()).toBe("");
    await clear.click();
    await page.locator('[data-later-row="task-736"]').waitFor();

    await search.fill("release");
    await expect.poll(ids).toEqual(["task-731", "task-733", "task-734", "task-738"]);
    await capture("results");
    await search.evaluate((field) => field.setSelectionRange(2, 4));
    await page.evaluate(() => window.__renameTask("Check desktop release notes"));
    await results.getByText("Check desktop release notes").waitFor();
    expect(await search.evaluate((field) => [field === document.activeElement, field.selectionStart, field.selectionEnd]))
      .toEqual([true, 2, 4]);
    await status.locator(".fmenu-press").click();
    const menuField = status.getByRole("combobox");
    await menuField.fill("lat");
    await page.evaluate(() => window.__renameTask("Edit release notes"));
    await results.getByText("Edit release notes").waitFor();
    expect(await menuField.evaluate((field) => [field === document.activeElement, field.value])).toEqual([true, "lat"]);
    await status.locator('[data-value="later"]').click();
    await expect.poll(ids).toEqual(["task-736"]);

    await search.fill("release calendar");
    await page.locator(".task-empty").getByText(/No tasks match/).waitFor();
    await capture("no-matches");
    await clear.click();
    await page.locator('[data-later-row="task-736"]').waitFor();
    expect(await search.inputValue()).toBe("");
  }, { width, height: 844 });
}, 30_000);

async function checkHeaderMenu(page, state, width, height) {
  const head = page.locator("#task-pane .task-page-head");
  const opener = head.getByRole("button", { name: "More task actions" });
  const menu = head.getByRole("menu", { name: "More task actions" });
  await opener.click();
  await menu.getByRole("menuitem", { name: "Task info" }).click({ trial: true });
  const button = await opener.boundingBox();
  const popup = await menu.boundingBox();
  expect(popup.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(popup.x).toBeGreaterThanOrEqual(0);
  expect(popup.x + popup.width).toBeLessThanOrEqual(width);
  expect(popup.y + popup.height).toBeLessThanOrEqual(height);
  await captureLayout(page, `task-route-menu-${state}-${width}.png`);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
}

it.each([390, 1280])("opens More below the header row on the routed task at %spx", async (width) => {
  const height = 844;
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { firstVisit: true, forty: true, longBody: true });
    await page.evaluate(startCachedShell, taskHash);
    const pane = page.locator("#task-pane");
    const head = pane.locator(".task-page-head");
    await head.waitFor();
    expect(await head.getAttribute("data-collapsed")).toBeNull();
    await checkHeaderMenu(page, "expanded", width, height);

    const { x, y, width: paneWidth, height: paneHeight } = await pane.boundingBox();
    await page.mouse.move(x + paneWidth / 2, y + paneHeight / 2);
    await page.mouse.wheel(0, 720);
    await pane.locator(".task-page-head[data-collapsed]").waitFor();
    await checkHeaderMenu(page, "collapsed", width, height);
  }, { width, height });
}, 30_000);

it.each([false, true])("opens on the cached unread boundary and handles earlier unread history (reader moved: %s)", async (moved) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, partial: true });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    const first = await page.evaluate(() => window.__firstTaskFrame);
    expect(first.scrollTop).toBe(0);
    expect(first.nextId).toBeUndefined();
    if (moved) {
      await page.mouse.move(600, 350);
      await page.mouse.wheel(0, 600);
      await page.waitForFunction((before) => window.__taskPosition().scrollTop > before, first.scrollTop);
      await frames(page);
    }
    await page.evaluate(() => window.__publishTaskRows(31, false));
    await page.locator("#comment-tc-31").waitFor();
    await frames(page);
    const settled = await position(page);
    if (moved) expect(settled.lineVisible).toBe(false);
    else expectLanding(settled, true);
  });
}, 30_000);

it.each([true, false])("opens Conversation first on a phone and lands in the timeline (unread=%s)", async (unread) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.bringToFront();
    await page.evaluate(seedTask, { unread, review: reviewFixture.result.review });
    await page.evaluate(acknowledgeTaskRead);
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    await page.locator('[data-review-view="comments"][aria-pressed="true"]').waitFor();
    expect(await page.locator("#comment-tc-30").isVisible()).toBe(true);
    expectLanding(await page.evaluate(() => window.__firstTaskFrame), unread);
    if (unread) await page.waitForFunction(() => window.__taskReads.length > 0);
    await growImage(page, basePath, unread);
    expectLanding(await position(page), unread);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it("leaves comments unread while a phone shows an explicitly linked review", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.bringToFront();
    await page.evaluate(seedTask, { unread: true, review: reviewFixture.result.review });
    await page.evaluate(acknowledgeTaskRead);
    const directoryId = reviewFixture.result.review.snapshots[0].directories[0].id;
    await page.evaluate(startCachedShell, `${taskHash}/review/r2/all/${directoryId}`);
    await page.locator('[data-review-view="changes"][aria-pressed="true"]').waitFor();
    expect(await page.locator("#comment-tc-30").isVisible()).toBe(false);
    await frames(page);
    expect(await page.evaluate(() => window.__taskReads)).toEqual([]);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

it.each([true, false])("lands a review task after canonicalization, Back, and reload (unread=%s)", async (unread) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread, review: reviewFixture.result.review });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    const canonical = await page.waitForURL("**/review/r2/**").then(() => page.url());
    await page.locator("#comment-tc-30").waitFor();
    expectLanding(await page.evaluate(() => window.__firstTaskFrame), unread);
    await page.evaluate(() => {
      const { app } = window.__layoutModules;
      const { deviceId, projectId } = app.App.route;
      return app.go({ name: "inbox", deviceId, projectId }, { newEntry: true });
    });
    await page.waitForURL("**/inbox");
    await page.locator("#task-pane").waitFor({ state: "detached" });
    await observeTaskFrames(page);
    await page.goBack();
    await page.waitForURL(canonical);
    await page.locator("#comment-tc-30").waitFor();
    expectLanding(await page.evaluate(() => window.__firstTaskFrame), unread);
    await page.reload();
    await loadShell(page, basePath);
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell);
    await page.waitForURL(canonical);
    await page.locator("#comment-tc-30").waitFor();
    expectLanding(await page.evaluate(() => window.__firstTaskFrame), unread);
  });
}, 45_000);

it("opens an explicitly linked saved revision at the review", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, review: reviewFixture.result.review });
    await page.evaluate(() => {
      window.__firstReviewFrame = new Promise(resolve => {
        function sample() {
          const pane = document.querySelector("#task-pane");
          const active = pane?.querySelector('.task-review-views [aria-pressed="true"]');
          if (!active?.getClientRects().length) return requestAnimationFrame(sample);
          resolve({ view: active.dataset.reviewView, scrollTop: pane.scrollTop });
        }
        requestAnimationFrame(sample);
      });
    });
    const directoryId = reviewFixture.result.review.snapshots[0].directories[0].id;
    await page.evaluate(startCachedShell, `${taskHash}/review/r2/all/${directoryId}`);
    await page.locator('[data-review-view="changes"][aria-pressed="true"]').waitFor();
    expect(await page.evaluate(() => window.__firstReviewFrame)).toEqual({ view: "changes", scrollTop: 0 });
    expect(await page.locator("#comment-tc-30").isVisible()).toBe(false);
  });
}, 30_000);

it("lands the very first phone frame with room already reserved for the console", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: false });
    await page.evaluate(() => {
      window.__delayProjectConsoleSupport = new Promise((resolve) => { window.__releaseConsoleSupport = resolve; });
    });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    await page.locator("#comment-tc-30").waitFor();
    const first = await page.evaluate(() => window.__firstTaskFrame);
    await page.evaluate(() => window.__releaseConsoleSupport());
    await page.locator("#console-region .console").waitFor();
    await frames(page);
    const settled = await position(page);
    expect(first.paneHeight, JSON.stringify({ first, settled })).toBe(settled.paneHeight);
    expect(first.scrollTop, JSON.stringify({ first, settled })).toBe(settled.scrollTop);
    expectLanding(first, false);
  }, { width: 390, height: 844, hasTouch: true });
}, 30_000);

const phone = { width: 390, height: 844, hasTouch: true };
const row = (id) => `#comment-tc-${id}`;

async function readingPosition(page, index) {
  return page.locator(row(index)).evaluate((item) => {
    const pane = document.querySelector("#task-pane");
    const head = pane.querySelector(".task-review-views") || pane.querySelector(".task-page-head");
    const bar = pane.querySelector("[data-task-comment-bar]");
    const readingTop = Math.max(pane.getBoundingClientRect().top, head.getBoundingClientRect().bottom);
    const line = pane.querySelector(".task-unread-line");
    return {
      offset: item.getBoundingClientRect().top - readingTop,
      bottom: item.getBoundingClientRect().bottom,
      barTop: bar.getBoundingClientRect().top,
      next: line?.nextElementSibling?.id,
      dividerOffset: line?.getBoundingClientRect().top - readingTop,
      top: pane.scrollTop,
    };
  });
}

async function recordPhone(page, name, check) {
  const directory = process.env.BUILD_TASK_OPENING_RECORDINGS;
  if (!directory) return check();
  await page.screencast.start({ path: `${directory}/${name}.webm`, size: { width: phone.width, height: phone.height }, fps: 30 });
  try {
    await check();
    await page.waitForTimeout(1_200);
  } finally {
    await page.screencast.stop();
  }
}

it("opens a 40-comment task at the full body on its first visit", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { firstVisit: true, longBody: true, forty: true });
    await page.evaluate(acknowledgeTaskRead);
    await recordPhone(page, "first-open", async () => {
      await page.evaluate(startCachedShell, taskHash);
      await page.locator(row(40)).waitFor({ state: "attached" });
      await frames(page);
      expect(await page.locator("#task-pane").evaluate((pane) => pane.scrollTop)).toBe(0);
      expect(await page.locator("[data-task-body-clip]").getAttribute("data-collapsed")).toBeNull();
      expect(await page.locator("[data-task-body-clip]").evaluate((clip) => clip.clientHeight)).toBeGreaterThan(1_000);
      expect(await page.locator(".task-page-title").evaluate((title) => title.getBoundingClientRect().top >= 0 &&
        title.getBoundingClientRect().bottom < window.innerHeight)).toBe(true);
      expect(await page.evaluate(() => window.__taskReads)).toEqual([]);
    });
  }, phone);
}, 30_000);

it("stores a viewport read mark on the first visit to a long unwatched task", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.bringToFront();
    await page.evaluate(seedUnwatchedHistory);
    await page.evaluate(acknowledgeTaskRead);
    await page.evaluate(startCachedShell, taskHash);
    await page.locator(row(151)).waitFor({ state: "attached" });
    await frames(page);
    expect((await readingPosition(page, 151)).top).toBe(0);
    await page.locator(row(151)).evaluate((item) => {
      const pane = document.querySelector("#task-pane");
      const header = pane.querySelector(".task-page-head");
      pane.scrollTop += item.getBoundingClientRect().top - header.getBoundingClientRect().bottom;
    });
    const cachedMark = () => page.evaluate(async () => {
      const { tracker } = window.__layoutModules;
      const record = await tracker.readTaskRecord("task-opening-device", "task-opening-project", "task-opening");
      return record.task.read_through || null;
    });
    await page.waitForFunction(() => window.__taskReads.length > 0);
    await expect.poll(cachedMark).toMatch(/^tc-/);
    const mark = await cachedMark();
    expect(Number(mark.slice(3))).toBeGreaterThanOrEqual(151);
    expect(Number(mark.slice(3))).toBeLessThan(200);
    expect(await page.evaluate(() => window.__pageReads)).toEqual([]);

    await page.reload();
    await loadShell(page, basePath);
    // A landing can run before the header observer updates the scroll inset.
    await page.addStyleTag({ content: "#task-pane { scroll-padding-top: calc(var(--task-page-head-height, 0px) + 34px); }" });
    await page.evaluate(startCachedShell, taskHash);
    const next = Number(mark.slice(3)) + 1;
    await page.waitForFunction((id) => document.querySelector(".task-unread-line")?.nextElementSibling?.id === id, `comment-tc-${next}`);
    await frames(page);
    const { dividerOffset } = await readingPosition(page, next);
    expect(dividerOffset).toBeGreaterThanOrEqual(0);
    expect(dividerOffset).toBeLessThanOrEqual(8);
  }, phone);
}, 30_000);

it("stops paging an unwatched revisit once the window contains its read mark", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedUnwatchedHistory, "tc-100");
    await page.evaluate(acknowledgeTaskRead);
    await page.evaluate(startCachedShell, taskHash);
    await page.waitForFunction(() => document.querySelector(".task-unread-line")?.nextElementSibling?.id === "comment-tc-101");
    await frames(page);
    expect(Math.abs((await readingPosition(page, 101)).dividerOffset)).toBeLessThanOrEqual(8);
    expect(await page.evaluate(() => window.__pageReads)).toEqual(["before-151", "before-101"]);
  }, phone);
}, 30_000);

it("lands at comment 11 and only advances through comments shown above the floating bar", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await loadShell(page, basePath);
    await page.bringToFront();
    await page.evaluate(seedTask, { unread: true, longBody: true, forty: true });
    await page.evaluate(acknowledgeTaskRead);
    await recordPhone(page, "open-with-unread", async () => {
      await page.evaluate(startCachedShell, taskHash);
      await page.locator(row(40)).waitFor({ state: "attached" });
      await frames(page);
      const { next, dividerOffset } = await readingPosition(page, 11);
      expect(dividerOffset).toBeGreaterThanOrEqual(-1);
      expect(dividerOffset).toBeLessThanOrEqual(8);
      expect(next).toBe("comment-tc-11");
      expect(await page.locator(".task-unread-line span").textContent()).toBe("Unread");
      expect(await page.locator(".task-unread-line span").evaluate((label) =>
        parseFloat(getComputedStyle(label).fontSize))).toBeGreaterThanOrEqual(11);
      await page.waitForFunction(() => window.__taskReads.length > 0);
      const lastRead = () => page.evaluate(() => +window.__taskReads.at(-1).event_id.slice(3));
      const firstRead = await lastRead();
      expect(firstRead).toBeGreaterThanOrEqual(11);
      expect(firstRead).toBeLessThan(40);
      const visible = await readingPosition(page, firstRead);
      const below = await readingPosition(page, firstRead + 1);
      expect(visible.bottom).toBeLessThanOrEqual(visible.barTop + 2);
      expect(below.bottom).toBeGreaterThan(below.barTop);
      expect(await page.getByRole("button", { name: /^Jump to unread/ }).count()).toBe(0);
      expect(await page.getByRole("button", { name: "Jump to bottom" }).count()).toBe(1);
      await captureLayout(page, "task-unread-phone.png");
      if (process.env.BUILD_TASK_OPENING_RECORDINGS) await page.waitForTimeout(1_200);
      await page.locator(".task-unread-line").evaluate((node) => { window.__originalDivider = node; });
      await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop += 420; });
      await page.waitForFunction((previous) => +window.__taskReads.at(-1).event_id.slice(3) > previous, firstRead);
      await page.evaluate(() => window.__publishTaskRows(41, false, true));
      await page.locator(row(41)).waitFor({ state: "attached" });
      expect(await page.locator(".task-unread-line").evaluate((line) => line === window.__originalDivider)).toBe(true);
    });
  }, phone);
}, 30_000);

it("holds the first visible comment through cache, image and task body growth", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, longBody: true, forty: true });
    await page.evaluate(startCachedShell, taskHash);
    await page.locator(row(11)).waitFor({ state: "attached" });
    await frames(page);
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop += 18; });
    await frames(page);
    const before = (await readingPosition(page, 11)).offset;
    await page.evaluate(() => window.__publishTaskRows(41, true));
    await page.locator(row(41)).waitFor({ state: "attached" });
    await frames(page);
    expect(Math.abs((await readingPosition(page, 11)).offset - before)).toBeLessThanOrEqual(2);
    await growImage(page, basePath, true);
    expect(Math.abs((await readingPosition(page, 11)).offset - before)).toBeLessThanOrEqual(2);
    for (const label of ["Show more", "Show less"]) {
      await page.getByRole("button", { name: label, exact: true }).evaluate((button) => button.click());
      await frames(page);
      expect(Math.abs((await readingPosition(page, 11)).offset - before)).toBeLessThanOrEqual(2);
    }
  }, phone);
}, 30_000);

it("loads the page across the cached window without a visible trip to the end", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, forty: true, paged: true });
    await page.evaluate(acknowledgeTaskRead);
    await observeTaskFrames(page);
    await page.evaluate(() => {
      window.__openingSamples = [];
      const sample = () => {
        const reading = window.__taskPosition();
        if (reading) window.__openingSamples.push(reading);
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.evaluate(startCachedShell, taskHash);
    await page.waitForFunction(() => window.__pageReads.length === 1);
    await frames(page);
    await page.evaluate(() => window.__releaseOlder());
    await page.locator(row(11)).waitFor({ state: "attached" });
    await frames(page);
    expect(Math.abs((await readingPosition(page, 11)).dividerOffset)).toBeLessThanOrEqual(8);
    const samples = await page.evaluate(() => window.__openingSamples);
    expect(samples.length).toBeGreaterThan(1);
    expect(samples.every(({ bottomGap }) => bottomGap > 8)).toBe(true);
  }, phone);
}, 30_000);

it("changes one jump button in place when an agent comment arrives below the reader", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { forty: true });
    await page.evaluate(startCachedShell, taskHash);
    await page.locator(row(40)).waitFor({ state: "attached" });
    await frames(page);
    expect(await page.getByRole("button", { name: /Jump to/ }).count()).toBe(0);
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop -= 600; });
    const jump = page.getByRole("button", { name: "Jump to bottom" });
    await jump.waitFor();
    const before = await page.locator("#task-pane").evaluate((pane) => pane.scrollTop);
    await jump.evaluate((node) => {
      window.__jump = node;
      window.__jumpVisibility = [];
      new MutationObserver(() => { window.__jumpVisibility.push(node.hidden || node.parentElement.hidden); })
        .observe(node.parentElement, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
    });
    await page.evaluate(() => window.__publishTaskRows(41, false, true));
    await page.locator(row(41)).waitFor({ state: "attached" });
    expect(await jump.evaluate((node) => node === window.__jump)).toBe(true);
    await recordPhone(page, "jump-to-unread", async () => {
      await page.evaluate(() => window.__publishTaskRows(42, false));
      const unread = page.getByRole("button", { name: "Jump to unread (1)" });
      await unread.waitFor();
      expect(await unread.evaluate((node) => node === window.__jump)).toBe(true);
      expect(await page.evaluate(() => window.__jumpVisibility.includes(true))).toBe(false);
      expect(await page.locator("#task-pane").evaluate((pane) => pane.scrollTop)).toBe(before);
      expect((await readingPosition(page, 42)).next).toBe("comment-tc-42");
      if (process.env.BUILD_TASK_OPENING_RECORDINGS) await page.waitForTimeout(800);
      await unread.click();
      await expect.poll(async () => Math.abs((await readingPosition(page, 42)).dividerOffset)).toBeLessThanOrEqual(8);
      expect(await page.getByRole("button", { name: /Jump to/ }).count()).toBe(0);
    });
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop -= 900; });
    await page.getByRole("button", { name: "Jump to unread (1)" }).waitFor();
    await page.evaluate(() => window.__confirmTaskRead("tc-42"));
    await jump.waitFor();
    expect(await jump.evaluate((node) => node === window.__jump)).toBe(true);
  }, phone);
}, 30_000);

it("counts only comments from after the press while Watch waits for its answer", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { forty: true, unwatched: true });
    await page.evaluate(acknowledgeTaskRead); // leaves tasks.watch unanswered
    await page.evaluate(startCachedShell, taskHash);
    await page.locator(row(40)).waitFor({ state: "attached" });
    await frames(page);
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop -= 600; });
    await page.getByRole("button", { name: "Jump to bottom" }).waitFor();
    await page.evaluate(() => window.__publishTaskRows(41, false));
    await page.locator(row(41)).waitFor({ state: "attached" });
    await page.locator("#task-pane .rail-watch").evaluate((button) => button.click());
    await page.locator('#task-pane .rail-watch[aria-pressed="true"]').waitFor({ state: "attached" });
    await frames(page);
    expect(await page.getByRole("button", { name: /Jump to unread/ }).count()).toBe(0);
    await page.evaluate(() => window.__publishTaskRows(42, false));
    await page.getByRole("button", { name: "Jump to unread (1)" }).waitFor();
    expect((await readingPosition(page, 42)).next).toBe("comment-tc-42");
  }, phone);
}, 30_000);

it.each([false, true])("gives a routed comment priority on a phone (review=%s)", async (review) => {
  await session.withPage(async ({ page, basePath }) => {
    await loadShell(page, basePath);
    page.setDefaultTimeout(5000);
    await page.evaluate(seedTask, { unread: true, forty: true, review: review && reviewFixture.result.review });
    await page.evaluate(startCachedShell, `${taskHash}/c/tc-24`);
    await page.locator(`${row(24)}.task-comment-target`).waitFor();
    await frames(page);
    expect((await readingPosition(page, 24)).offset).toBeGreaterThanOrEqual(0);
    expect((await readingPosition(page, 11)).offset).toBeLessThan(-200);
  }, phone);
}, 30_000);

it.each([phone, { width: 1280, height: 800 }])("stops at a tall live task comment, keeping later comments below it at $width", async (screen) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { forty: true });
    await page.evaluate(startCachedShell, taskHash);
    await page.locator(row(40)).waitFor();
    await frames(page);
    await page.evaluate(() => window.__publishTaskRows(41, false, false, "A long answer.\n\n".repeat(100)));
    await page.locator(row(41)).waitFor();
    await frames(page);
    const first = await readingPosition(page, 41);
    expect(first.next).toBe("comment-tc-41");
    expect(first.dividerOffset).toBeGreaterThanOrEqual(0);
    expect(first.dividerOffset).toBeLessThanOrEqual(16);
    expect(first.bottom).toBeGreaterThan(first.barTop);
    await page.evaluate(() => window.__publishTaskRows(42, true));
    await page.locator(row(42)).waitFor();
    await frames(page);
    expect(Math.abs((await readingPosition(page, 41)).dividerOffset - first.dividerOffset)).toBeLessThanOrEqual(1);
    await page.locator("#task-pane").evaluate((pane) => { pane.scrollTop = 0; });
    const pill = page.getByRole("button", { name: "Jump to unread (2)" });
    await pill.waitFor();
    await pill.press("Enter");
    await expect.poll(async () => Math.abs((await readingPosition(page, 41)).dividerOffset)).toBeLessThanOrEqual(8);
    expect(await pill.isVisible()).toBe(false);
    const input = page.locator("#task-pane [data-task-comment-bar] textarea");
    await input.fill("My comment from history.");
    await input.press("Control+Enter");
    await page.locator(".task-timeline").getByText("My comment from history.", { exact: true }).waitFor();
    await expect.poll(() => page.locator("#task-pane").evaluate((pane) =>
      pane.scrollHeight - pane.clientHeight - pane.scrollTop)).toBeLessThanOrEqual(1);
  }, screen);
}, 30_000);
