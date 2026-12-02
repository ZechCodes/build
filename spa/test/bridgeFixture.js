import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { ownProcessGroup } from "./lineProcess.js";

// A standalone run may need a cold Cargo build. Timed preparation has its
// own budget so compiler locks cannot hold a Vitest worker indefinitely.
export const BRIDGE_FIXTURE_WAIT_MS = 480_000;
export const BRIDGE_FIXTURE_TEST_MS = BRIDGE_FIXTURE_WAIT_MS + 40_000;
export const bridgeFixtureDeadline = () => performance.now() + BRIDGE_FIXTURE_WAIT_MS;
export const bridgeFixtureRoot = fileURLToPath(new URL("../../bridge", import.meta.url));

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

export function runBridgeProbe(name, { binary, args = [], ...options } = {}) {
  const flags = ["--nocapture", ...args];
  const commandArgs = binary ? [name, ...flags] : ["test", "--lib", name, "--", ...flags];
  return runFixtureCommand(binary || "cargo", commandArgs, options);
}
