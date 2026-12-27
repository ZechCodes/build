// @vitest-environment jsdom
// The watched agent rows paint from the real cache and update with feed pushes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { offered } from "./fixtures/inboxFilterControls.js";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
let App, writeCached, startFeed, stopFeed, dropFeedDevice, mountInboxList, unmountInboxList, setInboxView;
let resetDeviceContexts, stampRow;
const deviceId = "rows-103-device";
const projectKey = `${deviceId}/project-1`;
const address = (kind, entityId = "") => ({ deviceId, entityId, kind });
const rows = () => [...document.querySelectorAll("#inbox-list .inbox-entry")];
const agent = (id, over = {}) => ({ id, watched: true, working: false, unread_count: 0, ...over });

async function seed() {
  const now = Date.now();
  const project = { id: "project-1", project_id: "project-1", name: "Payments", entity_id: "run-p",
    session_started_ms: now - 60_000, last_activity_ms: now - 60_000, deviceId, projectKey };
  const workspace = { id: "workspace-1", project_id: "project-1", name: "Checkout flow", status: "ready",
    entity_id: "run-1", can_finish: true, work_summary: { pushes: 1, behind: 0, additions: 12, deletions: 3 },
    session_started_ms: now - 120_000, last_activity_ms: now - 60_000,
    deviceId, projectKey, workspaceKey: `${deviceId}/workspace-1` };
  const workspaceRun = { kind: "branch", run_id: "run-1", project_id: "project-1", deviceId, projectKey, agents: [
    agent("a", { working: true, unread_count: 2 }),
    agent("b", { working: true, unread_count: 5, watched: false }),
    agent("c", { unread_count: 1 }),
  ] };
  const projectRun = { kind: "branch", run_id: "run-p", project_id: "project-1", deviceId, projectKey,
    session_started_ms: now - 90_000, last_activity_ms: now - 30_000,
    agents: [agent("project-agent", { unread_count: 4 })] };
  await writeCached(address("feed"), { items: [workspaceRun, projectRun], runs: [], projects: [project], workspaces: [workspace] });
  await writeCached(address("projects"), [project]);
  await writeCached(address("workspaces"), [workspace]);
  return { projectRun };
}

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  ({ App } = await import("../src/app.js"));
  ({ writeCached } = await import("../src/core/localCache.js"));
  ({ startFeed, stopFeed, dropFeedDevice } = await import("../src/core/taskFeed.js"));
  ({ mountInboxList, unmountInboxList, setInboxView } = await import("../src/core/inboxView.js"));
  ({ resetDeviceContexts } = await import("../src/core/deviceContexts.js"));
  ({ stampRow } = await import("../src/core/feedMerge.js"));
  resetDeviceContexts();
  App.route = { name: "inbox" };
  App.devices = [{ id: deviceId, name: "Laptop", status: "online" }];
  App.selectedDeviceId = deviceId;
  App.deviceFilter = null;
  setInboxView("inbox");
});

afterEach(() => {
  unmountInboxList();
  stopFeed();
  dropFeedDevice(deviceId);
  resetDeviceContexts();
});

describe("#103 inbox rows, from the cache", () => {
  it("clears filters without reopening Unread and shows each watched agent when expanded", async () => {
    await seed();
    mountInboxList();
    await startFeed();
    const chats = () => [...document.querySelectorAll('.conversation-row[data-kind="chat"]')];
    await vi.waitFor(() => expect(chats()).toHaveLength(3));
    expect(rows()).toHaveLength(0);
    expect(chats().map(row => row.querySelector(".conversation-count").textContent).sort()).toEqual(["1", "2", "4"]);
    const filter = document.querySelector('[data-inbox-filter="kind"]');
    filter.value = "task";
    filter.dispatchEvent(new Event("change"));
    expect(chats()).toHaveLength(0);
    expect(document.querySelector(".conversation-banner").textContent).toContain("7 unread messages are not shown");
    const heading = document.querySelector("[data-inbox-group=unread] button");
    heading.click();
    document.querySelector("[data-inbox-clear]").click();
    expect(filter.value).toBe("");
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(chats()).toHaveLength(0);
    heading.click();
    expect(chats()).toHaveLength(3);
  });

  it("regroups one agent on its cached read push", async () => {
    const { projectRun } = await seed();
    mountInboxList();
    await startFeed();
    const count = () => document.querySelectorAll(".conversation-row").length;
    await vi.waitFor(() => expect(count()).toBe(3));
    await writeCached(address("row", "run-p"), stampRow({ ...projectRun,
      agents: [agent("project-agent", { unread_count: 0 })] }, deviceId));
    await vi.waitFor(() => expect(count()).toBe(2));
    document.querySelector("[data-inbox-group=idle] button").click();
    expect(count()).toBe(3);
  });

  it("keeps an empty project in the filter without inventing an inbox row", async () => {
    const fresh = { id: "project-2", project_id: "project-2", name: "Fresh", deviceId,
      projectKey: `${deviceId}/project-2` };
    await writeCached(address("feed"), { items: [], runs: [], projects: [fresh], workspaces: [] });
    await writeCached(address("projects"), [fresh]);
    mountInboxList();
    await startFeed();
    await vi.waitFor(() => expect(offered("project")).toEqual(["Fresh"]));
    expect(document.querySelector(".conversation-row, .inbox-entry")).toBeNull();
  });

  it("lists each watched agent once in its project group", async () => {
    await seed();
    mountInboxList();
    await startFeed();
    setInboxView("projects");
    const group = () => document.querySelector(`[data-inbox-group="project:${projectKey}"]`);
    await vi.waitFor(() => expect(group()?.querySelectorAll(".conversation-row")).toHaveLength(3));
    expect([...group().querySelectorAll(".conversation-count")].map((count) => count.textContent).sort()).toEqual(["1", "2", "4"]);
    expect(group().querySelector(".conversation-group-count").textContent).toBe("3");
    group().querySelector(".conversation-heading").click();
    await vi.waitFor(() => expect(group().querySelector(".conversation-heading-bubble").textContent).toBe("7"));
  });
});
