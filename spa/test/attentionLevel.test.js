import { describe, expect, it } from "vitest";
import { LEVEL_ICONS, LEVELS, levelMenuGroup, levelOf, levelOfOptionId, quietWord, STARTING_LEVEL } from "../src/core/attentionLevel.js";
import { ICON_BELL, ICON_BELL_ALERT, ICON_BELL_OFF } from "../src/core/icons.js";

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
    expect(options.map(({ label }) => label)).toEqual(["Messages & Alerts", "Alerts Only", "Escalations Only"]);
    expect(options.map(({ description }) => description)).toEqual(["", "", ""]);
    expect(options.filter(({ selected }) => selected).map(({ label }) => label)).toEqual(["Alerts Only"]);
    expect(options.map(({ id }) => levelOfOptionId(id))).toEqual([...LEVELS]);
  });

  it("has a bell of its own, wherever it is shown or picked (#506)", () => {
    const bells = [ICON_BELL, ICON_BELL_ALERT, ICON_BELL_OFF];
    expect(LEVELS.map((level) => LEVEL_ICONS[level])).toEqual(bells);
    expect(levelMenuGroup("messages").options.map(({ iconHtml }) => iconHtml)).toEqual(bells);
  });

  it("names a quiet agent by its level, or by its watch where there is none", () => {
    expect(quietWord({ level: "muted" })).toBe("Escalations Only");
    expect(quietWord({ watched: false })).toBe("Not watching");
  });

  it("is not read from another menu row", () => {
    for (const id of ["snooze:hour", "detail:messages", "level:loud", "", undefined]) expect(levelOfOptionId(id)).toBe(null);
  });
});

describe("the alerts-only bell", () => {
  /** The drawing's paths as [d, stroke width], a path's own width or the icon's. */
  function strokes(svg) {
    const [icon, ...paths] = svg.split("<path");
    const widthIn = (text) => text.match(/stroke-width="([\d.]+)"/)?.[1];
    return paths.map((path) => [path.match(/\bd="([^"]+)"/)[1], Number(widthIn(path) ?? widthIn(icon))]);
  }

  it("is the bell left open, with a large exclamation mark for its clapper (#534)", () => {
    const [clapper, bell] = strokes(ICON_BELL);
    const [dome, stroke, dot, ...rest] = strokes(ICON_BELL_ALERT);
    expect(rest).toEqual([]);
    expect(clapper[0]).toContain("a2 2 0 0 0 3.464 0");
    expect(ICON_BELL_ALERT).not.toContain(clapper[0]);
    expect(bell[0]).toContain("h16");
    expect(dome[0]).not.toMatch(/[hz]/i);
    expect(dome[1]).toBe(bell[1]);
    expect([stroke, dot]).toEqual([["M12 9v6", 3], ["M12 21h.01", 3]]);
  });
});
