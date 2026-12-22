import { beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

const device = vi.hoisted(() => ({ online: true, era: 1, rpc: null }));
vi.mock("../../src/core/deviceContexts.js", () => ({
  canAnswer: () => device.online,
  deviceContextIdentity: () => String(device.era),
  knownDeviceContext: () => ({ rpc: (...asked) => device.rpc(...asked), active: () => true }),
}));

const place = { deviceId: "device", projectId: "project" };
const ALL = ["project.activity", "project.activity_commits", "project.disk", "project.measure_disk"];
const DAY = "2026-10-14";
const commit = (n) => ({ hash: `h${n}`, subject: `Commit ${n}`, source_id: "s", source_path: "/s" });
const page = (from, count, next_cursor, revision = "r1") => ({
  revision, next_cursor, partial: false, commits: Array.from({ length: count }, (_, n) => commit(from + n)),
});
let cache;
let records;
let remember;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  Object.assign(device, { online: true, era: 1, rpc: vi.fn() });
  cache = await import("../../src/core/localCache.js");
  records = await import("../../src/core/projectDetails/records.js");
  ({ rememberDeviceMethodSupport: remember } = await import("../../src/core/deviceMethodSupport.js"));
  await remember("device", ALL);
});

const held = async (address) => (await cache.readCached(address))?.value;

it("asks nothing of a device that is away or whose bridge lacks the method", async () => {
  device.online = false;
  expect(await records.refreshActivity(place, DAY, 0)).toEqual({ answered: false, error: null });
  device.online = true;
  await remember("device", []);
  expect(await records.refreshDisk(place)).toEqual({ answered: false, error: null });
  expect(device.rpc).not.toHaveBeenCalled();
});

it("keeps an answer in the cache, and drops one from a device that changed", async () => {
  device.rpc.mockResolvedValue({ buckets: [] });
  await records.refreshActivity(place, DAY, 0);
  expect(await held(records.activityAddress(place, 0))).toEqual({ buckets: [] });
  device.rpc.mockImplementation(async () => { device.era += 1; return { buckets: ["late"] }; });
  expect((await records.refreshActivity(place, DAY, 1)).answered).toBe(false);
  expect(await held(records.activityAddress(place, 1))).toBeUndefined();
});

it("joins a day's pages, and keeps them while its history has not moved", async () => {
  device.rpc.mockResolvedValueOnce(page(0, 2, "c1")).mockResolvedValueOnce(page(2, 1, null));
  const address = records.dayAddress(place, DAY);
  await records.refreshDay(place, DAY);
  await records.readMoreOfDay(place, DAY, await held(address));
  expect(device.rpc.mock.calls[1][1].cursor).toBe("c1");
  const hashes = async () => (await held(address)).commits.map(({ hash }) => hash);
  expect(await hashes()).toEqual(["h0", "h1", "h2"]);

  device.rpc.mockResolvedValueOnce(page(0, 2, "c1"));
  await records.refreshDay(place, DAY);
  expect(await hashes()).toEqual(["h0", "h1", "h2"]);
  device.rpc.mockResolvedValueOnce(page(7, 1, null, "r2"));
  await records.refreshDay(place, DAY);
  expect(await hashes()).toEqual(["h7"]);
});

it("reads the day again when its history moved between pages", async () => {
  const address = records.dayAddress(place, DAY);
  device.rpc.mockResolvedValueOnce(page(0, 2, "c1"));
  await records.refreshDay(place, DAY);
  device.rpc
    .mockRejectedValueOnce(new Error("The project's history changed. Load the day again."))
    .mockResolvedValueOnce(page(5, 1, null, "r2"));
  expect(await records.readMoreOfDay(place, DAY, await held(address))).toEqual({ answered: true, error: null });
  expect((await held(address)).commits.map(({ hash }) => hash)).toEqual(["h5"]);
});

it("keeps a limited number of days", async () => {
  device.rpc.mockImplementation(async () => page(0, 1, null));
  for (let day = 1; day <= 16; day += 1) await records.refreshDay(place, `2026-10-${String(day).padStart(2, "0")}`);
  const { deviceId, entityId, kind } = records.dayAddress(place, DAY);
  expect(await cache.cachedRecords({ deviceId, entityId, kind })).toHaveLength(14);
});

it("asks for a commit's changes by its source", async () => {
  device.rpc.mockResolvedValue({ patch: "diff", truncated: false, other: 1 });
  await records.readPatch(place, commit(1));
  expect(device.rpc).toHaveBeenCalledWith("git.show", expect.objectContaining({
    project_id: "project", source_id: "s", source_path: "/s", hash: "h1",
  }));
  expect(await held(records.patchAddress(place, "h1"))).toEqual({ patch: "diff", truncated: false });
});

it("keeps the last measurement when a restarted bridge has none, until a new one", async () => {
  const measurement = { measured_at: "2026-10-01T00:00:00Z", total_bytes: 5, partial: false, items: [], shared: [] };
  const address = records.diskAddress(place);
  device.rpc.mockResolvedValueOnce({ state: "idle", measurement });
  await records.refreshDisk(place);
  device.rpc.mockResolvedValueOnce({ state: "idle", measurement: null });
  await records.refreshDisk(place);
  expect((await held(address)).measurement).toEqual(measurement);

  device.rpc.mockResolvedValueOnce({ state: "queued" });
  await records.measureDisk(place);
  const queued = await held(address);
  expect(queued.measurement).toEqual(measurement);
  expect(records.isMeasuring(queued)).toBe(true);
  expect(records.isMeasuring(queued, queued.read_at + 60_000)).toBe(false);

  const newer = { ...measurement, total_bytes: 9 };
  device.rpc.mockResolvedValueOnce({ state: "idle", measurement: newer });
  await records.refreshDisk(place);
  expect((await held(address)).measurement.total_bytes).toBe(9);
});
