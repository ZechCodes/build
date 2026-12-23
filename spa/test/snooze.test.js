import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextSnoozeEnd, presetUntil, snoozeActive, snoozeEndMs, snoozeLabel, SNOOZE_PRESETS } from "../src/core/snooze.js";

const NOW = Date.parse("2026-07-15T18:00:00Z");
const until = (value) => ({ snooze: { until: value } });

describe("reading a snooze", () => {
  it("tells no snooze, an end and an open end apart", () => {
    for (const item of [undefined, {}, { snooze: null }, { snooze: {} }, until("soon"), until(5)]) {
      expect(snoozeEndMs(item)).toBeNull();
      expect(snoozeActive(item, NOW)).toBe(false);
    }
    expect(snoozeEndMs(until(null))).toBe(Infinity);
    expect(snoozeActive(until(null), NOW)).toBe(true);
  });

  it("ends at the stored moment, not after it", () => {
    const item = until(new Date(NOW).toISOString());
    expect(snoozeActive(item, NOW - 1)).toBe(true);
    expect(snoozeActive(item, NOW)).toBe(false);
  });

  it("finds the next end and leaves out open, passed and missing ones", () => {
    const at = (ms) => until(new Date(ms).toISOString());
    expect(nextSnoozeEnd([at(NOW + 9), at(NOW + 3), at(NOW - 1), at(NOW), until(null), {}], NOW)).toBe(NOW + 3);
    expect(nextSnoozeEnd([until(null), {}], NOW)).toBeNull();
  });
});

describe("presets", () => {
  const zone = process.env.TZ;
  beforeEach(() => { process.env.TZ = "America/New_York"; });
  afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

  it("offers every length #343 names", () => {
    expect(SNOOZE_PRESETS.map(({ label }) => label))
      .toEqual(["1 hour", "6 hours", "12 hours", "Tomorrow morning", "Until I unsnooze"]);
    expect(presetUntil("hour", NOW)).toBe("2026-07-15T19:00:00.000Z");
    expect(presetUntil("six-hours", NOW)).toBe("2026-07-16T00:00:00.000Z");
    expect(presetUntil("twelve-hours", NOW)).toBe("2026-07-16T06:00:00.000Z");
    expect(presetUntil("indefinite", NOW)).toBeNull();
    expect(presetUntil("someday", NOW)).toBeUndefined();
  });

  it.each([
    ["an ordinary night", "2026-07-15T18:00:00Z", "2026-07-16T13:00:00.000Z"],
    ["the clocks going forward", "2026-03-07T18:00:00Z", "2026-03-08T13:00:00.000Z"],
    ["the clocks going back", "2026-10-31T18:00:00Z", "2026-11-01T14:00:00.000Z"],
    ["just after midnight", "2026-07-15T04:30:00Z", "2026-07-16T13:00:00.000Z"],
    ["the end of a year", "2027-01-01T03:00:00Z", "2027-01-01T14:00:00.000Z"],
  ])("means nine local tomorrow across %s", (_name, now, expected) => {
    expect(presetUntil("tomorrow", Date.parse(now))).toBe(expected);
  });

  it("names the end on the reader's clock, with the day when it is not today", () => {
    const plain = (text) => text.replace(/\u202f/g, " ");
    expect(plain(snoozeLabel(until("2026-07-15T19:00:00Z"), NOW))).toBe("Snoozed until 3:00 PM");
    expect(plain(snoozeLabel(until("2026-07-16T13:00:00Z"), NOW))).toMatch(/^Snoozed until Thu,? 9:00 AM$/);
    expect(plain(snoozeLabel(until("2026-08-16T13:00:00Z"), NOW))).toMatch(/^Snoozed until Aug 16,? (at )?9:00 AM$/);
    expect(snoozeLabel(until(null), NOW)).toBe("Snoozed until you unsnooze");
    expect(snoozeLabel(until("2026-07-15T17:00:00Z"), NOW)).toBe("");
  });
});
