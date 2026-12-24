import { expect, it } from "vitest";
import { rankedRows } from "../src/core/globalSearchModel.js";

const row = (name, extra = {}) => ({ id: name, name, ...extra });
const rows = [row("Write the menu"), row("Fix the door", { finished: true }), row("Write the sign")];
const names = (options) => rankedRows(rows, options).map(({ name }) => name).sort();

it("leaves finished rows out of a plain list unless they are asked for", () => {
  expect(names()).toEqual(["Write the menu", "Write the sign"]);
  expect(names({ finished: true })).toHaveLength(3);
});

it("keeps every match of a query, finished or not", () => {
  expect(names({ query: "write" })).toEqual(["Write the menu", "Write the sign"]);
  expect(names({ query: "door" })).toEqual(["Fix the door"]);
});
