import { describe, expect, it } from "vitest";
import { pickerArrowTarget, pickerGridRows } from "../src/core/pickerGridFocus.js";

const cell = (row, name) => ({ row, name });
const rows = pickerGridRows([cell("a", "a0"), cell("a", "a1"), cell("b", "b0"), cell("c", "c0"), cell("c", "c1")], (node) => node.row);
const at = (name) => rows.flat().find((node) => node.name === name);
const target = (active, key, remembered) => pickerArrowTarget(rows, active, key, remembered)?.target.name;

describe("picker grid focus", () => {
  it("groups consecutive cells by row", () => {
    expect(rows.map((row) => row.map((node) => node.name))).toEqual([["a0", "a1"], ["b0"], ["c0", "c1"]]);
  });

  it("enters from outside the rows at the first column of the first or last row", () => {
    expect(target(null, "ArrowDown")).toBe("a0");
    expect(target(null, "ArrowUp")).toBe("c0");
    expect(pickerArrowTarget(rows, null, "ArrowRight")).toBeNull();
  });

  it("clamps to a single-target row and only reuses the column for the cell it landed on", () => {
    const landed = pickerArrowTarget(rows, at("a1"), "ArrowDown");
    expect(landed).toEqual({ target: at("b0"), column: 1 });
    expect(target(at("b0"), "ArrowDown", landed)).toBe("c1");
    expect(target(at("b0"), "ArrowDown", { target: at("a1"), column: 1 })).toBe("c0");
  });

  it("stops at row ends and ignores other keys and empty lists", () => {
    expect(pickerArrowTarget(rows, at("a1"), "ArrowRight")).toBeNull();
    expect(pickerArrowTarget(rows, at("b0"), "ArrowLeft")).toBeNull();
    expect(pickerArrowTarget(rows, at("a0"), "Home")).toBeNull();
    expect(pickerArrowTarget([], null, "ArrowDown")).toBeNull();
  });
});
