// The user's session is one record per device, written by every list read.
import { expect, it } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;

const { readUserSession, userSessionOf, writeUserSession, writeListedUserSession } = await import("../src/core/userSessionCache.js");
const { bridgeTime, resetBridgeClocks } = await import("../src/core/bridgeClock.js");

const answer = (last, over = {}) => ({
  project_id: "proj-1",
  tasks: [],
  user_session: {
    session_started_ms: 1, last_activity_ms: last, previous_session_ended_ms: null, gap_ms: 21_600_000, now_ms: 1_000, ...over,
  },
});
const HOUR = 3_600_000;

it("keeps the newest session when two list reads land out of order", async () => {
  expect(await writeUserSession("dev-1", answer(20))).toBe(true);
  expect(await writeUserSession("dev-1", answer(10))).toBe(false);
  expect((await readUserSession("dev-1")).last_activity_ms).toBe(20);
  expect(await writeUserSession("dev-1", answer(20))).toBe(false);
  expect(await writeUserSession("dev-1", answer(30, { previous_session_ended_ms: 20 }))).toBe(true);
  expect(await readUserSession("dev-1")).toEqual(answer(30, { previous_session_ended_ms: 20 }).user_session);
});

it("rewrites the same session only when the bridge's answer says the user has since gone away", async () => {
  expect(await writeUserSession("dev-3", answer(20, { now_ms: 20 }))).toBe(true);
  // Answered later, still inside the session: nothing the Dashboard reads moved.
  expect(await writeUserSession("dev-3", answer(20, { now_ms: 20 + HOUR }))).toBe(false);
  // Answered seven hours on with nothing done since: the user is away.
  expect(await writeUserSession("dev-3", answer(20, { now_ms: 20 + 7 * HOUR }))).toBe(true);
  // An older read that lands late does not take that back.
  expect(await writeUserSession("dev-3", answer(20, { now_ms: 20 + HOUR }))).toBe(false);
  expect((await readUserSession("dev-3")).now_ms).toBe(20 + 7 * HOUR);
});

it("writes nothing for a bridge that sends no session", async () => {
  expect(userSessionOf({ tasks: [] })).toBeNull();
  expect(await writeUserSession("dev-2", { tasks: [] })).toBe(false);
  expect(await readUserSession("dev-2")).toBeNull();
});

it("checks answer authority when the queued cache merge runs", async () => {
  let authorized = true;
  const writing = writeUserSession("dev-4", answer(20), () => authorized);
  authorized = false; // a newer greeting starts before IndexedDB reads the record

  expect(await writing).toBe(false);
  expect(await readUserSession("dev-4")).toBeNull();
});


it.each([false, true])("fences an ordered session publication when device ownership changes (removal=%s)", async (removal) => {
  const deviceId = `device-session-fence-${removal}`;
  await writeUserSession(deviceId, answer(20));
  let authorized = true;
  const writing = writeListedUserSession(deviceId, removal ? { tasks: [] } : answer(30), () => authorized);
  authorized = false;
  expect(await writing).toBe(false);
  expect((await readUserSession(deviceId)).last_activity_ms).toBe(20);
});


it.each([false, true])("keeps engine session facts while an ordered task reply supplies only its runtime clock (has session=%s)", async (hasSession) => {
  const deviceId = `device-clock-${hasSession}`;
  await writeUserSession(deviceId, answer(20));
  const incoming = hasSession ? answer(10, { now_ms: 2_000 }) : { tasks: [] };
  await writeListedUserSession(deviceId, incoming, () => true, () => true);
  expect(await readUserSession(deviceId)).toEqual(answer(20, hasSession ? { now_ms: 2_000 } : {}).user_session);
});


it("still deletes a listed session absent from an old bridge's task reply", async () => {
  await writeUserSession("old-bridge-removal", answer(20));
  expect(await writeListedUserSession("old-bridge-removal", { tasks: [] })).toBe(true);
  expect(await readUserSession("old-bridge-removal")).toBeNull();
});

it("learns each bridge's clock from every answer, even one that rewrites nothing", async () => {
  resetBridgeClocks();
  expect(bridgeTime("clock-1", 500)).toBe(500);
  const ahead = (ms) => answer(20, { now_ms: Date.now() + ms });
  const offset = () => Math.round(bridgeTime("clock-1", 0) / 1000);
  await writeUserSession("clock-1", ahead(2 * HOUR));
  expect(offset()).toBe(7200);
  expect(await writeUserSession("clock-1", ahead(HOUR))).toBe(false);
  expect(offset()).toBe(3600);
  await writeListedUserSession("clock-1", ahead(-HOUR));
  expect(offset()).toBe(-3600);
  await writeListedUserSession("clock-1", { tasks: [] });
  expect(offset()).toBe(-3600);
  expect(bridgeTime("clock-2", 500)).toBe(500);
});
