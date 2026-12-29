// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, expect, it, vi } from "vitest";
import contract from "../../fixtures/api/voice/services.json";
import { App } from "../src/appState.js";
import { voiceOpeningSupport, voicePeerSupport } from "../src/core/voiceAgent/descriptor.js";
import { readVoiceServices, refreshVoiceServices, voiceServicesAddress, voiceServicesSnapshot } from "../src/core/voiceAgent/serviceList.js";
import { mergeCachedRecordsTogether, readCached } from "../src/core/localCache.js";

import { readVoiceSettings, saveVoiceSettings } from "../src/core/voiceAgent/settings.js";

const wire = vi.hoisted(() => ({ context: null }));
vi.mock("../src/core/deviceContexts.js", () => ({
  knownDeviceContext: () => wire.context,
  captureDeviceGreeting: (context) => context && { current: () => context === wire.context },
}));

const device = "dev-a";
const { result } = contract.list;
const account = () => ({ id: crypto.randomUUID(), current: () => true });

function greet(call, support = { services: true, controls: 2 }) {
  wire.context = { session: { call, voiceSupport: () => null, voiceOffered: () => support, bridgeEpoch: { current: () => ({ bridge_epoch: result.bridge_epoch }) } } };
}

beforeEach(() => { App.devices = [{ id: device }]; wire.context = null; });

it("requires both registry capabilities and the appropriate transport", () => {
  const peer = contract.greetings.peer_only;
  expect(voicePeerSupport(peer)).toMatchObject({ services: true, controls: 2 });
  expect(voicePeerSupport({ ...peer, capabilities: ["voice.services.v1"] })).toBeNull();
  expect(voicePeerSupport({ ...peer, voice_datachannel: null })).toBeNull();
  const opening = contract.greetings.opening_with_legacy;
  expect(voiceOpeningSupport(opening)).toMatchObject({ services: true, controls: 2 });
  expect(voiceOpeningSupport({ ...opening, transport: { ...opening.transport, operation_ids: [] } })).not.toHaveProperty("services");
});

it("caches the authorized bridge log location and skips unknown service paths", async () => {
  const owner = account();
  const [desk, ...other] = result.services;
  const response = { ...result, debug_log_path: "/state/voice-logs", services: [
    { ...desk, adapter: "build", features: ["tools", "context", "announcements", "local_debug"],
      debug_service_log_path: "/state/service-logs" }, ...other,
  ] };
  const call = vi.fn().mockResolvedValue(response);
  greet(call, { services: true, controls: 2, localDebug: true });
  await refreshVoiceServices(owner, device);
  const inventory = await readVoiceServices(owner, device);
  expect(inventory).toMatchObject({ debug_log_path: "/state/voice-logs", localDebug: true });
  expect(inventory.services[0]).toMatchObject({ features: ["tools", "context", "announcements", "local_debug"] });
  expect(inventory.services[0]).not.toHaveProperty("debug_service_log_path");
  expect(voiceServicesSnapshot({ ...response, debug_log_path: "/private\naddress" }, result.bridge_epoch)).not.toHaveProperty("debug_log_path");
  greet(call, { services: true, controls: 2 });
  await refreshVoiceServices(owner, device);
  expect(await readVoiceServices(owner, device)).not.toHaveProperty("debug_log_path");
  expect((await readVoiceServices(owner, device)).services[0]).not.toHaveProperty("debug_service_log_path");
});

it("preserves cache when offline, rejects obsolete and failed pulls, and accepts a complete empty result", async () => {
  const owner = account();
  const late = Promise.withResolvers();
  const started = Promise.withResolvers();
  const call = vi.fn().mockImplementationOnce(() => { started.resolve(); return late.promise; })
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(contract.empty.result);
  greet(call);
  const older = refreshVoiceServices(owner, device);
  await started.promise;
  await refreshVoiceServices(owner, device, true);
  late.resolve({ ...contract.empty.result, revision: result.revision - 1 });
  await older;
  expect(call.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["voice.services.list", { check: false }], ["voice.services.list", { check: true }],
  ]);
  await expect(refreshVoiceServices(owner, device)).rejects.toThrow("offline");
  expect((await readVoiceServices(owner, device)).services).toHaveLength(3);
  expect(await readVoiceServices(account(), device)).toBeNull();
  await refreshVoiceServices(owner, device);
  expect((await readVoiceServices(owner, device)).services).toEqual([]);
  wire.context = null;
  await refreshVoiceServices(owner, device);
  expect((await readVoiceServices(owner, device)).services).toEqual([]);
  expect(call).toHaveBeenCalledTimes(4);
});

it("never probes a legacy bridge and an unknown service adapter is displayed as incompatible", async () => {
  const owner = account();
  const call = vi.fn();
  greet(call, { model: "Legacy", controls: 2 });
  await refreshVoiceServices(owner, device);
  expect(call).not.toHaveBeenCalled();
  expect(await readVoiceServices(owner, device)).toEqual({ registry: false });
  const unfamiliar = { ...result, services: [{ ...result.services[0], adapter: "future", address: "private" }] };
  const row = voiceServicesSnapshot(unfamiliar, result.bridge_epoch).services[0];
  expect(row.state).toBe("incompatible");
  expect(row).not.toHaveProperty("address");
  const retiredLegacy = { ...result, services: result.services.filter(({ id }) => id === "legacy")
    .map((service) => ({ ...service, adapter: "build" })) };
  expect(voiceServicesSnapshot(retiredLegacy, result.bridge_epoch).services[0].state).toBe("incompatible");
  expect(voiceServicesSnapshot(result, "different-process")).toBeNull();
});

it("keeps Build unavailable to older tabs and recovers an older tab's refresh at the same revision", async () => {
  const owner = account();
  const address = voiceServicesAddress(owner.id, device);
  const [first, ...legacy] = result.services;
  const registered = { ...result, services: [{ ...first, adapter: "build" }, ...legacy] };
  greet(vi.fn().mockResolvedValue(registered));

  expect(voiceServicesSnapshot(registered, registered.bridge_epoch).services[0])
    .toMatchObject({ adapter: "build", state: first.state });
  await refreshVoiceServices(owner, device, true);
  const latest = await readVoiceServices(owner, device);
  expect(latest.services[0]).toMatchObject({ adapter: "build", state: first.state });
  // Older Build uses this record verbatim for Start. Its list parser treats
  // any adapter other than EdgeInstant as incompatible and removes adapter.
  const oldSnapshot = (await readCached(address)).value;
  expect(oldSnapshot.services[0]).toMatchObject({ state: "incompatible" });
  const oldRow = ({ id, name, binding, transport_kind, checked_at }, state) => ({ id, name, binding, transport_kind, checked_at, state });
  const oldServices = registered.services.map((row) => oldRow(row, row.adapter === "edgeinstant" ? row.state : "incompatible"));
  await mergeCachedRecordsTogether([address], () => [{ ...oldSnapshot, services: oldServices }]);
  const overwritten = await readVoiceServices(owner, device);
  expect(overwritten.services[0].state).toBe("incompatible");
  expect(overwritten.services.slice(1)).toMatchObject(legacy.map(({ id, state }) => ({ id, state })));
  expect(overwritten.revision).toBe(latest.revision);

  await refreshVoiceServices(owner, device, true);
  expect(await readVoiceServices(owner, device)).toEqual(latest);
});

it("retains the inventory but offers only the legacy path on older desktop IPC", async () => {
  const owner = account();
  const call = vi.fn().mockResolvedValue(result);
  greet(call);
  await refreshVoiceServices(owner, device);
  const before = await readVoiceServices(owner, device);
  expect(before.selectable).toBe(true);
  greet(call, { services: true, controls: 2, boundSelection: false, model: "Synthetic EdgeIn" });
  await refreshVoiceServices(owner, device, true);
  expect(await readVoiceServices(owner, device)).toEqual({ ...before, selectable: false });
  expect(call).toHaveBeenCalledOnce();
});

it("distinguishes a first failed query from a successful empty list", async () => {
  const owner = account();
  const call = vi.fn().mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce(contract.empty.result);
  greet(call);
  await expect(refreshVoiceServices(owner, device)).rejects.toThrow("read failed");
  expect(await readVoiceServices(owner, device)).toMatchObject({ registry: true, services: null });
  await refreshVoiceServices(owner, device);
  expect(await readVoiceServices(owner, device)).toMatchObject({ registry: true, services: [] });
});

it("keeps the legacy choice on old desktop IPC and migrates it on compatible IPC", async () => {
  const owner = account();
  const model = result.services.find(({ id }) => id === "legacy").name;
  const provider = { model, deviceId: device };
  await saveVoiceSettings(owner, { provider, selectService: true });
  await saveVoiceSettings(owner, { enabled: true, permissions: { message: "always" } });
  const call = vi.fn().mockResolvedValue(result);
  greet(call, { services: true, controls: 2, boundSelection: false, model });
  await refreshVoiceServices(owner, device);
  expect(call).not.toHaveBeenCalled();
  expect(await readVoiceSettings(owner)).toMatchObject({ provider, enabled: true });
  greet(call, { services: true, controls: 2, boundSelection: true, model });
  await refreshVoiceServices(owner, device);
  expect(call).toHaveBeenCalledOnce();
  expect(await readVoiceSettings(owner)).toMatchObject({ provider: { ...provider, serviceId: "legacy" },
    enabled: true, permissions: { message: "always" } });
});
