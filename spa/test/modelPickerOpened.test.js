// #220: opening the model picker checks the machine's catalog behind what is
// held, once a minute per device and account.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { dispatchChangeEvent } from "../src/core/changeEvents.js";
import { createModelCatalog } from "../src/core/modelCatalog.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { deviceModelsAddress } from "../src/core/settingsRecords.js";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const T0 = Date.UTC(2026, 11, 22);
const offering = (id) => ({ providers: [{ id: "claude_adk", label: "Claude Code", models: [{ id, label: id }], efforts: [] }] });
const first = (catalog) => catalog.providers[0].models[0].id;

let mounted = [];
beforeEach(async () => {
  await wipeCache();
  await writeCached(deviceModelsAddress("dev-a"), offering("held"));
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
});
afterEach(() => {
  vi.useRealTimers();
  for (const catalog of mounted) catalog.disposeModelCatalog();
  mounted = [];
});

/** A tab on `deviceId`; `rpc` answers its models.list. */
function tab(rpc = async () => offering("fresh"), { deviceId = "dev-a", canAsk = () => true } = {}) {
  const context = { deviceId, active: () => true, rpc: vi.fn(rpc) };
  const catalog = createModelCatalog(context, { canAsk });
  mounted.push(catalog);
  return { catalog, rpc: context.rpc };
}

it("asks on the first open, and not again until a minute has passed", async () => {
  const { catalog, rpc } = tab();
  await catalog.modelPickerOpened();
  await catalog.modelPickerOpened();
  vi.setSystemTime(T0 + 59_999);
  await catalog.modelPickerOpened();
  expect(rpc).toHaveBeenCalledTimes(1);

  vi.setSystemTime(T0 + 60_000);
  await catalog.modelPickerOpened();
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(rpc).toHaveBeenLastCalledWith("models.list");
});

it("counts the minute across tabs and reloads, and apart for each device", async () => {
  await tab().catalog.modelPickerOpened();
  const other = tab();
  await other.catalog.modelPickerOpened();
  expect(other.rpc).not.toHaveBeenCalled();
  const elsewhere = tab(undefined, { deviceId: "dev-b" });
  await elsewhere.catalog.modelPickerOpened();
  expect(elsewhere.rpc).toHaveBeenCalledTimes(1);
});

it("counts it apart for the next account, whose cache starts empty", async () => {
  await tab().catalog.modelPickerOpened();
  await wipeCache();
  const next = tab();
  await next.catalog.modelPickerOpened();
  expect(next.rpc).toHaveBeenCalledTimes(1);
});

it("is not held off by a stamp from a clock that was set back", async () => {
  await tab().catalog.modelPickerOpened();
  vi.setSystemTime(T0 - 3_600_000);
  const { catalog, rpc } = tab();
  await catalog.modelPickerOpened();
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("shares the ask already in flight", async () => {
  const answer = Promise.withResolvers();
  const { catalog, rpc } = tab(() => answer.promise);
  await catalog.modelCatalog();
  const opened = Promise.all([catalog.modelPickerOpened(), catalog.modelPickerOpened()]);
  answer.resolve(offering("fresh"));
  await opened;
  expect(rpc).toHaveBeenCalledTimes(1);
});

it("keeps what is held when the ask fails, and says nothing", async () => {
  const { catalog, rpc } = tab(async () => { throw new Error("refused"); });
  await expect(catalog.modelPickerOpened()).resolves.toBeUndefined();
  expect(first(await catalog.modelCatalog())).toBe("held");
  const asked = rpc.mock.calls.length;
  await catalog.modelPickerOpened();
  expect(rpc).toHaveBeenCalledTimes(asked);
});

it("asks a machine that was away once it greets, and spends no minute on it", async () => {
  let here = false;
  const { catalog, rpc } = tab(undefined, { canAsk: () => here });
  await catalog.modelPickerOpened();
  expect(rpc).not.toHaveBeenCalled();
  here = true;
  catalog.answering();
  await vi.waitFor(async () => expect(first(await catalog.modelCatalog())).toBe("fresh"));
  await catalog.modelPickerOpened();
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("asks at every greeting, and lets the next open ask when that one failed", async () => {
  const answers = [async () => offering("old"), async () => { throw new Error("restarting"); }, async () => offering("new")];
  const { catalog, rpc } = tab(() => answers.shift()());
  await catalog.modelPickerOpened();
  catalog.answering();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  await new Promise((done) => setTimeout(done, 10));
  expect(first(await catalog.modelCatalog())).toBe("old");

  await catalog.modelPickerOpened();
  expect(first(await catalog.modelCatalog())).toBe("new");
});

it("asks again after an answer the catalog moved under", async () => {
  const early = Promise.withResolvers();
  const answers = [() => early.promise, async () => offering("moved")];
  const { catalog, rpc } = tab(() => answers.shift()());
  await catalog.modelCatalog();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
  dispatchChangeEvent({ type: "models.changed" }, "dev-a");
  early.resolve(offering("before"));
  await vi.waitFor(async () => expect(first(await catalog.modelCatalog())).toBe("moved"));
  expect(rpc).toHaveBeenCalledTimes(2);
});
