import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadChatOverviewModules } from "./chatOverviewSeed.mjs";
import { mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const projectHash = "#/device/task-opening-device/project/task-opening-project";
const taskHash = `${projectHash}/tasks/task-opening`;
const firstUnreadId = "comment-tc-12";
let session;
beforeAll(async () => { session = await openLayoutSession(); });
afterAll(async () => { await session?.close(); });

async function loadShell(page, basePath) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mountLayout(page, shell, { basePath, styles: ".task-comment{min-height:140px}" });
  await loadChatOverviewModules(page, basePath, {
    contexts: "src/core/deviceContexts.js",
    inboxShell: "src/core/inboxShell.js", toolbar: "src/core/toolbar.js", tracker: "src/core/trackerCache.js",
  });
}

async function seedTask({ unread, partial = false, review = false }) {
  const { cache, tracker } = window.__layoutModules;
  const deviceId = "task-opening-device", projectId = "task-opening-project", taskId = "task-opening";
  const now = new Date().toISOString();
  const project = { id: projectId, project_id: projectId, deviceId, projectKey: `${deviceId}/${projectId}`, name: "Build" };
  const task = { id: taskId, project_id: projectId, number: 1200, title: "Cached task", body: "Task description",
    state: "open", status: "in_progress", priority: "none", watched: true, read_through: unread ? "tc-11" : "tc-30",
    unread_count: unread ? 19 : 0, created_at: now, updated_at: now, created_by: { kind: "user" } };
  if (review) task.review_summary = { status: "open", version: 1 };
  const author = { kind: "agent", agent_id: "task-opening-agent" };
  const comment = (index) => ({ type: "comment", id: `tc-${String(index).padStart(2, "0")}`, author,
    body: `Cached comment ${index}`, created_at: now });
  const timeline = Array.from({ length: 29 }, (_, index) => comment(index + 2));
  await cache.writeCached(cache.DEVICES_ADDRESS, [{ id: deviceId, name: "Cached computer" }]);
  await cache.writeCached({ deviceId, entityId: "", kind: "projects" }, [project]);
  await cache.writeCached({ deviceId, entityId: "", kind: "feed" }, { items: [], runs: [project] });
  await tracker.writeTasksRecord(deviceId, projectId, { tasks: [task], columns: [] });
  const openingRecord = partial ? { task, timeline: timeline.slice(14), has_more: true } : { task, timeline };
  await tracker.writeTaskRecord(deviceId, projectId, taskId, openingRecord);
  window.__publishTaskRows = async (index, prepend) => {
    if (prepend) {
      timeline.unshift(comment(1));
      timeline.find((row) => row.id === "tc-08").body += "\n\n```js\n" + "const value = 1;\n".repeat(42) + "```";
    }
    timeline.push(comment(index));
    await tracker.writeTaskRecord(deviceId, projectId, taskId, { task, timeline });
  };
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

// Sample before navigation so a frame rendered at the task header fails even
// if a later animation frame moves to the right place.
async function observeTaskFrames(page) {
  await page.evaluate(() => {
    window.__taskPosition = () => {
      const pane = document.querySelector("#task-pane");
      const newest = pane?.querySelector("#comment-tc-30");
      if (!newest?.getClientRects().length || getComputedStyle(newest).visibility === "hidden") return null;
      const viewport = pane.getBoundingClientRect();
      const head = pane.querySelector(".task-page-head");
      const top = Math.max(viewport.top, head?.getBoundingClientRect().bottom ?? viewport.top);
      const line = pane.querySelector(".task-unread-line");
      const lineBox = line?.getBoundingClientRect(), newestBox = newest.getBoundingClientRect();
      return { scrollTop: pane.scrollTop, bottomGap: pane.scrollHeight - pane.clientHeight - pane.scrollTop,
        viewportTop: top, viewportBottom: viewport.bottom, newestTop: newestBox.top, newestBottom: newestBox.bottom,
        composerVisible: pane.querySelector(".task-composer").getBoundingClientRect().bottom <= viewport.bottom + 1,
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
    expect(current.lineVisible).toBe(true);
    expect(current.nextId).toBe(firstUnreadId);
  } else {
    expect(current.composerVisible).toBe(true);
    expect(current.newestVisible, JSON.stringify(current)).toBe(true);
  }
}

it.each([
  { route: "inbox", unread: true },
  { route: "inbox", unread: false },
  { route: "board", unread: true },
  { route: "board", unread: false },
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
    if (route === "board") {
      await page.evaluate(startCachedShell, projectHash);
      await page.getByRole("button", { name: "Board", exact: true }).click();
    }
    await observeTaskFrames(page);
    if (route === "direct reload") await page.evaluate(startCachedShell);
    if (route === "board") await page.locator(".task-card-title").click();
    if (route === "inbox") await page.locator('#inbox-list [data-key="tracker_task:task-opening"] .stitle').click();
    await page.locator("#comment-tc-30").waitFor();
    const first = await page.evaluate(() => window.__firstTaskFrame);
    expectLanding(first, unread);
    expect(await page.evaluate(() => window.__layoutModules.contexts.liveContexts().length)).toBe(0);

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
  }, route === "direct reload" ? { width: 430, height: 900, hasTouch: true } : {});
}, 30_000);

it.each([false, true])("opens on the cached unread boundary and handles earlier unread history (reader moved: %s)", async (moved) => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, partial: true });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    const first = await page.evaluate(() => window.__firstTaskFrame);
    expect(first.lineVisible).toBe(true);
    expect(first.nextId).toBe("comment-tc-16");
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

it("opens a review task on its comments on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: true, review: true });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    await page.locator("#comment-tc-30").waitFor();
    expectLanding(await page.evaluate(() => window.__firstTaskFrame), true);
  }, { width: 430, height: 900, hasTouch: true });
}, 30_000);

it("jumps between the task top and bottom without returning the reader to the opening target", async () => {
  await session.withPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await loadShell(page, basePath);
    await page.evaluate(seedTask, { unread: false });
    await observeTaskFrames(page);
    await page.evaluate(startCachedShell, taskHash);
    await page.getByRole("button", { name: "Jump to top" }).click();
    await page.waitForFunction(() => window.__taskPosition().scrollTop === 0);
    await page.evaluate(() => window.__publishTaskRows(31, false));
    await page.locator("#comment-tc-31").waitFor();
    await frames(page);
    expect((await position(page)).scrollTop).toBe(0);
    await page.getByRole("button", { name: "Jump to bottom" }).click();
    await page.getByRole("button", { name: "Jump to top" }).waitFor();
    const bottom = await position(page);
    expect(bottom.bottomGap).toBeLessThanOrEqual(1);
    await page.evaluate(() => window.__publishTaskRows(32, false));
    await page.locator("#comment-tc-32").waitFor();
    await page.getByRole("button", { name: "Jump to bottom" }).waitFor();
    expect((await position(page)).scrollTop).toBe(bottom.scrollTop);
  });
}, 30_000);
