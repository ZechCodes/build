import { spawn } from "node:child_process";
import { once } from "node:events";
import { relative, resolve } from "node:path";
import { expect, inject } from "vitest";
import { ownProcessGroup, startLineProcess } from "./lineProcess.js";

/** The suites that run what Cargo builds from bridge/. A run that selects one
 *  builds the bridge once before any file starts
 *  (test/setup/bridgeFixtureBuild.js); a run that selects none needs no Rust
 *  toolchain and builds nothing. */
export const CARGO_BACKED_SUITES = Object.freeze([
  "test/bridgeUpdateWire.test.js",
  "test/doneSinceLeftWiring.test.js",
  "test/namedCapabilitiesWiring.test.js",
  "test/reconnectRepairWire.test.js",
  "test/taskUnreadKinds183.test.js",
  "test/voiceAlertRequests.test.js",
  "test/voiceAlertAnswerWire.test.js",
  "test/voiceHeardRequests.test.js",
  "test/voiceLateChanges.test.js",
  "test/voiceMessageAddressing.test.js",
  "test/voiceMessageSending.test.js",
  "test/voiceMissedSpeechWire.test.js",
  "test/voiceOfferWire.test.js",
  "test/voiceOpenedInOrder.test.js",
  "test/voiceReplyRoomWire.test.js",
  "test/voiceRequestLimitsWire.test.js",
  "test/voiceRequestRoom.test.js",
  "test/voiceScreenContext.test.js",
  "test/voiceTaskAssign.test.js",
  "test/voiceTaskReads.test.js",
  "test/voiceTaskStatus.test.js",
  "test/voiceTaskWords.test.js",
  "test/watchedTaskInboxWire.test.js",
  "test/browser/agentAttachmentPages.test.js",
  "test/browser/newProjectBridge.test.js",
  "test/browser/projectPages.test.js",
]);
const cargoBackedPaths = new Set(CARGO_BACKED_SUITES.map((suite) => resolve(suite)));
export const isCargoBackedSuite = (path) => cargoBackedPaths.has(path);

// What a suite waits for here is a binary that is already built. Each answers
// in about a second; the budget leaves a loaded machine sixty of them.
export const BRIDGE_FIXTURE_WAIT_MS = 60_000;
export const BRIDGE_FIXTURE_TEST_MS = BRIDGE_FIXTURE_WAIT_MS + 40_000;
export const bridgeFixtureDeadline = () => performance.now() + BRIDGE_FIXTURE_WAIT_MS;
export const bridgeFixtureRoot = resolve(process.cwd(), "../bridge");

function collectOutput(stream, limit, overflow) {
  let size = 0;
  const chunks = [];
  stream.on("data", (chunk) => {
    if (size + chunk.length > limit) return overflow();
    size += chunk.length;
    chunks.push(chunk);
  });
  return () => Buffer.concat(chunks, size).toString("utf8");
}

export async function runFixtureCommand(command, args, {
  deadline = bridgeFixtureDeadline(), env, maxBuffer = 20 * 1024 * 1024,
} = {}) {
  const budgetMs = Math.max(0, Math.ceil(deadline - performance.now()));
  const description = [command, ...args].join(" ");
  const budgetMessage = `${description} exceeded its ${budgetMs} ms fixture subprocess budget`;
  if (!budgetMs) throw new Error(budgetMessage);

  const timeout = AbortSignal.timeout(budgetMs);
  const overflow = new AbortController();
  const signal = AbortSignal.any([timeout, overflow.signal]);
  const child = spawn(command, args, {
    cwd: bridgeFixtureRoot, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = ownProcessGroup(child);
  const limited = () => overflow.abort(new Error(`output exceeded ${maxBuffer} bytes`));
  const stdout = collectOutput(child.stdout, maxBuffer, limited);
  const stderr = collectOutput(child.stderr, maxBuffer, limited);
  try {
    const [code, exitSignal] = await once(child, "close", { signal });
    if (code !== 0) throw new Error(exitSignal || `exit ${code}`);
    return stdout();
  } catch (error) {
    const message = timeout.aborted ? budgetMessage : `${description} failed: ${(signal.reason || error).message}`;
    throw new Error(`${message}\n${stderr().slice(-4000)}`, { cause: error });
  } finally {
    await stop();
  }
}

/** What the run's one Cargo build produced for the suite that is asking. A
 *  suite outside the list would pass in a full run, on another suite's build,
 *  and find nothing when run alone; it is refused both times instead. */
function builtBridgeFixtures() {
  const suite = expect.getState().testPath;
  if (!isCargoBackedSuite(suite)) {
    throw new Error(`${relative(process.cwd(), suite)} runs a bridge binary: list it in CARGO_BACKED_SUITES (test/bridgeFixture.js) so its run builds one`);
  }
  const built = inject("bridgeFixtures");
  if (!built?.probes) throw new Error(`the bridge fixtures did not build:\n${built?.refusal || "the build did not run"}`);
  return built;
}

/** Run one Rust test of the bridge library by name and answer what it printed. */
export async function runBridgeProbe(name, { args = [], ...options } = {}) {
  return runFixtureCommand(builtBridgeFixtures().probes, [name, "--nocapture", ...args], options);
}

/** Start one Rust test of the bridge library that speaks JSON lines. More than
 *  one test thread keeps Cargo's own words off those lines. */
export function startBridgeProbe(name, options) {
  return startLineProcess(builtBridgeFixtures().probes, [name, "--nocapture", "--test-threads=2"], { cwd: bridgeFixtureRoot, ...options });
}

/** Start the `session_bridge` example, speaking JSON lines (lineProcess.js). */
export function startSessionBridge(options) {
  return startLineProcess(builtBridgeFixtures().sessionBridge, [], { cwd: bridgeFixtureRoot, ...options });
}
