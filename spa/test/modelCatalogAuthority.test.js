import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createModelCatalog } from "../src/core/modelCatalog.js";
import { dynamicDiscoveryNote, dynamicHarnesses, dynamicModelIssue } from "../src/core/dynamicModelCatalog.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { deviceModelsAddress } from "../src/core/settingsRecords.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const offering = (id) => ({ providers: [{ id, label: id, models: [], efforts: [] }] });
const address = deviceModelsAddress("dev-a");
let catalog;
beforeEach(wipeCache);
afterEach(() => catalog?.disposeModelCatalog());

it.each([
  ["pi_rpc", "unsupported_version", "Update Pi to a stable 1.x release (1.4.0 or newer)."],
  ["opencode", "unsupported_version", "Update OpenCode to a stable 2.x release (2.6.7 or newer)."],
  ["pi_rpc", "unavailable", "Check that Pi can run. If you installed Pi with npm, use Node.js 22.19.0 or newer."],
  ["opencode", "unavailable", "Check that the native OpenCode executable is installed and can run."],
  ["pi_rpc", "unknown", "Model discovery failed."],
])("explains %s discovery error %s for defaults and saved models", (id, code, expected) => {
  const [offer] = dynamicHarnesses({
    dynamic_catalog_supported: true,
    dynamic_harnesses_with_completeness: [
      { id, complete: false, discovery: { state: "error", code }, providers: [] },
    ],
  }, "dev-a");
  expect(dynamicDiscoveryNote(offer)).toBe(expected);
  expect(dynamicModelIssue(offer, "saved/model")).toBe(expected);
});

it("rechecks the answer's authority at the cache write, and reasks after supersession", async () => {
  await writeCached(address, offering("cached"));
  const answers = [];
  const context = {
    deviceId: "dev-a", active: () => true,
    rpc: vi.fn(() => new Promise((resolve) => answers.push(resolve))),
  };
  let latest = 1;
  let supersessionQueued = false;
  catalog = createModelCatalog(context, {
    whenGreeted: async (dispatch) => {
      const mine = latest;
      return {
        sent: dispatch(),
        stands: () => {
          // The first answer stands when read from the RPC. A new greeting
          // starts in the async handoff from that reader to the cache writer.
          if (!supersessionQueued) {
            supersessionQueued = true;
            queueMicrotask(() => { latest += 1; });
          }
          return latest === mine;
        },
      };
    },
  });
  expect((await catalog.modelCatalog()).providers[0].id).toBe("cached");
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  answers[0](offering("superseded"));
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  expect((await readCached(address)).value.providers[0].id).toBe("cached");
  answers[1](offering("current"));
  await vi.waitFor(async () => expect((await readCached(address)).value.providers[0].id).toBe("current"));
  expect((await catalog.modelCatalog()).providers[0].id).toBe("current");
});

it("opts in only on an advertised greeting and hides cached dynamic offers before a downgrade answers", async () => {
  const legacy = offering("claude_adk");
  const dynamic = { ...legacy, dynamic_harnesses: [{ id: "pi_rpc", discovery: { state: "ready" }, providers: [] }] };
  const answers = [];
  const context = {
    deviceId: "dev-a", active: () => true,
    adapter: { capabilities: { models: { dynamicCatalog: true } } },
    rpc: vi.fn(() => new Promise((resolve) => answers.push(resolve))),
  };
  catalog = createModelCatalog(context);
  const first = catalog.modelCatalog();
  await vi.waitFor(() => expect(context.rpc).toHaveBeenCalledWith("models.list", { include_dynamic: true }));
  answers[0](dynamic);
  expect((await first).providers.map(({ id }) => id)).toContain("pi_rpc");

  context.adapter = { capabilities: { models: { dynamicCatalog: false } } };
  catalog.answering();
  await vi.waitFor(() => expect(context.rpc).toHaveBeenLastCalledWith("models.list"));
  await vi.waitFor(async () => expect((await catalog.modelCatalog()).providers.map(({ id }) => id)).not.toContain("pi_rpc"));
  answers[1](dynamic); // Stray extension data does not authorize the feature.
  await vi.waitFor(async () => expect((await readCached(address)).value.dynamic_harnesses).toBeUndefined());
});

it("marks a failed refresh stale and clears the mark when the device recovers", async () => {
  const dynamic = { ...offering("claude_adk"), dynamic_harnesses: [
    { id: "pi_rpc", providers: [], discovery: { state: "ready" } },
  ] };
  const rpc = vi.fn().mockResolvedValueOnce(dynamic).mockRejectedValueOnce(new Error("fixture disconnected")).mockResolvedValueOnce(dynamic);
  catalog = createModelCatalog({
    deviceId: "dev-a", active: () => true, rpc,
    adapter: { capabilities: { models: { dynamicCatalog: true } } },
  });
  const available = (await catalog.modelCatalog()).providers.find(({ id }) => id === "pi_rpc");
  expect(available.dynamic.stale).toBe(false);
  await expect(catalog.refreshModelCatalog()).rejects.toThrow("fixture disconnected");
  const stale = (await catalog.modelCatalog()).providers.find(({ id }) => id === "pi_rpc");
  expect(stale.dynamic.stale).toBe(true);
  const recovered = (await catalog.refreshModelCatalog()).providers.find(({ id }) => id === "pi_rpc");
  expect(recovered.dynamic.stale).toBe(false);
});

it("preserves a saved ID through partial discovery, refresh and a bridge downgrade", async () => {
  const saved = "slow/model";
  const fast = { id: "fast", models: [{ id: "fast/model", label: "Fast model", efforts: [] }] };
  const partial = { ...offering("claude_adk"), dynamic_harnesses: [], dynamic_harnesses_with_completeness: [
    { id: "opencode", complete: false, discovery: { state: "ready" }, providers: [fast] },
  ] };
  const arrived = { ...partial, dynamic_harnesses_with_completeness: [
    { ...partial.dynamic_harnesses_with_completeness[0], providers: [
      fast,
      { id: "slow", models: [{ id: saved, label: "Slow model", efforts: ["low"] }] },
    ] },
  ] };
  const context = {
    deviceId: "dev-a", active: () => true,
    adapter: { capabilities: { models: { dynamicCatalog: true } } },
    rpc: vi.fn().mockResolvedValueOnce(partial).mockResolvedValueOnce(arrived).mockResolvedValue(partial),
  };
  const openCode = ({ providers }) => providers.find(({ id }) => id === "opencode");
  catalog = createModelCatalog(context);
  const first = openCode(await catalog.modelCatalog());
  expect(dynamicModelIssue(first, "fast/model")).toBe("");
  expect(dynamicModelIssue(first, saved)).toBe("Model could not be confirmed in this list.");
  const refreshed = openCode(await catalog.refreshModelCatalog());
  expect(dynamicModelIssue(refreshed, saved)).toBe("");
  expect(refreshed.models.map(({ id }) => id)).toEqual(["fast/model", saved]);
  expect((await readCached(address)).value.dynamic_harnesses_with_completeness).toBeTruthy();

  context.adapter = { capabilities: { models: { dynamicCatalog: false } } };
  catalog.answering();
  await vi.waitFor(() => expect(context.rpc).toHaveBeenLastCalledWith("models.list"));
  await vi.waitFor(async () => expect(openCode(await catalog.modelCatalog())).toBeUndefined());
  await vi.waitFor(async () => expect((await readCached(address)).value.dynamic_harnesses_with_completeness).toBeUndefined());
});
