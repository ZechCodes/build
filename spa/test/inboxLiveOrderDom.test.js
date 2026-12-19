// @vitest-environment jsdom
// The mounted Inbox retains capture drafts and updates watched conversations from cache.
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "inbox-live-device";
const NOW = Date.parse("2026-10-16T12:00:00Z");
const WAIT = { timeout: 5000, interval: 20 };
const address = (kind) => ({ deviceId: DEVICE, entityId: "", kind });
const project = (id, name) => ({ id, project_id: id, name, deviceId: DEVICE, projectKey: `${DEVICE}/${id}` });
const workspace = (id, projectId, startMs, lastMs) => ({ id, project_id: projectId, name: id,
  deviceId: DEVICE, projectKey: `${DEVICE}/${projectId}`, workspaceKey: `${DEVICE}/${id}`,
  status: "ready", session_started_ms: startMs, last_activity_ms: lastMs });
const projects = [project("alpha", "Alpha"), project("zulu", "Zulu")];
let modules;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }],
    selectedDeviceId: DEVICE, deviceFilter: null });
  modules = {
    cache: await import("../src/core/localCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    contexts: await import("../src/core/deviceContexts.js"),
  };
  await modules.cache.writeCached(address("projects"), projects);
});

afterEach(() => {
  modules?.inboxView.unmountInboxList();
  modules?.taskFeed.stopFeed();
  modules?.contexts.resetDeviceContexts();
  vi.useRealTimers();
});

async function boot(view, rows, captures = []) {
  await modules.cache.writeCached(address("workspaces"), rows);
  await modules.cache.writeCached(address("feed"), { items: captures, runs: [] });
  modules.inboxView.setInboxView(view);
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(captureRow()).not.toBeNull(), WAIT);
}

const capture = (over = {}) => ({ kind: "capture", capture_id: "draft-capture", title: "Keep my draft",
  deviceId: DEVICE, project_id: "zulu", projectKey: `${DEVICE}/zulu`, state: "routed",
  routing: { project_id: "zulu", kind: "branch", target_id: "build/captured" },
  created_at: new Date(NOW).toISOString(), ...over });
const captureRow = () => document.querySelector('[data-key="capture:draft-capture"]');
const branchField = () => captureRow()?.querySelector("[data-reroute-branch]");
async function openBranch(projectId = "zulu") {
  if (!captureRow()?.querySelector(".reroute-menu")) captureRow().querySelector("[data-capture-reroute]").click();
  await vi.waitFor(() => expect(captureRow()?.querySelector(`[data-reroute-branch-open="${projectId}"]`)).not.toBeNull(), WAIT);
  captureRow().querySelector(`[data-reroute-branch-open="${projectId}"]`).click();
  await vi.waitFor(() => expect(branchField()?.dataset.rerouteBranch).toBe(projectId), WAIT);
  return branchField();
}

it("keeps destination drafts separate across face and rail remounts", async () => {
  await boot("projects", [], [capture()]);
  const zulu = await openBranch();
  zulu.value = "build/zulu-draft";
  zulu.dispatchEvent(new Event("input", { bubbles: true }));
  const alpha = await openBranch("alpha");
  expect(alpha.value).toBe("");
  alpha.value = "build/alpha-draft";
  alpha.dispatchEvent(new Event("input", { bubbles: true }));
  await openBranch("zulu");
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/zulu-draft"), WAIT);
  modules.inboxView.setInboxView("inbox");
  expect(branchField()).toBeUndefined();
  modules.inboxView.setInboxView("projects");
  expect(branchField().value).toBe("build/zulu-draft");

  // Teardown flushes the last edits into build-ui. A fresh controller restores
  // the saved draft even though the field and all draft observers were removed.
  modules.inboxView.unmountInboxList();
  modules.inboxView.mountInboxList();
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/zulu-draft"), WAIT);
  await openBranch("alpha");
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/alpha-draft"), WAIT);
});

it("keeps a capture's branch draft on its original device", async () => {
  await boot("projects", [], [capture()]);
  const original = await openBranch();
  original.value = "build/original-device";
  original.dispatchEvent(new Event("input", { bubbles: true }));
  const otherDevice = "other-inbox-device";
  const { App } = await import("../src/app.js");
  App.devices.push({ id: otherDevice, name: "Other", status: "online" });
  await modules.cache.writeCached({ ...address("projects"), deviceId: otherDevice },
    projects.map((row) => ({ ...row, deviceId: otherDevice, projectKey: `${otherDevice}/${row.id}` })));
  await modules.cache.writeCached({ ...address("feed"), deviceId: otherDevice }, { items: [capture({
    deviceId: otherDevice, projectKey: `${otherDevice}/zulu`, title: "Other device capture",
  })], runs: [] });
  App.deviceFilter = otherDevice;
  await modules.taskFeed.startFeed();
  await vi.waitFor(() => expect(captureRow()?.textContent).toContain("Other device capture"), WAIT);
  await vi.waitFor(() => expect(branchField()?.value).toBe(""), WAIT);
  branchField().value = "build/other-device";
  branchField().dispatchEvent(new Event("input", { bubbles: true }));
  App.deviceFilter = DEVICE;
  modules.taskFeed.deliverFeed();
  await vi.waitFor(() => expect(branchField()?.value).toBe("build/original-device"), WAIT);
});

it("keeps the selected chat visible until five seconds after leaving, across read pushes and returns", async () => {
  const { App } = await import("../src/app.js");
  // The row marked current is the conversation the shell stands, not the
  // page's route alone (#1667): the page's route asks the shell for its chat.
  const shell = await import("../src/core/shell.js");
  const choose = (agent) => {
    App.route = { name: "workspace", workspaceId: "work", projectId: "zulu", deviceId: DEVICE, agent };
    shell.standShell(App.route);
    modules.inboxView.inboxListRouteChanged();
  };
  onTestFinished(() => shell.stopShell());
  const feed = count => ({ items: [{ kind: "branch", entity_id: "run", project_id: "zulu",
    projectKey: DEVICE + "/zulu", deviceId: DEVICE, agents: [{ id: "reader", watched: true, unread_count: count }] }] });
  await modules.cache.writeCached(address("workspaces"), [{ ...workspace("work", "zulu", NOW, NOW), entity_id: "run" }]);
  await modules.cache.writeCached(address("feed"), feed(1));
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  const row = () => document.querySelector("[data-inbox-group=unread] .conversation-row");
  await vi.waitFor(() => expect(row()).not.toBeNull(), WAIT);
  choose("reader");
  expect(row().querySelector("button").getAttribute("aria-current")).toBe("page");
  await modules.cache.writeCached(address("feed"), feed(0));
  await vi.waitFor(() => expect(row().querySelector(".conversation-count")).toBeNull(), WAIT);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(row()).not.toBeNull();
  choose("other");
  await vi.advanceTimersByTimeAsync(4999);
  choose("reader");
  await vi.advanceTimersByTimeAsync(5001);
  expect(row()).not.toBeNull();
  choose("other");
  await vi.advanceTimersByTimeAsync(4999);
  expect(row()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(row()).toBeNull();
  document.querySelector("[data-inbox-group=idle] button").click();
  expect(document.querySelectorAll(".conversation-row")).toHaveLength(1);
});

it("moves a visible message's clock on from Now to minutes without a cache update", async () => {
  const minuteOld = new Date(2026, 9, 17).getTime();
  const last = minuteOld - 60000;
  vi.setSystemTime(minuteOld - 10000);
  await modules.cache.writeCached(address("workspaces"), [{ ...workspace("work", "zulu", NOW, NOW), entity_id: "run" }]);
  await modules.cache.writeCached(address("feed"), { items: [{ kind: "branch", entity_id: "run", project_id: "zulu",
    projectKey: DEVICE + "/zulu", deviceId: DEVICE, agents: [{ id: "reader", watched: true, unread_count: 1, last_message_at: last }] }] });
  modules.inboxView.setInboxView("inbox");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
  const label = () => document.querySelector("#group-unread time")?.textContent;
  await vi.waitFor(() => expect(label()).toBeDefined(), WAIT);
  expect(label()).toBe("Now");
  await vi.advanceTimersByTimeAsync(minuteOld - Date.now() - 1);
  expect(label()).toBe("Now");
  await vi.advanceTimersByTimeAsync(1);
  expect(label()).toBe("1m");
});
