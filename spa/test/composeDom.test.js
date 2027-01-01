// @vitest-environment jsdom
// The global compose box: pinned at the inbox rail's top, opened from anywhere
// by `c`, capture-first on submit, queued while the device is away — and the
// advanced panel for the times the destination is already known.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sessionAnswering } from "./deviceSessionFixture.js";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { announced, called } from "./waits.js";

const bodyHtml = readFileSync(resolve("index.html"), "utf8").match(/<body>([\s\S]*)<\/body>/)[1];

let feedItems = [];
let feedProjects = [];
// The per-device slices of the snapshot, for the cases that have more than one
// device; null means a fixture with one device, which is what a snapshot with
// no `devices` is.
let feedDevices = null;
let subscriber = null;
const feedSnapshot = () => ({ items: feedItems, projects: feedProjects, ...(feedDevices ? { devices: feedDevices } : {}) });
const refreshFeed = vi.fn(async () => {
  subscriber?.(feedSnapshot());
  return [];
});
vi.mock("../src/core/taskFeed.js", () => ({
  subscribeFeed: (fn) => {
    subscriber = fn;
    fn(feedSnapshot());
    return () => {};
  },
  startFeed: () => {},
  stopFeed: () => {},
  refreshFeed: (...args) => refreshFeed(...args),
  dropFeedDevice: () => {},
}));

let App;
let initCompose;
let flushCaptures;
let pendingCaptureRows;
let adoptCaptureRecord;
let forgetCaptureRecord;
let subscribePendingCaptures;
let CAPTURE_QUEUE_KEY;
let adoptDeviceSession, adoptBridgeSelection;
let resetDeviceContexts;
let setContextOffline;
let modelCatalog;
// What the one device on this account answers. The context adopted below calls
// it, so a test that hands over a new one is that bridge answering differently.
const bridge = { call: null };

const $ = (selector) => document.querySelector(selector);
const type = (selector, value) => {
  const control = $(selector);
  control.value = value;
  control.dispatchEvent(new Event("input", { bubbles: true }));
  return control;
};
const press = (key, target = document.body) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true });
  Object.defineProperty(event, "target", { value: target });
  document.dispatchEvent(event);
};

const captureRecord = (over = {}) => ({
  id: "capture-1",
  text: "fix the login redirect",
  created_at: "2026-08-14T10:00:00Z",
  state: "routing",
  routing: null,
  question: null,
  ...over,
});

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  localStorage.clear();
  document.body.innerHTML = bodyHtml;
  const composeHost = document.createElement("div");
  composeHost.id = "compose";
  document.getElementById("inbox-rail").insertBefore(composeHost, document.getElementById("inbox-list"));
  document.body.className = "";
  location.hash = "";
  feedItems = [{ kind: "branch", project_id: "p1", project: "relaydb", branch: "build/login", run_id: "run-1" }];
  feedProjects = [
    { id: "p1", name: "relaydb" },
    { id: "p2", name: "dotfiles" },
  ];
  feedDevices = null;
  refreshFeed.mockClear();
  ({ App } = await import("../src/app.js"));
  ({ initCompose, flushCaptures, pendingCaptureRows, adoptCaptureRecord, forgetCaptureRecord, subscribePendingCaptures } =
    await import("../src/core/composeView.js"));
  ({ CAPTURE_QUEUE_KEY } = await import("../src/core/compose.js"));
  ({ adoptBridgeSelection, adoptDeviceSession, resetDeviceContexts, setContextOffline } = await import("../src/core/deviceContexts.js"));
  App.route = { name: "inbox" };
  App.gated = false;
  // The harnesses the composer offers are the creation device's, so the one
  // device on this account answers for them.
  modelCatalog = {
    default_provider: "claude",
    providers: [
      { id: "codex_app_server", label: "Codex", models: [], efforts: [] },
      { id: "claude_adk", label: "Claude Code", models: [{ id: "opus", label: "Opus", supports_effort: true }], efforts: ["low"] },
    ],
  };
  bridge.call = vi.fn(async (method) => {
    if (method === "models.list") return modelCatalog;
    if (method === "capture.create") return captureRecord();
    if (method === "capture.get") return captureRecord();
    if (method === "task.create") return { project_id: "p1", task_id: "iss-3" };
    if (method === "branch.dispatch") return { project_id: "p1", branch: "build/login", run_id: "run-1", agent_id: "agent-1" };
    return { ok: true };
  });
  App.devices = [{ id: "dev-1", name: "Laptop", status: "online" }];
  App.selectedDeviceId = "dev-1";
  // the device creation goes to, landed and greeted
  adoptBridgeSelection(adoptDeviceSession(sessionAnswering(bridge)), { version: "2.0.0" }, null);
  initCompose();
});

afterEach(() => {
  resetDeviceContexts?.();
  App.devices = [];
  App.selectedDeviceId = null;
});


describe("where compose lives", () => {
  it("opens its advanced panel only after the draft cache readback", async () => {
    press("c");
    $("#compose-advanced").click();
    expect($("#compose-project")).toBeNull();
    await vi.waitFor(() => expect($("#compose-project")).not.toBeNull());
  });
  it("is pinned at the inbox rail's top, above the entries", () => {
    const rail = $("#inbox-rail");
    const host = $("#compose");
    expect(rail.contains(host)).toBe(true);
    expect(host.compareDocumentPosition($("#inbox-list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect($("#compose-open").textContent).toContain("What do you want to get done?");
  });

  it("survives the gate, because a capture is worth keeping before a device answers", () => {
    document.body.classList.add("gated");
    expect($("#compose-open")).toBeTruthy();
  });
});

describe("where the capture goes", () => {
  it("asks on the device creation goes to, by name", () => {
    press("c");
    expect($("#compose-text").placeholder).toBe("Capture on Laptop");
  });

  it("asks plainly while this client cannot name that device", () => {
    App.devices = [];
    App.selectedDeviceId = null;
    press("c");
    expect($("#compose-text").placeholder).toBe("What do you want to get done?");
  });
});

describe("the c shortcut", () => {
  it("opens the box and puts the caret in it", () => {
    press("c");
    expect($("#compose-text")).toBeTruthy();
    expect(document.activeElement).toBe($("#compose-text"));
  });

  it("stays out of the way while the letter is being typed somewhere", () => {
    const field = document.createElement("input");
    document.body.appendChild(field);
    press("c", field);
    expect($("#compose-text")).toBeNull();
  });

  it("stays shut behind a modal, which is a question already in flight", async () => {
    const { confirmAction } = await import("../src/core/confirm.js");
    const answered = confirmAction({ title: "Done?", intro: "", actions: [], confirmLabel: "Done" });
    press("c");
    expect($("#compose-text")).toBeNull();
    document.querySelector("[data-confirm-cancel]").click();
    await answered;
    press("c");
    expect($("#compose-text")).toBeTruthy();
  });

  it("closes on Escape, keeping nothing that was not sent", () => {
    press("c");
    type("#compose-text", "half a thought");
    press("Escape", $("#compose-text"));
    expect($("#compose-text")).toBeNull();
    expect($("#compose-open")).toBeTruthy();
  });
});

describe("capture first", () => {
  it("hands the text to the daemon and decides nothing about it", async () => {
    press("c");
    type("#compose-text", "fix the login redirect");
    $("#compose-send").click();

    expect(bridge.call).toHaveBeenCalledWith("capture.create", { text: "fix the login redirect" });
    await vi.waitFor(() => expect(refreshFeed).toHaveBeenCalled());
    expect($("#compose-text")).toBeNull(); // the box is done with it
  });

  it("refuses to send nothing", async () => {
    press("c");
    type("#compose-text", "   ");
    $("#compose-send").click();

    expect(bridge.call).not.toHaveBeenCalledWith("capture.create", expect.anything());
    expect($(".compose-error").hidden).toBe(false);
  });

  it("shows the capture on the inbox before the daemon has decided anything", async () => {
    press("c");
    type("#compose-text", "fix the login redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.state)).toEqual(["routing"]));
    const rows = pendingCaptureRows();
    expect(rows.map((row) => [row.capture_id, row.state])).toEqual([["capture-1", "routing"]]);
  });

  // The rail lists every machine's work and the picker narrows it to one, so
  // every row on it says which machine it is on — including the ones the client
  // is holding, which no device's feed carries yet. A capture goes to the
  // machine creation goes to, and that is the machine its row names.
  it("stamps the machine it went to on the row it is holding", async () => {
    press("c");
    type("#compose-text", "fix the login redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.deviceId)).toEqual(["dev-1"]));
    expect(pendingCaptureRows().map((row) => row.deviceId)).toEqual(["dev-1"]);
  });

  it("sends on ⌘/ctrl+Enter, since a capture can be more than one line", async () => {
    press("c");
    const text = type("#compose-text", "ship it");
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
    await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("capture.create", { text: "ship it" }));
    expect(bridge.call).toHaveBeenCalledWith("capture.create", { text: "ship it" });
  });
});

// A capture the client sent is watched until its route settles, and for two
// minutes after — the window where the routing is still visible and reversible.
describe("a route the client is watching", () => {
  const routedTo = (over) => ({ ...captureRecord({ state: "routed" }), ...over });

  it("projects the pending row from a cache write after create answers", async () => {
    const { readCached, writeCached } = await import("../src/core/localCache.js");
    // The refresh after create asks capture.get once. Hold that read open until
    // the cache write below, so its older text cannot land after the write.
    let answerRead;
    const answer = bridge.call.getMockImplementation();
    bridge.call.mockImplementation((method, ...args) => method === "capture.get"
      ? new Promise((resolve) => { answerRead = resolve; })
      : answer(method, ...args));
    press("c");
    type("#compose-text", "fix the login redirect");
    $("#compose-send").click();
    await vi.waitFor(async () => expect((await readCached({ deviceId: "dev-1", entityId: "capture-1", kind: "capture" }))?.value.text).toBe("fix the login redirect"));
    const address = { deviceId: "dev-1", entityId: "capture-1", kind: "capture" };
    expect((await readCached(address))?.value.text).toBe("fix the login redirect");
    await called(bridge.call, () => answerRead !== undefined);

    await writeCached(address, captureRecord({ text: "the cache changed this capture" }));
    answerRead(captureRecord());
    await vi.waitFor(() => expect(pendingCaptureRows()[0]?.title).toContain("the cache changed this capture"));
    expect(pendingCaptureRows()[0].title).toContain("the cache changed this capture");
  });

  it("writes a rerouted capture even when this client does not track its row", async () => {
    const { readCached } = await import("../src/core/localCache.js");
    await adoptCaptureRecord(captureRecord({ state: "routed" }), "dev-1");
    const held = await readCached({ deviceId: "dev-1", entityId: "capture-1", kind: "capture" });
    expect(held?.value.state).toBe("routed");
  });

  it("keeps a newer cache write when a settled capture.get reply arrives in the same tick", async () => {
    const { writeCached } = await import("../src/core/localCache.js");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      let finishRead;
      bridge.call = vi.fn(async (method) => {
        if (method === "capture.create") return captureRecord();
        if (method === "capture.get") return new Promise((resolve) => { finishRead = resolve; });
        return { ok: true };
      });
      press("c");
      type("#compose-text", "fix the login redirect");
      $("#compose-send").click();

      await vi.waitFor(() => expect(finishRead).toBeTypeOf("function"));
      const address = { deviceId: "dev-1", entityId: "capture-1", kind: "capture" };
      await writeCached(address, routedTo({ routing: { project_id: "p2", kind: "branch", target_id: "build/new" } }));
      finishRead(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-old" } }));
      await vi.waitFor(() => expect(pendingCaptureRows()[0]?.routing?.target_id).toBe("build/new"));

      expect(pendingCaptureRows()[0].routing.target_id).toBe("build/new");
    } finally {
      clock.mockRestore();
    }
  });

  /** Send one, then let the feed drop it: the route settled, so the client asks
   *  once where it went and keeps the row on screen. */
  async function settledCapture(record) {
    bridge.call = vi.fn(async (method) => {
      if (method === "capture.create") return captureRecord();
      if (method === "capture.get") return record;
      return { ok: true };
    });
    press("c");
    type("#compose-text", "add a CSV export");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows()).toHaveLength(1));
    feedItems = [];
    await refreshFeed();
    await vi.waitFor(() => expect(pendingCaptureRows()[0]?.routing?.kind).toBe("task"));
  }

  it("says where a settled capture went", async () => {
    await settledCapture(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } }));
    const [row] = pendingCaptureRows();
    expect(row.routing.kind).toBe("task");
    expect(row.project).toBe("relaydb");
  });

  it("takes the new destination the moment the user reroutes it", async () => {
    await settledCapture(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } }));

    // What `capture.reroute` answers with. Nothing else will ever correct this
    // row: the feed stopped carrying the capture when its route settled.
    await adoptCaptureRecord(routedTo({ routing: { project_id: "p2", kind: "branch", target_id: "build/csv-export" } }));

    const [row] = pendingCaptureRows();
    expect(row.routing.kind).toBe("branch");
    expect(row.project).toBe("dotfiles");
    expect(row.branch).toBe("build/csv-export");
    expect(row.task_id).toBeNull();
  });

  it("gives a rerouted row its two minutes back, so the new route is undoable too", async () => {
    await settledCapture(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } }));
    const { ROUTED_LINGER_MS } = await import("../src/core/compose.js");
    const settledAt = Date.now();
    const nearlyGone = settledAt + ROUTED_LINGER_MS - 10;
    const wouldHaveGone = settledAt + ROUTED_LINGER_MS + 10;
    expect(pendingCaptureRows(wouldHaveGone).length).toBe(0);

    // The user reroutes it just before it would have dropped off.
    await settledCapture(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(nearlyGone);
    await adoptCaptureRecord(routedTo({ routing: { project_id: "p2", kind: "branch", target_id: "build/csv-export" } }));
    clock.mockRestore();

    expect(pendingCaptureRows(wouldHaveGone).length).toBe(1);
    expect(pendingCaptureRows(nearlyGone + ROUTED_LINGER_MS + 10).length).toBe(0);
  });

  it("unsubscribes a settled capture when its linger expires without an Inbox read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { ROUTED_LINGER_MS } = await import("../src/core/compose.js");
      const { captureRecordAddress } = await import("../src/core/captureRecords.js");
      const cache = await import("../src/core/localCache.js");
      const address = captureRecordAddress("dev-1", "capture-1");
      const subscribe = cache.subscribeCache;
      const unwatch = vi.fn();
      const subscriptions = vi.spyOn(cache, "subscribeCache").mockImplementation((key, listener) => {
        const stop = subscribe(key, listener);
        if (key.kind !== address.kind || key.entityId !== address.entityId) return stop;
        return () => { unwatch(); stop(); };
      });
      const routed = routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } });
      await settledCapture(routed);
      const repaints = vi.fn();
      const unsubscribe = subscribePendingCaptures(repaints);
      try {
        await vi.advanceTimersByTimeAsync(ROUTED_LINGER_MS + 1);
        expect(repaints).toHaveBeenCalledTimes(1);
        expect(unwatch).toHaveBeenCalledOnce();
        await cache.writeCached(address, { ...routed, text: "Changed" });
        await vi.advanceTimersByTimeAsync(1);
        expect(repaints).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
        subscriptions.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a capture the client is holding once it is cancelled", async () => {
    await settledCapture(routedTo({ routing: { project_id: "p1", kind: "task", target_id: "iss-9" } }));
    const repaints = vi.fn();
    subscribePendingCaptures(repaints);
    expect(pendingCaptureRows().map((row) => row.capture_id)).toEqual(["capture-1"]);

    forgetCaptureRecord("capture-1");

    expect(pendingCaptureRows()).toEqual([]);
    expect(repaints).toHaveBeenCalledTimes(1);
  });

  it("leaves a capture the feed still carries to the feed, which is its record", async () => {
    press("c");
    type("#compose-text", "add a CSV export");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows()).toHaveLength(1));

    await adoptCaptureRecord(routedTo({ routing: { project_id: "p2", kind: "branch", target_id: "build/csv-export" } }));

    expect(pendingCaptureRows(Date.now() + 10).length).toBe(1);
  });
});

describe("while the device is away", () => {
  beforeEach(() => {
    setContextOffline("dev-1");
  });

  it("names the device it is holding the capture for", () => {
    press("c");
    expect($(".compose-note").textContent).toBe("Laptop is away — this is kept here and sent when it is back.");
  });

  it("counts what it is holding for that device, once the box is opened again", async () => {
    press("c");
    type("#compose-text", "remember the redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]));
    await vi.waitFor(() => expect($("#compose-text")).toBeNull());

    press("c");
    expect($(".compose-note").textContent).toBe("1 capture is waiting for Laptop.");
  });

  it("keeps what was said on the device, and says so", async () => {
    press("c");
    type("#compose-text", "remember the redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]));
    expect(bridge.call).not.toHaveBeenCalledWith("capture.create", expect.anything());
    const queued = JSON.parse(localStorage.getItem(CAPTURE_QUEUE_KEY));
    expect(queued.map((entry) => entry.text)).toEqual(["remember the redirect"]);
    expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]);
    // Still that machine's row: it is where this is going the moment it answers.
    expect(pendingCaptureRows().map((row) => row.deviceId)).toEqual(["dev-1"]);
  });

  it("sends what it was holding the moment the device is back", async () => {
    press("c");
    type("#compose-text", "remember the redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]));

    setContextOffline("dev-1", { offline: false });
    await flushCaptures();
    expect(bridge.call).toHaveBeenCalledWith("capture.create", { text: "remember the redirect" });
    expect(JSON.parse(localStorage.getItem(CAPTURE_QUEUE_KEY))).toEqual([]);
  });

  it("keeps holding a capture the device still will not take", async () => {
    press("c");
    type("#compose-text", "remember the redirect");
    $("#compose-send").click();
    await vi.waitFor(() => expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]));

    setContextOffline("dev-1", { offline: false });
    bridge.call = vi.fn(async () => {
      throw new Error("device offline");
    });
    await flushCaptures();
    expect(JSON.parse(localStorage.getItem(CAPTURE_QUEUE_KEY)).length).toBe(1);
    expect(pendingCaptureRows().map((row) => row.state)).toEqual(["queued"]);
  });
});

describe("the advanced panel", () => {
  it("omits the archived first project and defaults to the next active project", async () => {
    feedProjects[0] = { ...feedProjects[0], archived_at: 1 };
    subscriber(feedSnapshot());
    await openAdvanced();
    expect([...document.querySelectorAll("#compose-project option")].map(option => option.value)).toEqual(["p2"]);
    expect($("#compose-project").value).toBe("p2");
    type("#compose-text", "use the active destination");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("branch.dispatch", expect.objectContaining({ project_id: "p2" })));
  });

  it("replaces an archived project restored from the cached compose draft", async () => {
    const { writeUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await writeUiRecord(uiAddress({ deviceId: "dev-1", view: "compose", kind: "draft" }), { value: "saved words", projectId: "p1", advancedOpen: true });
    feedProjects[0] = { ...feedProjects[0], archived_at: 1 };
    subscriber(feedSnapshot());
    press("c");
    await vi.waitFor(() => expect($("#compose-project")).toBeTruthy());
    expect($("#compose-project").value).toBe("p2");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(bridge.call).toHaveBeenCalledWith("branch.dispatch", expect.objectContaining({ project_id: "p2" })));
  });

  it.each(["archive", "rename"])("keeps the draft's full selection through a cached project %s", async change => {
    await openAdvanced();
    const text = type("#compose-text", "keep this draft while projects change");
    text.focus();
    text.setSelectionRange(4, 9, "backward");
    feedProjects[0] = { ...feedProjects[0], ...(change === "archive" ? { archived_at: 1 } : { name: "Renamed project" }) };
    subscriber(feedSnapshot());
    expect([...document.querySelectorAll("#compose-project option")].map(option => option.value)).toEqual(change === "archive" ? ["p2"] : ["p1", "p2"]);
    expect($("#compose-project").value).toBe(change === "archive" ? "p2" : "p1");
    expect($("#compose-text").value).toBe("keep this draft while projects change");
    expect(document.activeElement).toBe($("#compose-text"));
    expect($("#compose-text").selectionStart).toBe(4);
    expect($("#compose-text").selectionEnd).toBe(9);
    expect($("#compose-text").selectionDirection).toBe("backward");
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await vi.waitFor(async () => expect((await readUiRecord(uiAddress({ deviceId: "dev-1", view: "compose", kind: "draft" })))?.value.value).toBe("keep this draft while projects change"));
    $("#compose-cancel").click();
  });

  it.each(["archive", "rename"])("keeps the branch field's caret through a cached project %s", async change => {
    await openAdvanced();
    type("#compose-text", "keep this branch draft");
    const branch = type("#compose-branch", "build/saved-branch");
    branch.focus();
    branch.setSelectionRange(6, 6, "forward");
    feedProjects[0] = { ...feedProjects[0], ...(change === "archive" ? { archived_at: 1 } : { name: "Renamed project" }) };
    subscriber(feedSnapshot());
    expect(document.activeElement).toBe($("#compose-branch"));
    expect($("#compose-branch").value).toBe("build/saved-branch");
    expect($("#compose-branch").selectionStart).toBe(6);
    expect($("#compose-branch").selectionEnd).toBe(6);
    expect($("#compose-branch").selectionDirection).toBe("forward");
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await vi.waitFor(async () => expect((await readUiRecord(uiAddress({ deviceId: "dev-1", view: "compose", kind: "draft" })))?.value.branch).toBe("build/saved-branch"));
    $("#compose-cancel").click();
  });

  it("has no manual destination when every project is archived", async () => {
    feedProjects = feedProjects.map(project => ({ ...project, archived_at: 1 }));
    subscriber(feedSnapshot());
    await openAdvanced();
    expect($("#compose-project").value).toBe("");
    type("#compose-text", "keep the capture");
    $("#compose-manual-go").click();
    expect(bridge.call).not.toHaveBeenCalledWith("branch.dispatch", expect.anything());
  });

  // The panel's harness picker is filled from the creation device's catalog, so
  // opening it is a round trip the tests below wait out.
  const openAdvanced = async ({ catalog = true } = {}) => {
    press("c");
    $("#compose-advanced").click();
    if (!catalog) {
      await vi.waitFor(() => expect($("#compose-project")).toBeTruthy());
      return;
    }
    const { readCached } = await import("../src/core/localCache.js");
    const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
    await vi.waitFor(async () => expect((await readCached(deviceModelsAddress("dev-1")))?.value).toEqual(modelCatalog));
    const claude = modelCatalog.providers.find((provider) => provider.id === "claude" || provider.id === "claude_adk");
    await vi.waitFor(() => {
      const offered = [...document.querySelectorAll("#compose-choice-provider option")].map((option) => option.value);
      expect(offered).toContain(claude.id);
    });
  };

  it("offers the projects and the branches there are, with no task destination", async () => {
    await openAdvanced();
    expect([...document.querySelectorAll("#compose-project option")].map((option) => option.value)).toEqual(["p1", "p2"]);
    expect($('[data-compose-kind="task"]')).toBeNull();
    expect($('[data-compose-kind="branch"]')).toBeTruthy();
    $('[data-compose-kind="branch"]').click();
    expect([...document.querySelectorAll("#compose-branches option")].map((option) => option.value)).toEqual(["build/login"]);
  });

  it("carries the harness picker — agent, model and effort — on the same panel", async () => {
    await openAdvanced();
    $("[data-agent-choice-toggle]").click();
    // Both agents, whatever the bridge has listed models for: dispatching needs
    // only a harness. The Claude Code entry is the carrier this account's
    // default names, so the carrier question is never put to the writer.
    const providers = [...document.querySelectorAll("#compose-choice-provider option")];
    expect(providers.map((option) => option.value)).toEqual(["claude_adk", "codex_app_server"]);
    expect(providers.map((option) => option.textContent)).toEqual(["Claude Code", "Codex"]);
    expect($("#compose-choice-model")).toBeTruthy();
    expect($("#compose-choice-effort")).toBeTruthy();
  });

  it("updates an open picker after a catalog cache write and keeps the chosen agent", async () => {
    await openAdvanced();
    $("[data-agent-choice-toggle]").click();
    $("#compose-choice-provider").value = "codex_app_server";
    $("#compose-choice-provider").dispatchEvent(new Event("change", { bubbles: true }));
    $("#compose-choice-provider").focus();
    type("#compose-text", "keep this draft");
    const { writeCached } = await import("../src/core/localCache.js");
    const { deviceModelsAddress } = await import("../src/core/settingsRecords.js");
    await writeCached(deviceModelsAddress("dev-1"), {
      ...modelCatalog,
      providers: [...modelCatalog.providers.slice(1), {
        id: "codex_app_server", label: "Codex", models: [{ id: "new-model", label: "New model" }], efforts: [],
      }],
    });
    await vi.waitFor(() => expect($("#compose-choice-model").textContent).toContain("New model"));
    expect($("#compose-choice-provider").value).toBe("codex_app_server");
    expect(document.activeElement).toBe($("#compose-choice-provider"));
    expect($("#compose-text").value).toBe("keep this draft");
  });

  it("seeds a newly picked agent with that harness's saved model and effort", async () => {
    localStorage.setItem("build.agentDefaults", JSON.stringify({
      provider: "claude",
      harnesses: { codex: { model: "gpt", effort: "" } },
    }));
    await openAdvanced();
    $("[data-agent-choice-toggle]").click();
    $("#compose-choice-provider").value = "codex_app_server";
    $("#compose-choice-provider").dispatchEvent(new Event("change", { bubbles: true }));
    const { readUiRecord } = await import("../src/core/localUiStore.js");
    const { uiAddress } = await import("../src/core/localUiState.js");
    await vi.waitFor(async () => expect((await readUiRecord(uiAddress({ deviceId: "dev-1", view: "compose", kind: "draft" })))?.value.choice.model).toBe("gpt"));
    await vi.waitFor(() => expect($("#compose-choice-model").value).toBe("gpt"));
  });

  it("dispatches the default branch destination without troubling the router", async () => {
    await openAdvanced();
    type("#compose-text", "add a /health endpoint");
    $("#compose-project").value = "p2";
    $("#compose-project").dispatchEvent(new Event("change", { bubbles: true }));
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes"));
    expect(bridge.call).toHaveBeenCalledWith("branch.dispatch", {
      instruction: "add a /health endpoint",
      project_id: "p2",
      provider: "claude_adk",
    });
    expect(bridge.call).not.toHaveBeenCalledWith("capture.create", expect.anything());
    expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes");
  });

  it("dispatches a branch, with the harness the panel names", async () => {
    await openAdvanced();
    type("#compose-text", "finish the redirect");
    $('[data-compose-kind="branch"]').click();
    type("#compose-branch", "build/login");
    $("[data-agent-choice-toggle]").click();
    $("#compose-choice-model").value = "opus";
    $("#compose-choice-model").dispatchEvent(new Event("change", { bubbles: true }));
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes"));
    expect(bridge.call).toHaveBeenCalledWith("branch.dispatch", {
      project_id: "p1",
      instruction: "finish the redirect",
      branch: "build/login",
      provider: "claude_adk",
      model: "opus",
    });
    // The branch was made on the machine creation goes to, so the route says so.
    expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes");
  });

  // A dispatch the browser stopped waiting for is still running, and its row is
  // on the board. The box shuts on it rather than accusing the daemon of a
  // refusal it never made.
  it("shuts on a dispatch that outlives the browser's timer, saying nothing about it", async () => {
    bridge.call = vi.fn(async () => {
      const timedOut = new Error("branch.dispatch timed out");
      timedOut.timedOut = true;
      timedOut.uncertain = true;
      throw timedOut;
    });
    await openAdvanced({ catalog: false });
    type("#compose-text", "finish the redirect");
    $('[data-compose-kind="branch"]').click();
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect($(".compose-box")).toBeNull());
    expect($(".compose-box")).toBeNull();
    expect(location.hash).toBe("");
  });

  it("blocks a missing Pi default until the writer chooses an offered agent", async () => {
    modelCatalog = {
      default_provider: "pi",
      providers: [
        { id: "pi", label: "Pi", models: [], efforts: [] },
        { id: "claude_adk", label: "Claude Code", models: [], efforts: [] },
        { id: "codex", label: "Codex", models: [], efforts: [] },
      ],
    };
    await openAdvanced();
    type("#compose-text", "finish the redirect");
    $('[data-compose-kind="branch"]').click();
    type("#compose-branch", "build/login");
    const agent = $("#compose-choice-provider");
    expect(agent.value).toBe("pi_rpc");
    expect(agent.selectedOptions[0].disabled).toBe(true);
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(document.body.textContent).toMatch(/Pi is unavailable/));
    expect(bridge.call.mock.calls.some(([method]) => method === "branch.dispatch")).toBe(false);
    $("#compose-choice-provider").value = "claude_adk";
    $("#compose-choice-provider").dispatchEvent(new Event("change", { bubbles: true }));
    expect($("#compose-choice-provider").value).toBe("claude_adk");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes"));
    expect(bridge.call).toHaveBeenCalledWith("branch.dispatch", {
      project_id: "p1",
      instruction: "finish the redirect",
      branch: "build/login",
      provider: "claude_adk",
    });
  });

  // A branch needs git, and a project on a plain folder has none: the refusal
  // is the offer to initialize it, and the dispatch goes again once it has (#297).
  const refusingUntilInitialized = (initialize = async () => ({ project_id: "p1", is_git: true })) => {
    let initialized = false;
    return vi.fn(async (method, params) => {
      if (method === "project.init_git") {
        const answer = await initialize(params);
        initialized = true;
        return answer;
      }
      if (method !== "branch.dispatch") return { ok: true };
      if (!initialized) throw new Error("project is not a git repository; initialize Git first");
      return { project_id: "p1", branch: "build/login", run_id: "run-1", agent_id: "agent-1" };
    });
  };

  it("offers to initialize Git where the project has none, then dispatches again", async () => {
    bridge.call = refusingUntilInitialized();
    await openAdvanced({ catalog: false });
    type("#compose-text", "add a /health endpoint");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect($("[data-compose-init-git]")).not.toBeNull());
    expect($(".compose-box").textContent).not.toContain("project is not a git repository");
    expect($("#compose-text").value).toBe("add a /health endpoint");

    $("[data-compose-init-git]").click();

    await vi.waitFor(() => expect(location.hash).toBe("#/device/dev-1/project/p1/branch/build%2Flogin/changes"));
    expect(bridge.call).toHaveBeenCalledWith("project.init_git", { project_id: "p1" });
    expect(bridge.call.mock.calls.filter(([method]) => method === "branch.dispatch")).toHaveLength(2);
  });

  it("says why Git was not initialized and keeps the offer", async () => {
    bridge.call = refusingUntilInitialized(async () => {
      throw new Error("disk is read-only");
    });
    await openAdvanced({ catalog: false });
    type("#compose-text", "add a /health endpoint");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect($("[data-compose-init-git]")).not.toBeNull());

    $("[data-compose-init-git]").click();

    await vi.waitFor(() => expect($("[data-compose-init-git-status]").textContent).toBe("disk is read-only"));
    expect($("[data-compose-init-git]").disabled).toBe(false);
    expect($("#compose-text").value).toBe("add a /health endpoint");
  });

  it("says what the daemon refused, and keeps what was typed", async () => {
    bridge.call = vi.fn(async () => {
      throw new Error("unknown project_id: p9");
    });
    await openAdvanced({ catalog: false });
    type("#compose-text", "add a /health endpoint");
    $("#compose-manual-go").click();
    await vi.waitFor(() => expect($(".compose-error")?.textContent).toContain("unknown project_id"));
    expect($(".compose-error").textContent).toContain("unknown project_id");
    expect($("#compose-text").value).toBe("add a /health endpoint");
  });
});

// Compose is about one machine: a capture goes to the device creation goes to,
// so the destinations it offers and the names it prints are that device's. The
// rail's feed carries every device — both of them mint a `p1` — so the box
// reads the home device's slice out of it rather than the merge.
describe("an account with more than one device", () => {
  const twoDevices = async () => {
    App.devices = [
      { id: "dev-2", name: "Desktop", status: "online" },
      { id: "dev-1", name: "Laptop", status: "online" },
    ];
    App.selectedDeviceId = "dev-1"; // the laptop is the device creation goes to
    const theirs = {
      items: [{ kind: "branch", project_id: "p1", project: "their notes", branch: "their/branch", deviceId: "dev-2" }],
      projects: [{ id: "p1", name: "their notes", deviceId: "dev-2", projectKey: "dev-2/p1" }],
    };
    const mine = {
      items: [{ kind: "branch", project_id: "p1", project: "relaydb", branch: "build/login", deviceId: "dev-1" }],
      projects: [{ id: "p1", name: "relaydb", deviceId: "dev-1", projectKey: "dev-1/p1" }],
    };
    // The desktop sorts first in the merge, so a bare-id lookup finds its rows.
    feedItems = [...theirs.items, ...mine.items];
    feedProjects = [...theirs.projects, ...mine.projects];
    feedDevices = { "dev-2": theirs, "dev-1": mine };
    await refreshFeed();
  };

  it("offers the home device's projects and branches, not every device's", async () => {
    await twoDevices();
    press("c");
    $("#compose-advanced").click();
    await vi.waitFor(() => expect([...document.querySelectorAll("#compose-project option")].map((option) => option.textContent)).toEqual(["relaydb · Laptop"]));
    $('[data-compose-kind="branch"]').click();
    expect([...document.querySelectorAll("#compose-branches option")].map((option) => option.value)).toEqual(["build/login"]);
  });

  it("names a routed capture after the project on the device that took it", async () => {
    await twoDevices();
    press("c");
    type("#compose-text", "fix the login redirect");
    const refreshes = refreshFeed.mock.calls.length;
    $("#compose-send").click();
    // Sent and watched, not just held: a routed record adopted before the send
    // lands is written over by the send's own record.
    await announced((heard) => subscribePendingCaptures(heard), () => pendingCaptureRows().some((row) => row.capture_id === "capture-1"));
    expect(pendingCaptureRows()).toHaveLength(1);
    await adoptCaptureRecord(captureRecord({ state: "routed", routing: { project_id: "p1", kind: "task" } }));
    expect(pendingCaptureRows()[0].project).toBe("relaydb");
    // The send ends on its feed refresh. Left running past the case, a step
    // after teardown fails into hold(), which writes to a storage the file's
    // environment no longer has.
    await called(refreshFeed, () => refreshFeed.mock.calls.length >= refreshes + 1);
  });
});
