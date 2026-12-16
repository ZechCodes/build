// Build what the Rust-backed suites run, once, before any file starts.
//
// Each of those suites used to start its own Cargo inside its own test budget.
// On a cold target one compiled while the rest waited on Cargo's build lock
// with their clocks running; the first budget to expire killed the compile in
// flight, the next in line started that crate again, and the suites failed
// one after another on a busy machine. Here the build has one owner and one
// budget, no test's clock runs during it, and the suites run its binaries.
import { isCargoBackedSuite, runFixtureCommand } from "../bridgeFixture.js";

// One cold build of the bridge and its dependencies, on a machine other
// builds are loading too: the library's test binary alone took 11 min 30 s
// that way in #20. A warm target answers in seconds.
const BUILD_BUDGET_MS = 30 * 60_000;
const ARTIFACTS_AS_JSON = "--message-format=json-render-diagnostics";
const BUILDS = Object.freeze({
  probes: ["test", "--no-run", "--lib", ARTIFACTS_AS_JSON],
  // Under the test profile, so it links the library the probes just compiled
  // instead of compiling the bridge a second time for the dev profile.
  sessionBridge: ["build", "--profile", "test", "--example", "session_bridge", ARTIFACTS_AS_JSON],
});

function executableOf(line) {
  if (!line.startsWith("{")) return null;
  const message = JSON.parse(line);
  return message.reason === "compiler-artifact" ? message.executable : null;
}

/** The one executable a Cargo build names in its artifact lines. */
export function executableFrom(cargoOutput) {
  const executables = cargoOutput.split(/\r?\n/).map(executableOf).filter(Boolean);
  if (executables.length !== 1) throw new Error(`cargo named ${executables.length} executables where one was asked for`);
  return executables[0];
}

/** `{ probes, sessionBridge }`: the library's test binary and the session
 *  bridge example, built one after the other inside one budget. */
export async function buildBridgeFixtures({ run = runFixtureCommand } = {}) {
  const deadline = performance.now() + BUILD_BUDGET_MS;
  const built = {};
  for (const [name, args] of Object.entries(BUILDS)) built[name] = executableFrom(await run("cargo", args, { deadline }));
  return built;
}

const selectsCargoBackedSuite = (paths) => !paths || paths.some(isCargoBackedSuite);
const endTheRun = (error) => { throw new Error(`the bridge fixtures did not build:\n${error.message}`); };
const refusalFor = (error) => ({ refusal: error.message });

/** The global setup: build for a run that selected a Rust-backed suite, and
 *  again for a watch rerun that selects one. A build that fails ends the run
 *  there, with Cargo's diagnostic, so the run fails whichever cases a name
 *  filter left to read it. A watch rerun has no exit code to lose: its failed
 *  build is handed to the suites that needed it. */
export function bridgeFixtureSetup({ build = buildBridgeFixtures } = {}) {
  return async function buildSelectedBridgeFixtures(project) {
    if (!project.isRootProject()) return;
    const provideFor = async (paths, onFailedBuild) => {
      if (!selectsCargoBackedSuite(paths)) return;
      project.provide("bridgeFixtures", await build().catch(onFailedBuild));
    };
    project.onTestsRerun((specifications) => provideFor(specifications.map((specification) => specification.moduleId), refusalFor));
    await provideFor(project.vitest.state?.getPaths?.(), endTheRun);
  };
}

export default bridgeFixtureSetup();
