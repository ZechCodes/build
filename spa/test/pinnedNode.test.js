// The suite's results depend on the Node that runs it: Node 26 ships
// navigator.locks and a localStorage global that Node 22 lacks, so a file can
// pass on one and fail on the other. Only the pinned Node is a gate.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { pinnedNodeRefusal } from "./setup/pinnedNode.js";

const SUBPROCESS_MS = 60_000;
const withoutVitest = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")));
/** Resolve spa/vite.config.js for a Vite command on a Node that is not the pin. */
const resolveConfigOnNode26 = (command, env) => promisify(execFile)(
  process.execPath, ["test/fixtures/resolveViteConfig.mjs", command],
  { env: { ...withoutVitest, SIMULATED_NODE: "26.12.1", ...env } },
);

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

it("refuses a Vitest run on another Node while Vite resolves the config, before any file starts", async () => {
  await expect(resolveConfigOnNode26("serve", { VITEST: "true" })).rejects.toMatchObject({
    code: 1, stdout: "", stderr: "SPA tests run on Node 22.23.4 (spa/.nvmrc); this is Node 26.12.1.\n",
  });
}, SUBPROCESS_MS);

it("lets `vite build` resolve the config on any Node, even one that inherited Vitest's marker", async () => {
  await expect(resolveConfigOnNode26("build", { VITEST: "true" })).resolves.toMatchObject({ stdout: "resolved for build\n" });
}, SUBPROCESS_MS);

it("refuses nothing that Vitest did not start", async () => {
  await expect(resolveConfigOnNode26("serve")).resolves.toMatchObject({ stdout: "resolved for serve\n" });
}, SUBPROCESS_MS);
