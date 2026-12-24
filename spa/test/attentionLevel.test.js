import { describe, expect, it } from "vitest";
import { LEVELS, levelMenuGroup, levelOf, levelOfOptionId, quietWord, STARTING_LEVEL } from "../src/core/attentionLevel.js";

describe("a level", () => {
  it("is read off the record, else off its watch", () => {
    expect(levelOf({ level: "alerts", watched: true })).toBe("alerts");
    expect(levelOf({ watched: false })).toBe("muted");
    expect(levelOf({ watched: true })).toBe("messages");
    expect(levelOf({ level: "later-addition", watched: false })).toBe("muted");
    expect(levelOf(null)).toBe(STARTING_LEVEL);
  });

  it("is offered as one marked row of three", () => {
    const { options } = levelMenuGroup("alerts");
    expect(options.map(({ label }) => label)).toEqual(["Messages", "Alerts", "Muted"]);
    expect(options.filter(({ selected }) => selected).map(({ label }) => label)).toEqual(["Alerts"]);
    expect(options.map(({ id }) => levelOfOptionId(id))).toEqual([...LEVELS]);
  });

  it("names a quiet agent by its level, or by its watch where there is none", () => {
    expect(quietWord({ level: "muted" })).toBe("Muted");
    expect(quietWord({ watched: false })).toBe("Not watching");
  });

  it("is not read from another menu row", () => {
    for (const id of ["snooze:hour", "detail:messages", "level:loud", "", undefined]) expect(levelOfOptionId(id)).toBe(null);
  });
});
