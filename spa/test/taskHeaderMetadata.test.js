// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task } from "./trackerWireFixture.js";

const deviceId = "dev-1";
const projectId = "proj-1";
const taskId = "task-1";
const projectKey = "dev-1|proj-1";
const storedTask = task({ id: taskId, project_id: projectId, title: "Ship the header", priority: "high", labels: ["ui"] });
let host, view, cache, content, call, feed;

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
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  host = document.body.appendChild(document.createElement("div"));
  await publish();
  feed = {};
  call = vi.fn(() => new Promise(() => {}));
  view = mountTaskPage(host, { deviceId, projectId, taskId, projectKey,
    callRpc: call, feed: () => feed, catalog: () => ({ providers: [] }) });
  await vi.waitFor(() => expect(query("h1")?.textContent).toBe(storedTask.title));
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
