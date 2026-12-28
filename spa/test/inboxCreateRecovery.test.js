// @vitest-environment jsdom
// An agent create that a reload or a lost reply interrupts (#272), driven
// through the real modal, UI store and durable write service. `reload` drops
// every module and opens the page again on the same storage.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { announced, holds, painted } from "./waits.js";

const mocks = vi.hoisted(() => ({ call: null, service: null, navigate: vi.fn() }));
vi.mock("../src/core/inboxShell.js", () => ({ goFromInbox: mocks.navigate }));
vi.mock("../src/sheets/newRepo.js", () => ({ openNewRepo: vi.fn() }));
vi.mock("../src/core/createWorkspaceWizard.js", () => ({ openCreateWorkspaceWizard: vi.fn() }));
vi.mock("../src/core/inboxDevices.js", () => ({
  creationCall: () => mocks.call, deviceCatalog: async () => null, followDeviceCatalog: () => () => {},
}));
vi.mock("../src/core/writeOperationRuntime.js", async (original) => ({
  ...await original(), deviceWriteOperations: () => mocks.service,
}));
vi.mock("../src/core/changeEvents.js", async (original) => ({
  ...await original(), bridgeCapabilities: () => ({ agents: { projectWorkers: true } }),
}));
vi.mock("../src/core/motion.js", async (original) => ({ ...await original(),
  reveal: async (el) => { el.hidden = false; }, hide: async (el) => { el.hidden = true; }, settleHidden: (el) => { el.hidden = true; },
}));

const projects = [
  { id: "proj-1", name: "Build", deviceId: "dev-1", projectKey: "dev-1/proj-1" },
  { id: "proj-2", name: "Atlas", deviceId: "dev-1", projectKey: "dev-1/proj-2" },
];
const workspaces = [{ id: "ws-1", workspace_id: "ws-1", name: "wire", deviceId: "dev-1", projectKey: "dev-1/proj-1" }];
const identity = { accountId: "account", deviceId: "dev-1", principalId: "user:account" };
const never = () => new Promise(() => {});

/** The browser's lock manager, as far as this page's creates use it. */
const lockManager = (held = new Map()) => ({
  held,
  query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
  async request(name, { ifAvailable }, run) {
    if (!ifAvailable) throw new Error("only ifAvailable requests are modelled");
    if (held.has(name)) return run(null);
    held.set(name, true);
    try { return await run({ name }); } finally { held.delete(name); }
  },
});

const TabChannel = globalThis.BroadcastChannel;

let page;
let pagesOpened = 0;
let closedPages = 0;
let channels = [];
let opened;
let asked;
let answers;
let bridge;

/** Opens the page. A device call reaches the bridge only from a page that is
 *  still open, whichever page its form was mounted in. */
async function loadPage() {
  const thisPage = ++pagesOpened;
  mocks.call = (...args) => (thisPage > closedPages ? call(...args) : never());
  vi.resetModules();
  document.body.innerHTML = '<button id="opener">New</button>';
  const [modal, state, store, cache, writes, methods] = await Promise.all([
    import("../src/core/inboxCreate.js"), import("../src/core/localUiState.js"), import("../src/core/localUiStore.js"),
    import("../src/core/writeOperationCache.js"), import("../src/core/writeOperations.js"),
    import("../src/core/bridgeApi/v1/writeMethods.js"),
  ]);
  page = { ...modal, ...state, ...store, ...cache, ...writes, ...methods };
}

/** A bridge that keeps durable writes. It reserves a workspace id when it
 *  accepts, which is not yet a workspace. */
async function startDurableBridge({ journal = "journal", operations = [], onCreate } = {}) {
  const accept = async (_params, { write }) => ({ ok: true, bridge_epoch: "epoch",
    write: { phase: "ack", state: "accepted", revision: 1, operation_id: write.operation_id },
    result: { creation: { workspace: { id: "ws-reserved" } } } });
  const callRaw = vi.fn(async (method, params, options) => {
    if (method.startsWith("writes.")) return { journal_incarnation: journal, operations };
    bridge.creates.push(options.write.operation_id);
    return (onCreate || accept)(params, options);
  });
  bridge.cache = page.createWriteOperationCache(identity);
  mocks.service = page.createWriteOperationService({ ...identity, cache: bridge.cache });
  await mocks.service.bind({ active: () => true, session: { callRaw, onWriteFrame: () => () => {} },
    greeting: { bridge_epoch: "epoch", journal_incarnation: journal, capabilities: ["bridge.epoch", "environments"],
      ack_confirm_methods: ["workspace.create"] } });
}

/** The device has cut a workspace. */
function madeWorkspace(id, name) {
  bridge.workspaces.push(id);
  return { id, workspace_id: id, project_id: "proj-1", name };
}

const confirm = (over = {}) => mocks.service.handleFrame({ type: "writes.confirmed", bridge_epoch: "epoch",
  operation_id: bridge.creates[0], state: "succeeded", revision: 2,
  result: over.state === "failed" ? undefined : madeWorkspace("ws-new", "fresh"), ...over });

/** What `context.rpc` does with a creation call: the write service takes the
 *  methods the bridge confirms, and everything else is asked directly. */
function call(method, params, options) {
  asked.push([method, params]);
  if (method === "workspace.create" && mocks.service) return page.submitWrite(mocks.service, method, params, options);
  return Promise.resolve(answers[method](params));
}

/** The bridge answers a repeated creation id with the agent it made, within one
 *  conversation's roster only (bridge/src/agent.rs, `add_idempotent`). */
function addAgent({ entity_id, creation_id }) {
  const key = `${entity_id} ${creation_id}`;
  if (!bridge.agents.has(key)) bridge.agents.set(key, { id: `agent-${9 + bridge.agents.size}` });
  return { agent: bridge.agents.get(key) };
}

const flush = async (rounds = 25) => {
  for (let i = 0; i < rounds; i++) await new Promise((done) => setTimeout(done, 0));
};
const field = (selector) => document.querySelector(`.inbox-create ${selector}`);
const type = (selector, value) => {
  field(selector).value = value;
  field(selector).dispatchEvent(new Event("input", { bubbles: true }));
};
const placeIn = (placement) => {
  field(`[name=inbox-create-placement][value=${placement}]`).checked = true;
  field(`[name=inbox-create-placement][value=${placement}]`).dispatchEvent(new Event("change", { bubbles: true }));
};
const chooseWorkspace = (id) => {
  placeIn("workspace");
  field("[name=workspace]").value = id;
  field("[name=workspace]").dispatchEvent(new Event("change", { bubbles: true }));
};
const pressCreate = async () => {
  field("form").requestSubmit();
  await flush();
};
const open = async (over = {}) => {
  opened = page.openInboxCreate("agent", { projects, workspaces, devices: [{ id: "dev-1", name: "Laptop" }], items: [], ...over });
  await opened.ready;
  await flush();
};
const methods = () => asked.map(([method]) => method);
const paramsOf = (method) => asked.filter(([name]) => name === method).map(([, params]) => params);
const recovery = () => field("[data-create-recovery]");
const error = () => field(".inbox-create-error").textContent;

const FILL = {
  project: () => placeIn("project"),
  workspace: () => chooseWorkspace("ws-1"),
  new_workspace: () => { placeIn("new_workspace"); type("[name=workspace-label]", "fresh"); },
};
const fill = (placement, name = "Rail") => {
  FILL[placement]();
  type("[name=agent-label]", name);
};

/** The form still shows what `fill(placement)` put in it. */
function expectDraft(placement) {
  expect(field("form").closest("[hidden]")).toBe(null);
  expect(field("[name=inbox-create-placement]:checked").value).toBe(placement);
  expect(field("[name=agent-label]").value).toBe("Rail");
  if (placement === "workspace") expect(field("[name=workspace]").value).toBe("ws-1");
  if (placement === "new_workspace") expect(field("[name=workspace-label]").value).toBe("fresh");
}

function endOpenPages() {
  for (const channel of channels) channel.onmessage = null;
  channels = [];
  closedPages = pagesOpened;
  navigator.locks?.held.clear();
}

/** The page goes away mid-create. Its modules outlive it here, so it is cut off
 *  from the tab channel and the device: otherwise it would hear the next page's
 *  writes and finish the create itself. */
async function reload(restart = null) {
  await flush();
  endOpenPages();
  opened = null;
  mocks.service = null;
  await loadPage();
  if (restart) await startDurableBridge(restart);
  asked = [];
}

/** Another tab opens on the same storage. The first keeps running: its form
 *  leaves the document, and still acts on what it hears. */
async function openTab({ durable = false } = {}) {
  await flush();
  const first = { opened, form: field("form") };
  opened = null;
  await loadPage();
  if (durable) await startDurableBridge();
  return first;
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  mocks.navigate.mockClear();
  mocks.service = null;
  endOpenPages();
  vi.stubGlobal("BroadcastChannel", class extends TabChannel {
    constructor(name) {
      super(name);
      channels.push(this);
    }
  });
  asked = [];
  bridge = { creates: [], cache: null, agents: new Map(), workspaces: [] };
  Object.defineProperty(navigator, "locks", { configurable: true, value: lockManager() });
  answers = {
    "project.ensure_conversation": () => ({ entity_id: "run-p" }),
    "workspace.ensure_conversation": ({ workspace_id }) => ({ entity_id: `run-${workspace_id}` }),
    "workspace.create": ({ name }) => madeWorkspace(`ws-new-${bridge.workspaces.length + 1}`, name),
    "agent.add": addAgent,
  };
  history.replaceState(null, "", "#/inbox");
  await loadPage();
  await page.wipeUiRecords();
  await page.wipePendingOperations();
});

afterEach(async () => {
  await opened?.close();
  opened = null;
  await flush();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete navigator.locks;
});

describe("a reload while the agent is being added", () => {
  it.each(Object.keys(FILL))("finishes the %s create under its own creation id", async (placement) => {
    answers["agent.add"] = never;
    await open({ projectKey: "dev-1/proj-1" });
    fill(placement);
    await pressCreate();
    const [first] = paramsOf("agent.add");
    expect(first.creation_id).toBeTruthy();

    await reload();
    answers["agent.add"] = addAgent;
    await open({ projectKey: "dev-1/proj-2" });
    expect(field("[data-create-project]").value).toBe("dev-1/proj-1");
    expect(field("[name=agent-label]").value).toBe("Rail");
    expect(recovery().hidden).toBe(false);
    expect(asked).toEqual([]);

    await pressCreate();
    expect(paramsOf("agent.add")).toEqual([first]);
    expect(methods()).not.toContain("workspace.create");
    if (placement === "new_workspace") expect(paramsOf("workspace.ensure_conversation")).toEqual([{ workspace_id: "ws-new-1" }]);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agent: "agent-9" }));

    await flush();
    await open();
    expect(field("[name=agent-label]")?.value || "").toBe("");
    expect(recovery()?.hidden ?? true).toBe(true);
  });
});

describe("a new workspace on a bridge that keeps durable writes", () => {
  const submitNew = async (options) => {
    await startDurableBridge(options);
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
  };

  it("adds nothing until the workspace is confirmed", async () => {
    await submitNew();
    expect(bridge.creates).toHaveLength(1);
    expect(methods()).toEqual(["workspace.create"]);
    await confirm();
    await flush();
    expect(methods()).toEqual(["workspace.create", "workspace.ensure_conversation", "agent.add"]);
    expect(paramsOf("workspace.ensure_conversation")).toEqual([{ workspace_id: "ws-new" }]);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: "ws-new", agent: "agent-9" }));
  });

  it("waits for the same operation after a reload between acceptance and completion", async () => {
    await submitNew();
    await reload({});
    await open();
    expect(field("[name=workspace-label]").value).toBe("fresh");
    expect(field("[name=workspace-label]").readOnly).toBe(true);
    await pressCreate();
    expect(methods()).toEqual([]);
    await confirm();
    await flush();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
    expect(paramsOf("workspace.ensure_conversation")).toEqual([{ workspace_id: "ws-new" }]);
    expect(bridge.creates).toHaveLength(1);
  });

  it("uses a workspace that was confirmed while no modal was open", async () => {
    await submitNew();
    await reload({});
    await confirm();
    await open();
    await pressCreate();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
    expect(bridge.creates).toHaveLength(1);
  });

  it("settles a lost reply by asking after the operation", async () => {
    await submitNew({ onCreate: never });
    const [operation_id] = bridge.creates;
    await reload({ operations: [{ operation_id, state: "accepted", revision: 1 }] });
    await open();
    await pressCreate();
    expect(methods()).toEqual([]);
    await confirm();
    await flush();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
    expect(bridge.creates).toEqual([operation_id]);
  });

  it("never repeats an unresolved request, and an existing workspace recovers the draft", async () => {
    await submitNew();
    const { creationId } = Object.values((await page.readUiRecord(
      page.uiAddress({ view: "inbox-create", kind: "pending", sub: "agents" }))).value.creates)[0];
    await reload({ journal: "journal-2" });
    await open();
    await pressCreate();
    expect(error()).toContain("may already exist");
    expect(methods()).toEqual([]);
    await pressCreate();
    expect(methods()).toEqual([]);

    chooseWorkspace("ws-1");
    await pressCreate();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
    expect(paramsOf("agent.add")[0]).toMatchObject({ creation_id: creationId, name: "Rail" });
    expect(bridge.creates).toHaveLength(1);
  });

  it("asks for a new workspace again once the device has refused the first", async () => {
    await submitNew();
    await confirm({ state: "failed", effect: "unapplied", result: undefined, error: { code: "name_taken", message: "That name is taken." } });
    await flush();
    expect(error()).toBe("That name is taken.");
    expect(field("[name=workspace-label]").readOnly).toBe(false);
    type("[name=workspace-label]", "other");
    await pressCreate();
    expect(new Set(bridge.creates).size).toBe(2);
    expect(paramsOf("workspace.create")[1]).toEqual({ project_id: "proj-1", name: "other" });
    expect(methods()).not.toContain("agent.add");
  });
});

describe("a new workspace on a bridge that cannot say what became of it", () => {
  const submitLost = async (answer) => {
    answers["workspace.create"] = answer;
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
  };

  it("does not send it again after a reload", async () => {
    await submitLost(never);
    await reload();
    await open();
    await pressCreate();
    expect(error()).toContain("may already exist");
    expect(methods()).toEqual([]);
    chooseWorkspace("ws-1");
    await pressCreate();
    expect(methods()).toEqual(["workspace.ensure_conversation", "agent.add"]);
  });

  it("does not send it again from the open form after a lost reply", async () => {
    await submitLost(() => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true })));
    expect(error()).toContain("may already exist");
    await pressCreate();
    expect(methods()).toEqual(["workspace.create"]);
  });

  it("starts over with a blank draft that may ask for a new workspace", async () => {
    await submitLost(never);
    await reload();
    await open();
    field("[data-create-start-over]").click();
    await flush();
    expect(field("[name=agent-label]").value).toBe("");
    expect(recovery().hidden).toBe(true);
    answers["workspace.create"] = () => ({ id: "ws-2", name: "second" });
    fill("new_workspace", "Second");
    await pressCreate();
    expect(methods()).toEqual(["workspace.create", "workspace.ensure_conversation", "agent.add"]);
    await flush();
    await open();
    expect(recovery()?.hidden ?? true).toBe(true);
  });

  it("drops only the create it is pressed on, and asks the device for nothing", async () => {
    await submitLost(never);
    await opened.close();
    await flush();
    answers["agent.add"] = never;
    await open({ projectKey: "dev-1/proj-1" });
    fill("project", "Other");
    await pressCreate();
    await page.writeUiRecord(page.uiAddress({ view: "inbox-create", kind: "draft", sub: "task" }), { projectKey: "dev-1/proj-2", title: "Keep" });
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Other");
    field("[data-create-start-over]").click();
    await flush();
    await opened.close();
    await flush();
    expect(asked).toEqual([]);
    expect((await page.readUiRecord(page.uiAddress({ view: "inbox-create", kind: "draft", sub: "task" }))).value.title).toBe("Keep");
    await open();
    expect(field("[name=workspace-label]").value).toBe("fresh");
    expect(recovery().hidden).toBe(false);
  });
});

describe("what is saved", () => {
  const pending = async () => Object.values((await page.readUiRecord(
    page.uiAddress({ view: "inbox-create", kind: "pending", sub: "agents" })))?.value.creates || {});

  it("holds the draft, creation id and request before the request is sent", async () => {
    let atSend;
    mocks.call = async (method, params, options) => {
      if (method !== "workspace.create") return call(method, params);
      atSend = { options, entries: await pending() };
      return never();
    };
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
    expect(atSend.entries).toEqual([expect.objectContaining({
      projectKey: "dev-1/proj-1", creationId: expect.any(String),
      agent: expect.objectContaining({ placement: "new_workspace", name: "Rail", workspaceName: "fresh" }),
      workspaceRequest: { operationId: atSend.options.operationId, deviceId: "dev-1", params: { project_id: "proj-1", name: "fresh" } },
    })]);
  });

  it.each(["durable", "older"])("sends a %s bridge nothing when the pending draft could not be written", async (kind) => {
    const put = IDBObjectStore.prototype.put;
    const refused = [];
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function refusePending(record, key) {
      if (!String(key).includes("ui-pending")) return put.call(this, record, key);
      refused.push(Object.values(record.value.creates)[0]?.agent.workspaceName);
      throw new DOMException("The disk is full.", "QuotaExceededError");
    });
    if (kind === "durable") await startDurableBridge();
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
    await vi.waitFor(() => expect(error()).toContain("nothing was sent"), { timeout: 5000 });
    expect(refused[0]).toBe("fresh");
    expect(await pending()).toEqual([]);
    expect(asked).toEqual([]);
    expect(bridge.creates).toEqual([]);
    expect(field("[name=workspace-label]").value).toBe("fresh");
  });

  it.each(Object.keys(FILL).flatMap((placement) => [[placement, "with"], [placement, "without"]]))(
    "keeps the %s draft in view and says why when its create could not be saved, %s browser locks", async (placement, locks) => {
      if (locks === "without") delete navigator.locks;
      const put = IDBObjectStore.prototype.put;
      const disk = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function refusePending(record, key) {
        if (!String(key).includes("ui-pending")) return put.call(this, record, key);
        throw new DOMException("The disk is full.", "QuotaExceededError");
      });
      await open({ projectKey: "dev-1/proj-1" });
      fill(placement);
      await pressCreate();
      await vi.waitFor(() => expect(error()).toBe("Build couldn’t save this create, so nothing was sent. Try again."), { timeout: 5000 });
      expect(field(".inbox-create-error").hidden).toBe(false);
      expect(asked).toEqual([]);
      expect([bridge.workspaces.length, bridge.agents.size]).toEqual([0, 0]);
      expectDraft(placement);
      expect(field("[data-create-agent]").disabled).toBe(false);

      await opened.close();
      await flush();
      await open();
      expectDraft(placement);
      disk.mockRestore();
      await pressCreate();
      await vi.waitFor(() => expect(bridge.agents.size).toBe(1), { timeout: 5000 });
      expect(bridge.workspaces).toHaveLength(placement === "new_workspace" ? 1 : 0);
    });

  it("keeps only the id and the time of a finished create", async () => {
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
    await flush();
    const [{ creation_id }] = paramsOf("agent.add");
    expect((await page.readUiRecord(page.uiAddress({ view: "inbox-create", kind: "pending", sub: "agents" }))).value)
      .toEqual({ creates: {}, closed: { [creation_id]: expect.any(Number) } });
  });

  it("shows a newer draft first and keeps the interrupted create behind it", async () => {
    answers["agent.add"] = never;
    await open({ projectKey: "dev-1/proj-1" });
    fill("project", "First");
    await pressCreate();
    const [first] = paramsOf("agent.add");
    await opened.close();
    await flush();
    await open({ projectKey: "dev-1/proj-1" });
    expect(field("[name=agent-label]").value).toBe("");
    type("[name=agent-label]", "Second");
    await opened.close();

    await reload();
    answers["agent.add"] = addAgent;
    await open();
    expect(field("[name=agent-label]").value).toBe("Second");
    expect(recovery().hidden).toBe(true);
    await pressCreate();
    await flush();
    await open();
    expect(field("[name=agent-label]").value).toBe("First");
    await pressCreate();
    const ids = paramsOf("agent.add").map((params) => params.creation_id);
    expect(ids[0]).not.toBe(first.creation_id);
    expect(ids[1]).toBe(first.creation_id);
  });
});

describe("two live tabs", () => {
  const waiting = async () => {
    await startDurableBridge();
    await open({ projectKey: "dev-1/proj-1" });
    fill("new_workspace");
    await pressCreate();
  };

  it("leaves a create to the tab that is still running it", async () => {
    await waiting();
    await openTab({ durable: true });
    await open();
    expect(field("[name=agent-label]")?.value || "").toBe("");
    expect(recovery()?.hidden ?? true).toBe(true);
    await confirm();
    await flush();
    expect(bridge.creates).toHaveLength(1);
    expect(bridge.agents.size).toBe(1);
    expect(paramsOf("agent.add")).toHaveLength(1);
  });

  it("makes one agent when both offer the same create and one is sent somewhere else", async () => {
    await waiting();
    await reload({});
    await open();
    const first = await openTab({ durable: true });
    await open();
    expect(field("[name=agent-label]").value).toBe("Rail");
    first.form.dispatchEvent(new Event("submit", { cancelable: true }));
    await flush();
    chooseWorkspace("ws-1");
    await pressCreate();
    await confirm();
    await flush();
    expect(bridge.creates).toHaveLength(1);
    expect([...bridge.agents.keys()]).toEqual([expect.stringContaining("run-ws-new ")]);
    expect(error()).toContain("Another tab");
  });

  it("makes one agent from one confirmation in a browser without locks", async () => {
    delete navigator.locks;
    await waiting();
    await openTab({ durable: true });
    await open();
    await pressCreate();
    await confirm();
    await flush();
    expect(new Set(paramsOf("agent.add").map((params) => JSON.stringify(params))).size).toBe(1);
    expect(bridge.creates).toHaveLength(1);
    expect(bridge.agents.size).toBe(1);
  });
});

// The saved create decides, with or without a browser lock: one transaction
// reads its state and fixes its destination before anything is sent.
describe.each([["with", true], ["without", false]])("one create offered twice, %s browser locks", (_name, locks) => {
  beforeEach(() => { if (!locks) delete navigator.locks; });

  const saved = () => new Promise((done) => setTimeout(done, 250));
  const place = (form, placement, workspaceId = "") => {
    form.querySelector(`[name=inbox-create-placement][value=${placement}]`).checked = true;
    form.querySelector("[name=workspace]").value = workspaceId;
    if (placement === "new_workspace") form.querySelector("[name=workspace-label]").value = "stale";
    form.dispatchEvent(new Event("change"));
  };
  const submit = (form) => form.dispatchEvent(new Event("submit", { cancelable: true }));
  const errorIn = (form) => form.querySelector(".inbox-create-error").textContent;
  const STALE_MOVES = { project: ["project"], workspace: ["workspace", "ws-1"], new_workspace: ["new_workspace"] };

  /** Two tabs on one unsent draft, so both forms hold the same creation id. */
  const sameDraftTwice = async () => {
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await saved();
    const { form } = await openTab();
    await open();
    expect(field("[name=agent-label]").value).toBe("Rail");
    return form;
  };

  it.each(Object.keys(STALE_MOVES))("sends nothing when a stale tab submits a finished create again, to a %s", async (placement) => {
    const stale = await sameDraftTwice();
    await pressCreate();
    await flush();
    expect(bridge.agents.size).toBe(1);
    const before = asked.length;

    place(stale, ...STALE_MOVES[placement]);
    submit(stale);
    await flush();
    expect(asked.slice(before)).toEqual([]);
    expect([bridge.workspaces.length, bridge.agents.size]).toEqual([0, 1]);
    expect(errorIn(stale)).toContain("already");
    expect(stale.querySelector(".inbox-create-error").hidden).toBe(false);
    expect(stale.querySelector("[name=inbox-create-placement]:checked").value).toBe(placement);
    expect(stale.querySelector("[name=agent-label]").value).toBe("Rail");
    expect(stale.querySelector("[data-create-recovery]").hidden).toBe(false);
  });

  it.each(Object.keys(STALE_MOVES))("cuts one workspace when a stale tab submits to a %s while the request is in flight", async (placement) => {
    let answer;
    answers["workspace.create"] = ({ name }) => new Promise((done) => { answer = () => done(madeWorkspace("ws-new", name)); });
    const stale = await sameDraftTwice();
    fill("new_workspace");
    await pressCreate();
    expect(methods()).toEqual(["workspace.create"]);

    place(stale, ...STALE_MOVES[placement]);
    submit(stale);
    await flush();
    expect(methods()).toEqual(["workspace.create"]);
    expect(errorIn(stale)).toMatch(/Another tab|another tab/);
    expect(stale.querySelector("[name=agent-label]").value).toBe("Rail");

    answer();
    await flush();
    expect(bridge.workspaces).toEqual(["ws-new"]);
    expect([...bridge.agents.keys()]).toEqual([expect.stringContaining("run-ws-new ")]);
  });

  it("sends nothing for a create another tab started over", async () => {
    await sameDraftTwice().then(async (stale) => {
      answers["agent.add"] = () => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
      await pressCreate();
      field("[data-create-start-over]").click();
      await flush();
      const before = asked.length;
      submit(stale);
      await flush();
      expect(asked.slice(before)).toEqual([]);
      expect(errorIn(stale)).toContain("already");
    });
  });

  it("lets one of two simultaneous submissions choose the destination", async () => {
    const other = await sameDraftTwice();
    place(other, "workspace", "ws-1");
    submit(other);
    submit(field("form"));
    await flush(60);
    expect(bridge.agents.size).toBe(1);
    expect(paramsOf("agent.add")).toHaveLength(1);
    expect(methods().filter((method) => method.endsWith("ensure_conversation"))).toHaveLength(1);
  });

  it("keeps the destination of a create whose page went away while sending", async () => {
    answers["agent.add"] = (params) => { addAgent(params); return never(); };
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await pressCreate();
    const [first] = paramsOf("agent.add");
    await reload();
    answers["agent.add"] = addAgent;
    await open();
    chooseWorkspace("ws-1");
    await pressCreate();
    expect(asked).toEqual([]);
    expect(error()).toContain("nothing was sent");
    expect(field("[name=agent-label]").value).toBe("Rail");

    placeIn("project");
    await pressCreate();
    expect(paramsOf("agent.add")).toEqual([first]);
    expect(bridge.agents.size).toBe(1);
  });

  it("keeps the destination after a lost reply in the open form, until it is started over", async () => {
    answers["agent.add"] = (params) => {
      addAgent(params);
      return Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
    };
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await pressCreate();
    const before = asked.length;
    chooseWorkspace("ws-1");
    await pressCreate();
    expect(asked.slice(before)).toEqual([]);
    expect(bridge.agents.size).toBe(1);

    answers["agent.add"] = addAgent;
    field("[data-create-start-over]").click();
    await flush();
    fill("workspace", "Second");
    await pressCreate();
    const [first, second] = paramsOf("agent.add");
    expect(second.creation_id).not.toBe(first.creation_id);
  });

  it("lets a refused agent be made somewhere else", async () => {
    answers["agent.add"] = () => Promise.reject(new Error("The device is busy."));
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await pressCreate();
    expect(error()).toBe("The device is busy.");
    answers["agent.add"] = addAgent;
    chooseWorkspace("ws-1");
    await pressCreate();
    expect([...bridge.agents.keys()]).toEqual([expect.stringContaining("run-ws-1 ")]);
  });
});

it("stops a tab whose workspace is confirmed after another tab sent the create elsewhere", async () => {
  delete navigator.locks;
  await startDurableBridge();
  await open({ projectKey: "dev-1/proj-1" });
  fill("new_workspace");
  await pressCreate();
  const waiting = await openTab({ durable: true });
  await open();
  chooseWorkspace("ws-1");
  await pressCreate();
  await confirm();
  await flush(60);
  expect(bridge.creates).toHaveLength(1);
  expect(bridge.workspaces).toEqual(["ws-new"]);
  expect([...bridge.agents.keys()]).toEqual([expect.stringContaining("run-ws-1 ")]);
  expect(paramsOf("workspace.ensure_conversation")).toEqual([{ workspace_id: "ws-1" }]);
  expect(waiting.form.querySelector(".inbox-create-error").textContent).toContain("nothing was sent");
});

// One slot holds the unsent draft, and every tab shares it. A tab that is
// behind may only clear the draft it knows.
describe.each([["with", true], ["without", false]])("a newer draft saved in another tab, %s browser locks", (_name, locks) => {
  beforeEach(() => { if (!locks) delete navigator.locks; });

  const saved = () => new Promise((done) => setTimeout(done, 250));
  const submit = (form) => form.dispatchEvent(new Event("submit", { cancelable: true }));
  const rename = (form, name) => {
    form.querySelector("[name=agent-label]").value = name;
    form.querySelector("[name=agent-label]").dispatchEvent(new Event("input", { bubbles: true }));
  };
  const nameIn = (dialog) => dialog.querySelector("[name=agent-label]").value;
  const reopen = async () => {
    await opened.close();
    await open();
  };

  /** Draft "Rail" is open in this tab and in the stale one it answers. */
  const railTwice = async () => {
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await saved();
    const { form, opened: modal } = await openTab();
    await open();
    expect(field("[name=agent-label]").value).toBe("Rail");
    return { form, modal, dialog: form.closest(".inbox-create") };
  };

  /** This tab saves the draft "Second" and closes its modal. */
  const saveSecond = async () => {
    await open({ projectKey: "dev-1/proj-1" });
    expect(field("[name=agent-label]").value).toBe("");
    fill("workspace", "Second");
    await saved();
    await opened.close();
  };

  /** "Rail" is finished here and "Second" saved, then the stale tab is refused. */
  const refusedBehindSecond = async () => {
    const stale = await railTwice();
    await pressCreate();
    await saveSecond();
    submit(stale.form);
    await flush();
    expect(stale.form.querySelector(".inbox-create-error").textContent).toContain("already");
    return stale;
  };

  const expectSecond = () => {
    expect(field("[name=agent-label]").value).toBe("Second");
    expect(field("[name=workspace]").value).toBe("ws-1");
    expect(recovery().hidden).toBe(true);
  };

  it("keeps it when the stale tab starts over, and sends nothing", async () => {
    const stale = await refusedBehindSecond();
    const before = asked.length;
    stale.form.querySelector("[data-create-start-over]").click();
    await saved();
    await stale.modal.close();
    await open();
    expectSecond();
    expect(asked.slice(before)).toEqual([]);
    expect(paramsOf("agent.add")).toHaveLength(1);
    expect(bridge.agents.size).toBe(1);
  });

  it("keeps it when the stale tab starts over with an edit still waiting to be saved", async () => {
    const stale = await refusedBehindSecond();
    rename(stale.form, "Late edit");
    stale.form.querySelector("[data-create-start-over]").click();
    await saved();
    await stale.modal.close();
    await open();
    expectSecond();
    expect(paramsOf("agent.add")).toHaveLength(1);
  });

  it("shows it in the stale tab after starting over, so typing there cannot replace it unseen", async () => {
    const stale = await refusedBehindSecond();
    stale.form.querySelector("[data-create-start-over]").click();
    await flush();
    expect(nameIn(stale.dialog)).toBe("Second");
    expect(stale.dialog.querySelector(".inbox-create-error").textContent).toContain("another tab");
  });

  /** "Rail" is refused here and "Second" saved, so the stale tab may still
   *  send "Rail". Answers with the device ready to make it. */
  const sendableBehindSecond = async () => {
    const stale = await railTwice();
    let refuse;
    answers["agent.add"] = () => new Promise((_done, reject) => { refuse = () => reject(new Error("The device is busy.")); });
    await pressCreate();
    await opened.close();
    await saveSecond();
    refuse();
    await flush();
    answers["agent.add"] = addAgent;
    return stale;
  };

  it.each([["", "Rail"], [" with an edit still waiting to be saved", "Late edit"]])(
    "keeps it when the stale tab creates its own draft%s", async (_when, name) => {
      const stale = await sendableBehindSecond();
      if (name !== "Rail") rename(stale.form, name);
      submit(stale.form);
      await saved();
      expect(paramsOf("agent.add").map((params) => params.name).at(-1)).toBe(name);
      expect(paramsOf("agent.add")).toHaveLength(2);
      expect(bridge.agents.size).toBe(1);
      await open();
      expectSecond();
    });

  it.each([
    ["is refused", { name: "Rail" }],
    ["is refused with an edit still waiting to be saved", { name: "Late edit" }],
    ["gets no answer", { name: "Rail", uncertain: true }],
    ["gets no answer with an edit still waiting to be saved", { name: "Late edit", uncertain: true }],
  ])("keeps it when the stale tab's own create %s, and on its retry", async (_when, { name, uncertain = false }) => {
    const stale = await sendableBehindSecond();
    answers["agent.add"] = () => Promise.reject(Object.assign(new Error("The device said no."), { uncertain }));
    if (name !== "Rail") rename(stale.form, name);
    submit(stale.form);
    await saved();
    expect(paramsOf("agent.add")).toHaveLength(2);
    expect(stale.form.querySelector(".inbox-create-error").textContent).toContain("The device said no.");
    expect(nameIn(stale.dialog)).toBe(name);
    await open();
    expectSecond();
    await opened.close();

    // The draft it kept still makes one agent, under the same creation id.
    answers["agent.add"] = addAgent;
    submit(stale.form);
    await saved();
    const sent = paramsOf("agent.add");
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((params) => params.creation_id)).size).toBe(1);
    expect(sent.at(-1).name).toBe(name);
    expect(bridge.agents.size).toBe(1);
    await open();
    expectSecond();
  });

  it("keeps a later edit of the same draft when the stale tab starts over", async () => {
    const stale = await railTwice();
    answers["agent.add"] = () => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
    submit(stale.form);
    await flush();
    type("[name=agent-label]", "Rail, edited later");
    await saved();
    await opened.close();
    stale.form.querySelector("[data-create-start-over]").click();
    await saved();
    await stale.modal.close();
    await open();
    expect(field("[name=agent-label]").value).toBe("Rail, edited later");
    expect(recovery().textContent).toContain("Start over");
  });

  it("clears its own draft when nothing newer is saved", async () => {
    answers["agent.add"] = () => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await pressCreate();
    field("[data-create-start-over]").click();
    await flush();
    expect(field("[name=agent-label]").value).toBe("");
    await reopen();
    expect(field("[name=agent-label]").value).toBe("");
    expect(recovery().hidden).toBe(true);
  });

  it.each([["", "Rail"], [" and an edit still waiting to be saved", "Late edit"]])(
    "keeps the draft%s when starting over could not be saved", async (_when, name) => {
      answers["agent.add"] = () => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
      await open({ projectKey: "dev-1/proj-1" });
      fill("project");
      await pressCreate();
      const [first] = paramsOf("agent.add");
      const put = IDBObjectStore.prototype.put;
      const disk = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function refusePending(record, key) {
        if (!String(key).includes("ui-pending")) return put.call(this, record, key);
        throw new DOMException("The disk is full.", "QuotaExceededError");
      });
      if (name !== "Rail") type("[name=agent-label]", name);
      field("[data-create-start-over]").click();
      await vi.waitFor(() => expect(error()).toContain("couldn’t start over"), { timeout: 5000 });
      expect(field(".inbox-create-error").hidden).toBe(false);
      expect(field("[name=agent-label]").value).toBe(name);
      expect(recovery().hidden).toBe(false);
      expect(field("[data-create-project]").disabled).toBe(false);
      expect(field("[data-create-agent]").disabled).toBe(false);

      await reopen();
      expect(field("[name=agent-label]").value).toBe(name);
      expect(recovery().hidden).toBe(false);
      expect(paramsOf("agent.add")).toHaveLength(1);

      disk.mockRestore();
      field("[data-create-start-over]").click();
      await flush();
      expect(field("[name=agent-label]").value).toBe("");
      await reopen();
      expect(field("[name=agent-label]").value).toBe("");
      answers["agent.add"] = addAgent;
      await pressCreate();
      expect(paramsOf("agent.add").at(-1).creation_id).not.toBe(first.creation_id);
    });
});

// Typing autosaves. A tab whose form is behind the saved draft must not put its
// own text over it, and must not lose that text either (#283).
describe("typing in two tabs on one draft", () => {
  beforeEach(() => sessionStorage.clear());

  const saved = () => new Promise((done) => setTimeout(done, 250));
  const rename = (dialog, name) => {
    dialog.querySelector("[name=agent-label]").value = name;
    dialog.querySelector("[name=agent-label]").dispatchEvent(new Event("input", { bubbles: true }));
  };
  const nameIn = (dialog) => dialog.querySelector("[name=agent-label]").value;
  const othersIn = (dialog) => [...dialog.querySelectorAll("[data-other-draft]")];
  const here = () => field("form").closest(".inbox-create");
  const otherName = (row) => row.querySelector("[data-other-name]").textContent;
  const otherNames = (dialog = here()) => othersIn(dialog).map(otherName);
  const namedDraft = (dialog, name) => othersIn(dialog).find((row) => otherName(row) === name);
  const seeOtherNames = (dialog, names) =>
    painted(holds(() => expect(otherNames(dialog)).toEqual(names)), dialog);
  const waitForDraftRecord = (sub, hasName) => {
    const { readUiRecord, subscribeUiRecords, uiAddress } = page;
    const address = uiAddress({ view: "inbox-create", kind: "draft", sub });
    return announced(
      (hear) => subscribeUiRecords(address, hear),
      async () => hasName((await readUiRecord(address))?.value),
    );
  };
  const savedInSlot = (name) => waitForDraftRecord("agent", (value) => value?.agent?.name === name);
  const savedOnShelf = (name) => waitForDraftRecord(
    "agent-shelf",
    (value) => Object.values(value?.drafts ?? {}).some((draft) => draft.agent?.name === name),
  );

  const press = async (dialog, action, name) => {
    const button = await painted((root) => {
      const available = namedDraft(root, name)?.querySelector(`[data-other-${action}]`);
      return available && !available.disabled ? available : null;
    }, dialog);
    const form = dialog.querySelector("form");
    button.click();
    if (action === "discard") {
      await painted((root) => !namedDraft(root, name), dialog);
    } else {
      await painted((root) => root.querySelector("form") !== form
        && root.querySelector("[name=agent-label]")?.value === name, dialog);
    }
  };

  /** "Rail" is open in both tabs. This one then saves "Newer". */
  const behindNewer = async () => {
    await open({ projectKey: "dev-1/proj-1" });
    fill("project");
    await savedInSlot("Rail");
    const { form, opened: modal } = await openTab();
    await open();
    type("[name=agent-label]", "Newer");
    await savedInSlot("Newer");
    const dialog = form.closest(".inbox-create");
    await seeOtherNames(dialog, ["Newer"]);
    return { modal, dialog };
  };

  it("keeps the newer draft and the stale tab's edit, across a reload", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    expect(nameIn(stale.dialog)).toBe("Stale edit");
    expect(otherNames(stale.dialog)).toEqual(["Newer"]);
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await seeOtherNames(here(), ["Stale edit"]);
    expect(otherNames()).toEqual(["Stale edit"]);
  });

  it("goes on keeping both as each tab types", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale one");
    await savedOnShelf("Stale one");
    type("[name=agent-label]", "Newer two");
    await savedInSlot("Newer two");
    rename(stale.dialog, "Stale two");
    await savedOnShelf("Stale two");
    await seeOtherNames(stale.dialog, ["Newer two"]);
    expect(otherNames(stale.dialog)).toEqual(["Newer two"]);
    await seeOtherNames(here(), ["Stale two"]);
    expect(otherNames()).toEqual(["Stale two"]);
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer two");
    await seeOtherNames(here(), ["Stale two"]);
    expect(otherNames()).toEqual(["Stale two"]);
  });

  it("moves the form between the drafts without losing either", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    await press(stale.dialog, "show", "Newer");
    expect(nameIn(stale.dialog)).toBe("Newer");
    await seeOtherNames(stale.dialog, ["Stale edit"]);
    expect(otherNames(stale.dialog)).toEqual(["Stale edit"]);
    await press(stale.dialog, "show", "Stale edit");
    expect(nameIn(stale.dialog)).toBe("Stale edit");
    rename(stale.dialog, "Stale edit, longer");
    await savedOnShelf("Stale edit, longer");
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await seeOtherNames(here(), ["Stale edit, longer"]);
    expect(otherNames()).toEqual(["Stale edit, longer"]);
  });

  it("keeps an edit made just before another draft is shown", async () => {
    const stale = await behindNewer();
    await seeOtherNames(stale.dialog, ["Newer"]);
    expect(otherNames(stale.dialog)).toEqual(["Newer"]);
    rename(stale.dialog, "Last words");
    await press(stale.dialog, "show", "Newer");
    expect(nameIn(stale.dialog)).toBe("Newer");
    await seeOtherNames(stale.dialog, ["Last words"]);
    expect(otherNames(stale.dialog)).toEqual(["Last words"]);
  });

  it("discards only the draft it is asked to", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await press(here(), "discard", "Stale edit");
    expect(otherNames()).toEqual([]);
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    expect(otherNames()).toEqual([]);
  });

  /** The stale page ends with its write still waiting: only its journal has
   *  the edit. Answers how to put that journal in front of the next page. */
  const loseWrite = async (stale) => {
    rename(stale.dialog, "Unsaved edit");
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => { throw new DOMException("Gone", "AbortError"); });
    window.dispatchEvent(new Event("pagehide"));
    const journal = { ...sessionStorage };
    await flush();
    put.mockRestore();
    expect(Object.keys(journal)).toHaveLength(1);
    return () => Object.entries(journal).forEach(([key, value]) => sessionStorage.setItem(key, value));
  };

  it.each(["before", "after"])("keeps both when a reload replays an edit made %s the newest save", async (when) => {
    const stale = await behindNewer();
    const saveNewest = async () => {
      type("[name=agent-label]", "Newest");
      await savedInSlot("Newest");
    };
    if (when === "after") await saveNewest();
    const replay = await loseWrite(stale);
    if (when === "before") await saveNewest();
    await reload();
    replay();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newest");
    await seeOtherNames(here(), ["Unsaved edit"]);
    expect(otherNames()).toEqual(["Unsaved edit"]);
  });

  it("leaves nothing behind when the stale tab typed nothing", async () => {
    const stale = await behindNewer();
    await stale.modal.close();
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    expect(otherNames()).toEqual([]);
  });

  it("does not take an edit in one tab after another for a conflict", async () => {
    await behindNewer();
    await opened.close();
    await open();
    type("[name=agent-label]", "Newer still");
    await savedInSlot("Newer still");
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer still");
    expect(otherNames()).toEqual([]);
  });

  it("makes the stale tab's agent and keeps the newer draft", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    stale.dialog.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await saved();
    expect(paramsOf("agent.add").map((params) => params.name)).toEqual(["Stale edit"]);
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    expect(otherNames()).toEqual([]);
  });

  it("keeps an unfinished create recoverable from a draft that was set aside", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    answers["agent.add"] = () => Promise.reject(Object.assign(new Error("Connection lost"), { uncertain: true }));
    await pressCreate();
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    expect(recovery().hidden).toBe(false);
    await press(here(), "show", "Stale edit");
    expect(field("[name=agent-label]").value).toBe("Stale edit");
    expect(recovery().hidden).toBe(false);
    await seeOtherNames(here(), ["Newer"]);
    expect(otherNames()).toEqual(["Newer"]);
  });

  it("sets a failed create aside when a newer draft took the slot meanwhile", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    answers["agent.add"] = () => Promise.reject(new Error("No room"));
    stale.dialog.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await saved();
    expect(stale.dialog.querySelector(".inbox-create-error").textContent).toContain("No room");
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await seeOtherNames(here(), ["Stale edit"]);
    expect(otherNames()).toEqual(["Stale edit"]);
  });

  it("keeps an edit that was waiting when its create was refused", async () => {
    const stale = await behindNewer();
    await pressCreate();
    await open();
    fill("project", "Second");
    await savedInSlot("Second");
    rename(stale.dialog, "Late edit");
    stale.dialog.querySelector("form").dispatchEvent(new Event("submit", { cancelable: true }));
    await saved();
    expect(paramsOf("agent.add").map((params) => params.name)).toEqual(["Newer"]);
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Second");
    await seeOtherNames(here(), ["Late edit"]);
    expect(otherNames()).toEqual(["Late edit"]);
  });

  it("keeps both edits when two tabs show the same draft set aside", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Aside");
    await savedOnShelf("Aside");
    await stale.modal.close();
    await press(here(), "show", "Aside");
    const { form } = await openTab();
    const first = form.closest(".inbox-create");
    await open();
    await press(here(), "show", "Aside");
    expect([nameIn(first), nameIn(here())]).toEqual(["Aside", "Aside"]);
    rename(first, "Aside one");
    await savedOnShelf("Aside one");
    type("[name=agent-label]", "Aside two");
    await savedOnShelf("Aside two");
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await painted(holds(() => expect(otherNames().sort()).toEqual(["Aside one", "Aside two"])), here());
    expect(otherNames().sort()).toEqual(["Aside one", "Aside two"]);
  });

  /** "Newer" is in the slot, "Aside" is on the shelf, and this form shows it. */
  const showingAside = async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Aside");
    await savedOnShelf("Aside");
    await stale.modal.close();
    await reload();
    await open();
    await press(here(), "show", "Aside");
    expect(nameIn(here())).toBe("Aside");
  };
  const renameAndSave = async (dialog, name) => {
    rename(dialog, name);
    await savedOnShelf(name);
  };
  const expectAfterReload = async (names) => {
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await painted(holds(() => expect(otherNames().sort()).toEqual(names)), here());
    expect(otherNames().sort()).toEqual(names);
  };

  it("keeps a draft set aside when an edit to it is saved, then undone", async () => {
    await showingAside();
    await renameAndSave(here(), "Aside, edited");
    await renameAndSave(here(), "Aside");
    await expectAfterReload(["Aside"]);
  });

  it("keeps an undone draft when another tab has taken up the edit", async () => {
    await showingAside();
    await renameAndSave(here(), "Aside, edited");
    const { form } = await openTab();
    const first = form.closest(".inbox-create");
    await open();
    await press(here(), "show", "Aside, edited");
    await renameAndSave(here(), "Aside, edited twice");
    await renameAndSave(first, "Aside");
    await expectAfterReload(["Aside", "Aside, edited twice"]);
  });

  it("leaves a draft set aside to the tab that edited it when this one changed nothing", async () => {
    await showingAside();
    const { form } = await openTab();
    const first = form.closest(".inbox-create");
    await open();
    await press(here(), "show", "Aside");
    await renameAndSave(here(), "Aside, edited");
    rename(first, "Aside");
    await saved();
    await expectAfterReload(["Aside, edited"]);
  });

  it("keeps an undone draft when a reload replays the undo", async () => {
    await showingAside();
    const { readShelf, revisionOf, saveDraft } = await import("../src/core/inboxDraftStore.js");
    const address = page.uiAddress({ view: "inbox-create", kind: "draft", sub: "agent" });
    const [[id, aside]] = Object.entries(await readShelf());
    const base = revisionOf(aside);
    const edit = (count, name) => ({ ...aside, agent: { ...aside.agent, name },
      stamp: { form: "gone", edit: count, base, from: { form: id, revision: base } } });
    expect(await saveDraft(address, edit(1, "Aside, edited"))).toBe("shelf");
    // Stamped before the first write had answered, as a journal entry can be.
    expect(await saveDraft(address, edit(2, "Aside"))).toBe("shelf");
    await expectAfterReload(["Aside"]);
  });

  it("discards the newer draft from the stale tab, which then saves its own", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    await press(stale.dialog, "discard", "Newer");
    rename(stale.dialog, "Stale edit two");
    await savedInSlot("Stale edit two");
    await opened.close();
    await reload();
    await open();
    expect(field("[name=agent-label]").value).toBe("Stale edit two");
    expect(otherNames()).toEqual([]);
  });

  it("sets aside a journaled edit from before drafts were stamped", async () => {
    await behindNewer();
    const address = page.uiAddress({ view: "inbox-create", kind: "draft", sub: "agent" });
    const { value } = await page.readUiRecord(address);
    const { stamp: _stamp, ...old } = { ...value, agent: { ...value.agent, name: "Old edit" } };
    await reload();
    sessionStorage.setItem(`build.ui.pending:${JSON.stringify(["", "", address.kind, address.sub])}`,
      JSON.stringify({ at: Date.now() + 1000, source: "old-page", sequence: 1, value: old }));
    await open();
    expect(field("[name=agent-label]").value).toBe("Newer");
    await seeOtherNames(here(), ["Old edit"]);
    expect(otherNames()).toEqual(["Old edit"]);
  });

  it("does not swap drafts while a create is running", async () => {
    const stale = await behindNewer();
    rename(stale.dialog, "Stale edit");
    await savedOnShelf("Stale edit");
    answers["agent.add"] = never;
    await seeOtherNames(here(), ["Stale edit"]);
    await pressCreate();
    const buttons = [...here().querySelectorAll("[data-other-draft] button")];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });
});
