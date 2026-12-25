// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task } from "./trackerWireFixture.js";

const deviceId = "dev-1";
const projectId = "proj-1";
const taskId = "task-1";
const projectKey = "dev-1|proj-1";
const storedTask = task({ id: taskId, project_id: projectId, title: "Ship the header", priority: "high", labels: ["ui"] });
let host, view, cache, content, call, feed, fence;

async function publish(changes = {}) {
  const address = cache.taskAddress(deviceId, projectId, taskId);
  const contentRead = await content.captureTaskContentRead(address, { revalidate: "full" });
  return cache.writeTaskRecord(deviceId, projectId, taskId, { task: { ...storedTask, ...changes }, timeline: [] }, { contentRead });
}

const query = (selector) => host.querySelector(selector);
const info = () => document.querySelector("#task-info-scrim [role=dialog]");

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/trackerCache.js");
  content = await import("../src/core/taskContentAuthority.js");
  fence = await import("../src/core/taskMutationFence.js");
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  host = document.body.appendChild(document.createElement("div"));
  await publish();
  feed = {};
  let initialGet = true;
  call = vi.fn((method) => {
    if (method === "tasks.get" && initialGet) {
      initialGet = false;
      return Promise.resolve({ task: storedTask, timeline: [] });
    }
    return new Promise(() => {});
  });
  view = mountTaskPage(host, { deviceId, projectId, taskId, projectKey,
    callRpc: call, feed: () => feed, catalog: () => ({ providers: [] }) });
  await vi.waitFor(() => expect(query("h1")?.textContent).toBe(storedTask.title));
  await vi.waitFor(() => expect(call.mock.calls.some(([method]) => method === "tasks.get")).toBe(true));
});

afterEach(async () => {
  view?.dispose();
  host?.remove();
  await vi.waitFor(() => expect(info()).toBeNull());
});

it("keeps an open status menu and the keyboard's focused item on a cache update", async () => {
  const opener = query("[data-task-status-chip]");
  expect(opener).not.toBeNull();
  opener.click();
  const menu = opener.parentElement.querySelector("[role=menu]");
  const item = menu.querySelector("[data-action=in_review]");
  item.focus();
  await publish({ title: "Updated elsewhere", status: "in_review", labels: ["new"] });
  await vi.waitFor(() => expect(opener.getAttribute("aria-label")).toBe("Status: In review"));
  expect(query("[data-task-status-chip]")).toBe(opener);
  expect(opener.parentElement.querySelector("[role=menu]")).toBe(menu);
  expect(menu.querySelector("[data-action=in_review]")).toBe(item);
  expect(item.getAttribute("aria-checked")).toBe("true");
  expect(document.activeElement).toBe(item);
  expect(opener.getAttribute("aria-expanded")).toBe("true");
});

it("keeps the modal, label draft and caret through a cache publication", async () => {
  const opener = query("[data-task-more]");
  expect(opener).not.toBeNull();
  opener.click();
  query("[data-action=info]").click();
  const dialog = info();
  expect(dialog).not.toBeNull();
  const field = dialog.querySelector("#task-labels");
  field.focus();
  field.value = "needs triage";
  field.setSelectionRange(2, 6);
  await publish({ title: "Updated elsewhere", priority: "urgent", labels: ["ui", "new"] });
  await vi.waitFor(() => expect(dialog.querySelector("#task-priority").value).toBe("urgent"));
  expect(info()).toBe(dialog);
  expect(dialog.querySelector("#task-labels")).toBe(field);
  expect(document.activeElement).toBe(field);
  expect([field.value, field.selectionStart, field.selectionEnd]).toEqual(["needs triage", 2, 6]);
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(info()).toBeNull());
  expect(document.activeElement).toBe(opener);
});

it("keeps the assignee picker note and focus when its cached roster changes", async () => {
  const opener = query("[data-task-assign]");
  opener.click();
  const picker = document.querySelector("#task-assign-scrim [role=dialog]");
  const note = picker.querySelector("#task-assign-note");
  note.focus();
  note.value = "Keep this draft";
  note.setSelectionRange(1, 7);
  note.dispatchEvent(new Event("input"));
  await publish({ title: "Updated elsewhere", labels: ["new"] });
  feed = {
    workspaces: [{ id: "ws-1", workspace_id: "ws-1", projectKey, name: "New workspace", entity_id: "run-1" }],
    items: [{ kind: "branch", projectKey, run_id: "run-1", agents: [{ id: "agent-1", ordinal: 1 }] }],
  };
  view.feedMoved();
  expect([...picker.querySelectorAll("option")].some((option) => option.value === "agent:agent-1")).toBe(true);
  await vi.waitFor(() => expect(query("h1").textContent).toBe("Updated elsewhere"));
  expect(query("[data-task-assign]")).toBe(opener);
  expect(document.querySelector("#task-assign-scrim [role=dialog]")).toBe(picker);
  expect(picker.querySelector("#task-assign-note")).toBe(note);
  expect(document.activeElement).toBe(note);
  expect([note.value, note.selectionStart, note.selectionEnd]).toEqual(["Keep this draft", 1, 7]);
});

it("publishes accepted status to the cache while the follow-up read is still pending", async () => {
  const updated = { ...storedTask, status: "done", updated_at: "2026-12-10T16:00:00Z" };
  call.mockImplementation((method) => method === "tasks.update"
    ? Promise.resolve({ task: updated })
    : new Promise(() => {}));
  const opener = query("[data-task-status-chip]");
  opener.click();
  opener.parentElement.querySelector("[data-action=done]").click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("tasks.update", { task_id: taskId, status: "done" }));
  await vi.waitFor(async () => {
    expect(document.querySelector("#notices")?.textContent || "").toBe("");
    const record = await cache.readTaskRecord(deviceId, projectId, taskId);
    expect(record.task.status).toBe("done");
  });
  await vi.waitFor(() => expect(opener.getAttribute("aria-label")).toBe("Status: Done"));
});

it("dismisses the nested picker before Task info and restores both openers", async () => {
  const more = query("[data-task-more]");
  more.click();
  query("[data-action=info]").click();
  const dialog = info();
  const assign = dialog.querySelector("[data-task-info-assign]");
  assign.click();
  const picker = document.querySelector("#task-assign-scrim [role=dialog]");
  const note = picker.querySelector("#task-assign-note");
  note.focus();
  note.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(picker.isConnected).toBe(false));
  expect(info()).toBe(dialog);
  expect(document.activeElement).toBe(assign);
  assign.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await vi.waitFor(() => expect(info()).toBeNull());
  expect(document.activeElement).toBe(more);
});

it("shows up to three prerequisite links and the cached dependent count", async () => {
  expect(query(".task-page-links")).toBeNull();
  await publish({
    dependencies: {
      waiting_on: [2, 3, 4, 5, 6].map((number) => ({ task_id: `task-${number}`, number, title: `Task ${number}` })),
      blocks_count: 8,
    },
  });
  await vi.waitFor(() => expect(query(".task-page-links")?.textContent).toContain("Blocks 8"));
  const links = [...query(".task-page-links").querySelectorAll("a")];
  expect(links.map((link) => link.textContent)).toEqual(["#2", "#3", "#4"]);
  expect(links[0].getAttribute("href")).toBe("#/device/dev-1/project/proj-1/tasks/task-2");
  expect(query("[aria-label='2 more prerequisites']").textContent).toBe("+2");
});

const pending = () => fence.taskMutationsPendingFor({ deviceId, projectId }, taskId);

function controlWrites() {
  let serverTask = storedTask;
  const writes = [];
  call.mockImplementation((method, params) => {
    if (method === "tasks.get") return Promise.resolve({ task: serverTask, timeline: [] });
    if (method !== "tasks.update") return Promise.resolve({});
    return new Promise((resolve, reject) => {
      writes.push({ params, reject, accept() {
        const { task_id: _taskId, ...patch } = params;
        serverTask = { ...serverTask, ...patch, updated_at: new Date().toISOString() };
        resolve({ task: serverTask });
      } });
    });
  });
  return writes;
}

function openMetadata() {
  query("[data-task-more]").click();
  query("[data-action=info]").click();
  return info();
}

function changeMetadata(dialog, field, value) {
  const select = dialog.querySelector(`#task-${field}`);
  expect(select.disabled).toBe(false);
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function addLabel(dialog, label) {
  const field = dialog.querySelector("#task-labels");
  expect(field.disabled).toBe(false);
  field.value = label;
  field.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

it("paints queued edits from the cache immediately and sends them in order under the task fence", async () => {
  const writes = controlWrites();
  const observations = [];
  const stop = fence.subscribeTaskMutations(deviceId, ({ task }) => {
    if (task?.taskId === taskId) observations.push(task.pending);
  });
  try {
    const dialog = openMetadata();
    changeMetadata(dialog, "priority", "low");
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    changeMetadata(dialog, "status", "done");
    addLabel(dialog, "extra");
    await vi.waitFor(async () => {
      const record = await cache.readTaskRecord(deviceId, projectId, taskId);
      expect(record.task).toMatchObject({ priority: "low", status: "done", labels: ["ui", "extra"] });
      expect(query("[data-task-status-chip]").getAttribute("aria-label")).toBe("Status: Done");
      expect(query('button[aria-label="Label: extra"]')).not.toBeNull();
    });
    expect(writes.map(({ params }) => params)).toEqual([{ task_id: taskId, priority: "low" }]);
    expect(pending()).toBeGreaterThan(0);

    writes[0].accept();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1].params).toEqual({ task_id: taskId, status: "done" });
    expect(pending()).toBeGreaterThan(0);
    expect(query('button[aria-label="Label: extra"]')).not.toBeNull();

    writes[1].accept();
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2].params).toEqual({ task_id: taskId, labels: ["ui", "extra"] });
    expect(pending()).toBeGreaterThan(0);
    writes[2].accept();
    await vi.waitFor(() => expect(pending()).toBe(0));
    expect(observations.filter((count) => count === 0)).toHaveLength(1);
    expect(observations.at(-1)).toBe(0);
    expect((await cache.readTaskRecord(deviceId, projectId, taskId)).task)
      .toMatchObject({ priority: "low", status: "done", labels: ["ui", "extra"] });
  } finally {
    stop();
  }
});

it("removes a refused label edit without reviving it in the following label write", async () => {
  const writes = controlWrites();
  const dialog = openMetadata();
  addLabel(dialog, "refused");
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  addLabel(dialog, "saved");
  await vi.waitFor(() => expect(query('button[aria-label="Label: saved"]')).not.toBeNull());
  writes[0].reject(new Error("Label refused"));
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].params).toEqual({ task_id: taskId, labels: ["ui", "saved"] });
  await vi.waitFor(() => expect(query('button[aria-label="Label: refused"]')).toBeNull());
  expect(document.querySelector("#notices").textContent).toContain("Could not set the labels");
  writes[1].accept();
  await vi.waitFor(() => expect(pending()).toBe(0));
  expect((await cache.readTaskRecord(deviceId, projectId, taskId)).task.labels).toEqual(["ui", "saved"]);
});

describe("the task's level", () => {
  const levelButton = () => query("[data-level-bell]");
  const setSupport = async (supported) => (await import("./alertsFixture.js")).cacheAlertSupport(deviceId, supported);
  const sentLevels = () => call.mock.calls.filter(([method]) => method === "tasks.set_level").map(([, params]) => params);

  it("replaces Watch, and shows the pick before the device answers", async () => {
    const { adoptDeviceSession } = await import("../src/core/deviceContexts.js");
    adoptDeviceSession({ deviceId, call });
    await setSupport(true);
    await publish({ level: "messages", watched: true });
    await vi.waitFor(() => expect(levelButton()?.getAttribute("aria-label")).toBe("Notify me about: Messages & Alerts"));
    expect(query("[data-task-watch], .rail-watch")?.hidden ?? true).toBe(true);
    levelButton().click();
    query('[data-action="level:muted"]').click();
    await vi.waitFor(() => expect(levelButton().getAttribute("aria-label")).toBe("Notify me about: Escalations Only"));
    await vi.waitFor(() => expect(sentLevels()).toEqual([{ task_id: taskId, level: "muted" }]));
  });

  it("is the level's own bell alone, over a menu that says what it sets (#506)", async () => {
    await setSupport(true);
    await publish({ level: "messages", watched: true });
    const bells = () => [...levelButton().querySelectorAll("svg")].map((svg) => svg.classList[1]);
    await vi.waitFor(() => expect(levelButton()?.title).toBe("Notify me about: Messages & Alerts"));
    const standing = levelButton();
    expect([bells(), standing.textContent.trim()]).toEqual([["lucide-bell"], ""]);
    expect(query("[data-level-menu] .menu-group-title").textContent).toBe("Notify me about");
    for (const [level, label, bell] of [["alerts", "Alerts Only", "lucide-bell-alert"], ["muted", "Escalations Only", "lucide-bell-off"]]) {
      await publish({ level, watched: level !== "muted" });
      await vi.waitFor(() => expect(levelButton().title).toBe(`Notify me about: ${label}`));
      expect(bells()).toEqual([bell]);
      expect(query(`[data-action="level:${level}"] svg`).classList[1]).toBe(bell);
    }
    expect(levelButton()).toBe(standing);
  });

  /** Open the page again by its link after a fresh load: nothing is in memory,
   *  and the device's support is only in the cache. */
  async function reopen() {
    view.dispose();
    host.replaceChildren();
    vi.resetModules();
    const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
    const seen = [];
    const watchShows = () => { const watch = query(".rail-watch"); return Boolean(watch && !watch.hidden); };
    const observer = new MutationObserver(() => seen.push(watchShows()));
    observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
    view = mountTaskPage(host, { deviceId, projectId, taskId, projectKey, callRpc: () => new Promise(() => {}), feed: () => feed, catalog: () => ({ providers: [] }) });
    return { watchEverShown: () => seen.some(Boolean), stop: () => observer.disconnect() };
  }

  it("shows on a page opened by its link, with Watch never drawn first (#506)", async () => {
    await setSupport(true);
    await publish({ level: "alerts", watched: true });
    const opened = await reopen();
    await vi.waitFor(() => expect(levelButton()?.title).toBe("Notify me about: Alerts Only"));
    expect(opened.watchEverShown()).toBe(false);
    opened.stop();
  });

  it("takes Watch's place when a device's first greeting says it keeps levels (#506)", async () => {
    await publish({ level: "messages", watched: true });
    const opened = await reopen();
    opened.stop();
    await vi.waitFor(() => expect(query(".rail-watch")?.hidden).toBe(false));
    await setSupport(true);
    await vi.waitFor(() => expect(levelButton()?.title).toBe("Notify me about: Messages & Alerts"));
    expect(query(".rail-watch").hidden).toBe(true);
  });

  it("keeps Watch on an older device", async () => {
    await setSupport(false);
    await publish({ watched: true });
    await vi.waitFor(() => expect(query(".rail-watch").hidden).toBe(false));
    expect(levelButton() === null || Boolean(levelButton().closest("[hidden]"))).toBe(true);
  });
});
