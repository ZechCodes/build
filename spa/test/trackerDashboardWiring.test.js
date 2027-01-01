/** @vitest-environment jsdom */
// Real pane, dashboard projection, cache, and change watcher wiring. Only the
// remote RPC is held open so every visible change has to come from cache.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { mountTasksPane } from "../src/core/trackerTasksPane.js";
import { resetChangeEvents } from "../src/core/changeEvents.js";
import { adoptBridgeSelection, adoptDeviceSession, knownDeviceContext, resetDeviceContexts } from "../src/core/deviceContexts.js";
import { selectAdapter } from "../src/core/bridgeApi/index.js";
import { createHttpRoutes } from "../src/core/httpRoutes.js";
import { openHttpSession } from "../src/core/httpSession.js";
import { readCached, writeCached } from "../src/core/localCache.js";
import { deviceModelsAddress } from "../src/core/settingsRecords.js";
import { rememberSubtaskSupport } from "../src/core/taskSubtaskSupport.js";
import manifest from "../../fixtures/api/http/resource-manifest.json";
import { fakeSession } from "./deviceSessionFixture.js";
import { tasksRecord, writeTaskRecord, writeTasksRecord } from "../src/core/trackerCache.js";
import { columns, comment, task } from "./trackerWireFixture.js";
import { called, holds, painted } from "./waits.js";

let pane;
let host;
const awaitPaint = (assertion) => painted(holds(assertion), host);

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = '<div id="tasks"></div>';
  host = document.querySelector("#tasks");
});

afterEach(() => {
  pane?.dispose();
  pane = null;
  resetDeviceContexts();
  resetChangeEvents();
});

it("wires a mounted tasks pane to cached dashboard tabs and live counts", async () => {
  const review = task({ id: "review", number: 7, title: "Review changes", status: "in_review" });
  await writeTasksRecord("dashboard-device", "dashboard-project", tasksRecord([review], columns()));
  pane = mountTasksPane(host, {
    deviceId: "dashboard-device",
    projectId: "dashboard-project",
    projectName: "Build",
    projectKey: "dashboard-project",
    callRpc: () => new Promise(() => {}),
    catalog: () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }),
  });

  await awaitPaint(() => expect(host.querySelector('[role="tabpanel"]')?.dataset.dashboardSection).toBe("needsYou"));
  await awaitPaint(() => expect(host.querySelector(".task-dashboard-title")?.textContent).toBe("Review changes"));
  expect(host.querySelector('[data-dashboard-tab="needsYou"] .task-dashboard-count').textContent).toBe("1");

  host.querySelector('[data-dashboard-tab="active"]').click();
  await awaitPaint(() => expect(host.querySelector('[role="tabpanel"]')?.dataset.dashboardSection).toBe("active"));
  expect(host.querySelector(".task-dashboard-empty")?.textContent).toBe("No one holds a task right now.");

  const assigned = task({ id: "assigned", number: 8, title: "Take a look", assignee: { kind: "user" } });
  await writeTasksRecord("dashboard-device", "dashboard-project", tasksRecord([assigned, review], columns()));
  await awaitPaint(() => expect(host.querySelector('[data-dashboard-tab="needsYou"] .task-dashboard-count')?.textContent).toBe("2"));
  host.querySelector('[data-dashboard-tab="needsYou"]').click();
  await awaitPaint(() => expect([...host.querySelectorAll(".task-dashboard-title")].map((one) => one.textContent))
    .toEqual(["Take a look", "Review changes"]));
  expect(host.querySelector('[data-dashboard-tab="active"] .task-dashboard-count')?.textContent).toBe("0");
  expect(host.querySelector('[data-dashboard-tab="backlog"] .task-dashboard-count')?.textContent).toBe("1");
});

it("moves a mounted task between Active groups when the cached feed changes", async () => {
  const held = task({ id: "task", number: 8, title: "Review the draft", assignee: { kind: "agent", agent_id: "agent-1" } });
  let feed = { items: [{ projectKey: "dashboard-project", agents: [{ id: "agent-1", working: false }] }] };
  await writeTasksRecord("dashboard-device", "dashboard-project", tasksRecord([held], columns()));
  pane = mountTasksPane(host, {
    deviceId: "dashboard-device",
    projectId: "dashboard-project",
    projectName: "Build",
    projectKey: "dashboard-project",
    callRpc: () => new Promise(() => {}),
    catalog: () => ({ providers: [] }),
    feed: () => feed,
  });

  await awaitPaint(() => expect(host.querySelector('[data-dashboard-tab="active"]')).not.toBeNull());
  host.querySelector('[data-dashboard-tab="active"]').click();
  await awaitPaint(() => expect(host.querySelector(".task-dashboard-group-title")?.textContent).toBe("Assigned"));
  expect(host.querySelector(".task-dashboard-detail")?.textContent).toContain("Backlog");

  feed = { items: [{ projectKey: "dashboard-project", agents: [{ id: "agent-1", working: true }] }] };
  pane.feedMoved();
  await awaitPaint(() => expect(host.querySelector(".task-dashboard-group-title")?.textContent).toBe("Working"));
  expect(host.querySelector(".task-dashboard-detail")?.textContent).toMatch(/^Working · /);

  feed = { items: [{ projectKey: "dashboard-project", agents: [{ id: "agent-1", working: false }] }] };
  pane.feedMoved();
  await awaitPaint(() => expect(host.querySelector(".task-dashboard-group-title")?.textContent).toBe("Assigned"));
});

it("keeps the project badge and distinguishes a review column from live work", async () => {
  const deviceId = "dashboard-device";
  const projectId = "dashboard-project";
  const project = { deviceId, id: projectId, projectKey: projectId, entity_id: "project-run", name: "Build" };
  const feed = { projects: [project], items: [{ ...project, agents: [{ id: "project-pin", working: true }] }] };
  const worker = task({ id: "work", assignee: { kind: "project_agent" } });
  const parent = task({ id: "parent", number: 2 });
  const child = task({ id: "child", number: 3, status: "in_review", links: { parent_task_id: parent.id } });
  await rememberSubtaskSupport(deviceId, { tasks: { listSubtasks: true } });
  await writeTasksRecord(deviceId, projectId, tasksRecord([worker, parent, child], columns()));
  pane = mountTasksPane(host, {
    deviceId, projectId, projectKey: projectId, projectName: project.name, feed: () => feed,
    callRpc: () => new Promise(() => {}), catalog: () => ({ providers: [] }),
  });
  await awaitPaint(() => expect(host.querySelector('[data-dashboard-tab="active"]')).not.toBeNull());
  host.querySelector('[data-dashboard-tab="active"]').click();
  const detail = id => host.querySelector(`[data-task="${id}"] .task-dashboard-detail`);
  await awaitPaint(() => expect(detail("parent")?.textContent).toBe("Sub-task #3 · In review"));
  expect(detail("work").textContent).toBe("Working · Agent Build Builder");
  expect(detail("work").querySelector(".task-avatar[aria-hidden=true] .identity-badge")).not.toBeNull();
});

it("repaints from cached sub-task support, with parent unread, progress and a direct link to the ask", async () => {
  const deviceId = "rollup-device";
  const projectId = "rollup-project";
  const parent = task({ project_id: projectId, id: "parent", number: 1, title: "The ask", subtasks: { required: 2, required_done: 1 },
    progress: {
      subtasks: { done: 1, total: 2, states: [{ status: "done" }, { status: "open" }] },
      dependents: { done: 0, total: 1, states: [{ status: "open", blocked: "this" }] },
      blockers: { done: 0, total: 1, states: [{ status: "in_progress" }] },
    } });
  const child = task({ project_id: projectId, id: "child", number: 2, title: "Review the draft", status: "in_review",
    links: { parent_task_id: parent.id }, assignee: { kind: "user" }, watched: true, unread_count: 3 });
  const later = task({ project_id: projectId, id: "later", number: 3, later: true });
  const writeList = (nextChild) => writeTasksRecord(deviceId, projectId, tasksRecord([parent, nextChild, later], columns()));
  await writeList(child);
  pane = mountTasksPane(host, {
    deviceId, projectId, projectName: "Build", projectKey: projectId,
    callRpc: () => new Promise(() => {}),
    catalog: () => ({ providers: [] }),
    feed: () => ({ items: [], workspaces: [] }),
  });

  const row = () => host.querySelector(".task-dashboard-row");
  const tab = (id) => host.querySelector(`[data-dashboard-tab="${id}"]`);
  await awaitPaint(() => expect(row()?.dataset.task).toBe(child.id));
  const childHref = row().querySelector(".task-dashboard-link").getAttribute("href");

  await rememberSubtaskSupport(deviceId, { tasks: { listSubtasks: true } });
  await awaitPaint(() => expect(row()?.dataset.task).toBe(parent.id));
  expect(host.querySelector("[data-task-show-subtasks]")).toBeNull();
  expect(tab("needsYou").textContent.trim()).toBe("Needs you1");
  expect(tab("active").textContent.trim()).toBe("Active1");
  expect(tab("backlog").textContent.trim()).toBe("Backlog0");
  expect(row().querySelector(".task-dashboard-link .task-unread")).toBeNull();
  const askLink = [...row().querySelectorAll("a")].find((link) => link.getAttribute("href") === childHref);
  expect(askLink.querySelector(".subtask-ask-title").textContent).toBe("Review the draft");
  expect(askLink.querySelector(".task-unread").textContent).toBe("3 unread");
  expect(askLink.parentElement.closest("a")).toBeNull();

  tab("active").click();
  await awaitPaint(() => expect(row()?.querySelector('[data-progress-kind="subtasks"] [role="progressbar"]')?.getAttribute("aria-valuetext")).toBe("Tasks: 1 of 2 done"));
  expect(row().dataset.task).toBe(parent.id);
  expect(row().querySelector('[data-progress-kind="subtasks"] .task-progress-count').textContent).toBe("1/2");
  const dependent = row().querySelector('[data-progress-kind="dependents"]');
  expect(dependent.querySelector('[data-progress-state="not-started"]')).toBeTruthy();
  expect(dependent.querySelector(".task-progress-count").textContent).toBe("0/1");
  expect(row().querySelector('[data-progress-kind="blockers"] [data-progress-state="under-way"]')).toBeTruthy();
  await writeList({ ...child, unread_count: 1 });
  await awaitPaint(() => expect(row()?.querySelector(".task-unread")?.textContent).toBe("1"));

  await rememberSubtaskSupport(deviceId, { tasks: {} });
  await awaitPaint(() => expect(tab("backlog").textContent.trim()).toBe("Backlog1"));
});

it("accounts for unread activity under a parent with 29 sub-tasks and three asks", async () => {
  const deviceId = "asks-device";
  const projectId = "asks-project";
  const parent = task({ id: "parent", number: 31, title: "Rebuild Do",
    watched: true, unread_count: 2, subtasks: { required: 29, required_done: 26, asks_open: 3 } });
  const placement = { parent_task_id: parent.id };
  const asking = [
    task({ id: "sync", number: 186, title: "Confirm the Mac sync scope",
      links: placement, assignee: { kind: "user" }, watched: true, unread_count: 1 }),
    task({ id: "rollout", number: 178, title: "Choose the Cloudflare rollout",
      links: placement, assignee: { kind: "user" }, watched: true, unread_count: 2 }),
    task({ id: "plan", number: 172, title: "Review the client plan",
      links: placement, assignee: { kind: "user" } }),
  ];
  const finished = Array.from({ length: 26 }, (_, index) => task({
    id: `finished-${index}`, number: 32 + index, status: "done", links: placement,
    watched: index === 0, unread_count: index === 0 ? 11 : 0,
  }));
  await writeTasksRecord(deviceId, projectId, tasksRecord([parent, ...asking, ...finished], columns()));
  await rememberSubtaskSupport(deviceId, { tasks: { listSubtasks: true } });
  pane = mountTasksPane(host, {
    deviceId, projectId, projectKey: projectId,
    callRpc: () => new Promise(() => {}), catalog: () => ({}), feed: () => ({ items: [] }),
  });
  const row = () => host.querySelector('[data-task="parent"]');
  const links = () => [...row()?.querySelectorAll("a[data-subtask-ask]") ?? []];
  await awaitPaint(() => expect(row()?.querySelectorAll("a")).toHaveLength(4));
  expect(row().querySelector(".task-progress-count").textContent).toBe("26/29");
  expect(row().querySelector(".task-dashboard-link .task-unread").textContent).toBe("2 unread");
  expect(links().map((link) => [
    link.dataset.subtaskAsk,
    link.querySelector(".subtask-ask-number").textContent,
    link.querySelector(".subtask-ask-title").textContent,
    link.querySelector(".task-unread")?.textContent ?? "",
  ])).toEqual([
    ["sync", "#186", "Confirm the Mac sync scope", "1 unread"],
    ["rollout", "#178", "Choose the Cloudflare rollout", "2 unread"],
    ["plan", "#172", "Review the client plan", ""],
  ]);
  expect(links().map((link) => link.querySelector(".subtask-ask-reason").textContent))
    .toEqual(asking.map(() => "Assigned to you"));
  expect(links().every((link) => !link.parentElement.closest("a") && link.href.includes(link.dataset.subtaskAsk))).toBe(true);

  const mention = comment({ id: "tc-01K5Z3", task_id: "sync", author: { kind: "agent", agent_id: "worker" },
    mentions_user: true, body: "Can you sign off on Message History?\nSee the full proposal below." });
  const { rememberNeedsYouRule } = await import("../src/core/needsYouRule.js");
  await rememberNeedsYouRule(deviceId, { tasks: { commentUserNotifies: true } });
  await writeTaskRecord(deviceId, projectId, "sync", { task: asking[0], timeline: [mention] });
  await awaitPaint(() => expect(links()[0]?.querySelector(".subtask-ask-reason")?.textContent)
    .toBe("Mentioned you · Assigned to you · Can you sign off on Message History?"));
});

const offer = {
  default_provider: "claude_adk",
  providers: [
    { id: "claude_adk", models: [
      { id: "opus", label: "Opus", supports_effort: true, efforts: ["high"] },
      { id: "sonnet", label: "Sonnet", supports_effort: false },
    ], efforts: ["low", "high"] },
    { id: "codex_app_server", models: [{ id: "gpt", label: "GPT", supports_effort: true }], efforts: ["medium"] },
  ],
};
const greeting = { api_version: "3.24.0", capabilities: ["bridge.epoch"], bridge_epoch: "epoch", journal_incarnation: "journal" };

async function catalogSession(transport, deviceId, models) {
  const selection = selectAdapter(greeting);
  if (transport === "WebRTC") {
    const adapter = selection.create((method, params) => method === "models.list" ? models(params) : Promise.resolve({}));
    return { session: { ...fakeSession(deviceId), call: adapter.call }, selection, adapter };
  }
  const endpoint = {
    identity: { deviceId },
    open: async () => ({ session_id: "session", opening_generation: "opening", greeting, transport: manifest.transport }),
    subscribe: async (_opening, listener) => {
      await listener({ event: "hello", data: { durable: false, recovery: "current_state_refresh", bridge_epoch: "epoch", opening_generation: "opening" } });
      return { binding: "stream", close() {} };
    },
    async request(_opening, route) {
      const result = route.path === "/v1/models" ? await models(route) : {};
      return { ok: true, bridge_epoch: "epoch", result };
    },
    close() {},
  };
  const session = await openHttpSession({ endpoint, routes: createHttpRoutes(manifest) });
  const adapter = session.installAdapter(selection);
  session.allowRefresh();
  return { session, selection, adapter };
}

const selectField = (field) => host.querySelector(`#task-new-${field}`);
const values = (field) => [...selectField(`choice-${field}`).options].map((option) => option.value);
const choose = (field, value) => {
  const select = selectField(field);
  select.value = value;
  select.dispatchEvent(new Event("change"));
};

function openSecondProjectComposer(context) {
  const projects = ["Build", "December Game Jam"].map((name, index) => ({
    id: `proj-${index + 1}`, name, projectKey: `${context.deviceId}|proj-${index + 1}`,
  }));
  const [, project] = projects;
  const callRpc = vi.fn(() => new Promise(() => {}));
  pane = mountTasksPane(host, {
    deviceId: context.deviceId, projectId: project.id, projectName: project.name, projectKey: project.projectKey,
    callRpc,
    catalog: () => context.modelCatalog(),
    feed: () => ({ projects, items: [], workspaces: [] }),
  });
  host.querySelector("[data-task-new]").click();
  expect(host.querySelector(".task-compose").getAttribute("aria-label")).toBe("File a task in December Game Jam");
  choose("assignee", "new_workspace");
  expect(selectField("isolation").selectedOptions[0].textContent).toBe("Inherit project setting");
  host.querySelector("[data-agent-choice-toggle]").click();
  expect(selectField("choice-provider").selectedOptions[0].textContent).toBe("Claude Code");
  return callRpc;
}

it.each(["WebRTC", "HTTPS"])("fills the second project's open New task model and effort menus over %s", async (transport) => {
  const { promise, resolve } = Promise.withResolvers();
  const models = vi.fn(() => promise);
  const deviceId = "menu-device";
  const { session, selection, adapter } = await catalogSession(transport, deviceId, models);
  const context = adoptDeviceSession(session);
  const callRpc = openSecondProjectComposer(context);
  expect(values("model")).toEqual([""]);
  expect(selectField("choice-model").selectedOptions[0].textContent).toBe("Harness default");
  const title = selectField("summary");
  title.value = "December Game Jam";
  title.dispatchEvent(new Event("input"));
  title.focus();

  adoptBridgeSelection(context, selection, adapter);
  await called(models);
  expect(models).toHaveBeenCalledOnce();
  expect(models.mock.calls[0][0]).toEqual(transport === "HTTPS"
    ? expect.objectContaining({ method: "GET", path: "/v1/models" })
    : undefined);
  resolve(offer);
  await awaitPaint(() => expect(values("model")).toEqual(["", "opus", "sonnet"]));
  expect((await readCached(deviceModelsAddress(deviceId)))?.value).toEqual(offer);
  expect(values("effort")).toEqual(["", "low", "high"]);
  expect(selectField("summary")).toBe(title);
  expect(title.value).toBe("December Game Jam");
  expect(document.activeElement).toBe(title);

  choose("choice-model", "opus");
  expect(values("effort")).toEqual(["", "high"]);
  choose("choice-effort", "high");
  choose("choice-provider", "codex_app_server");
  expect(values("model")).toEqual(["", "gpt"]);
  expect(values("effort")).toEqual(["", "medium"]);
  expect(selectField("choice-model").value).toBe("");
  expect(selectField("choice-effort").value).toBe("");

  choose("choice-model", "gpt");
  choose("choice-effort", "medium");
  host.querySelector("[data-compose-file]").click();
  await called(callRpc, () => callRpc.mock.calls.some(([method]) => method === "tasks.create"));
  expect(callRpc).toHaveBeenCalledWith("tasks.create", expect.objectContaining({
    project_id: "proj-2",
    assignee: { kind: "new_workspace", provider: "codex_app_server", model: "gpt", effort: "medium" },
  }));
});

it("shows the cached harness catalog when the device has no session", async () => {
  const context = knownDeviceContext("menu-device");
  await writeCached(deviceModelsAddress(context.deviceId), offer);
  openSecondProjectComposer(context);
  await awaitPaint(() => expect(values("model")).toEqual(["", "opus", "sonnet"]));
  expect(values("effort")).toEqual(["", "low", "high"]);
});
