// @vitest-environment jsdom
// #125, end to end: an agent's real MCP tools/call changes a watched task,
// the bridge pushes it on the inbox subscription, and the rail shows the row
// throughout its watched lifetime, with unread totals and Needs you reasons.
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
import { taskInboxSelector } from "./inboxTaskFixture.js";
import { columnName } from "../src/core/trackerModel.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { BRIDGE_FIXTURE_TEST_MS, runBridgeProbe } from "./bridgeFixture.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

async function runProbe() {
  const output = await runBridgeProbe("watched_task_inbox_wire_probe");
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

const rowsNamed = (taskId) => [...document.querySelectorAll("#inbox-list .conversation-row")]
  .filter((row) => row.matches(taskInboxSelector(`${DEVICE}/${wire.project_id}`, taskId)));
const rowFor = (taskId) => rowsNamed(taskId)[0] || null;
const listReads = () => asked.filter((one) => one.method === "tasks.list").length;
/** The grouped Inbox face (#1610): which group holds the task's conversation row. */
const conversationFor = (taskId) => document.querySelector(`#inbox-list ${taskInboxSelector(`${DEVICE}/${wire.project_id}`, taskId)}`);
const groupOf = (taskId) => conversationFor(taskId)?.closest("[data-inbox-group]")?.dataset.inboxGroup;

/** Look at the Inbox grouped by status, with every group open. */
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
  // Project grouping keeps each project open while the wire steps land.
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

const listedTask = (step, taskId) => step.list.tasks.find(task => task.id === taskId);
const latestComment = (step) => step.detail.timeline.findLast(entry => entry.type === "comment");

/** Both faces show one row, with the numeric badge and attention text checked
 * independently. A collapsed Status group is opened before reading its rows. */
async function expectTaskInBothGroupings(task, { group, unread, facts = [] }) {
  function verify(expectedGroup, projectName) {
    return expect.poll(() => rowsNamed(task.id).map(row => ({
      group: row.closest("[data-inbox-group]").dataset.inboxGroup,
      counts: [...row.querySelectorAll(".conversation-count")].map(badge => Number(badge.textContent)),
      context: row.querySelector(".conversation-context").textContent,
    })), WAIT).toEqual([{
      group: expectedGroup,
      counts: unread > 0 ? [unread] : [],
      // The board column follows the number (#201); a fact that repeats it is said once.
      context: [...new Set([projectName, `#${task.number}`, columnName(null, task.status), ...facts].filter(Boolean))].join(" · "),
    }]);
  }

  await verify(`project:${DEVICE}/${wire.project_id}`);
  await inGroupedInbox(() => verify(group, "repo"));
}

describe("a watched task in the inbox, over the real wire", () => {
  it("names the narrow Needs you rule in the greeting (#144)", () => {
    expect(wire.greeting.capabilities).toContain("tasks.commentUserNotifies");
  });

  it("distinguishes agent review, user assignment and completion", async () => {
    const { task_id: taskId, steps: [filed, inReview, assigned, done] } = wire.review;
    const initial = listedTask(filed, taskId);
    expect(initial).toMatchObject({ watched: true, status: "backlog", unread_count: 0 });
    await expectTaskInBothGroupings(initial, { group: "idle", unread: 0 });

    await reach(inReview);
    const internalReview = listedTask(inReview, taskId);
    expect(internalReview.status).toBe("in_review");
    await expectTaskInBothGroupings(internalReview, {
      group: internalReview.unread_count > 0 ? "unread" : "idle", unread: internalReview.unread_count,
    });

    await reach(assigned);
    const assignedTask = listedTask(assigned, taskId);
    expect(assigned.detail.task.dependencies).toMatchObject({ blocked: false });
    expect(assignedTask.assignee.kind).toBe("user");
    const unread = assignedTask.unread_count;
    await expectTaskInBothGroupings(assignedTask, {
      group: unread > 0 ? "unread" : "idle", unread, facts: ["Assigned", "Assigned to you"],
    });
    expect(rowFor(taskId).querySelector(".conversation-name").textContent).toBe(assigned.detail.task.title);

    await reach(done);
    // Completion changes the group even while the task has unread history.
    const completed = listedTask(done, taskId);
    expect(completed.unread_count).toBeGreaterThan(0);
    // Grouped by project, a Done task leaves its project (#201).
    await expect.poll(() => groupOf(taskId), WAIT).toBeUndefined();
    await inGroupedInbox(async () => {
      await expect.poll(() => groupOf(taskId), WAIT).toBe("done");
      expect(conversationFor(taskId).querySelector(".conversation-icon").getAttribute("aria-label")).toBe("Task, Done");
    });
  });

  it("counts ordinary unread comments, labels a user notification and clears both on read", async () => {
    const { task_id: taskId, steps: [filed, chatter, commented, read] } = wire.comment;
    await expectTaskInBothGroupings(listedTask(filed, taskId), { group: "idle", unread: 0 });

    await reach(chatter);
    const ordinary = listedTask(chatter, taskId);
    expect(ordinary).toMatchObject({
      unread_count: 1, has_pending_asks: false, has_unread_transient_mentions: false,
    });
    expect(latestComment(chatter).notifies_user).not.toBe(true);
    expect(latestComment(chatter).mentions_user).not.toBe(true);
    await expectTaskInBothGroupings(ordinary, { group: "unread", unread: 1 });

    await reach(commented);
    const notified = listedTask(commented, taskId);
    expect(notified).toMatchObject({
      unread_count: 2, has_pending_asks: false, has_unread_transient_mentions: true,
    });
    expect(latestComment(commented).notifies_user).toBe(true);
    expect(latestComment(commented).mentions_user).not.toBe(true);
    await expectTaskInBothGroupings(notified, { group: "unread", unread: 2, facts: ["Mentioned you"] });

    await reach(read);
    const readTask = listedTask(read, taskId);
    expect(readTask).toMatchObject({ unread_count: 0, has_unread_transient_mentions: false });
    await expectTaskInBothGroupings(readTask, { group: "idle", unread: 0 });
  });

  it("shows an explicit mention on creation and clears its unread indicator on read", async () => {
    const { task_id: taskId, steps: [created, read] } = wire.created_ask;
    expect(rowFor(taskId)).toBe(null);
    await reach(created);
    const mentioned = listedTask(created, taskId);
    expect(mentioned).toMatchObject({ unread_count: 1, has_unread_transient_mentions: true });
    await expectTaskInBothGroupings(mentioned, { group: "unread", unread: 1, facts: ["Mentioned you"] });

    await reach(read);
    const readTask = listedTask(read, taskId);
    expect(readTask).toMatchObject({ unread_count: 0, has_unread_transient_mentions: false });
    await expectTaskInBothGroupings(readTask, { group: "idle", unread: 0 });
  });
});
