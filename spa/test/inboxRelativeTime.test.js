// #1666: inbox rows show a compact relative clock and say when it next changes.
import { describe, expect, it } from "vitest";
import { inboxClock } from "../src/core/inboxRelativeTime.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

describe("inboxClock", () => {
  it.each([
    [0, "Now", MINUTE],
    [59 * SECOND, "Now", MINUTE],
    [MINUTE, "1m", 2 * MINUTE],
    [8 * MINUTE + 30 * SECOND, "8m", 9 * MINUTE],
    [59 * MINUTE, "59m", HOUR],
    [HOUR, "1h", 2 * HOUR],
    [23 * HOUR + 59 * MINUTE, "23h", DAY],
    [DAY, "1d", 2 * DAY],
    [6 * DAY + HOUR, "6d", 7 * DAY],
  ])("reads %i ms ago as %s and changes when the message is %i ms old", (age, label, changesAtAge) => {
    const at = NOW - age;
    expect(inboxClock(at, NOW)).toEqual({ label, nextAt: at + changesAtAge });
  });

  it("shows a short date after a week and never changes again", () => {
    const at = NOW - 7 * DAY;
    const expected = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(at));
    expect(inboxClock(at, NOW)).toEqual({ label: expected, nextAt: null });
  });

  it("reads a message stamped ahead of this clock as Now", () => {
    const at = NOW + 5 * SECOND;
    expect(inboxClock(at, NOW)).toEqual({ label: "Now", nextAt: at + MINUTE });
  });

  it("has no clock without a message time", () => {
    expect(inboxClock(null, NOW)).toBeNull();
    expect(inboxClock(Number.NaN, NOW)).toBeNull();
  });
});
