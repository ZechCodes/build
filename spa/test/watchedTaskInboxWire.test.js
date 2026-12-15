// @vitest-environment jsdom
// #125, end to end: an agent's real MCP tools/call changes a watched task,
// the bridge pushes it on the inbox subscription, and the rail shows the row
// throughout its watched unfinished lifetime, quiet when no reason needs the user.
//
// The wire is a Rust AppState run (bridge/src/app/tests/tracker_inbox_wire.rs,
// `watched_task_inbox_wire_probe`): the MCP stdio server takes the tool call,
// the real change window is flushed at an `s-inbox` subscription, and the
// decrypted pushes are printed beside what `tasks.list` and `tasks.secretDetail`
// answered after each step. Here nothing is stood in for between that wire and
// the screen: the greeting arms the real change router, the real sync layer
// holds the real subscription, its `tasks` applier re-reads the list into
// the real cache, and the mounted rail paints from that cache. The session's
// `call` answers with the bridge's own recorded answers for the current step.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { BRIDGE_FIXTURE_TEST_MS, runBridgeProbe } from "./bridgeFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

async function runProbe() {
  const output = await runBridgeProbe("watched_task_inbox_wire_probe", {
    binary: process.env.BRIDGE_INBOX_PROBE_BIN,
  });
  const encoded = output.match(/WATCHED_TASK_INBOX_WIRE=(\{[^\r\n]+\})/)?.[1];
  if (!encoded) throw new Error(`the probe printed no wire:\n${output.slice(-2000)}`);
  return JSON.parse(encoded);
}

const DEVICE = "inbox-wire-device";
const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];
const WAIT = { timeout: 10_000, interval: 20 };

let wire;
// What the bridge answers right now: the step the case has reached, and every
// task's newest record as of that step.
const bridgeNow = { list: null, records: new Map() };
const asked = [];
let modules;

const rowsNamed = (taskId) => [...document.querySelectorAll("#inbox-list .inbox-entry")]
  .filter((row) => row.dataset.key === `tracker_task:${taskId}`);
const rowFor = (taskId) => rowsNamed(taskId)[0] || null;
const listReads = () => asked.filter((one) => one.method === "tasks.list").length;
/** The grouped Inbox face (#1610): which group holds the task's conversation row. */
const conversationFor = (taskId) => document.querySelector(`#inbox-list .conversation-row[data-key="tracker_task:${taskId}"]`);
const groupOf = (taskId) => conversationFor(taskId)?.closest("[data-inbox-group]")?.dataset.inboxGroup;

/** Look at the grouped Inbox with every group open, then go back to Projects,
 *  which keeps the old row coverage. */
async function inGroupedInbox(look) {
  modules.inboxView.setInboxView("inbox");
  try {
    for (const heading of document.querySelectorAll("#inbox-list .conversation-heading")) {
      if (heading.getAttribute("aria-expanded") !== "true") heading.click();
    }
    await look();
  } finally {
    modules.inboxView.setInboxView("projects");
  }
}

/** The bridge's own answers, as of the current step. */
async function call(method, params = {}) {
  asked.push({ method, params });
  if (method === "session.hello") return structuredClone(wire.greeting);
  if (method === "tasks.list") return structuredClone(bridgeNow.list);
  if (method === "tasks.secretDetail") return structuredClone(bridgeNow.records.get(params.task_id));
  if (method === "tasks.columns") return { columns: [] };
  if (method === "board.list") return { items: [], runs: [], pending: [] };
  if (method === "project.list") return { projects: [{ project_id: wire.project_id, name: "repo", is_git: true }] };
  if (method === "workspace.list") return { workspaces: [] };
  return {};
}

/** Take the bridge to one recorded step, then deliver that step's pushes to
 *  the real router — the only thing this test does to the SPA. Answers once
 *  the push has made the sync layer read the list again, so what the rail
 *  shows next came through the push. */
async function reach(step) {
  const before = listReads();
  bridgeNow.list = step.list;
  bridgeNow.records.set(step.detail.task.id, step.detail);
  for (const event of step.events) modules.changeEvents.dispatchChangeEvent(event, DEVICE);
  if (step.events.length) await vi.waitFor(() => expect(listReads()).toBeGreaterThan(before), WAIT);
}

beforeAll(async () => {
  wire = await runProbe();
  for (const kase of [wire.review, wire.comment]) await reach({ ...kase.steps[0], events: [] });
  document.body.innerHTML = bodyHtml;
  const { App } = await import("../src/app.js");
  App.route = { name: "inbox" };
  App.devices = [{ id: DEVICE, name: "Laptop", status: "online" }];
  App.selectedDeviceId = DEVICE;
  App.deviceFilter = null;
  const deviceContexts = await import("../src/core/deviceContexts.js");
  const { greetLiveBridge } = await import("../src/connection.js");
  const changeEvents = await import("../src/core/changeEvents.js");
  const cacheSync = await import("../src/core/cacheSync.js");
  const taskFeed = await import("../src/core/taskFeed.js");
  const inboxView = await import("../src/core/inboxView.js");
  modules = { changeEvents, cacheSync, taskFeed, inboxView, deviceContexts };
  const context = deviceContexts.adoptDeviceSession({
    deviceId: DEVICE, call, close: () => {}, peer: () => {}, onCarrier: () => {},
    installAdapter: (selection) => selection.create(call),
  });
  await greetLiveBridge(context);
  // Projects keeps the old rows and their reasons; the grouped Inbox is
  // looked at per step below.
  inboxView.setInboxView("projects");
  inboxView.mountInboxList(() => {});
  cacheSync.startCacheSync();
  await taskFeed.startFeed();
  // The first pass ends by taking out the inbox subscription; a push sent
  // before the bridge holds it is a push nobody would have been sent.
  await vi.waitFor(() => expect(asked.some((one) => one.method === "changes.subscribe"
    && one.params.subscription_id === wire.subscription_id)).toBe(true), WAIT);
  await changeEvents.subscriptionsSettled();
}, BRIDGE_FIXTURE_TEST_MS);

afterAll(() => {
  modules?.inboxView.unmountInboxList();
  modules?.cacheSync.stopCacheSync();
  modules?.taskFeed.stopFeed();
  modules?.changeEvents.resetChangeEvents();
  modules?.deviceContexts.resetDeviceContexts();
});

const detailReads = (taskId) =>
  asked.filter((one) => one.method === "tasks.secretDetail" && one.params.task_id === taskId).length;

/** Reach a step with no attention reason after the task timeline is re-read. */
async function reachQuietly(step, taskId) {
  const before = detailReads(taskId);
  await reach(step);
  await vi.waitFor(() => expect(detailReads(taskId)).toBeGreaterThan(before), WAIT);
  expect(rowsNamed(taskId)).toHaveLength(1);
  expect(rowFor(taskId).classList.contains("inbox-quiet")).toBe(true);
}

describe("a watched task in the inbox, over the real wire", () => {
  it("names the narrow Needs you rule in the greeting (#144)", () => {
    expect(wire.greeting.capabilities).toContain("tasks.commentUserNotifies");
  });

  it("stays quiet while agents move it to In review, names user assignment, leaves at Done", async () => {
    const { task_id: taskId, steps: [filed, inReview, assigned, done] } = wire.review;
    // Filed and watched, in Backlog: nothing for the user yet.
    expect(filed.list.tasks.find((one) => one.id === taskId)).toMatchObject({ watched: true, status: "backlog" });
    await expect.poll(() => rowFor(taskId)?.classList.contains("inbox-quiet"), WAIT).toBe(true);

    // In review between agents is not the user's (#144).
    await reach(inReview);
    await expect.poll(() => rowFor(taskId)?.classList.contains("inbox-quiet"), WAIT).toBe(true);

    await reach(assigned);
    // The readiness-aware wire names the activity group before the ask.
    expect(assigned.detail.task.dependencies).toMatchObject({ blocked: false });
    await expect.poll(() => rowFor(taskId)?.querySelector(".inbox-facts")?.textContent, WAIT).toBe("Assigned · Assigned to you");
    const { number, title } = assigned.detail.task;
    expect(rowFor(taskId).querySelector(".stitle").textContent).toBe(`#${number} ${title}`);

    await reach(done);
    await expect.poll(() => rowsNamed(taskId).length, WAIT).toBe(0);
    // The bridge retains unread timeline entries after completion. The
    // finished task belongs in Done even while those entries are unread.
    expect(done.list.tasks.find(task => task.id === taskId).unread_count).toBeGreaterThan(0);
    await inGroupedInbox(async () => {
      await expect.poll(() => groupOf(taskId), WAIT).toBe("done");
      expect(conversationFor(taskId).querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Task, Done");
    });
  });

  it("keeps agents' own comments quiet, names an ask, and stays quiet once read", async () => {
    const { task_id: taskId, steps: [, chatter, commented, read] } = wire.comment;
    await expect.poll(() => rowFor(taskId)?.classList.contains("inbox-quiet"), WAIT).toBe(true);

    await reachQuietly(chatter, taskId);

    await reach(commented);
    await expect.poll(() => rowFor(taskId)?.querySelector(".inbox-facts")?.textContent, WAIT).toBe("Mentioned you");
    // Both comments remain counted, with one unread indicator on the row.
    expect(rowFor(taskId).querySelectorAll(".inbox-status-unread")).toHaveLength(1);
    expect(rowFor(taskId).querySelector(".inbox-unread")).toBe(null);
    await inGroupedInbox(async () => {
      await expect.poll(() => groupOf(taskId), WAIT).toBe("unread");
      expect(Number(conversationFor(taskId).querySelector(".conversation-count")?.textContent)).toBeGreaterThan(0);
    });

    await reach(read);
    await expect.poll(() => rowFor(taskId)?.classList.contains("inbox-quiet"), WAIT).toBe(true);
    await expect.poll(() => rowFor(taskId)?.querySelector(".inbox-status-unread"), WAIT).toBe(null);
    await inGroupedInbox(async () => {
      await expect.poll(() => groupOf(taskId), WAIT).not.toBe("unread");
      expect(conversationFor(taskId).querySelector(".conversation-count")).toBe(null);
    });
  });

  it("shows a mentioned task on creation, then keeps it quiet after reading", async () => {
    const { task_id: taskId, steps: [created, read] } = wire.created_ask;
    expect(rowFor(taskId)).toBe(null);
    await reach(created);
    await expect.poll(() => rowFor(taskId)?.querySelector(".inbox-facts")?.textContent, WAIT).toBe("Mentioned you");
    // The created event asked the user and is unread until the read mark passes it.
    expect(rowFor(taskId).querySelectorAll(".inbox-status-unread")).toHaveLength(1);
    expect(rowFor(taskId).querySelector(".inbox-unread")).toBe(null);
    await reach(read);
    await expect.poll(() => rowFor(taskId)?.classList.contains("inbox-quiet"), WAIT).toBe(true);
    await expect.poll(() => rowFor(taskId)?.querySelector(".inbox-status-unread"), WAIT).toBe(null);
  });
});
