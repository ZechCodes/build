// #220: a model that turns up in a catalog after its first list is new for
// seven days.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { MODEL_ARRIVALS_ADDRESS, NEW_MODEL_MS, isNewModel, mergeArrivals, withArrivals } from "../src/core/modelArrivals.js";
import { createModelCatalog } from "../src/core/modelCatalog.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { deviceModelsAddress } from "../src/core/settingsRecords.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const offering = (ids, over = {}) => ({
  providers: [{
    id: "claude_adk", label: "Claude Code", cli_name: "Claude Code", cli_version: "2.1.280", efforts: [],
    models: ids.map((id) => ({ id, label: id })), ...over,
  }],
});
const T0 = Date.UTC(2026, 11, 22);

describe("the record of when models arrived", () => {
  const first = mergeArrivals(null, "dev-a", offering(["a", "b"]), T0);

  it("takes the first list as a baseline, and stamps what comes after it", () => {
    const next = mergeArrivals(first, "dev-a", offering(["a", "b", "c"]), T0 + 5);
    expect(first.firstSeen).toEqual({ a: 0, b: 0 });
    expect(next.firstSeen).toEqual({ a: 0, b: 0, c: T0 + 5 });
  });

  it("never moves a stamp, whether the model stays, leaves or returns", () => {
    const next = mergeArrivals(first, "dev-a", offering(["a", "c"]), T0 + 5);
    expect(mergeArrivals(next, "dev-a", offering(["a", "c"]), T0 + 9)).toBeNull();
    expect(mergeArrivals(next, "dev-a", offering(["a"]), T0 + 9)).toBeNull();
    expect(mergeArrivals(next, "dev-a", offering(["c"]), T0 + 99)).toBeNull();
  });

  it("does not call a second machine's or harness's first list new", () => {
    const machine = mergeArrivals(first, "dev-b", offering(["a", "z"]), T0 + 5);
    const harness = mergeArrivals(first, "dev-a", offering(["gpt"], { id: "codex" }), T0 + 5);
    expect(machine.firstSeen.z).toBe(0);
    expect(harness.firstSeen.gpt).toBe(0);
  });

  it("waits for the CLI's own list before taking a baseline", () => {
    expect(mergeArrivals(null, "dev-a", offering(["a"], { cli_version: undefined }), T0)).toBeNull();
    expect(mergeArrivals(null, "dev-a", offering([]), T0)).toBeNull();
    expect(mergeArrivals(null, "dev-a", offering(["a"], { cli_name: undefined, cli_version: undefined }), T0)).not.toBeNull();
  });

  it("is new until exactly seven days have passed", () => {
    const [model] = withArrivals(offering(["c"]), { firstSeen: { c: T0 } }).providers[0].models;
    expect(isNewModel(model, T0)).toBe(true);
    expect(isNewModel(model, T0 + NEW_MODEL_MS - 1)).toBe(true);
    expect(isNewModel(model, T0 + NEW_MODEL_MS)).toBe(false);
    expect(isNewModel({ id: "a" }, T0)).toBe(false);
  });
});

describe("a machine's catalog", () => {
  let mounted = [];
  beforeEach(wipeCache);
  afterEach(() => {
    vi.useRealTimers();
    for (const catalog of mounted) catalog.disposeModelCatalog();
    mounted = [];
  });

  function tab(answers, active = () => true) {
    const context = { deviceId: "dev-a", active, rpc: vi.fn(async () => answers.shift()) };
    const catalog = createModelCatalog(context);
    mounted.push(catalog);
    return catalog;
  }
  const record = async () => (await readCached(MODEL_ARRIVALS_ADDRESS))?.value;
  const fresh = (held) => held.providers[0].models.filter((model) => isNewModel(model)).map((model) => model.id);

  it("marks what a refresh brought, across reloads and further refreshes, for seven days", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const catalog = tab([offering(["a"]), offering(["a", "b"]), offering(["b", "a"])]);
    expect(fresh(await catalog.modelCatalog())).toEqual([]);
    await vi.waitFor(async () => expect(await record()).toBeTruthy());
    await catalog.refreshModelCatalog();
    await vi.waitFor(async () => expect(fresh(await catalog.modelCatalog())).toEqual(["b"]));

    // `waitFor` moves the clock on, so the week counts from the stamp itself.
    const arrived = (await record()).firstSeen.b;
    vi.setSystemTime(arrived + NEW_MODEL_MS - 1);
    await catalog.refreshModelCatalog();
    catalog.disposeModelCatalog();
    const reloaded = tab([offering(["b", "a"])]);
    expect(fresh(await reloaded.modelCatalog())).toEqual(["b"]);
    vi.setSystemTime(arrived + NEW_MODEL_MS);
    expect(fresh(await reloaded.modelCatalog())).toEqual([]);
    expect((await record()).firstSeen.b).toBe(arrived);
  });

  it("takes a catalog cached before this was kept as the baseline", async () => {
    await writeCached(deviceModelsAddress("dev-a"), offering(["a"]));
    const catalog = tab([offering(["a", "b"])]);
    await catalog.modelCatalog();
    await vi.waitFor(async () => expect((await record())?.firstSeen.b).toBeGreaterThan(0));
    expect((await record()).firstSeen.a).toBe(0);
  });

  it("writes nothing for an account that is gone", async () => {
    let active = true;
    const catalog = tab([offering(["a"])], () => active);
    active = false;
    await writeCached(deviceModelsAddress("dev-a"), offering(["a"]));
    await catalog.modelCatalog();
    await new Promise((done) => setTimeout(done, 20));
    expect(await record()).toBeUndefined();
  });
});
