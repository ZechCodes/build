// What the Rust-backed suites run is built once, before any file starts and
// outside every test's budget (test/setup/bridgeFixtureBuild.js). These pin
// when that build happens and what the suites are handed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { CARGO_BACKED_SUITES } from "./bridgeFixture.js";
import { bridgeFixtureSetup, buildBridgeFixtures, executableFrom } from "./setup/bridgeFixtureBuild.js";

const artifact = (kind, name, executable) => JSON.stringify({
  reason: "compiler-artifact", target: { kind: [kind], name }, executable,
});
const cargoOutput = (...artifacts) => [
  "   Compiling build-bridge v0.2.15",
  artifact("custom-build", "build-script-build", null),
  artifact("lib", "build_bridge", null),
  ...artifacts,
  JSON.stringify({ reason: "build-finished", success: true }),
].join("\n");
const BUILT = {
  probes: "/repo/bridge/target/debug/deps/build_bridge-0123abcd",
  sessionBridge: "/repo/bridge/target/debug/examples/session_bridge",
};
const selected = (...suites) => suites.map((suite) => resolve(suite));

function fakeProject(paths, { root = true } = {}) {
  const provided = {};
  const reruns = [];
  return {
    provided, reruns,
    isRootProject: () => root,
    provide: (key, value) => { provided[key] = value; },
    onTestsRerun: (listener) => reruns.push(listener),
    vitest: { state: { getPaths: () => paths } },
  };
}

it("reads the executable out of Cargo's artifact lines", () => {
  expect(executableFrom(cargoOutput(artifact("lib", "build_bridge", BUILT.probes)))).toBe(BUILT.probes);
});

it.each([
  ["no executable", cargoOutput(), "cargo named 0 executables where one was asked for"],
  ["more than the one asked for", cargoOutput(artifact("lib", "build_bridge", BUILT.probes), artifact("example", "dev_relay", "/x")),
    "cargo named 2 executables where one was asked for"],
])("refuses a build that named %s", (_case, output, refusal) => {
  expect(() => executableFrom(output)).toThrow(refusal);
});

it("builds the probes, then the session bridge on the same profile, inside one budget", async () => {
  const run = vi.fn(async (_command, args) => cargoOutput(args.includes("--example")
    ? artifact("example", "session_bridge", BUILT.sessionBridge)
    : artifact("lib", "build_bridge", BUILT.probes)));
  expect(await buildBridgeFixtures({ run })).toEqual(BUILT);
  const [[, probeArgs, probeBudget], [, bridgeArgs, bridgeBudget]] = run.mock.calls;
  expect(probeArgs.slice(0, 3)).toEqual(["test", "--no-run", "--lib"]);
  expect(bridgeArgs.slice(0, 5)).toEqual(["build", "--profile", "test", "--example", "session_bridge"]);
  expect(bridgeBudget.deadline).toBe(probeBudget.deadline);
});

it("names only suites that exist", () => {
  expect(CARGO_BACKED_SUITES.filter((suite) => !existsSync(resolve(suite)))).toEqual([]);
});

it("builds nothing for a run that selected no Rust-backed suite", async () => {
  const build = vi.fn();
  const project = fakeProject(selected("test/pinnedNode.test.js", "test/browser/taskUnreadLayout.test.js"));
  await bridgeFixtureSetup({ build })(project);
  expect(build).not.toHaveBeenCalled();
  expect(project.provided).toEqual({});
});

it.each(CARGO_BACKED_SUITES)("builds once and hands out the executables when %s is selected", async (suite) => {
  const build = vi.fn(async () => BUILT);
  const project = fakeProject(selected("test/pinnedNode.test.js", suite));
  await bridgeFixtureSetup({ build })(project);
  expect(build).toHaveBeenCalledTimes(1);
  expect(project.provided).toEqual({ bridgeFixtures: BUILT });
});

it("builds for the root project only, whose provisions every project inherits", async () => {
  const build = vi.fn(async () => BUILT);
  await bridgeFixtureSetup({ build })(fakeProject(selected(CARGO_BACKED_SUITES[0]), { root: false }));
  expect(build).not.toHaveBeenCalled();
});

it("hands a failed build to the Rust-backed suites instead of ending the whole run", async () => {
  const build = vi.fn(async () => { throw new Error("cargo test --no-run failed: exit 101\nerror[E0425]"); });
  const project = fakeProject(selected(CARGO_BACKED_SUITES[0]));
  await bridgeFixtureSetup({ build })(project);
  expect(project.provided).toEqual({ bridgeFixtures: { refusal: "cargo test --no-run failed: exit 101\nerror[E0425]" } });
});

it("builds again for a rerun that selects a Rust-backed suite", async () => {
  const build = vi.fn(async () => BUILT);
  const project = fakeProject(selected("test/pinnedNode.test.js"));
  await bridgeFixtureSetup({ build })(project);
  await project.reruns[0](selected(CARGO_BACKED_SUITES[0]).map((moduleId) => ({ moduleId })));
  expect(build).toHaveBeenCalledTimes(1);
  expect(project.provided).toEqual({ bridgeFixtures: BUILT });
});

it("builds when the selection cannot be read, rather than leave a suite without its binaries", async () => {
  const build = vi.fn(async () => BUILT);
  const project = { ...fakeProject([]), vitest: {} };
  await bridgeFixtureSetup({ build })(project);
  expect(build).toHaveBeenCalledTimes(1);
});
