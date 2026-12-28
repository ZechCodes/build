import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

// A task page's Sub-tasks section and the dashboard's Later section (#1228),
// mounted in Chromium over the real cache, greeting authority and task code,
// with a loopback fixture bridge answering in the page. Add, Mark later and
// Promote keep every row node and the reader's field; a sub-task's page names
// its parent; the dashboard lets a reader queue a task for work.

const shot = async (locator, name) => {
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await locator.screenshot({ path: join(directory, name) });
};

async function mountFixture(page, basePath, expanded = false, unread = "") {
  await mountLayout(page, '<main id="task"></main><main id="tasks"></main>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/taskReviewSummary.css");
      body{display:block;margin:0;padding:12px} #task{height:760px;overflow:auto;max-width:1100px;margin:auto} #tasks{max-width:1100px;margin:24px auto}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", tasksPane: "src/core/trackerTasksPane.js",
    contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js", support: "src/core/taskSubtaskSupport.js",
    reviewSupport: "src/core/taskReviewSupport.js",
    sync: "src/core/scopedTaskSyncCache.js", scopes: "src/core/scopedSyncRegistry.js",
  }, basePath);
  await page.evaluate(async ({ expanded, unread }) => {
    const { cache, contexts, events, support, reviewSupport, sync, scopes } = window.__layoutModules;
    document.documentElement.dataset.theme = "dark";
    const deviceId = "dev-1", projectId = "proj-1";
    const task = (id, number, title, extra = {}) => ({
      id, project_id: projectId, number, title, body: "", state: "open", status: "backlog", labels: [], priority: "none",
      assignee: null, later: false, created_by: { kind: "user" }, created_at: "2026-11-30T09:00:00Z", updated_at: "2026-11-30T09:00:00Z",
      ...extra, links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null, ...extra.links },
    });
    const under = (parent, extra = {}) => ({ ...extra, links: { parent_task_id: parent } });
    const tasks = [
      task("p-1", 41, "Sub-tasks on the task page", { status: "in_progress", body: "Show a parent's steps where its work is read.",
        linked_reviews: [{ task_id: "c-45", number: 45, status: "open" }] }),
      task("c-42", 42, "Section render", under("p-1", { status: "done" })),
      task("c-43", 43, "Optimistic placement", under("p-1", { status: "in_progress" })),
      task("c-44", 44, "Drag children between parents", under("p-1", { later: true })),
      task("c-45", 45, "Review: sub-tasks on the task page", under("p-1", { status: "in_review", review_summary: { status: "open" } })),
      task("t-46", 46, "Sub-task digest in the inbox", { later: true }),
      task("t-47", 47, "Keyboard shortcuts for placement", { later: true }),
      task("t-48", 48, "A top-level task"),
    ];
    if (expanded) {
      // A full-sized parent, with two asking, 26 complete and enough Done rows to scroll.
      const titles = ["Confirm the mobile layout", "Review the updated task flow", "Tidy the keyboard shortcuts"];
      const children = Array.from({ length: 29 }, (_, index) => task(`sub-${index}`, 100 + index,
        titles[index] || `Completed checkpoint ${index - 2}`, under("p-1", {
          status: index < 3 ? "in_progress" : "done",
          assignee: index < 2 ? { kind: "user" } : null,
        })));
      tasks[0].title = "Task page redesign";
      tasks[0].body = "Bring the sub-task progress and any requests for your attention into a compact view.";
      tasks[0].linked_reviews = [];
      tasks.splice(1, 4, ...children);
    }
    const columns = [{ id: "backlog", name: "Backlog" }, { id: "ready", name: "Ready" }, { id: "in_progress", name: "In progress" },
      { id: "in_review", name: "In review" }, { id: "done", name: "Done" }];
    const byId = (id) => tasks.find((one) => one.id === id);
    const childrenOf = (id) => tasks.filter((one) => one.links.parent_task_id === id && !one.review_summary);
    const counted = (one) => {
      const children = childrenOf(one.id);
      if (!children.length && !tasks.some((other) => other.links.parent_task_id === one.id)) return one;
      const required = children.filter((child) => !child.later);
      return { ...one, subtasks: { required: required.length, required_done: required.filter((child) => child.status === "done").length,
        later_open: children.filter((child) => child.later && child.status !== "done").length,
        reviews_open: tasks.filter((other) => other.links.parent_task_id === one.id && other.review_summary).length,
        asks_open: children.filter((child) => child.assignee?.kind === "user").length } };
    };
    const detail = (one) => {
      const parent = byId(one.links.parent_task_id);
      return { ...counted(one), ...(parent ? { parent: { id: parent.id, number: parent.number, title: parent.title, status: parent.status } } : {}) };
    };
    const timelines = {
      "p-1": [{ type: "event", id: "te-1", task_id: "p-1", at: "2026-11-30T09:05:00Z", actor: { kind: "user" }, kind: "subtask_added",
        payload: { task_id: "c-44", number: 44, later: true } }],
      "c-43": [{ type: "event", id: "te-2", task_id: "c-43", at: "2026-11-30T09:02:00Z", actor: { kind: "user" }, kind: "placed",
        payload: { parent_task_id: "p-1" } }],
    };
    if (unread) {
      const fixtureComments = (taskId, count) => Array.from({ length: count }, (_, index) => ({
        type: "comment", id: `tc-01K5Z${index + 1}`, task_id: taskId, author: { kind: "agent", agent_id: "worker" },
        body: `Update ${index + 1} on this task.`, created_at: `2026-11-30T09:1${index}:00Z`,
      }));
      Object.assign(byId("p-1"), { number: 1172, title: "Task page follow-ups", status: "done", watched: true, unread_count: 0, read_through: "te-01K5Z0" });
      timelines["p-1"][0].id = "te-01K5Z0";
      Object.assign(byId("c-42"), { number: 1181, title: "Sub-tasks section", watched: true, unread_count: 3 });
      Object.assign(byId("c-43"), { number: 1182, title: "Read markers on the task page", watched: false, read_through: "te-2" });
      timelines["c-42"] = fixtureComments("c-42", 3);
      if (unread === "family") {
        Object.assign(byId("p-1"), { unread_count: 1 });
        timelines["p-1"].push(...fixtureComments("p-1", 1));
        Object.assign(byId("c-44"), { watched: true, unread_count: 1 });
        timelines["c-44"] = fixtureComments("c-44", 1);
        tasks.push(task("nested", 1190, "Verify the reading position", under("c-42", { watched: true, unread_count: 2 })));
        timelines.nested = fixtureComments("nested", 2);
      }
    }
    const fixture = { calls: [], tasks };
    const listed = (params = {}) => tasks.filter((one) => (params.parent_task_id === undefined || one.links.parent_task_id === params.parent_task_id)
      && (params.later === undefined || one.later === params.later)
      && (params.attention_rule !== "asked" || one.assignee?.kind === "user")).map(counted);
    const call = async (method, params = {}) => {
      fixture.calls.push({ method, params: structuredClone(params) });
      if (method === "session.hello") return { api_version: "3.43.0", capabilities: ["tasks.subtasks", "tasks.listSubtasks", "tasks.review.forTask", "tasks.watching"], push_events: false };
      if (method === "tasks.read_through") {
        const one = byId(params.task_id);
        one.read_through = params.event_id;
        if (unread && one.watched) {
          const timeline = timelines[one.id];
          const through = timeline.findIndex((entry) => entry.id === params.event_id);
          one.unread_count = timeline.slice(through + 1).filter((entry) => entry.type === "comment").length;
          return { task: structuredClone(detail(one)) };
        }
        return { task: { read_through: one.read_through } };
      }
      if (method === "tasks.get") return { task: structuredClone(detail(byId(params.task_id))), timeline: structuredClone(timelines[params.task_id] || []) };
      if (method === "tasks.list") return { tasks: structuredClone(listed(params)), columns };
      if (method === "tasks.update") {
        if (fixture.holdUpdate) await new Promise((resolve, reject) => { fixture.refuse = reject; });
        const one = byId(params.task_id);
        if ("later" in params) one.later = params.later;
        if ("parent_task_id" in params) one.links.parent_task_id = params.parent_task_id;
        one.updated_at = new Date().toISOString();
        return { task: structuredClone(counted(one)) };
      }
      if (method === "tasks.create") {
        const filed = task(`c-${tasks.length + 42}`, tasks.length + 42, params.title, under(params.parent_task_id));
        tasks.push(filed);
        return { task: structuredClone(filed) };
      }
      return {};
    };
    const context = contexts.adoptDeviceSession({ deviceId, call, close() {} });
    const authority = contexts.greetingInFlight(context);
    await events.greetBridge(call, { deviceId, isCurrent: authority.current, install(selection) {
      const adapter = selection.create(call);
      contexts.adoptBridgeSelection(context, selection, adapter, authority);
      return adapter;
    } });
    await support.rememberSubtaskSupport(deviceId, { tasks: { subtasks: true, listSubtasks: true } });
    await reviewSupport.rememberReviewSupport(deviceId, { reviews: { forTask: true } });
    await cache.writeTasksRecord(deviceId, projectId, { tasks: structuredClone(tasks.map(counted)), columns });
    // The parent's scoped list as its sync would have landed it (this
    // harness runs no scoped sync): the section counts its rows from it.
    const childParams = { project_id: projectId, parent_task_id: "p-1" };
    await cache.writeTasksQueryRecord(deviceId, projectId, childParams, { tasks: structuredClone(listed(childParams).map(counted)), columns });
    const askParams = { ...childParams, attention_rule: "asked" };
    await cache.writeTasksQueryRecord(deviceId, projectId, askParams, { tasks: structuredClone(listed(askParams)), columns });
    for (const id of unread ? Object.keys(timelines) : expanded ? ["p-1"] : ["p-1", "c-43"]) {
      await cache.writeTaskRecord(deviceId, projectId, id, { task: structuredClone(detail(byId(id))), timeline: structuredClone(timelines[id]) });
    }
    fixture.repaintParent = async () => {
      const parent = byId("p-1");
      parent.title += " updated";
      parent.updated_at = new Date().toISOString();
      await cache.writeTaskRecord(deviceId, projectId, parent.id, { task: detail(parent), timeline: timelines[parent.id] });
    };
    fixture.pushChildList = async () => {
      const child = byId("sub-20");
      child.title = "Updated checkpoint";
      const asks = ["sub-2", "sub-3", "sub-4"].map(byId);
      for (const task of [child, ...asks]) task.updated_at = new Date().toISOString();
      for (const task of asks) Object.assign(task, { status: "in_progress", assignee: { kind: "user" } });
      asks[1].title = "Check the task menu";
      asks[2].title = "Confirm review links";
      const publish = async (queryParams, rows) => {
        const { project_id, ...filters } = queryParams;
        const scope = scopes.projectSyncScope(project_id, filters);
        const store = sync.createScopedTaskSyncCache({ deviceId, projectId, scope, queryParams, bridgeIdentity: deviceId });
        return store.publish({
          capture: await store.capture(),
          response: { incarnation: "fixture", cursor: "after-child-change", head: "2", bridge_epoch: "fixture" },
          records: rows.map(({ body, ...row }) => ({ kind: "task", operation: "upsert", key: row.id, revision: "2", member: true, row })),
        });
      };
      return await publish(childParams, [child, ...asks]) && await publish(askParams, asks);
    };
    fixture.rpc = context.rpc;
    fixture.mountPage = (taskId) => {
      fixture.page?.dispose();
      fixture.page = window.__layoutModules.taskPage.mountTaskPage(document.querySelector("#task"), {
        deviceId, projectId, projectKey: `${deviceId}/${projectId}`, taskId, callRpc: context.rpc,
        feed: () => ({ projects: [{ id: projectId, name: "Build" }], workspaces: [], items: [] }),
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate() {},
      });
    };
    fixture.mountPane = (filtered = false) => {
      fixture.pane = window.__layoutModules.tasksPane.mountTasksPane(document.querySelector("#tasks"), {
        deviceId, projectId, projectKey: `${deviceId}/${projectId}`, projectName: "Build",
        only: filtered ? (one) => !["nested", "c-44"].includes(one.id) : undefined,
        feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc: context.rpc,
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate() {},
      });
    };
    window.__fixture = fixture;
  }, { expanded, unread });
}

const rowIds = (list) => list.locator("[data-subtask-row]").evaluateAll((rows) => rows.map((row) => row.dataset.subtaskRow));
const callsOf = (page, method) => page.evaluate((name) => window.__fixture.calls.filter((one) => one.method === name).map((one) => one.params), method);

async function openUnreadFixture(page, basePath, scenario) {
  page.setDefaultTimeout(8_000);
  await mountFixture(page, basePath, false, scenario);
  await page.evaluate((filtered) => window.__fixture.mountPane(filtered), scenario === "family");
  await page.getByRole("tab", { name: /^Active/ }).click();
  const row = page.locator('#tasks [data-task="p-1"]');
  const link = row.locator(".task-dashboard-link");
  const readRowUnread = () => link.evaluate((entry) => Number(entry.querySelector(".task-unread")?.textContent ?? 0));
  let initial;
  await expect.poll(async () => {
    initial = await readRowUnread();
    return initial;
  }, { timeout: 8_000 }).toBe(scenario === "family" ? 4 : 0);
  await shot(row, `${scenario}-row.png`);
  await page.evaluate(() => window.__fixture.mountPage("p-1"));
  const strip = page.locator("#task [data-subtasks-strip]");
  const show = strip.getByRole("button", { name: "Show all" });
  await show.waitFor();
  await shot(strip, `${scenario}-strip.png`);
  await show.click();
  return { initial, readRowUnread, strip, sheet: page.getByRole("dialog", { name: "Sub-tasks" }) };
}

it("finds the three unread items on the finished child's row only", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const { strip, sheet } = await openUnreadFixture(page, basePath, "finished");
    await sheet.getByRole("tab", { name: /^Done/ }).click();
    await shot(sheet, "finished-dialog.png");
    expect(await page.locator("#task .task-unread-line").count()).toBe(0);
    expect(await strip.locator(".task-unread").count()).toBe(0);
    expect(await sheet.locator('[data-subtask-row="c-42"] .task-unread').textContent()).toBe("3");
  }, { plugins: [deviceShim] });
}, 30_000);

it("accounts for every rollup badge and updates it when reading a nested task", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const { initial, readRowUnread, strip, sheet } = await openUnreadFixture(page, basePath, "family");
    await shot(sheet, "family-dialog.png");
    const tab = (filter) => sheet.locator(`[data-subtasks-filter="${filter}"]`);
    for (const [filter, rowCount, unread] of [["open", "1", 2], ["done", "1", 3], ["later", "1", 1]]) {
      await tab(filter).click();
      const bubbles = await sheet.locator(".task-subtask-row .task-unread").evaluateAll((badges) =>
        badges.reduce((sum, badge) => sum + Number.parseInt(badge.textContent, 10), 0));
      expect(await tab(filter).locator("[data-subtasks-filter-count]").textContent()).toBe(rowCount);
      expect(await tab(filter).locator(".task-unread").count()).toBe(1);
      expect(await tab(filter).locator(".task-unread").evaluate((badge) => Number(badge.textContent))).toBe(unread);
      expect(bubbles).toBe(unread);
    }
    await tab("open").click();
    expect(await sheet.locator('[data-subtask-row="nested"] a').getAttribute("href")).toContain("nested");
    const badgeCounts = async () => sheet.locator("[data-subtask-rollup-unread] .task-unread")
      .evaluateAll((badges) => badges.map((badge) => Number(badge.textContent)));
    const open = await badgeCounts();
    await sheet.getByRole("tab", { name: /^Later/ }).click();
    const later = await badgeCounts();
    await sheet.getByRole("tab", { name: /^Done/ }).click();
    const done = await badgeCounts();
    expect([open, later, done]).toEqual([[2], [1], []]);
    expect(initial).toBe(1 + [...open, ...later, ...done].reduce((sum, count) => sum + count, 0));
    expect(await strip.locator("[data-subtasks-unread]").textContent()).toBe("3 unread");
    await sheet.getByRole("button", { name: "Close" }).click();
    const readCalls = () => callsOf(page, "tasks.read_through");
    // The visible parent comment can be read as soon as the page opens.
    // Settle that read before opening the nested task and measuring its effect.
    await page.locator("#task #comment-tc-01K5Z1").scrollIntoViewIfNeeded();
    await expect.poll(readCalls, { timeout: 8_000 }).toContainEqual({ task_id: "p-1", event_id: "tc-01K5Z1" });
    await expect.poll(readRowUnread, { timeout: 8_000 }).toBe(3);
    await page.evaluate(() => window.__fixture.mountPage("nested"));
    await expect.poll(readCalls, { timeout: 8_000 }).toContainEqual({ task_id: "nested", event_id: "tc-01K5Z2" });
    await expect.poll(readRowUnread, { timeout: 8_000 }).toBe(later[0]);
    await page.evaluate(() => window.__fixture.mountPage("p-1"));
    await page.locator("#task [data-subtasks-show]").click();
    expect(await tab("open").locator(".task-unread").count()).toBe(0);
    expect(await tab("done").locator(".task-unread").textContent()).toBe("3");
  }, { plugins: [deviceShim] });
}, 30_000);

it("adds, marks later and promotes on a parent's page, keeping its rows and the reader's field", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1180, height: 820 });
    await mountFixture(page, basePath);
    await page.evaluate(() => window.__fixture.mountPage("p-1"));

    const section = page.locator("#task [data-subtasks-strip]");
    const sheet = page.getByRole("dialog", { name: "Sub-tasks" });
    const list = sheet.locator("[data-subtasks-list]");
    const tab = (name) => sheet.getByRole("tab", { name });
    await section.getByRole("button", { name: "Show all" }).click();
    await list.locator('[data-subtask-row="c-43"]').waitFor();
    expect(await rowIds(list)).toEqual(["c-43"]);
    expect(await tab("Open 1").getAttribute("aria-selected")).toBe("true");
    await tab("Done 1").click();
    expect(await rowIds(list)).toEqual(["c-42"]);
    await tab("Later 1").click();
    expect(await rowIds(list)).toEqual(["c-44"]);
    await tab("Open 1").click();
    expect(await sheet.locator("[data-subtasks-reviews]").textContent()).toContain("Review #45");
    expect(await page.locator("#task [data-task-head-work]").textContent()).toContain("Review #45");
    expect(await section.locator(".task-progress-count").textContent()).toBe("1/2");
    expect(await page.locator("#task .task-event-text").first().textContent()).toContain("#44");

    await list.locator('[data-subtask-row="c-43"]').evaluate((row) => { row.__kept = true; });
    const field = sheet.locator("[data-subtask-title]");
    await field.fill("Later tab");
    await field.press("Enter");
    await list.locator('[data-subtask-row="c-50"]').waitFor();
    expect(await rowIds(list)).toEqual(["c-43", "c-50"]);
    expect(await list.locator('[data-subtask-row="c-43"]').evaluate((row) => row.__kept)).toBe(true);
    expect(await field.inputValue()).toBe("");
    expect(await page.evaluate(() => document.activeElement?.dataset.subtaskTitle !== undefined)).toBe(true);
    expect(await callsOf(page, "tasks.create")).toEqual([{ project_id: "proj-1", title: "Later tab", parent_task_id: "p-1" }]);

    await field.fill("half a thought");
    await list.locator('[data-subtask-place="later"][data-subtask-id="c-43"]').click();
    await tab("Later 2").click();
    await list.locator('[data-subtask-place="promote"][data-subtask-id="c-44"]').click();
    await tab("Open 2").click();
    await list.locator('[data-subtask-row="c-44"]').waitFor();
    expect(await rowIds(list)).toEqual(["c-44", "c-50"]);
    expect(await field.inputValue()).toBe("half a thought");
    expect(await callsOf(page, "tasks.update")).toEqual([{ task_id: "c-43", later: true }, { task_id: "c-44", later: false }]);
    expect(await section.locator(".task-progress-count").textContent()).toBe("1/3");

    expect(errors).toEqual([]);
  }, { plugins: [deviceShim] });
}, 40_000);

it("names a sub-task's parent above its title", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1180, height: 640 });
    await mountFixture(page, basePath);
    await page.evaluate(() => window.__fixture.mountPage("c-43"));
    const crumb = page.locator("#task .task-page-breadcrumb a");
    await crumb.waitFor();
    expect((await crumb.textContent()).replace(/\s+/g, " ")).toContain("Sub-tasks on the task page");
    expect(await crumb.getAttribute("href")).toContain("p-1");
    const text = await page.locator("#task .task-event-text").first().textContent();
    expect(text.replace(/\s+/g, " ")).toContain("made this a sub-task of #41");
    expect(await page.locator("#task a.task-event-task").textContent()).toBe("#41");
    await shot(page.locator("#task .task-page-main"), "subtask-breadcrumb.png");
    expect(errors).toEqual([]);
  }, { plugins: [deviceShim] });
}, 30_000);

it("queues a Later task optimistically, restores it on refusal and retries from Backlog", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await mountFixture(page, basePath);
    await page.evaluate(() => window.__fixture.mountPane());
    const tab = page.locator("#tasks");
    await tab.locator('[data-dashboard-tab="backlog"]').click();
    const later = tab.locator('[data-dashboard-section="backlog"] .task-later');
    await later.waitFor();
    const rows = later.locator("[data-later-row]");
    const ids = () => rows.evaluateAll((rows) => rows.map((row) => row.dataset.laterRow));
    expect(await ids()).toEqual(["t-47", "t-46", "c-44"]);
    const parent = later.locator('[data-later-row="c-44"] .task-later-parent');
    expect(await parent.textContent()).toContain("Sub-tasks on the task page");
    expect(await parent.getAttribute("href")).toContain("p-1");
    const queue = later.locator('[data-later-queue="t-46"]');
    const promoted = tab.locator('.task-dashboard-row[data-task="t-46"]');
    expect(await promoted.count()).toBe(0);
    await page.evaluate(() => { window.__fixture.holdUpdate = true; });
    // Check the pending control in the same turn, before the optimistic
    // cache write removes the row from Later.
    expect(await queue.evaluate((button) => {
      button.click();
      return button.disabled;
    })).toBe(true);
    await page.waitForFunction(() => Boolean(window.__fixture.refuse));
    await promoted.waitFor();
    expect(await ids()).toEqual(["t-47", "c-44"]);
    await page.evaluate(() => {
      window.__fixture.holdUpdate = false;
      window.__fixture.refuse(new Error("Task is locked"));
    });
    await later.getByText(/Task is locked/).waitFor();
    await queue.waitFor();
    await promoted.waitFor({ state: "detached" });
    await rows.evaluateAll((rows) => rows.forEach((row) => { row.__kept = true; }));
    await queue.click();
    await promoted.waitFor();
    await queue.waitFor({ state: "detached" });
    expect(await ids()).toEqual(["t-47", "c-44"]);
    expect(await rows.evaluateAll((rows) => rows.every((row) => row.__kept))).toBe(true);
    expect(await later.getByText(/Task is locked/).count()).toBe(0);
    await expect.poll(() => callsOf(page, "tasks.update")).toEqual(Array(2).fill({ task_id: "t-46", later: false }));
    expect(errors).toEqual([]);
  }, { plugins: [deviceShim] });
}, 30_000);

for (const width of [390, 1280]) {
  it(`keeps the sheet, filter, scroll and focus across cache changes at ${width}px`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await page.setViewportSize({ width, height: 780 });
      await mountFixture(page, basePath, true);
      await page.evaluate(() => window.__fixture.mountPage("p-1"));
      const strip = page.locator("[data-subtasks-strip]");
      const show = strip.getByRole("button", { name: "Show all" });
      await show.waitFor();
      await strip.locator("[data-subtask-ask]").nth(1).waitFor();
      expect(await strip.locator("[data-subtask-ask]").count()).toBe(2);
      expect(await strip.locator(".task-progress-count").textContent()).toBe("26/29");
      if (width === 390) await shot(page, `subtasks-strip-${width}.png`);
      await show.click();

      const sheet = page.getByRole("dialog", { name: "Sub-tasks" });
      const close = sheet.getByRole("button", { name: "Close" });
      const done = sheet.getByRole("tab", { name: /^Done / });
      const field = sheet.getByRole("textbox", { name: "New sub-task title" });
      await page.waitForFunction(() => document.activeElement.matches("[data-subtasks-close]"));
      expect(await sheet.getAttribute("aria-modal")).toBe("true");
      const box = await sheet.boundingBox();
      expect(box.height).toBeLessThanOrEqual(780 * 0.9 + 1);
      if (width === 390) {
        expect(box.width).toBe(width);
        expect(box.y + box.height).toBeCloseTo(780);
      } else {
        expect(box.width).toBeCloseTo(880);
        expect(box.x + box.width / 2).toBeCloseTo(width / 2);
        expect(box.y + box.height / 2).toBeCloseTo(780 / 2, 1);
      }
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => document.activeElement.matches("[data-subtask-submit]"))).toBe(true);
      await page.keyboard.press("Tab");
      expect(await close.evaluate((node) => node === document.activeElement)).toBe(true);
      expect(await done.textContent()).toBe("Done 26");
      await done.click();
      await page.keyboard.press("ArrowRight");
      expect(await sheet.getByRole("tab", { name: "Closed 0" }).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("ArrowRight");
      expect(await sheet.getByRole("tab", { name: "Later 0" }).getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("ArrowLeft");
      await page.keyboard.press("ArrowLeft");
      expect(await done.getAttribute("aria-selected")).toBe("true");
      await field.fill("Keep this draft");
      const scroller = sheet.locator("[data-subtasks-scroll]");
      const before = await scroller.evaluate((node) => {
        node.scrollTop = 180;
        window.__keptSubtasks = { sheet: node.closest('[role="dialog"]'), node, field: document.activeElement,
          show: document.querySelector("[data-subtasks-show]"), ask: document.querySelector("[data-subtask-ask]") };
        return node.scrollTop;
      });
      expect(before).toBe(180);
      await page.evaluate(() => window.__fixture.repaintParent());
      await page.getByRole("heading", { name: "Task page redesign updated" }).waitFor();
      expect(await field.evaluate((node) => node === document.activeElement)).toBe(true);
      const focusedRow = sheet.locator('[data-subtask-row="sub-20"] a');
      await focusedRow.evaluate((node) => {
        node.focus({ preventScroll: true });
        window.__keptSubtasks.field = node;
      });
      expect(await page.evaluate(() => window.__fixture.pushChildList())).toBe(true);
      await sheet.getByText("Updated checkpoint").waitFor({ state: "attached" });
      await strip.getByText("+2 more need you").waitFor();
      expect(await strip.locator("[data-subtask-ask]").count()).toBe(3);
      expect(await strip.evaluate((node) => {
        const head = node.querySelector("[data-subtasks-head]");
        const rows = [...node.querySelectorAll(".subtask-ask")];
        const [first, ...rest] = rows.map((row) => row.getBoundingClientRect().height);
        return head.scrollWidth <= head.clientWidth && rest.every((height) => height === first);
      })).toBe(true);
      expect(await strip.locator(".task-progress-count").textContent()).toBe("24/29");
      expect(await done.textContent()).toBe("Done 24");

      expect(await done.getAttribute("aria-selected")).toBe("true");
      expect(await scroller.evaluate((node) => {
        const { sheet, node: held, field, show, ask } = window.__keptSubtasks;
        return {
          same: node === held && sheet === node.closest('[role="dialog"]'),
          focus: document.activeElement === field,
          strip: show === document.querySelector("[data-subtasks-show]") && ask === document.querySelector("[data-subtask-ask]"),
          scroll: node.scrollTop,
        };
      })).toEqual({ same: true, focus: true, strip: true, scroll: before });
      expect(await field.inputValue()).toBe("Keep this draft");

      await page.keyboard.press("Escape");
      await page.locator("#task-subtasks-scrim").waitFor({ state: "detached" });
      expect(await show.evaluate((node) => node === document.activeElement)).toBe(true);
      if (width === 1280) await shot(page, `subtasks-strip-${width}.png`);
      await show.click();
      await page.waitForFunction(() => document.activeElement.matches("[data-subtasks-close]"));
      expect(await sheet.getByRole("tab", { name: "Open 5" }).getAttribute("aria-selected")).toBe("true");
      await field.fill("");
      if (width === 390) await done.click();
      // Capture the scroll boundary on mobile and the open ask context on desktop.
      await shot(page, `subtasks-sheet-${width}.png`);
      await page.locator("#task-subtasks-scrim").click({ position: { x: 2, y: 2 } });
      await page.locator("#task-subtasks-scrim").waitFor({ state: "detached" });
      expect(await show.evaluate((node) => node === document.activeElement)).toBe(true);
    }, { plugins: [deviceShim] });
  }, 40_000);
}
