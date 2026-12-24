// @vitest-environment jsdom
// #1667: what the shell's inbox view hands the Inbox it stands (#1666). The
// Inbox narrows by machine and marks the chosen conversation itself, so the
// view passes the feed whole, the picker's machine beside it, and the key of
// the conversation the host shows, null included. The component is recorded
// here at its boundary; its own behaviour is #1666's to test.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "contract-device";
const OTHER = "contract-other";
const WAIT = { timeout: 5000, interval: 20 };
const address = (deviceId, kind) => ({ deviceId, entityId: "", kind });
const project = (deviceId, id) => ({ id, project_id: id, name: id, deviceId, projectKey: `${deviceId}/${id}` });
const workspace = (deviceId, id, projectId) => ({ id, project_id: projectId, name: id, deviceId,
  projectKey: `${deviceId}/${projectId}`, workspaceKey: `${deviceId}/${id}`, status: "ready",
  session_started_ms: 1, last_activity_ms: 2 });

const inbox = { options: null, updates: [] };
vi.mock("../src/core/conversationInbox.js", () => ({
  createConversationInbox: (options) => {
    inbox.options = options;
    return { update: (state) => { inbox.updates.push(state); return null; }, closeMenus: () => {}, dispose: () => {} };
  },
}));
const openConversation = vi.fn();
const chosen = { key: null, listeners: new Set() };
// The rest of the host stays real: the shell's other modules read it as they load.
vi.mock("../src/core/conversationHost.js", async (original) => ({
  ...(await original()),
  openConversation: (...args) => openConversation(...args),
  selectedConversationKey: () => chosen.key,
  subscribeConversation: (listener) => {
    chosen.listeners.add(listener);
    return () => chosen.listeners.delete(listener);
  },
}));
const mountInboxSearch = vi.fn();
vi.mock("../src/core/toolbar.js", async (original) => ({ ...(await original()), mountInboxSearch: (...args) => mountInboxSearch(...args) }));

let modules;
const lastUpdate = () => inbox.updates.at(-1);

beforeEach(async () => {
  vi.resetModules();
  inbox.options = null;
  inbox.updates.length = 0;
  chosen.key = null;
  chosen.listeners.clear();
  vi.clearAllMocks();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, selectedDeviceId: DEVICE, deviceFilter: [],
    devices: [{ id: DEVICE, name: "Laptop", status: "online" }, { id: OTHER, name: "Tower", status: "online" }] });
  modules = {
    App,
    cache: await import("../src/core/localCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    contexts: await import("../src/core/deviceContexts.js"),
    filter: await import("../src/core/deviceFilter.js"),
  };
  for (const deviceId of [DEVICE, OTHER]) {
    await modules.cache.writeCached(address(deviceId, "projects"), [project(deviceId, "alpha")]);
    await modules.cache.writeCached(address(deviceId, "workspaces"), [workspace(deviceId, `work-${deviceId}`, "alpha")]);
    await modules.cache.writeCached(address(deviceId, "feed"), { items: [], runs: [] });
  }
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(lastUpdate()?.feed.workspaces).toHaveLength(2), WAIT);
});

afterEach(() => {
  modules?.inboxView.unmountInboxList();
  modules?.taskFeed.stopFeed();
  modules?.filter.resetDeviceFilterCache();
  modules?.contexts.resetDeviceContexts();
});

it("hands the feed over whole, with the picker's machine beside it", async () => {
  expect(lastUpdate().deviceFilter).toEqual([]);
  modules.App.deviceFilter = [OTHER];
  modules.inboxView.inboxListRouteChanged();
  const state = lastUpdate();
  expect(state.deviceFilter).toEqual([OTHER]);
  expect(state.feed.workspaces.map((row) => row.deviceId).sort()).toEqual([DEVICE, OTHER].sort());
  expect(state.feed.projects.map((row) => row.deviceId).sort()).toEqual([DEVICE, OTHER].sort());
  expect(Array.isArray(state.feed.tasks)).toBe(true);
});

it("names the conversation the host shows, and says so when it shows none", () => {
  expect(Object.hasOwn(lastUpdate(), "activeKey")).toBe(true);
  expect(lastUpdate().activeKey).toBeNull();
  const before = inbox.updates.length;
  chosen.key = "task:t-7";
  for (const listener of chosen.listeners) listener();
  expect(inbox.updates.length).toBeGreaterThan(before);
  expect(lastUpdate().activeKey).toBe("task:t-7");
  chosen.key = null;
  for (const listener of chosen.listeners) listener();
  expect(lastUpdate().activeKey).toBeNull();
});

it("opens a row's conversation through the host and leaves the page where it stands", () => {
  const row = { key: "task:t-7", kind: "trackerTask", route: { name: "trackerTask", deviceId: DEVICE, taskId: "t-7" } };
  const hash = location.hash;
  inbox.options.open(row);
  expect(openConversation).toHaveBeenCalledWith(row);
  expect(modules.App.route).toEqual({ name: "inbox" });
  expect(location.hash).toBe(hash);
  inbox.options.open(undefined);
  expect(openConversation).toHaveBeenCalledTimes(1);
});

it("gives the Inbox the shell's search and a way to change the machine shown", async () => {
  const anchor = document.createElement("button");
  inbox.options.mountSearch(anchor);
  expect(mountInboxSearch).toHaveBeenCalledWith(anchor);
  inbox.options.onDeviceFilter([OTHER]);
  await vi.waitFor(() => expect(modules.App.deviceFilter).toEqual([OTHER]), WAIT);
  await vi.waitFor(() => expect(lastUpdate().deviceFilter).toEqual([OTHER]), WAIT);
});
