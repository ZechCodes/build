import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addDays, commitsByDay, dayOf, daysRange, isDay, pageOfWindow, pageRange, readingCovers, shadeOf, windowDays, windowOfDay,
} from "../../src/core/projectDetails/days.js";

let zone;
beforeEach(() => { zone = process.env.TZ; });
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});
const inZone = (name) => { process.env.TZ = name; };
const hours = ({ from, to }) => (Date.parse(to) - Date.parse(from)) / 3_600_000;

describe("local days", () => {
  it("lasts 23 hours when the clocks go forward and 25 when they go back", () => {
    inZone("America/New_York");
    expect(daysRange("2026-03-08")).toEqual({ from: "2026-03-08T05:00:00Z", to: "2026-03-09T04:00:00Z" });
    expect(hours(daysRange("2026-03-08"))).toBe(23);
    expect(hours(daysRange("2026-11-01"))).toBe(25);
    expect(hours(daysRange("2026-06-01"))).toBe(24);
  });

  it("steps over a clock change without skipping or repeating a day", () => {
    inZone("America/New_York");
    expect(addDays("2026-10-31", 1)).toBe("2026-11-01");
    expect(addDays("2026-11-01", 1)).toBe("2026-11-02");
    expect(addDays("2026-03-09", -1)).toBe("2026-03-08");
    const days = windowDays("2026-12-22", 52, 0);
    expect(new Set(days).size).toBe(364);
  });

  it("handles a zone whose clocks change at midnight", () => {
    inZone("America/Santiago");
    expect(hours(daysRange("2026-09-06"))).toBe(23);
    expect(addDays("2026-09-05", 1)).toBe("2026-09-06");
    expect(addDays("2026-09-06", 1)).toBe("2026-09-07");
  });

  it("folds quarter hours into the reader's day, repeated hour included", () => {
    inZone("America/New_York");
    const buckets = [
      { at: "2026-11-01T03:45:00Z", commits: 1 },
      { at: "2026-11-01T04:00:00Z", commits: 2 },
      { at: "2026-11-01T05:30:00Z", commits: 4 },
      { at: "2026-11-01T06:30:00Z", commits: 8 },
      { at: "2026-11-02T04:45:00Z", commits: 16 },
      { at: "2026-11-02T05:00:00Z", commits: 32 },
    ];
    expect([...commitsByDay(buckets)]).toEqual([["2026-10-31", 1], ["2026-11-01", 30], ["2026-11-02", 32]]);
  });

  it("puts a quarter-hour zone's midnight on a bucket edge", () => {
    inZone("Asia/Kathmandu");
    expect(dayOf("2026-12-21T18:14:59Z")).toBe("2026-12-21");
    expect([...commitsByDay([{ at: "2026-12-21T18:00:00Z", commits: 1 }, { at: "2026-12-21T18:15:00Z", commits: 1 }])])
      .toEqual([["2026-12-21", 1], ["2026-12-22", 1]]);
  });

  it("refuses a day that does not exist", () => {
    expect(isDay("2026-12-22")).toBe(true);
    for (const wrong of ["2026-02-30", "2026-13-01", "today", "", null, undefined]) expect(isDay(wrong)).toBe(false);
  });
});

describe("calendar windows", () => {
  it("ends the first window with today's week and butts the next against it", () => {
    inZone("America/New_York");
    for (const weeks of [52, 26, 13]) {
      const now = windowDays("2026-12-22", weeks, 0);
      const before = windowDays("2026-12-22", weeks, 1);
      expect(now.at(-1)).toBe("2026-12-26");
      expect(now).toHaveLength(weeks * 7);
      expect(addDays(before.at(-1), 1)).toBe(now[0]);
    }
  });

  it("finds a day's window at every size, over clock changes", () => {
    inZone("America/New_York");
    for (const weeks of [52, 26, 13]) {
      for (const window of [0, 1, 2, 5]) {
        const days = windowDays("2026-12-22", weeks, window).filter((day) => day <= "2026-12-22");
        expect(windowOfDay("2026-12-22", weeks, days[0])).toBe(window);
        expect(windowOfDay("2026-12-22", weeks, days.at(-1))).toBe(window);
      }
    }
    expect(windowOfDay("2026-12-22", 52, "2026-12-23")).toBeNull();
  });

  it("keeps every window inside one page of counts", () => {
    inZone("America/New_York");
    for (const weeks of [52, 26, 13]) {
      for (let window = 0; window < 12; window += 1) {
        const page = windowDays("2026-12-22", 52, pageOfWindow(weeks, window));
        const days = windowDays("2026-12-22", weeks, window);
        expect(page).toContain(days[0]);
        expect(page).toContain(days.at(-1));
      }
    }
  });

  it("asks for no more than the bridge allows and not past today", () => {
    inZone("America/New_York");
    const now = pageRange("2026-12-22", 0);
    expect(now.to).toBe("2026-12-23T05:00:00Z");
    expect(hours(pageRange("2026-12-22", 1)) / 24).toBeLessThan(400);
  });
});

describe("what a reading says", () => {
  it("covers only days wholly inside it", () => {
    inZone("America/New_York");
    const reading = daysRange("2026-12-20", "2026-12-21");
    expect(readingCovers(reading, "2026-12-20")).toBe(true);
    expect(readingCovers(reading, "2026-12-22")).toBe(false);
    expect(readingCovers(null, "2026-12-20")).toBe(false);
  });

  it("shades a commit at least once and the busiest day fully", () => {
    expect([0, 1, 25, 50, 100].map((commits) => shadeOf(commits, 100))).toEqual([0, 1, 1, 2, 4]);
    expect(shadeOf(1, 1)).toBe(1);
  });
});
