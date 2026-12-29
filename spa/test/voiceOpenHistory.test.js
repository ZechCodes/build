import { expect, it } from "vitest";
import { createOpenHistory } from "../src/core/voiceAgent/openHistory.js";

function screen(first) {
  let time = 0;
  let open = first;
  const history = createOpenHistory(() => open, () => time);
  return { since: (when) => history.since(when), at(when, key) { time = when; open = key; history.note(); } };
}

it("means the open chat when it was open all the while", () => {
  const { since, at } = screen("harbor");
  at(10, "lantern");
  expect(since(20)).toMatchObject({ changed: false, keys: ["lantern"] });
  expect(since(5)).toMatchObject({ changed: true, keys: ["harbor", "lantern"] });
});

it("counts a chat opened or closed since then as a change, but not a page with no chat in between", () => {
  const { since, at } = screen(null);
  at(10, "harbor");
  expect(since(5)).toMatchObject({ changed: true, keys: ["harbor"] });
  at(20, null);
  expect(since(15)).toMatchObject({ changed: true });
  at(30, "harbor");
  expect(since(15)).toMatchObject({ changed: false, keys: ["harbor"] });
});

it("treats an unknown time as before everything it remembers", () => {
  const { since, at } = screen("harbor");
  at(10, "lantern");
  expect(since(undefined).changed).toBe(true);
});

it("keeps the order they were open in, with every return to one and every page with none", () => {
  const { since, at } = screen("harbor");
  at(10, "lantern");
  at(20, null);
  at(30, "harbor");
  expect(since(5)).toMatchObject({ keys: ["harbor", "lantern"], seen: ["harbor", "lantern", null, "harbor"] });
  expect(since(15).seen).toEqual(["lantern", null, "harbor"]);
});

it("knows that nothing was open only for a time it remembers", () => {
  const { since, at } = screen(null);
  at(10, "harbor");
  expect(since(5).nothingBefore).toBe(true);
  expect(since(15).nothingBefore).toBe(false);
  expect(since(undefined).nothingBefore).toBe(false);
  expect(since(-1).nothingBefore).toBe(false);
});
