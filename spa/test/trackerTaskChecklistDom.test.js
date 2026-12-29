/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chooseTaskAction, openTaskInfo, taskAction } from "./taskHeaderControls.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createHash, webcrypto } from "node:crypto";
import { fakeSession } from "./deviceSessionFixture.js";
import { columns, comment, task as wireTask } from "./trackerWireFixture.js";
const task = (over = {}) => wireTask({ project_id: "proj-1", ...over });

let watchers = [];
vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...await original(),
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: { waitingOn: true } }),
  watchChanges: (registration) => {
    watchers.push(registration);
    return { dispose: () => {} };
  },
}));
vi.mock("../src/core/deviceReconnect.js", () => ({
  deviceSession: () => null,
  deviceWatch: () => ({ away: () => true, reconnecting: () => true, moved: () => () => {} }),
}));
vi.mock("../src/core/deviceContexts.js", async (original) => {
  const context = { active: () => true, modelCatalog: async () => null };
  return { ...await original(), contextFor: () => context,
    whenGreeted: async (_context, dispatch) => ({ sent: dispatch(() => true), stands: () => true }) };
});
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));

const DEVICE = "dev-347";
const PROJECT = "proj-1";
const TASK = "task-347";
const BODY = "Release 🚀\r\n\r\n- [ ] **Verify**\r\n- [X] Publish\r\n\r\n```md\r\n- [ ] Example\r\n```";
const AFTER = BODY.replace("[ ] **Verify**", "[x] **Verify**");
const hash = (body) => createHash("sha256").update(body).digest("hex");
let host, page, cache, call, saved, reads, writes;
const box = (index = 0) => host.querySelector(`.task-page-body input[data-task-index="${index}"]`);
const cached = () => cache.readTaskRecord(DEVICE, PROJECT, TASK);
const push = () => watchers.forEach((one) => one.onChanges?.([{ tasks: { task_ids: [TASK] } }]));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const wire = (body = BODY) => ({
  task: task({ id: TASK, number: 347, body }),
  timeline: [comment({ id: "tc-347", task_id: TASK, body: "- [x] Reviewed\n- [ ] Discuss" })],
});
const mount = async (reviewRoute) => {
  const { mountTaskPage } = await import("../src/core/trackerTaskPage.js");
  page = mountTaskPage(host, {
    reviewRoute,
    deviceId: DEVICE, projectId: PROJECT, projectKey: `${DEVICE}|${PROJECT}`, taskId: TASK,
    callRpc: call, catalog: () => ({ providers: [] }), feed: () => ({ items: [], workspaces: [] }),
  });
  await vi.waitFor(() => expect(box()).not.toBeNull());
};

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.stubGlobal("crypto", webcrypto);
  watchers = [];
  notifyError.mockClear();
  reads = [];
  writes = [];
  document.body.innerHTML = '<div id="pane"></div>';
  host = document.querySelector("#pane");
  cache = await import("../src/core/trackerCache.js");
  saved = wire();
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const contentRead = await captureTaskContentRead(cache.taskAddress(DEVICE, PROJECT, TASK), { revalidate: "full" });
  await cache.writeTaskRecord(DEVICE, PROJECT, TASK, saved, { contentRead });
  const listRead = await captureTaskContentRead(cache.tasksAddress(DEVICE, PROJECT), { revalidate: "full" });
  await cache.writeTasksRecord(DEVICE, PROJECT, cache.tasksRecord([saved.task], columns()), { contentRead: listRead });
  const { rememberTaskChecklistSupport } = await import("../src/core/taskChecklistSupport.js");
  await rememberTaskChecklistSupport(DEVICE, { tasks: { bodyPrecondition: true } });
  call = vi.fn((method, params) => {
    const pending = deferred();
    if (method === "tasks.get") { reads.push(pending); return pending.promise; }
    if (method === "tasks.update") { writes.push({ ...pending, params }); return pending.promise; }
    return Promise.resolve({});
  });
});

afterEach(() => { page?.dispose(); vi.unstubAllGlobals(); });

it("offers cached body boxes before a greeting, and shows disabled boxes in comments", async () => {
  await mount();
  expect(box().disabled).toBe(false);
  expect(box(1).checked).toBe(true);
  const comments = [...host.querySelectorAll('.task-comment-body input[type="checkbox"]')];
  expect(comments.map((input) => [input.checked, input.disabled])).toEqual([[true, true], [false, true]]);
  comments[1].click();
  expect(writes).toHaveLength(0);
});

it("writes only the chosen marker to cache before saving, then survives a remount", async () => {
  await mount();
  const field = host.querySelector("#task-comment");
  field.value = "Unsent draft";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  box().focus();
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].params).toEqual({ task_id: TASK, body: AFTER, expected_body_hash: hash(BODY) });
  expect((await cached()).task.body).toBe(AFTER);
  expect(box().checked).toBe(true);
  expect(host.querySelector("#task-comment")).toBe(field);
  expect(field.value).toBe("Unsent draft");
  writes[0].resolve({ task: wire(AFTER).task });
  await vi.waitFor(() => expect(box().disabled).toBe(false));
  expect(document.activeElement).toBe(box());
  push();
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
  reads[0].resolve(wire(AFTER));
  await vi.waitFor(() => expect(reads.length).toBeGreaterThan(1));
  reads[1].resolve(wire(AFTER));
  await vi.waitFor(() => expect(box().checked).toBe(true));
  page.dispose();
  host.innerHTML = "";
  await mount();
  expect(box().checked).toBe(true);
});

it("does not let a pre-save read undo the optimistic tick while saving", async () => {
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  reads[0].resolve(saved);
  await vi.waitFor(() => expect(box().checked).toBe(true));
  // Wait for the stale response's asynchronous cache transaction too.
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect((await cached()).task.body).toBe(AFTER);
  expect(box().checked).toBe(true);
  writes[0].resolve({ task: wire(AFTER).task });
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  reads[1].resolve(wire(AFTER));
  await vi.waitFor(() => expect(box().disabled).toBe(false));
});

it("reverts a rejected tick through cache without replacing newer task fields", async () => {
  await mount();
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  await cache.writeTaskRecord(DEVICE, PROJECT, TASK, {
    ...wire(AFTER), task: { ...wire(AFTER).task, title: "New title" },
  });
  writes[0].reject(new Error("Machine is away"));
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not save this checklist", "Machine is away"));
  await vi.waitFor(() => expect(box().checked).toBe(false));
  expect((await cached()).task.title).toBe("New title");
  expect((await cached()).task.body).toBe(BODY);
  expect(box().disabled).toBe(false);
});

it("does not roll back a body another cache writer has replaced", async () => {
  await mount();
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  const newer = "- [x] Revised checklist";
  await cache.writeTaskRecord(DEVICE, PROJECT, TASK, wire(newer));
  writes[0].reject(new Error("Save refused"));
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalled());
  expect((await cached()).task.body).toBe(newer);
});

it("serializes saves and builds the next tick from the updated cached body", async () => {
  await mount();
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(box(1).disabled).toBe(true);
  box(1).click();
  expect(writes).toHaveLength(1);
  writes[0].resolve({ task: wire(AFTER).task });
  await vi.waitFor(() => expect(box(1).disabled).toBe(false));
  box(1).click();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].params.body).toBe(AFTER.replace("[X] Publish", "[ ] Publish"));
  expect(writes[1].params.expected_body_hash).toBe(hash(AFTER));
});

it("rolls back a tick refused by a newer server body, then refreshes that body", async () => {
  let serverBody = BODY + "\r\n\r\nAn agent added this instruction.";
  const pendingRead = deferred();
  let serverReads = 0;
  call.mockImplementation((method, params) => {
    if (method === "tasks.get") {
      serverReads += 1;
      return serverReads === 1 ? pendingRead.promise : Promise.resolve(wire(serverBody));
    }
    if (method !== "tasks.update") return Promise.resolve({});
    writes.push({ params });
    if (params.expected_body_hash !== hash(serverBody)) {
      return Promise.reject(Object.assign(new Error("stale_body: The task body changed. Refresh the task before editing it."), { code: "stale_body" }));
    }
    serverBody = params.body;
    return Promise.resolve({ task: wire(serverBody).task });
  });
  await mount();
  await vi.waitFor(() => expect(serverReads).toBe(1));
  box().click();
  await vi.waitFor(() => expect(notifyError).toHaveBeenCalledExactlyOnceWith("This task changed elsewhere; reloaded it."));
  expect(writes).toHaveLength(1);
  expect(writes[0].params.expected_body_hash).toBe(hash(BODY));
  expect(serverBody).toContain("An agent added this instruction.");
  expect((await cached()).task.body).toBe(BODY);
  expect(box().checked).toBe(false);
  pendingRead.resolve(wire());
  await vi.waitFor(async () => expect((await cached()).task.body).toBe(serverBody));
  expect(serverReads).toBe(2);
  expect(writes).toHaveLength(1);
  expect(host.querySelector(".task-page-body").textContent).toContain("An agent added this instruction.");
});

it("keeps cached checklists disabled until safe body writes are advertised", async () => {
  const { rememberTaskChecklistSupport } = await import("../src/core/taskChecklistSupport.js");
  await rememberTaskChecklistSupport(DEVICE, { tasks: {} });
  await mount();
  expect(box().disabled).toBe(true);
  expect(canEditBody()).toBe(false);
  box().click();
  expect(writes).toHaveLength(0);
  await rememberTaskChecklistSupport(DEVICE, { tasks: { bodyPrecondition: true } });
  await vi.waitFor(() => expect(box().disabled).toBe(false));
  expect(canEditBody()).toBe(true);
});

it("keeps checkbox focus after an immediate save and its later cache repaint", async () => {
  call.mockImplementation((method, params) => method === "tasks.update"
    ? Promise.resolve({ task: wire(params.body).task }) : new Promise(() => {}));
  await mount();
  box().focus();
  box().click();
  await vi.waitFor(() => expect(box().checked && !box().disabled).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(document.activeElement).toBe(box());
});

it("keeps a pending save protected when the task page is reopened", async () => {
  await mount();
  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  page.dispose();
  host.innerHTML = "";
  await mount();
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (reads[1]) reads[1].resolve(wire());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await cached()).task.body).toBe(AFTER);
  expect(box().disabled).toBe(true);
  writes[0].resolve({ task: wire(AFTER).task });
  await vi.waitFor(() => expect(box().disabled).toBe(false));
});

it("restores checkbox availability if the browser refuses its write lock", async () => {
  await mount();
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: () => Promise.reject(new Error("Storage access refused")),
  } });
  try {
    box().click();
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("Could not save this checklist", "Storage access refused"));
    await vi.waitFor(() => expect(box().checked).toBe(false));
    expect(box().disabled).toBe(false);
    expect(writes).toHaveLength(0);
    expect((await cached()).task.body).toBe(BODY);
  } finally {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else delete navigator.locks;
  }
});


it.each(["edge addition", "saved assignment"])("a pre-mutation detail read cannot undo accepted %s facts", async (kind) => {
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  const waiting = await import("../src/core/taskWaitingOnCache.js");
  const next = { ...saved.task, dependencies: { blocked: true, waiting_on: [{ task_id: "prerequisite", resolved: false }] } };
  if (kind === "saved assignment") next.deferred_assignment = { id: "saved-assignment", state: "waiting", assignee: { kind: "user" }, user_note: "Continue after release" };
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const contentRead = await captureTaskContentRead({ deviceId: DEVICE, projectId: PROJECT });
  await waiting.cacheTaskWaitingOnResponse(DEVICE, PROJECT, { task: next }, { contentRead, issuedRead: contentRead.readOrder });
  const admission = vi.spyOn(cache, "writeTaskRecord");
  reads[0].resolve(saved);
  await vi.waitFor(() => expect(admission).toHaveBeenCalled());
  await admission.mock.results[0].value;
  const detail = await cached();
  const list = await cache.readTasksRecord(DEVICE, PROJECT);
  expect(detail.task.dependencies).toEqual(next.dependencies);
  expect(detail.task.deferred_assignment).toEqual(next.deferred_assignment);
  expect(list.tasks[0].dependencies).toEqual(next.dependencies);
  expect(list.tasks[0].deferred_assignment).toEqual(next.deferred_assignment);
  expect(detail.task.body).toBe(BODY);
  expect(detail.timeline).toEqual(saved.timeline);
  push();
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  reads[1].resolve({ task: { ...next, title: "Fresh detail after mutation" }, timeline: saved.timeline });
  await vi.waitFor(async () => expect((await cached()).task.title).toBe("Fresh detail after mutation"));
  expect((await cached()).task.dependencies).toEqual(next.dependencies);
  expect((await cached()).task.deferred_assignment).toEqual(next.deferred_assignment);
});

it("shows cached approval custody and keeps a superseded approval from repainting a reblocked wait", async () => {
  const reviewer = { kind: "agent", agent_id: "agent-reviewer" };
  const mergeOwner = { kind: "agent", agent_id: "agent-merger" };
  const prerequisite = (number, condition) => ({
    task_id: `prerequisite-${number}`, number, title: `Review ${number}`, state: "open", status: "in_review",
    condition, approval_state: "pending", resolved: false, resolved_by: null, responsible_actor: reviewer,
  });
  const approval = prerequisite(20, "review_approved");
  const done = prerequisite(21, "done");
  const initial = {
    ...saved.task,
    dependencies: { blocked: true, waiting_on: [approval, done] },
    deferred_assignment: { id: "held", state: "waiting" },
    identities: {
      [reviewer.agent_id]: { name: "Reviewer One", available: true },
      [mergeOwner.agent_id]: { name: "Merge Owner Two", available: false },
    },
  };
  const { captureTaskContentRead } = await import("../src/core/taskContentAuthority.js");
  const initialRead = await captureTaskContentRead(cache.taskAddress(DEVICE, PROJECT, TASK), { revalidate: "full" });
  expect(await cache.writeTaskRecord(DEVICE, PROJECT, TASK, { ...saved, task: initial }, { contentRead: initialRead })).toBe(true);
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  const info = openTaskInfo(host);
  const row = (number) => info.querySelector(`[data-waiting-list] [data-key="prerequisite-${number}"]`);
  expect(info.querySelector("[data-task-waiting-on]").hidden).toBe(false);
  expect(info.querySelector("[data-waiting-picker]").hidden).toBe(true);
  expect(row(20).textContent).toContain("In review · Wait for review approval");
  expect(row(20).textContent).toContain("Reviewer · Reviewer One");
  expect(row(21).textContent).toContain("In review · Wait for Done");
  expect(row(21).textContent).toContain("Approval pending");
  expect(row(21).textContent).toContain("Reviewer · Reviewer One");

  const { cacheTaskWaitingOnResponse } = await import("../src/core/taskWaitingOnCache.js");
  async function publish(task) {
    const contentRead = await captureTaskContentRead({ deviceId: DEVICE, projectId: PROJECT });
    expect(await cacheTaskWaitingOnResponse(DEVICE, PROJECT, { task }, { contentRead, issuedRead: contentRead.readOrder })).toBe(true);
    expect((await cached()).task.dependencies).toEqual(task.dependencies);
  }
  const approved = { ...initial, dependencies: { blocked: true, waiting_on: [
    { ...approval, approval_state: "approved", resolved: true, resolved_by: "review_approved", responsible_actor: null },
    { ...done, approval_state: "approved", responsible_actor: mergeOwner },
  ] } };
  const kept = row(20);
  await publish(approved);
  await vi.waitFor(() => expect(row(20).textContent).toContain("Approved · resolved"));
  expect(row(20)).toBe(kept);
  expect(row(20).textContent).not.toContain("Reviewer One");
  expect(row(21).textContent).toContain("Review approved");
  expect(row(21).textContent).toContain("Merge owner · Merge Owner Two (unavailable)");
  expect(row(21).textContent).not.toContain("Reviewer One");
  expect(row(21).querySelectorAll("a")).toHaveLength(1);
  expect(row(21).textContent).toContain("Waiting");

  const merged = { ...approved, dependencies: { blocked: true, waiting_on: [
    { ...approved.dependencies.waiting_on[0], approval_state: "merged" },
    { ...done, approval_state: "merged", responsible_actor: reviewer },
  ] } };
  await publish(merged);
  await vi.waitFor(() => expect(row(21).textContent).toContain("Review merged"));
  expect(row(20).textContent).toContain("Approved · resolved");
  expect(row(21).textContent).toContain("Next actor · Reviewer One");
  expect(row(21).textContent).not.toContain("Merge owner");

  const reblocked = { ...initial, status: "in_progress", deferred_assignment: { id: "held", state: "consumed" } };
  await publish(reblocked);
  await vi.waitFor(() => expect(row(20).textContent).toContain("Reviewer · Reviewer One"));
  expect(info.querySelector("[data-waiting-notice]").textContent).toContain("unresolved after work started");
  const admission = vi.spyOn(cache, "writeTaskRecord");
  try {
    reads[0].resolve({ ...saved, task: approved });
    await vi.waitFor(() => expect(admission).toHaveBeenCalled());
    await admission.mock.results[0].value;
    expect((await cached()).task.dependencies).toEqual(reblocked.dependencies);
    expect(row(20).textContent).toContain("Approval pending");
    expect(row(21).textContent).not.toContain("Merge owner");
  } finally {
    admission.mockRestore();
  }
});

it("refreshes the timeline after an edge mutation fences out the push-triggered detail read", async () => {
  const { rememberTaskWaitingOnSupport } = await import("../src/core/taskWaitingOnSupport.js");
  await rememberTaskWaitingOnSupport(DEVICE, { tasks: { waitingOn: true } });
  saved.task.dependencies = {
    blocked: true,
    waiting_on: [{ task_id: "blocker", number: 1, title: "Prerequisite", resolved: false }],
    blocks: [], blocks_count: 0,
  };
  await cache.writeTaskRecord(DEVICE, PROJECT, TASK, saved);
  const mutation = deferred();
  call.mockImplementation((method) => {
    if (method === "tasks.waiting_on.remove") return mutation.promise;
    if (method === "tasks.get") { const pending = deferred(); reads.push(pending); return pending.promise; }
    return Promise.resolve({});
  });
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  reads[0].resolve(saved);
  const info = openTaskInfo(host);
  await vi.waitFor(() => expect(info.querySelector("[data-waiting-remove]")).not.toBeNull());
  // Let the initial detail read settle before starting the mutation.
  await new Promise((resolve) => setTimeout(resolve, 50));
  info.querySelector("[data-waiting-remove]").click();
  info.querySelector("[data-waiting-confirm-remove]").click();
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith("tasks.waiting_on.remove", {
    task_id: TASK, waiting_on: ["blocker"],
  }));
  const updated = {
    ...saved.task, updated_at: "2030-01-01T00:00:00Z",
    dependencies: { blocked: false, waiting_on: [], blocks: [], blocks_count: 0 },
  };
  // The committed mutation pushes before its reply advances the detail fence.
  push();
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  mutation.resolve({ task: updated });
  await vi.waitFor(async () => expect((await cached()).task.dependencies.blocked).toBe(false));
  const freshTimeline = [...saved.timeline, comment({
    id: "tc-after-removal", task_id: TASK, body: "New timeline after removing prerequisite",
  })];
  reads[1].resolve({ task: updated, timeline: freshTimeline });
  await vi.waitFor(() => expect(reads).toHaveLength(3));
  // The fence still rejects the read begun before the mutation reply.
  expect((await cached()).timeline).toEqual(saved.timeline);
  expect(host.textContent).not.toContain("New timeline after removing prerequisite");
  reads[2].resolve({ task: updated, timeline: freshTimeline });
  await vi.waitFor(async () => expect((await cached()).timeline).toEqual(freshTimeline));
  await vi.waitFor(() => expect(host.textContent).toContain("New timeline after removing prerequisite"));
  expect(notifyError).not.toHaveBeenCalled();
});


const canEditBody = () => {
  const action = taskAction(host, "edit-body");
  return Boolean(action && action.getAttribute("aria-disabled") !== "true");
};
const editBody = () => chooseTaskAction(host, "edit-body");
const bodyForm = () => host.querySelector("[data-task-body-form]");
const bodyDraft = () => host.querySelector("[data-task-body-draft]");
const saveBody = () => host.querySelector("[data-task-body-save]");
const cancelBody = () => host.querySelector("[data-task-body-cancel]");
const bodyError = () => host.querySelector("[data-task-body-error]");
function typeBody(text) {
  bodyDraft().value = text;
  bodyDraft().dispatchEvent(new Event("input", { bubbles: true }));
}

it("edits from the cached task, cancels without writing, then paints a save before the reply", async () => {
  await mount();
  editBody();
  expect(bodyDraft().value).toBe(BODY.replaceAll("\r\n", "\n"));
  expect(document.activeElement).toBe(bodyDraft());
  expect(saveBody().disabled).toBe(true);
  typeBody("Discard this draft");
  cancelBody().click();
  expect(bodyDraft().value).toBe("");
  expect(document.activeElement).toBe(host.querySelector("[data-task-more]"));
  expect(writes).toHaveLength(0);
  expect((await cached()).task.body).toBe(BODY);

  editBody();
  const edited = "Updated 🚀\n\n- [ ] Release";
  typeBody(edited);
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].params).toEqual({ task_id: TASK, body: edited, expected_body_hash: hash(BODY) });
  expect((await cached()).task.body).toBe(edited);
  await vi.waitFor(() => expect(host.querySelector(".task-page-body").textContent).toContain("Updated 🚀"));
  expect(saveBody().disabled).toBe(true);
  expect(box().disabled).toBe(true);
  writes[0].resolve({ task: wire(edited).task });
  await vi.waitFor(() => expect(bodyForm().hidden).toBe(true));
  expect(canEditBody()).toBe(true);

  box().click();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].params).toEqual({ task_id: TASK, body: "Updated 🚀\n\n- [x] Release", expected_body_hash: hash(edited) });
  writes[1].resolve({ task: wire(writes[1].params.body).task });
  await vi.waitFor(() => expect(box().disabled).toBe(false));
});

it("rolls back a stale save, retains the draft through refresh and requires an explicit new base", async () => {
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  editBody();
  const draft = "My local changes", remote = "Newer body from another device";
  typeBody(draft);
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  writes[0].reject(Object.assign(new Error("stale body"), { code: "stale_body" }));
  await vi.waitFor(() => expect(bodyError().hidden).toBe(false));
  expect((await cached()).task.body).toBe(BODY);
  const field = bodyDraft();
  expect(field.value).toBe(draft);
  reads[0].resolve(saved);
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  reads[1].resolve(wire(remote));
  await vi.waitFor(() => expect(host.querySelector(".task-page-body").textContent).toContain(remote));
  expect(bodyDraft()).toBe(field);
  expect(field.value).toBe(draft);
  expect(saveBody().disabled).toBe(true);
  host.querySelector("[data-task-body-rebase]").click();
  expect(bodyDraft().value).toBe(draft);
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].params).toEqual({ task_id: TASK, body: draft, expected_body_hash: hash(remote) });
  writes[1].resolve({ task: wire(draft).task });
  await vi.waitFor(() => expect(bodyForm().hidden).toBe(true));
});

it("keeps the draft and restores the cached body when the current greeting has downgraded", async () => {
  const { adoptDeviceSession, adoptBridgeSelection, resetDeviceContexts } = await import("../src/core/deviceContexts.js");
  const bridge = fakeSession(DEVICE);
  const context = adoptDeviceSession(bridge);
  adoptBridgeSelection(context, { version: "3.9.0", unsupported: null }, { capabilities: { tasks: {} } });
  const fixtureCall = call.getMockImplementation();
  call.mockImplementation((method, params) => method === "tasks.update"
    ? context.rpc(method, params)
    : fixtureCall(method, params));
  try {
    await mount();
    editBody();
    typeBody("Draft survives downgrade");
    saveBody().click();
    await vi.waitFor(() => expect(bodyError().textContent).toContain("Update this device's bridge"));
    expect((await cached()).task.body).toBe(BODY);
    expect(bodyDraft().value).toBe("Draft survives downgrade");
    expect(bridge.call).not.toHaveBeenCalled();
  } finally {
    resetDeviceContexts();
  }
});

it("can clear the body", async () => {
  await mount();
  editBody();
  typeBody("");
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].params).toEqual({ task_id: TASK, body: "", expected_body_hash: hash(BODY) });
  expect((await cached()).task.body).toBe("");
  writes[0].resolve({ task: wire("").task });
  await vi.waitFor(() => expect(bodyForm().hidden).toBe(true));
  expect(host.querySelector(".task-page-body").textContent).toBe("No description.");
});


it("edits a review task in its visible opening post", async () => {
  const review = { ...saved, task: { ...saved.task, review_summary: { status: "open" } } };
  await cache.writeTaskRecord(DEVICE, PROJECT, TASK, review);
  await mount({ revision: 1, mode: "all" });
  const template = host.querySelector(".review-task-template");
  await vi.waitFor(() => expect(template.dataset.reviewView).toBe("changes"));
  const description = host.querySelector(".task-review-description");
  expect(description.querySelector(".task-entry-head")).toBeTruthy();
  editBody();
  expect(template.dataset.reviewView).toBe("comments");
  expect(description.contains(bodyDraft())).toBe(true);
  typeBody("Review description updated");
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  await vi.waitFor(() => expect(description.querySelector(".task-page-body").textContent).toContain("Review description updated"));
  expect(description.hidden).toBe(false);
  writes[0].resolve({ task: { ...review.task, body: "Review description updated" } });
  await vi.waitFor(() => expect(bodyForm().hidden).toBe(true));
});

it("keeps the open draft and requires a rebase when a bridge read changes its body", async () => {
  await mount();
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  editBody();
  typeBody("My unsaved edit");
  reads[0].resolve(wire("Bridge changed this body"));
  await vi.waitFor(() => expect(bodyError().textContent).toContain("The task body changed"));
  expect(bodyDraft().value).toBe("My unsaved edit");
  expect(saveBody().disabled).toBe(true);
  expect(writes).toHaveLength(0);
  host.querySelector("[data-task-body-rebase]").click();
  expect(bodyDraft().value).toBe("My unsaved edit");
  expect(saveBody().disabled).toBe(false);
});

it("preserves placeholder bytes when the body editor normalizes CRLF", async () => {
  await mount();
  editBody();
  const placeholder = "{{secret:PROJECT_TOKEN-1}}";
  typeBody(`First line\r\n${placeholder}\r\nLast line`);
  saveBody().click();
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].params.body).toBe(`First line\n${placeholder}\nLast line`);
  expect(new TextEncoder().encode(writes[0].params.body.split("\n")[1]))
    .toEqual(new TextEncoder().encode(placeholder));
  writes[0].resolve({ task: wire(writes[0].params.body).task });
  await vi.waitFor(() => expect(bodyForm().hidden).toBe(true));
});
