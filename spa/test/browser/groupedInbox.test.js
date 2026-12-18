import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadBrowserModules, mountLayout, openLayoutSession } from "./layoutHarness.mjs";

const modules = { app: "src/appState.js", feed: "src/core/taskFeed.js", cache: "src/core/localCache.js",
  rail: "src/core/inboxShell.js", theme: "src/core/theme.js", tracker: "src/core/trackerCache.js" };
const body = readFileSync("index.html", "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(modules)] }); });
afterAll(() => session?.close());

async function mount(page, basePath, mobile) {
  await page.emulateMedia({ reducedMotion: mobile ? "reduce" : "no-preference" });
  await mountLayout(page, body, { basePath });
  await loadBrowserModules(page, modules, basePath);
  await page.evaluate(async mobile => {
    const { app, cache, feed, rail, theme, tracker } = window.__layoutModules;
    const deviceId = "device";
    const address = kind => ({ kind, deviceId, entityId: "" });
    Object.assign(app.App, { route: { name: "inbox" }, devices: [{ id: deviceId, name: "Laptop" }],
      deviceFilter: null, selectedDeviceId: deviceId });
    theme.applyTheme(mobile ? "dark" : "light");
    const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
    const projects = ["Build", "Notes"].map(id => ({ id, name: id, project_id: id,
      projectKey: deviceId + "/" + id, deviceId, entity_id: "run-" + id }));
    const items = projects.map((project, i) => ({ kind: "branch", project_id: project.id,
      deviceId, projectKey: project.projectKey, run_id: project.entity_id,
      agents: [
        { id: "a" + i, watched: true, unread_count: i + 1, provider: i ? "claude_adk" : "codex_app_server",
          name: i ? "Design review" : "Bridge reconnect", last_message_at: ago(8 + i) },
        { id: "w" + i, watched: true, working: true, provider: i ? "pi" : "opencode",
          name: i ? "Timeline" : "File previews", last_message_at: ago(24) },
        { id: "i" + i, watched: true, name: "Drafts", last_message_at: ago(31) },
      ] }));
    await cache.writeCached(address("feed"), { items, runs: [], projects, workspaces: [] });
    await cache.writeCached(address("projects"), projects);
    await cache.writeCached(address("workspaces"), []);
    const task = { id: "test", number: 12, title: "Fix inbox ordering on devices with long project names",
      project_id: "Build", state: "open", status: "ready", watched: true,
      unread_count: 3, created_at: ago(50), updated_at: ago(2), last_comment_at: ago(2) };
    await tracker.writeTasksRecord(deviceId, "Build", tracker.tasksRecord([task], []));
    await rail.initInboxRail();
    await feed.startFeed();
    if (mobile) await rail.setInboxCollapsed(true, { animate: false, persist: false, reveal: true });
  }, mobile);
  await page.locator(".conversation-row").nth(2).waitFor({ state: "visible", timeout: 5000 });
}

for (const width of [1280, 390]) {
  it(`keeps Inbox usable at ${width}px`, async () => {
    const mobile = width < 900;
    await session.withPage(async ({ page, basePath }) => {
      await mount(page, basePath, mobile);
      const list = page.locator("#inbox-list");
      const names = list.locator(".conversation-name");
      expect(await names.allTextContents()).toEqual([expect.stringContaining("Fix inbox ordering"), "Bridge reconnect", "Design review"]);
      expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const background = el => getComputedStyle(el).backgroundColor;
      expect(await list.locator(".conversation-filters").evaluate(background))
        .toBe(await page.locator("#inbox-rail").evaluate(background));
      const icons = list.locator("#group-unread .conversation-icon");
      expect(await icons.evaluateAll(nodes => nodes.map(node =>
        node.querySelector("[data-harness-icon]")?.dataset.harnessIcon ?? null)))
        .toEqual([null, "codex_app_server", "claude_adk"]);
      const working = list.locator("[data-inbox-group=working] button").first();
      await working.press("Enter");
      expect(await names.count()).toBe(5);
      expect(await list.locator(".conversation-icon svg:visible").evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect().width))).toEqual([15, 15, 15, 15, 15]);
      const duration = await list.locator("#group-working").evaluate(el => getComputedStyle(el).transitionDuration);
      // The global reduced-motion rule caps all transitions at .01ms.
      expect(parseFloat(duration) < 0.001).toBe(mobile);
      await page.locator('[data-inbox-filter=project]').selectOption("device/Build");
      await page.locator('[data-inbox-filter=kind]').selectOption("task");
      expect(await list.locator(".conversation-banner").textContent()).toContain("3 unread messages are not shown");
      await list.getByText("Clear Filters").click();
      expect(await names.count()).toBe(5);
      const add = page.locator("#inbox-add button");
      await add.press("Enter");
      await page.locator("#inbox-add [role=menuitem]").first().waitFor();
      await page.keyboard.press("Escape");
      expect(await add.getAttribute("aria-expanded")).toBe("false");
      if (process.env.INBOX_SCREENSHOTS) {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.activeElement.blur());
        await page.locator("#inbox-rail").screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + width + ".png", animations: "disabled" });
      }
    }, { width, height: 800, hasTouch: mobile });
  });
}

it("opens both real editors from + with the filtered project on a phone", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, true);
    await page.locator('[data-inbox-filter=project]').selectOption("device/Build");
    const add = page.locator("#inbox-add button");
    for (const kind of ["agent", "task"]) {
      await add.click();
      await page.locator(`[data-inbox-create="${kind}"]`).click();
      const modal = page.locator("#inbox-create-scrim");
      await modal.locator(kind === "agent" ? "[name=agent-label]" : ".task-compose textarea").first().waitFor({ timeout: 4000 });
      expect(await modal.locator("[data-create-project]").inputValue()).toBe("device/Build");
      expect(await modal.locator(".inbox-create").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      if (kind === "agent") {
        expect(await modal.locator("[name=workspace-label]").isVisible()).toBe(false);
        expect(await modal.locator("[name=workspace]").isVisible()).toBe(false);
      }
      if (kind === "task") {
        const picker = await modal.locator("[data-create-project]").boundingBox();
        const title = await modal.locator(".task-compose-title").boundingBox();
        expect(title.y).toBeGreaterThanOrEqual(picker.y + picker.height);
        expect(await modal.locator(".composer-attach button").first().isVisible()).toBe(true);
      }
      if (process.env.INBOX_SCREENSHOTS) {
        await page.screenshot({ path: process.env.INBOX_SCREENSHOTS + "/" + kind + ".png", animations: "disabled" });
      }
      await page.keyboard.press("Escape");
      await modal.waitFor({ state: "hidden", timeout: 4000 });
    }
  }, { width: 390, height: 800, hasTouch: true });
});

it("shows Closed only when it has recent discarded tasks", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    const closed = page.locator('[data-inbox-group="closed"]');
    expect(await closed.isVisible()).toBe(false);
    await page.evaluate(async () => {
      const { tracker } = window.__layoutModules;
      const current = await tracker.readTasksRecord("device", "Build");
      const common = { project_id: "Build", watched: true, state: "open", status: "done" };
      const at = new Date().toISOString();
      await tracker.writeTasksRecord("device", "Build", tracker.tasksRecord([
        ...current.tasks,
        { ...common, id: "merged", number: 13, title: "Completed work", done_at: at },
        { ...common, id: "rejected", number: 14, title: "Discarded review", done_at: at, unread_count: 4,
          review_summary: { task_id: "rejected", mode: "pull_request", status: "rejected", version: 2 } },
      ], current.columns));
    });
    await closed.locator(".conversation-heading").waitFor({ state: "visible", timeout: 5000 });
    await closed.locator(".conversation-heading").click();
    const done = page.locator('[data-inbox-group="done"]');
    await done.locator(".conversation-heading").click();
    expect(await closed.locator(".conversation-name").allTextContents()).toEqual(["#14 Discarded review"]);
    expect(await done.locator(".conversation-name").allTextContents()).toEqual(["#13 Completed work"]);
    expect(await page.locator("#group-unread .conversation-name").count()).toBe(3);
  }, { width: 1280, height: 800 });
});

it("holds a read chat while open and for five seconds after navigation", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mount(page, basePath, false);
    await page.clock.install();
    const unread = page.locator("#group-unread .conversation-row").filter({ hasText: "Bridge reconnect" });
    await page.evaluate(async () => {
      const { app, cache, rail } = window.__layoutModules;
      app.App.route = { name: "project", deviceId: "device", projectId: "Build", agent: "a0" };
      rail.inboxRouteChanged();
      const key = { kind: "feed", deviceId: "device", entityId: "" };
      const record = await cache.readCached(key);
      record.value.items[0].agents[0].unread_count = 0;
      await cache.writeCached(key, record.value);
    });
    await unread.locator(".conversation-count").waitFor({ state: "detached", timeout: 4000 });
    await page.clock.fastForward(30000);
    expect(await unread.count()).toBe(1);
    await page.evaluate(() => {
      const { app, rail } = window.__layoutModules;
      app.App.route = { name: "inbox" };
      rail.inboxRouteChanged();
    });
    await page.clock.fastForward(4500);
    expect(await unread.count()).toBe(1);
    await page.clock.fastForward(600);
    expect(await unread.count()).toBe(0);
    await page.locator("[data-inbox-group=idle] .conversation-heading").click();
    expect(await page.locator("#group-idle .conversation-row").filter({ hasText: "Bridge reconnect" }).count()).toBe(1);
  }, { width: 1280, height: 800 });
});
