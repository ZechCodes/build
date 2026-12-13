/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as v1 from "../src/core/bridgeApi/v1/index.js";
import contract from "../../fixtures/webhooks/settings-v1.json";
import epochGreeting from "../../fixtures/api/v1/writes/epoch-greeting.json";
import greetingFixture from "../../fixtures/api/v1/session.hello.json";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const writesGreeting = epochGreeting.result;
const model = await import("../src/core/webhookModel.js");
const cache = await import("../src/core/webhookCache.js");
const events = await import("../src/core/webhookEvents.js");
const { readCached } = await import("../src/core/localCache.js");
const { dispatchChangeEvent, greetBridge, resetChangeEvents } = await import("../src/core/changeEvents.js");
const contexts = await import("../src/core/deviceContexts.js");
const { sessionAnswering } = await import("./deviceSessionFixture.js");

const method = name => contract.methods[name];
const example = (name, label) => method(name).examples.find(row => row.name === label);
const CREDENTIAL = method("webhooks.rotate").result.credential;

beforeEach(() => { globalThis.indexedDB = new IDBFactory(); });
afterEach(() => events.resetWebhookEvents());

describe("webhooks.v1 capability", () => {
  const greeting = (capabilities, extra = {}) => ({ api_version: "3.40.0", capabilities, events: ["webhooks.changed"], ...extra });

  it("needs the name and the push event it invalidates with", () => {
    expect(v1.capabilitiesOf(greeting(["webhooks.v1"])).webhooks).toEqual({ v1: true });
    expect(v1.capabilitiesOf(greeting([])).webhooks).toEqual({ v1: false });
    expect(v1.capabilitiesOf(greeting(["webhooks.v1"], { events: [] })).webhooks).toEqual({ v1: false });
  });

  it("parses webhooks.changed and the contract's events", () => {
    for (const event of contract.events) expect(v1.parseEvent(event)).toEqual(event);
  });

  it("refuses to send rotate through the durable write service", async () => {
    const submit = vi.fn(async () => ({}));
    const raw = vi.fn(async () => method("webhooks.rotate").result);
    const adapter = v1.create(raw, { ...writesGreeting, capabilities: ["bridge.epoch", "webhooks.v1"], events: ["webhooks.changed"],
      ack_confirm_methods: ["webhooks.rotate"] }, { writeOperations: { submit } });
    await expect(adapter.call("webhooks.rotate", method("webhooks.rotate").params)).rejects.toMatchObject({ code: "unsupported_feature" });
    expect(submit).not.toHaveBeenCalled();
    expect(raw).not.toHaveBeenCalled();
  });

  it("sends rotate as a direct call when it is not durable", async () => {
    const submit = vi.fn();
    const raw = vi.fn(async () => method("webhooks.rotate").result);
    const adapter = v1.create(raw, { ...writesGreeting, capabilities: ["bridge.epoch", "webhooks.v1"], events: ["webhooks.changed"],
      ack_confirm_methods: ["tasks.comment"] }, { writeOperations: { submit } });
    await expect(adapter.call("webhooks.rotate", method("webhooks.rotate").params)).resolves.toMatchObject({ credential: CREDENTIAL });
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("webhook model", () => {
  it("keeps only allowlisted hook fields", () => {
    const raw = { ...method("webhooks.list").result.hooks[0], secret: "leak", credential: { key_version: 2, value: "leak", hash: "leak" } };
    const hook = model.hookOf(raw);
    expect(JSON.stringify(hook)).not.toContain("leak");
    expect(hook).toMatchObject({ hook_id: "hook-synthetic-1", target: { agent_id: "agent-synthetic" }, pending: { count: 2 } });
  });

  it("keeps only allowlisted call fields", () => {
    const call = model.callOf({ ...method("webhooks.calls").result.calls[0], body: "leak", headers: { a: "leak" }, stdout: "leak" });
    expect(JSON.stringify(call)).not.toContain("leak");
    expect(call.state).toBe("script_failed");
  });

  it("labels a hook whose device pairing was replaced, and the calls it cancelled", () => {
    const stale = model.hookOf(example("webhooks.list", "pairing_replaced").result.hooks[0]);
    expect(stale.state).toBe("pairing_replaced");
    expect(model.hookStateLabel(stale.state)).toBe("Device pairing replaced");
    const cancelled = example("webhooks.calls", "pairing_replaced").result.calls.map(model.callOf);
    expect(cancelled.map(call => [call.state, call.failure_code])).toEqual([["cancelled", "pairing_replaced"], ["cancelled", "pairing_replaced"]]);
    expect(model.failureLabel("pairing_replaced")).toBe("Device pairing replaced. Tracking ended; if this device had received the call, whether it ran is unknown");
    expect(contract.states["hook.state"].pairing_replaced).toBeTruthy();
    expect(contract.states["call.failure_code"].pairing_replaced).toBeTruthy();
  });

  it("drops a page whose echoed scope is not the one asked", () => {
    const page = method("webhooks.list").result;
    expect(model.inventoryPageOf(page, "project-synthetic")?.hooks).toHaveLength(1);
    expect(model.inventoryPageOf(page, "project-other")).toBeNull();
    expect(model.inventoryPageOf(page, null)).toBeNull();
    expect(model.inventoryPageOf(example("webhooks.list", "device_scope_last_page").result, null)?.nextCursor).toBeNull();
  });

  it("drops a calls page for another hook", () => {
    expect(model.callsPageOf(method("webhooks.calls").result, "hook-synthetic-1")?.calls).toHaveLength(3);
    expect(model.callsPageOf(method("webhooks.calls").result, "hook-other")).toBeNull();
  });

  it("names every contract state and code, and falls back for unknown ones", () => {
    for (const state of Object.keys(contract.states["call.state"])) expect(model.callStateLabel(state)).not.toMatch(/unknown/i);
    for (const code of Object.keys(contract.states["call.failure_code"])) expect(model.failureLabel(code)).not.toMatch(/not recognised/i);
    for (const state of Object.keys(contract.states["hook.state"])) expect(model.hookStateLabel(state)).not.toMatch(/unknown/i);
    expect(model.callStateLabel("<b>new</b>")).toBe("Unknown state");
    expect(model.failureLabel("handler_exit_failed")).toBe("Failed: reason not recognised");
    expect(model.isSettled("delivered")).toBe(true);
    expect(model.isSettled("mystery")).toBe(false);
  });

  it("measures ages against the bridge clock and formats UTC", () => {
    expect(model.ageText(1800000400000, 1800000600000)).toBe("3m");
    expect(model.ageText(1800000000000, 1800000000000 + 26 * 3600_000)).toBe("1d 2h");
    expect(model.utcText(1800000000000)).toBe("2027-01-15 08:00 UTC");
  });

  it("caps the overlap option at the contract's 15 minutes", () => {
    expect(model.ROTATE_OVERLAP_MINUTES).toBe(15);
  });
});

describe("webhook cache", () => {
  it("remembers support per device", async () => {
    await cache.rememberWebhookSupport("dev-1", { webhooks: { v1: true } });
    expect(await cache.readWebhookSupport("dev-1")).toBe(true);
    expect(await cache.readWebhookSupport("dev-2")).toBe(false);
    await cache.rememberWebhookSupport("dev-1", { webhooks: { v1: false } }, () => false);
    expect(await cache.readWebhookSupport("dev-1")).toBe(true);
  });

  it("stores a first page per scope and appends a later page only on its cursor", async () => {
    const first = model.inventoryPageOf(method("webhooks.list").result, "project-synthetic");
    await cache.writeInventoryPage("dev-1", "project-synthetic", first, { cursor: null });
    const stale = { ...first, hooks: [{ ...first.hooks[0], hook_id: "hook-stale" }], nextCursor: null };
    await cache.writeInventoryPage("dev-1", "project-synthetic", stale, { cursor: "cursor-elsewhere" });
    await cache.writeInventoryPage("dev-1", "project-synthetic", { ...stale, hooks: [{ ...first.hooks[0], hook_id: "hook-2" }] }, { cursor: "cursor-synthetic-2" });
    const held = await cache.readInventory("dev-1", "project-synthetic");
    expect(held.hooks.map(hook => hook.hook_id)).toEqual(["hook-synthetic-1", "hook-2"]);
    expect(held.nextCursor).toBeNull();
    expect(await cache.readInventory("dev-1", null)).toBeNull();
    expect(await cache.readInventory("dev-1", "project-other")).toBeNull();
  });

  it("never stores a credential", async () => {
    const hook = { ...method("webhooks.list").result.hooks[0], credential: { key_version: 3, value: CREDENTIAL } };
    const page = model.inventoryPageOf({ ...method("webhooks.list").result, hooks: [hook] }, "project-synthetic");
    await cache.writeInventoryPage("dev-1", "project-synthetic", page, { cursor: null });
    await cache.writeCallsPage("dev-1", "hook-synthetic-1", model.callsPageOf(method("webhooks.calls").result, "hook-synthetic-1"), { cursor: null });
    const stored = JSON.stringify([
      await readCached(cache.webhookInventoryAddress("dev-1", "project-synthetic")),
      await readCached(cache.webhookCallsAddress("dev-1", "hook-synthetic-1")),
    ]);
    expect(stored).toContain("hook-synthetic-1");
    expect(stored).not.toContain(CREDENTIAL);
  });
});

describe("webhooks.changed", () => {
  it("wakes only listeners on that device", () => {
    const heard = vi.fn(), other = vi.fn();
    const stop = events.onWebhooksChanged("dev-1", heard);
    events.onWebhooksChanged("dev-2", other);
    events.webhooksChangedOn("dev-1", contract.events[0]);
    expect(heard).toHaveBeenCalledWith(expect.objectContaining({ project_id: "project-synthetic", hook_ids: ["hook-synthetic-1"] }));
    expect(other).not.toHaveBeenCalled();
    stop();
    events.webhooksChangedOn("dev-1", contract.events[1]);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("decides which scopes an event touches", () => {
    expect(events.touchesScope(contract.events[0], "project-synthetic")).toBe(true);
    expect(events.touchesScope(contract.events[0], null)).toBe(true);
    expect(events.touchesScope(contract.events[0], "project-other")).toBe(false);
    expect(events.touchesScope(contract.events[1], "project-other")).toBe(true);
  });
});

describe("greeting and push wiring", () => {
  const greet = (capabilities, events = ["webhooks.changed"]) => greetBridge(async name =>
    name === "session.hello" ? { ...greetingFixture.result, capabilities, events } : {}, { deviceId: "dev-1", strict: true });
  afterEach(() => resetChangeEvents());

  it("remembers webhooks.v1 from an accepted greeting", async () => {
    await greet(["webhooks.v1"]);
    await vi.waitFor(async () => expect(await cache.readWebhookSupport("dev-1")).toBe(true));
    resetChangeEvents();
    await greet([]);
    await vi.waitFor(async () => expect(await cache.readWebhookSupport("dev-1")).toBe(false));
  });

  it("hands webhooks.changed to listeners only while the live greeting supports it", async () => {
    const heard = vi.fn();
    events.onWebhooksChanged("dev-1", heard);
    await greet([]);
    dispatchChangeEvent(contract.events[0], "dev-1");
    expect(heard).not.toHaveBeenCalled();
    resetChangeEvents();
    await greet(["webhooks.v1"]);
    dispatchChangeEvent(contract.events[0], "dev-1");
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("webhook dispatch", () => {
  const greeted = (deviceId, v1) => {
    const bridge = { call: vi.fn(async () => ({ hooks: [] })) };
    const context = contexts.adoptBridgeSelection(contexts.adoptDeviceSession(sessionAnswering(bridge, deviceId)),
      { version: "3.40.0" }, { capabilities: { webhooks: { v1 } } });
    return { bridge, context };
  };

  it("refuses to ask a bridge whose greeting did not advertise webhooks.v1", async () => {
    const { bridge, context } = greeted("dev-webhooks-old", false);
    await expect(context.rpc("webhooks.list", { cursor: null, limit: 50 }))
      .rejects.toMatchObject({ code: "unsupported_feature", message: contexts.WEBHOOKS_UPDATE_REQUIRED });
    expect(bridge.call).not.toHaveBeenCalledWith("webhooks.list", expect.anything());
  });

  it("asks a bridge whose greeting advertised webhooks.v1", async () => {
    const { bridge, context } = greeted("dev-webhooks-new", true);
    await expect(context.rpc("webhooks.list", { cursor: null, limit: 50 })).resolves.toEqual({ hooks: [] });
    expect(bridge.call).toHaveBeenCalledWith("webhooks.list", { cursor: null, limit: 50 });
  });
});
