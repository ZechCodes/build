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

/** Answer like a bridge whose walk found `total` commits: by limit and cursor,
 *  under one revision however much of the history it read. */
const walkFinds = (total, { partial, missing = [] }) => async (_method, { limit, cursor }) => {
  const from = cursor ? Number(cursor.slice(1)) : 0;
  const found = Array.from({ length: total }, (_, n) => n).filter((n) => n >= from && !missing.includes(n));
  const shown = found.slice(0, limit);
  return {
    revision: "r1", partial, commits: shown.map(commit), next_cursor: found.length > limit ? `c${shown.at(-1) + 1}` : null,
  };
};
const readDay = async () => held(records.dayAddress(place, DAY));
const readMore = async () => records.readMoreOfDay(place, DAY, await readDay());
const hashesOf = (day) => day.commits.map(({ hash }) => hash);
const upTo = (count, missing = []) => Array.from({ length: count }, (_, n) => n).filter((n) => !missing.includes(n)).map((n) => `h${n}`);

async function openTwoPages(walk) {
  device.rpc.mockImplementation(walk);
  await records.refreshDay(place, DAY);
  await readMore();
  expect((await readDay()).commits).toHaveLength(100);
}

it("keeps the pages and cursor of a partial day when a refresh finds nothing new", async () => {
  await openTwoPages(walkFinds(120, { partial: true }));
  const before = await readDay();
  expect(before.next_cursor).toBe("c100");
  await records.refreshDay(place, DAY);
  expect(await readDay()).toEqual(before);
  // A first page alone, as a refresh that left before the second page brings.
  device.rpc.mockImplementation(async () => walkFinds(120, { partial: true })("", { limit: 50 }));
  await records.refreshDay(place, DAY);
  expect(await readDay()).toEqual(before);
  // A walk cut shorter than the last one takes nothing away.
  device.rpc.mockImplementation(walkFinds(40, { partial: true }));
  await records.refreshDay(place, DAY);
  expect(await readDay()).toEqual(before);
});

it("takes a recovered history at the same revision, with its cursor, as far as the day was open", async () => {
  await openTwoPages(walkFinds(100, { partial: true }));
  expect((await readDay()).next_cursor).toBeNull();
  device.rpc.mockImplementation(walkFinds(130, { partial: false }));
  await records.refreshDay(place, DAY);
  const day = await readDay();
  expect(day).toMatchObject({ partial: false, next_cursor: "c100" });
  expect(hashesOf(day)).toEqual(upTo(100));
  await readMore();
  expect(await readDay()).toMatchObject({ partial: false, next_cursor: null });
  expect(hashesOf(await readDay())).toEqual(upTo(130));
});

it("takes a recovered first page even when it is shorter than what was held", async () => {
  await openTwoPages(walkFinds(100, { partial: true }));
  device.rpc.mockResolvedValue(page(0, 50, "c50"));
  await records.refreshDay(place, DAY);
  expect(await readDay()).toMatchObject({ partial: false, next_cursor: "c50" });
  expect((await readDay()).commits).toHaveLength(50);
});

it("offers more of a partial day once a later walk reaches further", async () => {
  device.rpc.mockImplementation(walkFinds(50, { partial: true }));
  await records.refreshDay(place, DAY);
  expect((await readDay()).next_cursor).toBeNull();
  device.rpc.mockImplementation(walkFinds(70, { partial: true }));
  await records.refreshDay(place, DAY);
  expect((await readDay()).next_cursor).toBe("c50");
});

it.each([true, false])("never joins a page to one from a walk that missed commits (next walk partial: %s)", async (partial) => {
  device.rpc.mockImplementation(walkFinds(120, { partial: true, missing: [3] }));
  await records.refreshDay(place, DAY);
  expect(hashesOf(await readDay())).toEqual(upTo(51, [3]));
  device.rpc.mockImplementation(walkFinds(120, { partial }));
  await readMore();
  const day = await readDay();
  expect(day.partial).toBe(partial);
  expect(hashesOf(day)).toEqual(upTo(100));
  expect(day.next_cursor).toBe("c100");
});

it("reads a long partial day again when a later page comes from a complete walk", async () => {
  device.rpc.mockImplementation(walkFinds(300, { partial: true, missing: [3] }));
  await records.refreshDay(place, DAY);
  for (let pages = 2; pages <= 5; pages += 1) await readMore();
  expect((await readDay()).commits).toHaveLength(250);
  device.rpc.mockImplementation(walkFinds(300, { partial: false }));
  await readMore();
  expect(await readDay()).toMatchObject({ partial: false, next_cursor: "c200" });
  expect(hashesOf(await readDay())).toEqual(upTo(200));
});

/** Hold every commit of a partial day that is longer than one read. */
async function openLongDay(total, missing = []) {
  device.rpc.mockImplementation(walkFinds(total, { partial: true, missing }));
  await records.refreshDay(place, DAY);
  while ((await readDay()).next_cursor) await readMore();
  expect(hashesOf(await readDay())).toEqual(upTo(total, missing));
}

it("reaches the commits a later partial walk finds past the end of a long day", async () => {
  await openLongDay(250);
  const before = await readDay();
  await readMore();
  expect(await readDay()).toEqual(before);

  device.rpc.mockImplementation(walkFinds(300, { partial: true }));
  await records.refreshDay(place, DAY);
  expect(await readDay()).toEqual(before);
  await readMore();
  expect(hashesOf(await readDay())).toEqual(upTo(300));
  expect(await readDay()).toMatchObject({ partial: true, next_cursor: null });

  device.rpc.mockImplementation(walkFinds(420, { partial: true }));
  await readMore();
  expect(await readDay()).toMatchObject({ partial: true, next_cursor: "c350" });
  while ((await readDay()).next_cursor) await readMore();
  expect(hashesOf(await readDay())).toEqual(upTo(420));
});

it("finds commits a later partial walk adds before the last page of a long day", async () => {
  await openLongDay(320, [210]);
  device.rpc.mockImplementation(walkFinds(320, { partial: true }));
  await records.refreshDay(place, DAY);
  expect((await readDay()).commits).toHaveLength(319);
  await readMore();
  expect(hashesOf(await readDay())).toEqual(upTo(320));
});

it("keeps a long partial day when checking it again fails or finds less", async () => {
  await openLongDay(250);
  const before = await readDay();
  device.rpc.mockImplementation(walkFinds(220, { partial: true }));
  expect((await readMore()).answered).toBe(true);
  expect(await readDay()).toEqual(before);
  const refused = new Error("busy");
  device.rpc.mockImplementation(async (method, asked) => {
    if (asked.cursor) throw refused;
    return walkFinds(300, { partial: true })(method, asked);
  });
  expect(await readMore()).toEqual({ answered: false, error: refused });
  expect(await readDay()).toEqual(before);
});

it("does not put a checked day over one that changed meanwhile", async () => {
  await openLongDay(250);
  const moved = { ...(await readDay()), ...page(500, 1, null, "r2") };
  device.rpc.mockImplementation(async (method, asked) => {
    if (asked.cursor) await cache.writeCached(records.dayAddress(place, DAY), moved);
    return walkFinds(300, { partial: true })(method, asked);
  });
  await readMore();
  expect(await readDay()).toEqual(moved);
});

it("calls a complete day partial once a page of it comes from a partial walk", async () => {
  device.rpc.mockImplementation(walkFinds(120, { partial: false }));
  await records.refreshDay(place, DAY);
  device.rpc.mockImplementation(walkFinds(120, { partial: true }));
  await records.refreshDay(place, DAY);
  expect((await readDay()).partial).toBe(false);
  await readMore();
  expect((await readDay()).partial).toBe(true);
  expect(hashesOf(await readDay())).toEqual(upTo(100));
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
