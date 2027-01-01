import { describe, expect, it } from "vitest";
import { ICON_BELL, ICON_BELL_ALERT, ICON_BELL_OFF } from "../src/core/icons.js";
import { inboxRowOptions, presetOf } from "../src/core/inboxRowOptions.js";

const NOW = Date.parse("2026-09-24T12:00:00Z");
const ALL = { snooze: true, completeChat: true, level: "messages" };
const OLDER = { snooze: false, completeChat: false, level: null };
const LATER = { until: "2026-09-24T13:00:00Z" };
const task = (facts) => ({ kind: "task", watched: true, ...facts });
const chat = (facts) => ({ kind: "chat", watched: true, detail: "Checkout", ...facts });
const ids = (row, support = ALL) => inboxRowOptions(row, support, NOW).map(({ id }) => id);
const option = (row, id, support = ALL) => inboxRowOptions(row, support, NOW).find((entry) => entry.id === id);
const choices = (entry) => entry.options.flatMap((group) => group.options.map(({ id }) => id));

describe("an Inbox row's actions", () => {
  it("offers a task Notifications, Snooze, Done and Close, in that order", () => {
    expect(ids(task())).toEqual(["notifications", "snooze", "done", "close"]);
  });

  it("offers an agent Notifications, Snooze and Done, in that order", () => {
    expect(ids(chat())).toEqual(["notifications", "snooze", "done"]);
  });

  it.each([chat(), task({ closed: true })])("offers Pin and Unpin for each supported row, including closed tasks", (row) => {
    expect(option(row, "pin", { ...ALL, pin: false })).toMatchObject({ label: "Pin" });
    expect(option(row, "unpin", { ...ALL, pin: true })).toMatchObject({ label: "Unpin" });
    expect(ids(row, OLDER)).not.toContain("pin");
  });

  it("keeps both Unpin and Unsnooze on a snoozed pin", () => {
    expect(ids(task({ snooze: LATER }), { ...ALL, pin: true })).toEqual(["notifications", "unpin", "unsnooze", "done", "close"]);
  });

  it("lists the three levels under Notifications, whose bell is the level's own", () => {
    const entry = option(chat(), "notifications", { ...ALL, level: "alerts" });
    expect(choices(entry)).toEqual(["level:messages", "level:alerts", "level:muted"]);
    expect(entry).toMatchObject({ icon: ICON_BELL_ALERT, description: "Alerts Only" });
    expect(option(chat(), "notifications").icon).toBe(ICON_BELL);
    expect(option(chat(), "notifications", { ...ALL, level: "muted" }).icon).toBe(ICON_BELL_OFF);
  });

  it("lists every time under Snooze", () => {
    expect(choices(option(task(), "snooze"))).toEqual(["snooze:hour", "snooze:six-hours", "snooze:twelve-hours", "snooze:tomorrow", "snooze:indefinite"]);
  });

  it("offers Unsnooze, with no list, until the snooze ends", () => {
    expect(ids(chat({ snooze: LATER }))).toEqual(["notifications", "unsnooze", "done"]);
    const entry = option(chat({ snooze: LATER }), "unsnooze");
    expect(entry.options).toBeUndefined();
    expect(entry.description).toMatch(/^Snoozed until /);
    expect(ids(task({ snooze: { until: "2026-09-24T12:00:00Z" } }))).toContain("snooze");
  });

  it("asks before Done and Close, and before nothing else", () => {
    expect(inboxRowOptions(task(), ALL, NOW).filter(({ confirm }) => confirm).map(({ id, confirm }) => [id, confirm]))
      .toEqual([["done", "Mark done"], ["close", "Close task"]]);
  });

  it("offers only what an older bridge serves, with Watch in place of the levels", () => {
    expect(ids(task(), OLDER)).toEqual(["unwatch", "done", "close"]);
    expect(ids(chat(), OLDER)).toEqual(["unwatch"]);
    expect(ids(task({ done: true }), OLDER)).toEqual([]);
    expect(option(task({ watched: false }), "watch", OLDER)).toMatchObject({ description: "Turn on to keep this in your Inbox" });
    expect(option(chat({ snooze: LATER }), "unwatch", OLDER).description).toBe("Turn off to remove this when the snooze ends");
  });

  it("does not end a task that stands for a pull request", () => {
    expect(ids(task({ pullRequest: true }))).toEqual(["notifications", "snooze"]);
  });

  it("keeps Notifications and Snooze on finished work, and nothing that would end it again", () => {
    expect(ids(task({ done: true }))).toEqual(["notifications", "snooze"]);
    expect(ids(task({ closed: true, snooze: LATER }))).toEqual(["notifications", "unsnooze"]);
    expect(ids(chat({ done: true }))).toEqual(["notifications", "snooze"]);
  });

  it("holds Done while the agent works and says why", () => {
    expect(option(chat({ working: true }), "done")).toMatchObject({ disabled: true, description: "Available when the agent stops working" });
    expect(option(chat(), "done")).toMatchObject({ disabled: false, description: "" });
  });

  it("names the preset an option stands for", () => {
    expect(presetOf("snooze:tomorrow")).toBe("tomorrow");
    expect(presetOf("done")).toBe(null);
  });
});
