import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, open, readFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function loadFixture() {
  const fixture = JSON.parse(await readFile(process.env.BUILD_HTTP_QUALIFICATION_FIXTURE, "utf8"));
  for (const origin of [fixture.hostedOrigin, fixture.bridgeOrigin]) {
    const url = new URL(origin);
    assert.equal(url.protocol, "https:");
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "qualification only permits loopback");
  }
  assert.equal(typeof fixture.accessToken, "string");
  fixture.manifest = JSON.parse(await readFile(new URL("../../src/bridge-http-resources.json", import.meta.url), "utf8"));
  return fixture;
}

export async function eventually(predicate, description, timeout = 35_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for ${description}`);
}

// Electron's application profile and certificate database are disposable.
async function trustFixtureCa(fixture) {
  for (const dir of [".local/share/pki/nssdb", ".pki/nssdb"]) {
    const path = resolve(fixture.runDir, "home", dir);
    await mkdir(path, { recursive: true, mode: 0o700 });
    execFileSync("certutil", ["-N", "--empty-password", "-d", "sql:" + path]);
    execFileSync("certutil", ["-A", "-d", "sql:" + path, "-t", "C,,", "-n", "Build qualification CA", "-i", fixture.caFile]);
  }
}

/** Runs the locked Electron with `args` until its entry reports a result. */
export async function runElectron(t, fixture, args, timeout = 50_000) {
  await trustFixtureCa(fixture);
  const logPath = resolve(fixture.runDir, "electron.log");
  const log = await open(logPath, "w", 0o600);
  const child = spawn(process.env.BUILD_HTTP_QUALIFICATION_ELECTRON, ["--password-store=basic", ...args],
    { detached: true, stdio: ["ignore", log.fd, log.fd] });
  await log.close();
  t.after(() => {
    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  });
  let childError;
  child.on("error", (error) => { childError = error; });
  let outcome;
  await eventually(async () => {
    if (childError) throw childError;
    try {
      outcome = JSON.parse(await readFile(resolve(fixture.runDir, "electron-result.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return outcome || child.exitCode !== null || child.signalCode !== null;
  }, "the Electron result", timeout);
  const output = await readFile(logPath, "utf8");
  assert.equal(outcome?.ok, true, output);
  return { child, output };
}
