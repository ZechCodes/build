import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";

// A task page's Sub-tasks section and the Tasks pane's Later tab (#1228),
// mounted in Chromium over the real cache, greeting authority and task code,
// with a loopback fixture bridge answering in the page. Add, Mark later and
// Promote keep every row node and the reader's field; a sub-task's page names
// its parent; the Later tab lists the project's later items and promotes one.

const shot = async (locator, name) => {
  const directory = process.env.BUILD_LAYOUT_SCREENSHOTS;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await locator.screenshot({ path: join(directory, name) });
};

async function mountFixture(page, basePath) {
  await mountLayout(page, '<main id="task"></main><main id="tasks"></main>', {
    basePath,
    styles: `@import url("${basePath}src/styles/tasks.css"); @import url("${basePath}src/styles/taskReviewSummary.css");
      body{display:block;margin:0;padding:12px} #task{height:760px;overflow:auto;max-width:1100px;margin:auto} #tasks{max-width:1100px;margin:24px auto}`,
  });
  await loadBrowserModules(page, {
    cache: "src/core/trackerCache.js", taskPage: "src/core/trackerTaskPage.js", tasksPane: "src/core/trackerTasksPane.js",
    contexts: "src/core/deviceContexts.js", events: "src/core/changeEvents.js", support: "src/core/taskSubtaskSupport.js",
    reviewSupport: "src/core/taskReviewSupport.js",
  }, basePath);
  await page.evaluate(async () => {
    const { cache, contexts, events, support, reviewSupport } = window.__layoutModules;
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
        reviews_open: tasks.filter((other) => other.links.parent_task_id === one.id && other.review_summary).length, asks_open: 0 } };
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
    const fixture = { calls: [], tasks };
    const listed = (params = {}) => tasks.filter((one) => (params.parent_task_id === undefined || one.links.parent_task_id === params.parent_task_id)
      && (params.later === undefined || one.later === params.later)).map(counted);
    const call = async (method, params = {}) => {
      fixture.calls.push({ method, params: structuredClone(params) });
      if (method === "session.hello") return { api_version: "3.43.0", capabilities: ["tasks.subtasks", "tasks.listSubtasks", "tasks.review.forTask"], push_events: false };
      if (method === "tasks.get") return { task: structuredClone(detail(byId(params.task_id))), timeline: structuredClone(timelines[params.task_id] || []) };
      if (method === "tasks.list") return { tasks: structuredClone(listed(params)), columns };
      if (method === "tasks.update") {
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
    for (const id of ["p-1", "c-43"]) {
      await cache.writeTaskRecord(deviceId, projectId, id, { task: structuredClone(detail(byId(id))), timeline: structuredClone(timelines[id]) });
    }
    fixture.rpc = context.rpc;
    fixture.mountPage = (taskId) => {
      fixture.page?.dispose();
      fixture.page = window.__layoutModules.taskPage.mountTaskPage(document.querySelector("#task"), {
        deviceId, projectId, projectKey: `${deviceId}/${projectId}`, taskId, callRpc: context.rpc,
        feed: () => ({ projects: [{ id: projectId, name: "Build" }], workspaces: [], items: [] }),
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate() {},
      });
    };
    fixture.mountPane = () => {
      fixture.pane = window.__layoutModules.tasksPane.mountTasksPane(document.querySelector("#tasks"), {
        deviceId, projectId, projectKey: `${deviceId}/${projectId}`, projectName: "Build", view: "later",
        feed: () => ({ projects: [], workspaces: [], items: [] }), callRpc: context.rpc,
        catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), navigate() {},
      });
    };
    window.__fixture = fixture;
  });
}

const rowIds = (list) => list.locator("[data-subtask-row]").evaluateAll((rows) => rows.map((row) => row.dataset.subtaskRow));
const callsOf = (page, method) => page.evaluate((name) => window.__fixture.calls.filter((one) => one.method === name).map((one) => one.params), method);

it("adds, marks later and promotes on a parent's page, keeping its rows and the reader's field", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1180, height: 820 });
    await mountFixture(page, basePath);
    await page.evaluate(() => window.__fixture.mountPage("p-1"));

    const section = page.locator("#task [data-task-subtasks]");
    const required = section.locator("[data-subtasks-required]");
    const later = section.locator("[data-subtasks-later-list]");
    await required.locator('[data-subtask-row="c-43"]').waitFor();
    expect(await rowIds(required)).toEqual(["c-42", "c-43"]);
    expect(await rowIds(later)).toEqual(["c-44"]);
    expect(await section.locator("details[data-subtasks-later]").evaluate((details) => details.open)).toBe(false);
    expect(await section.locator("[data-subtasks-later-count]").textContent()).toBe("(1)");
    expect(await section.locator("[data-subtasks-reviews]").textContent()).toContain("Review #45");
    expect(await section.locator(".task-progress-count").textContent()).toBe("1 of 2");
    expect(await page.locator("#task .task-page-head").textContent()).not.toContain("Review #45");
    expect(await page.locator("#task .task-event-text").first().textContent()).toContain("#44");

    await page.evaluate(() => document.querySelectorAll("#task [data-subtask-row]").forEach((row) => { row.__kept = true; }));
    const field = section.locator("[data-subtask-title]");
    await field.fill("Later tab");
    await field.press("Enter");
    await required.locator('[data-subtask-row="c-50"]').waitFor();
    expect(await rowIds(required)).toEqual(["c-42", "c-43", "c-50"]);
    expect(await field.inputValue()).toBe("");
    expect(await page.evaluate(() => document.activeElement?.dataset.subtaskTitle !== undefined)).toBe(true);
    expect(await callsOf(page, "tasks.create")).toEqual([{ project_id: "proj-1", title: "Later tab", parent_task_id: "p-1" }]);

    await field.fill("half a thought");
    await required.locator('[data-subtask-place="later"][data-subtask-id="c-43"]').click();
    await later.locator('[data-subtask-row="c-43"]').waitFor({ state: "attached" });
    expect(await rowIds(required)).toEqual(["c-42", "c-50"]);
    expect(await field.inputValue()).toBe("half a thought");

    await section.locator("details[data-subtasks-later] > summary").click();
    await later.locator('[data-subtask-place="promote"][data-subtask-id="c-44"]').click();
    await required.locator('[data-subtask-row="c-44"]').waitFor();
    expect(await rowIds(later)).toEqual(["c-43"]);
    // A row that stayed in its list is the node it was; one that crossed
    // lists is drawn in its new one.
    expect(await page.evaluate(() => document.querySelector('#task [data-subtask-row="c-42"]').__kept)).toBe(true);
    expect(await callsOf(page, "tasks.update")).toEqual([{ task_id: "c-43", later: true }, { task_id: "c-44", later: false }]);
    expect(await section.locator(".task-progress-count").textContent()).toBe("1 of 3");

    await field.fill("");
    await page.locator("#task").evaluate((host) => { host.scrollTop = 0; });
    await shot(page.locator("#task .task-page-main"), "subtasks-parent-section.png");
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

it("lists the project's later items on the Later tab and promotes one", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width: 1180, height: 640 });
    await mountFixture(page, basePath);
    await page.evaluate(() => window.__fixture.mountPane());
    const tab = page.locator("#tasks");
    await tab.locator('[data-later-row="t-47"]').waitFor();
    const ids = () => tab.locator("[data-later-row]").evaluateAll((rows) => rows.map((row) => row.dataset.laterRow));
    expect(await ids()).toEqual(["t-47", "t-46", "c-44"]);
    expect(await tab.locator('[data-task-view="later"]').getAttribute("aria-pressed")).toBe("true");
    expect(await tab.locator(".task-filters").isVisible()).toBe(false);
    expect((await tab.locator('[data-later-row="c-44"] .task-later-parent').textContent()).replace(/\s+/g, " "))
      .toContain("Sub-tasks on the task page");
    await shot(tab, "later-tab.png");

    await page.evaluate(() => document.querySelectorAll("#tasks [data-later-row]").forEach((row) => { row.__kept = true; }));
    await tab.locator('[data-later-promote="t-46"]').click();
    await tab.locator('[data-later-row="t-46"]').waitFor({ state: "detached" });
    expect(await ids()).toEqual(["t-47", "c-44"]);
    expect(await page.evaluate(() => [...document.querySelectorAll("#tasks [data-later-row]")].every((row) => row.__kept))).toBe(true);
    expect(await callsOf(page, "tasks.update")).toEqual([{ task_id: "t-46", later: false }]);

    await tab.locator('[data-task-view="board"]').click();
    await tab.locator(".task-filters").waitFor({ state: "visible" });
    const promotedCard = tab.locator('.task-card[data-task="t-46"]');
    await promotedCard.waitFor({ state: "attached" });
    expect(await promotedCard.count()).toBe(1);
    expect(errors).toEqual([]);
  }, { plugins: [deviceShim] });
}, 30_000);
