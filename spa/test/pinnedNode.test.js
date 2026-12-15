// The suite's results depend on the Node that runs it: Node 26 ships
// navigator.locks and a localStorage global that Node 22 lacks, so a file can
// pass on one and fail on the other. Only the pinned Node is a gate.
import { expect, it } from "vitest";
import { pinnedNodeRefusal } from "./setup/pinnedNode.js";

it("lets the Node that spa/.nvmrc pins run the suite", () => {
  expect(pinnedNodeRefusal("22.23.4", "22.23.4\n")).toBeNull();
});

it("reads a pin written with nvm's leading v", () => {
  expect(pinnedNodeRefusal("22.23.4", "v22.23.4\n")).toBeNull();
});

it("refuses any other Node in one line that names both versions", () => {
  expect(pinnedNodeRefusal("26.12.1", "22.23.4\n"))
    .toBe("SPA tests run on Node 22.23.4 (spa/.nvmrc); this is Node 26.12.1.");
});

it("refuses a newer patch of the pinned line too, since CI runs the exact pin", () => {
  expect(pinnedNodeRefusal("22.23.5", "22.23.4\n")).toMatch(/^SPA tests run on Node 22\.23\.4 /);
});

it("is running on the pinned Node, read from spa/.nvmrc", () => {
  expect(pinnedNodeRefusal()).toBeNull();
});
