// Which entry the grouped Inbox's jump button leads to (#541).
import { describe, expect, it } from "vitest";
import { closestOutOfView, landingTop } from "../src/core/inboxJumpTarget.js";

/** A 50px row whose bubble stands on its first line. */
const row = (key, top) => ({ key, top, bottom: top + 50, mark: top + 15 });
const view = { top: 1000, bottom: 1400 };
const found = (...entries) => {
  const target = closestOutOfView(entries, view);
  return target && [target.entry.key, target.edge];
};

describe("the closest entry out of view", () => {
  it("is none without entries, or while every one can be seen", () => {
    expect(found()).toBeNull();
    expect(found(row("first", 1000), row("last", 1350))).toBeNull();
  });

  it("leads up or down by which one takes the least scrolling", () => {
    expect(found(row("above", 800))).toEqual(["above", "above"]);
    expect(found(row("below", 1700))).toEqual(["below", "below"]);
    expect(found(row("far", 100), row("above", 800), row("below", 1700))).toEqual(["above", "above"]);
    expect(found(row("above", 500), row("below", 1500), row("far", 1900))).toEqual(["below", "below"]);
  });

  it("chooses below on a tie, in either order", () => {
    const above = row("above", 900);
    const below = row("below", 1450);
    expect(found(above, below)).toEqual(["below", "below"]);
    expect(found(below, above)).toEqual(["below", "below"]);
  });

  it("takes an entry cut by the edge as seen while its bubble shows", () => {
    expect(found(row("cut", 990))).toBeNull();
    expect(found(row("cut", 980))).toEqual(["cut", "above"]);
    expect(found(row("cut", 1384))).toBeNull();
    expect(found(row("cut", 1390))).toEqual(["cut", "below"]);
  });
});

it("lands with the entry whole and clear of the button at the edge it came from", () => {
  expect(landingTop({ entry: row("a", 800), edge: "above" }, view, 60)).toBe(740);
  expect(landingTop({ entry: row("b", 1700), edge: "below" }, view, 60)).toBe(1410);
  expect(landingTop({ entry: row("top", 20), edge: "above" }, view, 60)).toBe(0);
});
