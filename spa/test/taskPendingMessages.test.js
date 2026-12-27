/** @vitest-environment jsdom */
// A task message is on screen the moment it is sent (#417), in the task chat
// and on the full task page, whatever the bridge does about it afterwards.
//
// Every case runs on both surfaces: they share the draft, the outbox
// (core/taskCommentOutbox.js) and the send (core/taskCommentSend.js).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { sessionAnswering } from "./deviceSessionFixture.js";
import { tileNames } from "./composerTiles.js";
import { columns, comment as wireComment, task as wireTask } from "./trackerWireFixture.js";

vi.mock("../src/core/scopedSyncRuntime.js", () => ({
  lazyViewReadsEnabled: () => false, scopedSyncOwns: () => false, wakeScopedSync: async () => [],
}));
vi.mock("../src/core/scopedSyncRegistry.js", () => ({
  registerScopedSync: () => () => {},
  projectSyncScope: (projectId, filters = {}) => ({ kind: "project_tasks", project_id: projectId, filters }),
  taskSyncScope: (taskId) => ({ kind: "task", task_id: taskId }),
}));
vi.mock("../src/core/changeEvents.js", () => ({
  onBridgeGreeted: () => () => {},
  bridgeCapabilities: () => ({ changes: { subscriptions: true, kinds: ["tasks"] }, tasks: { attachments: true } }),
  watchChanges: () => ({ dispose() {} }),
  disarmChangeEvents() {},
}));
const notifyError = vi.fn();
vi.mock("../src/core/notify.js", () => ({ notifyError: (...args) => notifyError(...args) }));

const feed = { workspaces: [], items: [] };
const task = () => wireTask({ id: "task-1", project_id: "proj-1", number: 417, title: "Send at once", status: "in_progress",
  links: { workspace_ids: [], branches: [], commits: [], conversation_ids: [], parent_task_id: null } });
const said = (number, body, over = {}) => wireComment({
  id: `tc-01M37FGQD48628P29BG1A4BB${String(number).padStart(2, "0")}`, task_id: "task-1", body,
  author: { kind: "user" }, created_at: new Date(Date.now() + number).toISOString(), ...over,
});
const EARLIER = said(1, "Can this be faster?", { created_at: "2026-08-21T10:00:00Z" });

/** The write queue as the surfaces see it: `accept` answers a write and
 *  `refuse` fails it, each when the case says so. */
function writeQueue() {
  let rows = [];
  const listeners = new Set(), waiting = new Map();
  const publish = () => listeners.forEach((listener) => listener(rows));
  const change = (operationId, over) => {
    rows = rows.map((row) => (row.operationId === operationId ? { ...row, ...over } : row));
    publish();
  };
  return {
    readOperations: () => rows,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    get: async (operationId) => rows.find((row) => row.operationId === operationId) || null,
    dismiss: async (operationId) => change(operationId, { dismissed: true }),
    submit(params, { operationId, owner, draft }) {
      rows = [...rows, { operationId, owner, draft, state: "queued", acknowledged: false, createdAt: Date.now(), reservedIds: [] }];
      publish();
      return new Promise((resolve, reject) => waiting.set(operationId, { resolve, reject }));
    },
    accept(index, commentId) {
      const { operationId } = rows[index];
      change(operationId, { state: "accepted", acknowledged: true, reservedIds: { comment_id: commentId } });
      waiting.get(operationId)?.resolve({ phase: "ack", operation_id: operationId, comment_id: commentId });
    },
    refuse(index) {
      const { operationId } = rows[index];
      change(operationId, { state: "failed", acknowledged: true, effect: "unapplied", error: { message: "not saved" } });
      waiting.get(operationId)?.reject(new Error("not saved"));
    },
    lose: (index) => change(rows[index].operationId, { state: "outcome_unknown", unresolved: true }),
    /** A reload: the rows are durable and their promises are not. */
    reopened() { waiting.clear(); },
  };
}

let call, queue, cache, uiStore, uiState, mounts;
const hosts = { chat: "#pane", page: "#page" };
const surface = (name) => {
  const host = document.querySelector(hosts[name]);
  return {
    host,
    field: () => host.querySelector("[data-task-composer] textarea"),
    submit: () => host.querySelector("[data-task-composer]").requestSubmit(),
    button: () => host.querySelector('[data-task-composer] button[type="submit"]'),
    rows: () => [...host.querySelectorAll(name === "chat" ? ".task-chat-message" : ".task-timeline > .task-comment")],
    said() { return this.rows().map((row) => row.querySelector(".task-comment-body").textContent.trim()); },
    pending() { return this.rows().filter((row) => row.matches("[data-pending-task-comment]")).map((row) => row.querySelector(".task-comment-body").textContent.trim()); },
  };
};
const type = (view, value) => {
  view.field().value = value;
  view.field().dispatchEvent(new Event("input", { bubbles: true }));
};
const listed = (method) => call.mock.calls.filter(([name]) => name === method);
const say = (view, value) => { type(view, value); view.submit(); };
const land = (...comments) => cache.writeTaskRecord("dev-1", "proj-1", "task-1", { task: task(), timeline: [EARLIER, ...comments].map((entry) => ({ type: "comment", ...entry })) });
const draftAddress = () => uiState.uiAddress({
  deviceId: "dev-1", entityId: "task-1", view: "tracker-task", kind: "draft", sub: "proj-1" });
const savedDraft = async () => (await uiStore.readUiRecord(draftAddress()))?.value;
/** A draft as versions before the text ranges saved it: the words alone. */
const saveOlderDraft = (body) => uiState.updateUiState(draftAddress(), () => ({ body }));
/** Typing inside the words already there, which `type` replaces whole. */
const edit = (view, value) => {
  view.field().value = value;
  view.field().dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
};
const settled = () => new Promise((done) => setTimeout(done, 40));

async function open(name, over = {}) {
  const options = { deviceId: "dev-1", projectId: "proj-1", projectKey: "dev-1|proj-1", taskId: "task-1", callRpc: call,
    writeOperations: queue, feed: () => feed, navigate: vi.fn(), header: "single",
    catalog: () => ({ providers: [] }), refreshCatalog: async () => ({ providers: [] }), ...over };
  const module = name === "chat" ? (await import("../src/core/taskChat.js")).mountTaskChat
    : (await import("../src/core/trackerTaskPage.js")).mountTaskPage;
  const view = surface(name);
  const mount = module(view.host, options);
  mounts.push(mount);
  await vi.waitFor(() => expect(view.said()).toContain("Can this be faster?"));
  await settled();
  return { ...view, close: () => { mount.dispose(); mounts = mounts.filter((held) => held !== mount); view.host.replaceChildren(); } };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  sessionStorage.clear();
  document.body.innerHTML = '<div id="pane"></div><div id="page"></div>';
  mounts = [];
  queue = writeQueue();
  call = vi.fn((method, params, options) => {
    if (method === "tasks.comment") return queue.submit(params, options);
    return method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({});
  });
  cache = await import("../src/core/trackerCache.js");
  uiState = await import("../src/core/localUiState.js");
  uiStore = await import("../src/core/localUiStore.js");
  await cache.writeTasksRecord("dev-1", "proj-1", cache.tasksRecord([task()], columns()));
  await land();
});

afterEach(() => {
  mounts.forEach((mount) => mount.dispose());
  // A send can still be on its way out. It must not land in the next case's queue.
  call.mockImplementation(() => new Promise(() => {}));
});

describe.each(["chat", "page"])("a message sent from the task %s", (name) => {
  it("keeps a send when the first session arrives during draft flush", async () => {
    const devices = await import("../src/core/deviceContexts.js");
    const context = devices.knownDeviceContext("dev-1");
    const view = await open(name, { callRpc: context.rpc });
    type(view, "Before adoption");
    view.button().click();
    view.submit();
    expect(view.pending()).toEqual(["Before adoption"]);
    // Same turn as Send. The outbox captured a sessionless device and has
    // yet to finish its asynchronous draft write.
    devices.adoptDeviceSession(sessionAnswering({ call }));
    devices.adoptBridgeSelection(context, { version: "3.27.0" }, { capabilities: {} });
    type(view, "Next draft");
    await vi.waitFor(() => expect(listed("tasks.comment").map(([, params]) => params.body)).toEqual(["Before adoption"]));
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe("Next draft"));
    expect(view.field().value).toBe("Next draft");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("returns an early reply if opening fails and never sends it on a later connection", async () => {
    const devices = await import("../src/core/deviceContexts.js");
    const context = devices.knownDeviceContext("dev-1");
    const view = await open(name, { callRpc: context.rpc });
    say(view, "Still mine");
    await vi.waitFor(async () => expect((await savedDraft())?.body).toBe("Still mine"));
    devices.announceDeviceTransport();
    expect(view.pending()).toEqual(["Still mine"]);
    devices.blockCurrentDevice("dev-1", "failed");
    await vi.waitFor(() => expect(view.field().value).toBe("Still mine"));
    expect(view.pending()).toEqual([]);
    expect(notifyError).toHaveBeenCalledTimes(1);
    devices.adoptDeviceSession(sessionAnswering({ call }));
    say(view, "Sent explicitly");
    await vi.waitFor(() => expect(listed("tasks.comment").map(([, params]) => params.body)).toEqual(["Sent explicitly"]));
  });

  it("does not transfer an early send to another pairing of the same device", async () => {
    const devices = await import("../src/core/deviceContexts.js");
    const context = devices.knownDeviceContext("dev-1");
    const view = await open(name, { callRpc: context.rpc });
    say(view, "Original pairing");
    await vi.waitFor(async () => expect((await savedDraft())?.body).toBe("Original pairing"));
    devices.retireDeviceContext("dev-1");
    devices.adoptDeviceSession(sessionAnswering({ call }));
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    expect(listed("tasks.comment")).toEqual([]);
    expect((await savedDraft()).body).toBe("Original pairing");
  });

  it("is on screen, and out of the box, before anything is waited for", async () => {
    const view = await open(name);
    say(view, "Paint me now");
    expect(view.said()).toEqual(["Can this be faster?", "Paint me now"]);
    expect(view.pending()).toEqual(["Paint me now"]);
    expect(view.rows().at(-1).textContent).toContain("Sending…");
    expect(view.field().value).toBe("");
    expect(view.field().readOnly).toBe(false);
    expect(listed("tasks.comment")).toEqual([]);

    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe(""));
    expect(view.pending()).toEqual(["Paint me now"]);
  });

  it("keeps what is typed while the bridge says nothing", async () => {
    const view = await open(name);
    view.field().focus();
    say(view, "First");
    type(view, "The next one");
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe("The next one"));
    expect(view.field().value).toBe("The next one");
    expect(document.activeElement).toBe(view.field());
    expect(view.button().disabled).toBe(false);
    expect(view.pending()).toEqual(["First"]);
  });

  it("sends rapid messages once each, in order", async () => {
    const view = await open(name);
    say(view, "One");
    view.submit();
    say(view, "Two");
    say(view, "Two");
    expect(view.pending()).toEqual(["One", "Two", "Two"]);
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(3));
    expect(listed("tasks.comment").map(([, params]) => params.body)).toEqual(["One", "Two", "Two"]);
    expect(new Set(listed("tasks.comment").map(([, , options]) => options.operationId)).size).toBe(3);
    await settled();
    expect((await savedDraft()).body).toBe("");
    expect(view.said()).toEqual(["Can this be faster?", "One", "Two", "Two"]);
  });

  it("keeps its element when the comment lands after the answer", async () => {
    const view = await open(name);
    say(view, "Same row");
    const row = view.rows().at(-1);
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    const landed = said(2, "Same row");
    queue.accept(0, landed.id);
    await settled();
    expect(view.pending()).toEqual(["Same row"]);
    await land(landed);
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    expect(view.rows().at(-1)).toBe(row);
    expect(view.said()).toEqual(["Can this be faster?", "Same row"]);
    expect(row.textContent).not.toContain("Sending…");
  });

  it("is not drawn twice when the push beats the answer", async () => {
    const view = await open(name);
    say(view, "Out of order");
    const row = view.rows().at(-1);
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    const landed = said(2, "Out of order");
    await land(landed);
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    expect(view.rows().at(-1)).toBe(row);
    queue.accept(0, landed.id);
    await settled();
    expect(view.said()).toEqual(["Can this be faster?", "Out of order"]);
    expect(view.rows().at(-1)).toBe(row);
  });

  it("matches answers that arrive out of order to their own messages", async () => {
    const view = await open(name);
    say(view, "Alpha");
    say(view, "Beta");
    const [, alpha, beta] = view.rows();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(2));
    const second = said(3, "Beta"), first = said(2, "Alpha");
    queue.accept(1, second.id);
    await land(second);
    await vi.waitFor(() => expect(view.pending()).toEqual(["Alpha"]));
    queue.accept(0, first.id);
    await land(first, second);
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    expect(view.said()).toEqual(["Can this be faster?", "Alpha", "Beta"]);
    expect(view.rows()).toEqual([view.rows()[0], alpha, beta]);
  });

  it("does not take an older message with the same words for this one", async () => {
    await land(said(2, "Ping"));
    const view = await open(name);
    say(view, "Ping");
    expect(view.pending()).toEqual(["Ping"]);
    await land(said(2, "Ping"));
    await settled();
    expect(view.pending()).toEqual(["Ping"]);
  });

  it("gives a refused message back to an empty box, beside its notice", async () => {
    const view = await open(name);
    say(view, "Please save this");
    await vi.waitFor(async () => {
      expect(listed("tasks.comment").map(([, params]) => params.body)).toEqual(["Please save this"]);
      expect((await savedDraft())?.body).toBe("");
    });
    expect(view.field().value).toBe("");
    queue.refuse(0);
    await vi.waitFor(() => expect(view.field().value).toBe("Please save this"));
    expect(view.pending()).toEqual([]);
    expect(view.said()).toEqual(["Can this be faster?"]);
    expect(view.host.querySelectorAll(".chat-recovery-entry")).toHaveLength(1);
    expect(notifyError).not.toHaveBeenCalled();
    expect(view.button().disabled).toBe(false);
  });

  it("gives back the refused message's own words while an earlier one is still on its way", async () => {
    const view = await open(name);
    say(view, "Still going");
    say(view, "Refused");
    await vi.waitFor(async () => {
      expect(listed("tasks.comment").map(([, params]) => params.body)).toEqual(["Still going", "Refused"]);
      expect((await savedDraft())?.body).toBe("");
    });
    queue.refuse(1);
    await vi.waitFor(() => expect(view.field().value).toBe("Refused"));
    await settled();
    expect(view.field().value).toBe("Refused");
    expect(view.pending()).toEqual(["Still going"]);
  });

  it("leaves newer words alone when an earlier message is refused, and draws its retry", async () => {
    call.mockImplementation((method, params, options) => (method === "tasks.comment" ? queue.submit(params, options)
      : Promise.resolve(method === "tasks.get" ? { task: task(), timeline: [{ type: "comment", ...EARLIER }] } : {})));
    const view = await open(name);
    say(view, "Refused");
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    type(view, "Newer words");
    queue.refuse(0);
    await vi.waitFor(() => expect(view.host.querySelectorAll(".chat-recovery-entry")).toHaveLength(1));
    await settled();
    expect(view.field().value).toBe("Newer words");
    view.host.querySelector('[data-write-action="retry"]').click();
    await vi.waitFor(() => expect(view.pending()).toEqual(["Refused"]));
    expect(view.field().value).toBe("Newer words");
    expect(listed("tasks.comment")[1][2].operationId).not.toBe(listed("tasks.comment")[0][2].operationId);
  });

  it("puts the words back above newer ones when the message never left", async () => {
    const view = await open(name, { writeOperations: null });
    let refuse;
    call.mockImplementation((method) => (method === "tasks.comment"
      ? new Promise((_, reject) => { refuse = reject; }) : new Promise(() => {})));
    say(view, "Never left");
    await vi.waitFor(() => expect(refuse).toBeTypeOf("function"));
    type(view, "Typed since");
    refuse(new Error("no bridge"));
    await vi.waitFor(() => expect(view.field().value).toBe("Never left\n\nTyped since"));
    expect(view.pending()).toEqual([]);
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe("Never left\n\nTyped since"));
    expect(view.field().value).toBe("Never left\n\nTyped since");
    expect(notifyError).toHaveBeenCalledTimes(1);
  });

  it("takes all of an older draft edited in the middle, and stays out of the box", async () => {
    await saveOlderDraft("Check it and check it again");
    const view = await open(name);
    edit(view, "Check it twice and check it again");
    view.submit();
    expect(view.field().value).toBe("");
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1].body).toBe("Check it twice and check it again");
    await vi.waitFor(async () => expect((await savedDraft()).body).toBe(""));
    await settled();
    expect(view.field().value).toBe("");
  });

  it("gives an older draft edited in the middle back once when it never left", async () => {
    await saveOlderDraft("Check it and check it again");
    const draft = "Check it twice and check it again";
    const view = await open(name);
    call.mockImplementation((method) => (method === "tasks.comment" ? Promise.reject(new Error("not sent"))
      : method === "tasks.get" ? new Promise(() => {}) : Promise.resolve({})));
    edit(view, draft);
    view.submit();
    expect(view.field().value).toBe("");
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalled());
    await vi.waitFor(() => expect(view.field().value).toBe(draft));
    await settled();
    expect(view.field().value).toBe(draft);
    expect((await savedDraft()).body).toBe(draft);
  });

  it("shows all an older tab saved while a draft edited in the middle was going out", async () => {
    await saveOlderDraft("Check it and check it again");
    const view = await open(name);
    edit(view, "Check it twice and check it again");
    view.submit();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    await saveOlderDraft("Check it and leave it");
    await vi.waitFor(() => expect(view.field().value).toBe("Check it and leave it"));
    await settled();
    expect(view.field().value).toBe("Check it and leave it");
    expect((await savedDraft()).body).toBe("Check it and leave it");
  });

  it("is still there after a reload, and lands without a second row", async () => {
    const before = await open(name);
    say(before, "Survives");
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    before.close();
    queue.reopened();
    vi.resetModules();
    cache = await import("../src/core/trackerCache.js");
    const view = await open(name);
    expect(view.pending()).toEqual(["Survives"]);
    expect(view.field().value).toBe("");
    const landed = said(2, "Survives");
    await land(landed);
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    queue.accept(0, landed.id);
    await settled();
    expect(view.said()).toEqual(["Can this be faster?", "Survives"]);
    expect(listed("tasks.comment")).toHaveLength(1);
  });

  it("goes out when the reader leaves straight after sending", async () => {
    const before = await open(name);
    say(before, "And away");
    before.close();
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    const view = await open(name);
    expect(view.pending()).toEqual(["And away"]);
    expect(view.field().value).toBe("");
  });

  it("hands an unknown outcome to the notice", async () => {
    const view = await open(name);
    say(view, "Where did it go");
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    queue.lose(0);
    await vi.waitFor(() => expect(view.pending()).toEqual([]));
    expect(view.host.querySelector(".chat-recovery-entry").textContent).toContain("Where did it go");
    expect(view.field().value).toBe("");
  });

  it("takes its files along, and leaves one attached since", async () => {
    const view = await open(name);
    const tray = () => tileNames(view.host.querySelector("[data-task-composer]"));
    const attach = async (file) => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [new File([file], file)] } });
      view.host.querySelector("[data-task-composer]").dispatchEvent(drop);
      await vi.waitFor(() => expect(tray()).toContain(file));
      await vi.waitFor(() => expect(view.host.querySelector("[data-task-composer] .composer-chip.ready")).not.toBeNull());
    };
    call.mockImplementation((method, params, options) => {
      if (method === "tasks.comment") return queue.submit(params, options);
      if (method === "tasks.attach") return Promise.resolve({ name: params.filename, path: `/store/${params.filename}`, mime: "text/plain", size: 4 });
      return new Promise(() => {});
    });
    await attach("first.txt");
    say(view, "With a file");
    expect(view.rows().at(-1).textContent).toContain("first.txt");
    await vi.waitFor(() => expect(tray()).toEqual([]));
    await attach("second.txt");
    await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
    expect(listed("tasks.comment")[0][1].attachments.map((file) => file.name)).toEqual(["first.txt"]);
    await vi.waitFor(async () => expect((await savedDraft()).files.map((file) => file.descriptor.name)).toEqual(["second.txt"]));
    expect(tray()).toEqual(["second.txt"]);
  });
});

it("shows a message on both surfaces, and empties both boxes, from one send", async () => {
  const chat = await open("chat"), page = await open("page");
  type(chat, "Seen twice");
  await vi.waitFor(() => expect(page.field().value).toBe("Seen twice"));
  chat.submit();
  for (const view of [chat, page]) {
    expect(view.pending()).toEqual(["Seen twice"]);
    expect(view.field().value).toBe("");
  }
  page.submit();
  await vi.waitFor(() => expect(listed("tasks.comment")).toHaveLength(1));
  const landed = said(2, "Seen twice");
  queue.accept(0, landed.id);
  await land(landed);
  for (const view of [chat, page]) await vi.waitFor(() => expect(view.pending()).toEqual([]));
  expect(listed("tasks.comment")).toHaveLength(1);
});
