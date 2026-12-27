import { expect, it } from "vitest";
import { withCacheFreshness } from "../src/core/cacheFreshness.js";
import { sameContent } from "../src/core/sameContent.js";

const board = () => ({ items: [{ id: "a", agents: [{ id: "x", working: true }], note: null }], runs: [], count: 2 });

it("knows a copy that says the same", () => {
  expect(sameContent(board(), structuredClone(board()))).toBe(true);
});

it.each([
  ["a value", (next) => { next.items[0].agents[0].working = false; }],
  ["a field that is gone", (next) => { delete next.items[0].note; }],
  ["another field in its place", (next) => { delete next.items[0].note; next.items[0].other = null; }],
  ["one more row", (next) => { next.runs.push({}); }],
  ["an object where a list was", (next) => { next.runs = {}; }],
  ["nothing where something was", (next) => { next.items = null; }],
  ["the type of a value", (next) => { next.count = "2"; }],
])("tells a copy apart by %s", (_, change) => {
  const next = structuredClone(board());
  change(next);
  expect(sameContent(board(), next)).toBe(false);
  expect(sameContent(next, board())).toBe(false);
});

it("leaves out when a row was observed", () => {
  const row = board().items[0];
  expect(sameContent(withCacheFreshness(row, { at: 1, order: 1 }), withCacheFreshness(row, { at: 9, order: 4 }))).toBe(true);
});

it("never takes what it can't look into for the same", () => {
  expect(sameContent(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
  expect(sameContent(new Date(1), new Date(2))).toBe(false);
  const held = new Map();
  expect(sameContent(held, held)).toBe(true);
});
