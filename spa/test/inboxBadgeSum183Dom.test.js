// @vitest-environment jsdom
// The badge counts messages on unfinished watched rows across both Inbox groupings.
import { taskInboxSelector } from "./inboxTaskFixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task } from "./trackerWireFixture.js";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const DEVICE = "badge-183-device";
const WAIT = { timeout: 5000, interval: 20 };
const HOUR = 60 * 60 * 1000;
const address = (kind, entityId = "") => ({ deviceId: DEVICE, entityId, kind });
const keyOf = (projectId) => `${DEVICE}/${projectId}`;
const agent = (id, over = {}) => ({ id, watched: true, working: false, unread_count: 0, ...over });

let modules;
let published;
let unreadConversations;

async function seed() {
  const now = Date.now();
  const project = (id, name) => ({ id, project_id: id, name, entity_id: `run-${id}`,
    session_started_ms: now - HOUR, last_activity_ms: now - 60_000, deviceId: DEVICE, projectKey: keyOf(id) });
  const workspace = (id, projectId, lastMs) => ({ id, project_id: projectId, name: id, status: "ready",
    entity_id: `run-${id}`, work_summary: { pushes: 0, behind: 0, additions: 0, deletions: 0 },
    session_started_ms: lastMs - HOUR, last_activity_ms: lastMs, deviceId: DEVICE, projectKey: keyOf(projectId),
    workspaceKey: `${DEVICE}/${id}` });
  const run = (runId, projectId, agents) => ({ kind: "branch", run_id: runId, project_id: projectId,
    deviceId: DEVICE, projectKey: keyOf(projectId), agents });
  const projects = [project("build", "Build"), project("smarter", "smarter-dev")];
  // Build's workspace has said nothing for two days.
  const workspaces = [workspace("old-work", "build", now - 48 * HOUR), workspace("bot-fix", "smarter", now - 60_000)];
  const items = [
    run("run-build", "build", [
      agent("build-agent", { unread_count: 1 }),
      agent("finished-agent", { state: "ended", ended_at: new Date(now - HOUR).toISOString(), unread_count: 4 }),
    ]),
    run("run-old-work", "build", [agent("old-agent", { unread_count: 2 })]),
    run("run-smarter", "smarter", [agent("smarter-agent", { unread_count: 1 })]),
    run("run-bot-fix", "smarter", [agent("bot-agent", { unread_count: 1 })]),
  ];
  await modules.cache.writeCached(address("feed"), { items, runs: [], projects, workspaces });
  await modules.cache.writeCached(address("projects"), projects);
  await modules.cache.writeCached(address("workspaces"), workspaces);
  const tasks = [
    // #159: in review, everything read — a Needs-you row with no unread.
    task({ id: "i-159", number: 159, title: "Review me", watched: true, status: "in_review", unread_count: 0,
      updated_at: new Date(now - 120_000).toISOString() }),
    // #113: watched, nobody's, 2 unread, and a quiet row (#475).
    task({ id: "i-113", number: 113, title: "Milestones", watched: true, status: "ready", unread_count: 2 }),
    // #50: Done; a 1.29 bridge sends its unread anyway.
    task({ id: "i-50", number: 50, title: "Finished", watched: true, status: "done",
      done_at: new Date(now - HOUR).toISOString(), unread_count: 803 }),
    task({ id: "i-51", number: 51, title: "Closed", watched: true, state: "closed", status: "ready",
      closed_at: new Date(now - HOUR).toISOString(), unread_count: 9 }),
  ];
  await modules.tracker.writeTasksRecord(DEVICE, "build", modules.tracker.tasksRecord(tasks, []));
}

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  document.body.innerHTML = bodyHtml;
  localStorage.clear();
  const { App } = await import("../src/app.js");
  Object.assign(App, { route: { name: "inbox" }, devices: [{ id: DEVICE, name: "Laptop", status: "online" }],
    selectedDeviceId: DEVICE, deviceFilter: null });
  modules = {
    cache: await import("../src/core/localCache.js"),
    tracker: await import("../src/core/trackerCache.js"),
    taskFeed: await import("../src/core/taskFeed.js"),
    inboxView: await import("../src/core/inboxView.js"),
    attention: await import("../src/core/inboxAttention.js"),
    deviceContexts: await import("../src/core/deviceContexts.js"),
  };
  modules.deviceContexts.resetDeviceContexts();
  modules.attention.subscribeInboxAttentionCount((count) => {
    published = count;
  });
  modules.attention.subscribeUnreadConversations((count) => {
    unreadConversations = count;
  });
  await seed();
  modules.inboxView.setInboxView("projects");
  modules.inboxView.mountInboxList();
  await modules.taskFeed.startFeed();
});

afterEach(() => {
  modules.inboxView.unmountInboxList();
  modules.taskFeed.stopFeed();
  modules.taskFeed.dropFeedDevice(DEVICE);
  modules.deviceContexts.resetDeviceContexts();
});

const EXPECTED_UNREAD = 7;
const group = (id) => document.querySelector(`[data-inbox-group="project:${keyOf(id)}"]`);

describe("the inbox's top badge", () => {
  it("counts the same watched messages when project groups collapse", async () => {
    await vi.waitFor(() => expect(published).toBe(EXPECTED_UNREAD), WAIT);
    const projectGroup = group("build");
    const heading = projectGroup.querySelector(".conversation-heading");
    await vi.waitFor(() => expect(projectGroup.querySelector(taskInboxSelector(keyOf("build"), "i-113"))).not.toBeNull(), WAIT);
    expect(projectGroup.querySelector(".inbox-recent")).toBeNull();
    heading.click();
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(projectGroup.querySelector(".conversation-row")).toBeNull();
    expect(published).toBe(EXPECTED_UNREAD);
    heading.click();
    expect(projectGroup.querySelector(taskInboxSelector(keyOf("build"), "i-113"))).not.toBeNull();
    expect(published).toBe(EXPECTED_UNREAD);
  });

  it("publishes how many agents and tasks are unread, through collapsing, reads and new messages (#303)", async () => {
    const saveTask = (unread) => modules.tracker.writeTasksRecord(DEVICE, "build", modules.tracker.tasksRecord([
      task({ id: "i-113", number: 113, title: "Milestones", watched: true, status: "ready", unread_count: unread }),
    ], []));
    // Four agents and one task; the finished chat and tasks do not count.
    await vi.waitFor(() => expect(unreadConversations).toBe(5), WAIT);
    group("build").querySelector(".conversation-heading").click();
    expect(unreadConversations).toBe(5);
    await saveTask(0);
    await vi.waitFor(() => expect(unreadConversations).toBe(4), WAIT);
    await saveTask(6);
    await vi.waitFor(() => expect(unreadConversations).toBe(5), WAIT);
  });

  it("omits finished tasks and chats from Unread and shows Done and Closed separately", async () => {
    await vi.waitFor(() => expect(published).toBe(EXPECTED_UNREAD), WAIT);
    modules.inboxView.setInboxView("inbox");
    expect(document.querySelector(`#group-unread ${taskInboxSelector(keyOf("build"), "i-50")}`)).toBeNull();
    expect(document.querySelector(`#group-unread ${taskInboxSelector(keyOf("build"), "i-51")}`)).toBeNull();
    expect(document.querySelector('#group-unread [data-key*="finished-agent"]')).toBeNull();
    document.querySelector('[aria-controls="group-done"]').click();
    expect(document.querySelector(`#group-done ${taskInboxSelector(keyOf("build"), "i-50")}`)).not.toBeNull();
    expect(document.querySelector(`#group-done ${taskInboxSelector(keyOf("build"), "i-51")}`)).toBeNull();
    document.querySelector('[aria-controls="group-closed"]').click();
    expect(document.querySelector(`#group-closed ${taskInboxSelector(keyOf("build"), "i-51")}`)).not.toBeNull();
    expect(document.querySelector('#group-done [data-key*="finished-agent"] .conversation-count').textContent).toBe("4");
    expect(published).toBe(EXPECTED_UNREAD);
  });
});
