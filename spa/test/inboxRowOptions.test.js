import { describe, expect, it } from "vitest";
import { inboxRowOptions, presetOf } from "../src/core/inboxRowOptions.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const ALL = { snooze: true, completeChat: true, lock: { deviceId: "d", workspaceId: "w", locked: false, pending: false } };
const OLDER = { snooze: false, completeChat: false, lock: null };
const LATER = { until: "2026-09-24T13:00:00Z" };
const task = (facts) => ({ kind: "task", watched: true, ...facts });
const chat = (facts) => ({ kind: "chat", watched: true, detail: "Checkout", ...facts });
const ids = (row, support = ALL) => inboxRowOptions(row, support, NOW).flatMap((entry) => entry.options ? entry.options.map((option) => option.id) : [entry.id]);
const option = (row, id, support = ALL) => inboxRowOptions(row, support, NOW).find((entry) => entry.id === id);
const PRESETS = ["snooze:hour", "snooze:six-hours", "snooze:twelve-hours", "snooze:tomorrow", "snooze:indefinite"];

describe("an Inbox row's menu", () => {
  it("offers a task Done, Close, Watch and every preset", () => {
    expect(ids(task())).toEqual(["done", "close", "unwatch", ...PRESETS]);
  });

  it("offers an agent Done, Watch, its workspace's lock and every preset", () => {
    expect(ids(chat())).toEqual(["done", "unwatch", "lock", ...PRESETS]);
    expect(option(chat(), "lock").description).toBe("Checkout");
  });

  it("offers only what an older bridge serves", () => {
    expect(ids(task(), OLDER)).toEqual(["done", "close", "unwatch"]);
    expect(ids(chat(), OLDER)).toEqual(["unwatch"]);
    expect(ids(task({ done: true }), OLDER)).toEqual([]);
  });

  it("does not end a task that stands for a pull request", () => {
    expect(ids(task({ pullRequest: true }), OLDER)).toEqual(["unwatch"]);
  });

  it("keeps Snooze on a finished task, and nothing that would end it again", () => {
    expect(ids(task({ done: true }))).toEqual(PRESETS);
    expect(ids(task({ closed: true, snooze: LATER }))).toEqual(["unsnooze"]);
  });

  it("offers Unsnooze with the end in place of the presets", () => {
    expect(ids(chat({ snooze: LATER }))).toEqual(["done", "unwatch", "lock", "unsnooze"]);
    expect(option(chat({ snooze: LATER }), "unsnooze").description).toMatch(/^Snoozed until /);
    expect(option(chat({ snooze: LATER }), "unwatch").description).toBe("Turn off to remove this when the snooze ends");
  });

  it("offers the presets again once the snooze has ended", () => {
    expect(ids(task({ snooze: { until: "2026-09-24T12:00:00Z" } }))).toContain("snooze:hour");
  });

  it("offers to watch a snoozed item nobody watches", () => {
    expect(option(task({ watched: false, snooze: LATER }), "watch")).toMatchObject({ toggled: false });
  });

  it("holds Done while the agent works, and drops it once done", () => {
    expect(option(chat({ working: true }), "done")).toMatchObject({ disabled: true, description: "Available when the agent stops working" });
    expect(ids(chat({ done: true }))).not.toContain("done");
  });

  it("offers Unlock on a locked workspace and waits for a press under way", () => {
    const support = { ...ALL, lock: { ...ALL.lock, locked: true, pending: true } };
    expect(option(chat(), "unlock", support)).toMatchObject({ label: "Unlock workspace", disabled: true });
  });

  it("names the preset an option stands for", () => {
    expect(presetOf("snooze:tomorrow")).toBe("tomorrow");
    expect(presetOf("done")).toBe(null);
  });

  it("offers the level in Watch's place, on finished work too", () => {
    const support = { ...ALL, level: "alerts" };
    const levels = ["level:messages", "level:alerts", "level:muted"];
    expect(ids(task(), support)).toEqual(["done", "close", ...levels, ...PRESETS]);
    expect(ids(chat(), support)).toEqual(["done", "lock", ...levels, ...PRESETS]);
    expect(ids(task({ done: true }), { ...OLDER, level: "muted" })).toEqual(levels);
  });
});
