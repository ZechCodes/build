// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { App } from "../src/appState.js";
import { readCached, wipeCache, writeCached } from "../src/core/localCache.js";
import { refreshAccountUsage, usageAddress, watchAccountUsage } from "../src/core/accountUsage.js";

const account = "10000000-0000-4000-8000-000000000054";
const other = "10000000-0000-4000-8000-000000000055";
const usage = {
  plan: { name: "Example", turn_limit_bytes: 800, tunnel_limit: 1 },
  turn: { month: "2026-12", egress_bytes: null, status: "unavailable" },
  tunnels: { count: 0, device_ids: [] }, history: [],
};
const signIn = (id) => { document.head.innerHTML = `<meta name="build-account-id" content="${id}">`; };
const view = vi.fn();
let stop;

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  vi.stubGlobal("fetch", vi.fn());
  signIn(account);
  view.mockClear();
  stop = watchAccountUsage(view);
});

afterEach(async () => {
  stop();
  document.head.replaceChildren();
  vi.unstubAllGlobals();
  await wipeCache();
});

it("paints only committed readings, including another tab's changes and evictions", async () => {
  fetch.mockResolvedValue(Response.json(usage));
  await refreshAccountUsage();
  expect(fetch).toHaveBeenCalledWith("/api/usage");
  await vi.waitFor(() => expect(view.mock.lastCall[0].usage).toEqual(usage));
  const address = usageAddress(account);
  expect(view.mock.lastCall[0]).toEqual((await readCached(address)).value);
  await writeCached(address, { unavailable: true });
  await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith({ unavailable: true }));
  await wipeCache();
  await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith(undefined));
});

it("keeps a dated snapshot after a failed refresh and drops it on rollback or denial", async () => {
  fetch.mockResolvedValueOnce(Response.json(usage)).mockRejectedValueOnce(new Error("offline"));
  await refreshAccountUsage();
  await refreshAccountUsage();
  const record = async () => (await readCached(usageAddress(account))).value;
  expect(await record()).toMatchObject({ usage, unavailable: true });
  for (const status of [404, 401, 403]) {
    fetch.mockResolvedValueOnce(Response.json(usage)).mockResolvedValueOnce(new Response(null, { status }));
    await refreshAccountUsage();
    await refreshAccountUsage();
    expect(await record()).toMatchObject({ unsupported: true });
    expect((await record()).usage).toBeUndefined();
  }
});

it("does not cache a late pull after an account change or render another account's record", async () => {
  const pending = Promise.withResolvers();
  fetch.mockReturnValueOnce(pending.promise);
  const read = refreshAccountUsage();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  App.accountEpoch++;
  signIn(other);
  pending.resolve(Response.json(usage));
  await read;
  expect(await readCached(usageAddress(account))).toBeUndefined();
  await writeCached(usageAddress(other), { usage });
  await writeCached(usageAddress(account), { usage });
  await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith(undefined));
  expect(view.mock.calls.some(([value]) => value?.usage)).toBe(false);
});

it("leaves a newer tab's snapshot alone", async () => {
  const pending = Promise.withResolvers();
  fetch.mockReturnValueOnce(pending.promise);
  const read = refreshAccountUsage();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  const newer = { order: 2, usage: { ...usage, history: [{ month: "2026-11" }] } };
  const address = usageAddress(account);
  await writeCached(address, newer);
  pending.resolve(Response.json(usage));
  await read;
  expect((await readCached(address)).value).toEqual(newer);
});

it("marks a failed first read unavailable without inventing readings", async () => {
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await refreshAccountUsage();
  const record = (await readCached(usageAddress(account))).value;
  expect(record.unavailable).toBe(true);
  expect(record.usage).toBeUndefined();
});

it("coalesces simultaneous pulls and requires an authenticated account", async () => {
  fetch.mockResolvedValue(Response.json(usage));
  await Promise.all([refreshAccountUsage(), refreshAccountUsage()]);
  document.head.replaceChildren();
  await refreshAccountUsage();
  expect(fetch).toHaveBeenCalledTimes(1);
});
