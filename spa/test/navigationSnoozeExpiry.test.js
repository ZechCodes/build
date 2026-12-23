// @vitest-environment jsdom
// Navigation badges as snoozes end one after another (#343). No push and no
// cache write marks an end, so the follower has to find each one by itself.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { followNavigationTaskUnread } from "../src/core/navigationTaskUnread.js";
import { wipeCache, writeCached } from "../src/core/localCache.js";
import { tasksAddress, tasksRecord } from "../src/core/trackerCache.js";
import { task } from "./trackerWireFixture.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const HOUR = 3_600_000;
const project = { id: "p1", deviceId: "device", projectKey: "device/p1" };
const snoozedFor = (id, hours, unread_count) => task({ id, watched: true, unread_count,
  snooze: { until: new Date(NOW + hours * HOUR).toISOString() } });
const putTasks = (tasks) => writeCached(tasksAddress(project.deviceId, project.id), tasksRecord(tasks));
const total = () => follower.taskUnread().unheldBy([])(project.projectKey);
const hoursPassed = (hours) => vi.setSystemTime(NOW + hours * HOUR); // no timer runs: the page is asleep
let follower;
let badge;

/** Follow the project with the badge repainting, as navigation does, on each change. */
async function openNavigation(tasks) {
  await putTasks(tasks);
  badge = [];
  let read = false;
  follower = followNavigationTaskUnread({ onChange: () => {
    read = true;
    if (badge.at(-1) !== total()) badge.push(total());
  } });
  follower.follow([project]);
  await vi.waitFor(() => expect(read).toBe(true));
}

beforeEach(async () => {
  await wipeCache();
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  follower.dispose();
  vi.useRealTimers();
});

it("updates the badge at every end, not only the first", async () => {
  await openNavigation([snoozedFor("one-hour", 1, 2), snoozedFor("six-hours", 6, 3)]);
  vi.advanceTimersByTime(HOUR / 2);
  expect(badge).toEqual([0]);
  vi.advanceTimersByTime(HOUR / 2);
  await vi.waitFor(() => expect(badge).toEqual([0, 2]));
  vi.advanceTimersByTime(4 * HOUR);
  expect(badge).toEqual([0, 2]);
  vi.advanceTimersByTime(HOUR);
  await vi.waitFor(() => expect(badge).toEqual([0, 2, 5]));
});

it.each([["visibilitychange", () => document], ["pageshow", () => window]])(
  "a page asleep past the first end catches up on %s and still hears the second", async (type, target) => {
    await openNavigation([snoozedFor("one-hour", 1, 2), snoozedFor("six-hours", 6, 3)]);
    hoursPassed(3);
    target().dispatchEvent(new Event(type));
    await vi.waitFor(() => expect(badge).toEqual([0, 2]));
    vi.advanceTimersByTime(3 * HOUR);
    await vi.waitFor(() => expect(badge).toEqual([0, 2, 5]));
  });
