// One paint of a long list is one save (#2255). Each row used to save on its
// own and read the whole list to do it: 1,000 rows loaded 1,000 lists at once.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { task as wireTask } from "./trackerWireFixture.js";

const scope = { deviceId: "batch-device", projectId: "batch-project" };
const WAIT = { timeout: 5000, interval: 10 };
const COUNT = 60;
const ids = Array.from({ length: COUNT }, (_, index) => `batch-task-${index}`);
const settle = async () => {
  for (let index = 0; index < 30; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

let cache, tracker, authority, order, createOwner, address, owners, reads, merges;

beforeEach(async () => {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
  cache = await import("../src/core/localCache.js");
  tracker = await import("../src/core/trackerCache.js");
  authority = await import("../src/core/taskContentAuthority.js");
  order = await import("../src/core/taskReadOrder.js");
  ({ createTaskUnreadDisplayOwner: createOwner } = await import("../src/core/taskUnreadDisplay.js"));
  address = tracker.tasksAddress(scope.deviceId, scope.projectId);
  owners = [];
});

afterEach(() => {
  for (const owner of owners) owner.dispose();
  vi.restoreAllMocks();
});

async function listed(unreadOf = () => 3) {
  const contentRead = await authority.captureTaskContentRead(address, { revalidate: "full" });
  const tasks = ids.map((id, index) => wireTask({ id, project_id: scope.projectId, number: index + 1,
    watched: true, unread_count: unreadOf(index) }));
  await tracker.writeTasksRecord(scope.deviceId, scope.projectId,
    tracker.tasksRecord(tasks, [], contentRead.readOrder), { contentRead });
  return (await tracker.readTasksRecord(scope.deviceId, scope.projectId)).tasks;
}

/** A view that draws whatever rows it holds, as the Tasks tab does. */
async function view(consumer, rows) {
  const shown = { rows, draws: 0, paint: () => {} };
  const owner = createOwner({ scope, consumer, onChange: () => shown.paint() });
  owners.push(owner);
  await owner.updateTasks(rows);
  shown.owner = owner;
  shown.paint = () => {
    if (owner.hydrating()) return;
    shown.draws += 1;
    for (const row of shown.rows) owner.rendered(row, null, row.unread_count, address);
  };
  return shown;
}

function countStorage() {
  reads = vi.spyOn(cache, "readCachedMany");
  merges = vi.spyOn(cache, "mergeCachedRecordsTogether");
}
const hasList = ([addresses]) => addresses.some((one) => one.kind === address.kind);
const listLoads = () => [...reads.mock.calls, ...merges.mock.calls].filter(hasList).length;
const noteOf = async (id) => (await cache.readCached(order.taskWatchIntentAddress(scope, id)))?.value;
const savedCounts = (consumer) => Promise.all(ids.map(async (id) => (await noteOf(id))?.task_unread_display?.[consumer]?.total));
const all = (total) => ids.map(() => total);

it("saves every changed row of a paint together, without drawing again for it", async () => {
  const shown = await view("tasks-pane", await listed());
  countStorage();
  shown.paint();
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(3)), WAIT);
  await settle();
  expect(merges).toHaveBeenCalledTimes(1);
  expect(listLoads()).toBe(2); // one to check the rows, one inside the save
  expect(shown.draws).toBe(1);

  shown.paint();
  await settle();
  expect(merges).toHaveBeenCalledTimes(1);
  expect(listLoads()).toBe(2);
  expect(shown.draws).toBe(2);
});

it("saves only the rows whose number moved", async () => {
  const shown = await view("tasks-pane", await listed());
  shown.paint();
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(3)), WAIT);
  await settle();
  const before = await Promise.all(ids.map((id) => cache.readCached(order.taskWatchIntentAddress(scope, id))));
  shown.rows = await listed((index) => (index === 7 ? 5 : 3));
  await shown.owner.updateTasks(shown.rows);
  await vi.waitFor(async () => expect((await savedCounts("tasks-pane"))[7]).toBe(5), WAIT);
  await settle();
  const after = await Promise.all(ids.map((id) => cache.readCached(order.taskWatchIntentAddress(scope, id))));
  expect(ids.filter((_id, index) => after[index].write !== before[index].write)).toEqual([ids[7]]);
});

it.each(["reading", "committed"])("keeps the newer number when it arrives while the save is %s", async (moment) => {
  const shown = await view("tasks-pane", await listed());
  const newer = async () => {
    shown.rows = await listed(() => 8);
    await shown.owner.updateTasks(shown.rows);
  };
  const name = moment === "reading" ? "readCachedMany" : "mergeCachedRecordsTogether";
  const real = cache[name];
  let interrupted = false;
  vi.spyOn(cache, name).mockImplementation(async (addresses, ...rest) => {
    const answer = await real(addresses, ...rest);
    if (!interrupted && addresses.length > 4 && hasList([addresses])) {
      interrupted = true;
      await newer();
    }
    return answer;
  });
  shown.paint();
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(8)), WAIT);
  await settle();
  expect(interrupted).toBe(true);
  expect(await savedCounts("tasks-pane")).toEqual(all(8));
});

it("leaves out a row whose stored task has moved on and saves the rest", async () => {
  const rows = await listed();
  const shown = await view("tasks-pane", [{ ...rows[0], title: "Not what is stored" }, ...rows.slice(1)]);
  shown.paint();
  await vi.waitFor(async () => expect((await savedCounts("tasks-pane")).slice(1)).toEqual(all(3).slice(1)), WAIT);
  expect((await savedCounts("tasks-pane"))[0]).toBeUndefined();
});

it("hears another view's save without drawing, and can still save over it", async () => {
  const rows = await listed();
  const shown = await view("tasks-pane", rows);
  const inbox = await view("inbox", rows);
  inbox.paint();
  await vi.waitFor(async () => expect(await savedCounts("inbox")).toEqual(all(3)), WAIT);
  await settle();
  expect([shown.draws, inbox.draws]).toEqual([0, 1]);
  shown.paint();
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(3)), WAIT);
  expect(await savedCounts("inbox")).toEqual(all(3));
});

it("saves for both views when they draw the same new numbers together", async () => {
  const rows = await listed();
  const shown = await view("tasks-pane", rows);
  const inbox = await view("inbox", rows);
  shown.paint();
  inbox.paint();
  await vi.waitFor(async () => expect(await savedCounts("inbox")).toEqual(all(3)), WAIT);
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(3)), WAIT);
  await settle();
  const draws = [shown.draws, inbox.draws];
  await settle();
  expect([shown.draws, inbox.draws]).toEqual(draws);
  expect(Math.max(...draws)).toBeLessThanOrEqual(3);
});

it("draws at once when a task is marked as read or its watch changes elsewhere", async () => {
  const shown = await view("tasks-pane", await listed());
  shown.paint();
  await vi.waitFor(async () => expect(await savedCounts("tasks-pane")).toEqual(all(3)), WAIT);
  await settle();
  const draws = shown.draws;
  const noteAddress = order.taskWatchIntentAddress(scope, ids[2]);
  await cache.writeCached(noteAddress, { ...await noteOf(ids[2]), read_through: "tc-09" });
  await vi.waitFor(() => expect(shown.draws).toBe(draws + 1), WAIT);
});

it("hears a change that lands while it is still reading the last one", async () => {
  const shown = await view("tasks-pane", await listed());
  // Drawn alone: another row's save would have the notes read again.
  shown.rows = [shown.rows[1]];
  const real = cache.readCachedMany;
  let interrupted = false;
  vi.spyOn(cache, "readCachedMany").mockImplementation(async (addresses) => {
    const records = await real(addresses);
    if (!interrupted) {
      interrupted = true;
      await cache.writeCached(order.taskWatchIntentAddress(scope, ids[1]), { read_through: "tc-10" });
    }
    return records;
  });
  await cache.writeCached(order.taskWatchIntentAddress(scope, ids[0]), { read_through: "tc-10" });
  await settle();
  // The second note is held, so its row's save is not refused as out of date.
  shown.paint();
  await vi.waitFor(async () => expect((await savedCounts("tasks-pane"))[1]).toBe(3), WAIT);
});

it("writes nothing once the view is gone", async () => {
  const shown = await view("tasks-pane", await listed());
  const real = cache.mergeCachedRecordsTogether;
  const merge = vi.spyOn(cache, "mergeCachedRecordsTogether").mockImplementation((...args) => {
    shown.owner.dispose();
    return real(...args);
  });
  shown.paint();
  await vi.waitFor(() => expect(merge).toHaveBeenCalledOnce(), WAIT);
  await merge.mock.results[0].value;
  expect(await savedCounts("tasks-pane")).toEqual(all(undefined));
});
