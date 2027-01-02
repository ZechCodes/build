// Run from spa/. The browser sends only a method label to the fixture.
// Every request uses the Rust test's own fixed, synthetic arguments.
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { openLayoutSession } from "../../spa/test/browser/layoutHarness.mjs";
import { interactionGroups, interactionPlugins, runInteractions } from "../../spa/test/browser/hotPathScenarios.mjs";
import { summarize } from "../../spa/test/browser/hotPathMetrics.mjs";

const [binary, mode, count = "3", scale = "small", rate = "1"] = process.argv.slice(2);
if (!binary || !["rtc", "https"].includes(mode) || !["1", "4"].includes(rate)
    || !Number.isInteger(+count) || +count < 1 || !["small", "large"].includes(scale)) {
  throw new Error("Expected lib-test-binary rtc|https [repeats] [small|large] [1|4]");
}
const shape = scale === "large"
  ? { board: 600, history: 400, comments: 120, files: 240, lines: 220, streams: 32, streamBursts: 2 }
  : { board: 24, history: 32, comments: 8, files: 16, lines: 24, streams: 1, streamBursts: 2 };
const viewport = rate === "4" ? { width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true }
  : { width: 1280, height: 840 };
const samples = {};
const failures = {};

// The listener fixture has a 60 s grant. Give each slow phone run its
// own fixture so it cannot silently collect timings after expiry.
async function withFixture(use) {
  const home = await mkdtemp(join(tmpdir(), "trips-"));
  const child = spawn(resolve(binary), ["--ignored", "--nocapture", "--test-threads=2", "profile_actions"], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, TRIPS: mode, ...(scale === "large" ? { LARGE: "1" } : {}) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read() {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw new Error("Rust probe closed");
      if (value.startsWith("HP ")) return value.slice(3);
    }
  }
  let serial = Promise.resolve();
  function trip(method) {
    const job = serial.then(async () => {
      child.stdin.write(method + "\n");
      const [type, ok, round, frame, wait] = (await read()).split(" ");
      if (type !== "trip" || ok !== "true") {
        failures.rpc = (failures.rpc ?? 0) + 1;
        return null;
      }
      return { round: Number(round), frame: Number(frame), wait: Number(wait) };
    });
    serial = job;
    return job;
  }

  try {
    if (await read() !== "ready") throw new Error("Rust probe unavailable");
    await use(trip);
    await serial;
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 5000);
    const [code] = await closed;
    clearTimeout(timeout);
    await rm(home, { recursive: true, force: true });
    if (code !== 0) process.exitCode = 1;
  }
}

async function collect(name, _description, measure) {
  try {
    const measured = await measure();
    (samples[name] ??= []).push(measured);
  } catch {
    failures[name] = (failures[name] ?? 0) + 1;
  }
}

async function run({ page, basePath }, trip) {
  const origin = new URL(page.url()).origin;
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
  await page.routeWebSocket("**/*", (socket) => socket.close());
  await page.exposeFunction("__fixtureRound", trip);
  await page.evaluate(() => {
    const routes = new Set([
      "project.list", "board.list", "thread.page", "thread.post", "tasks.get", "tasks.list",
      "term.list", "workspace.list", "git.diff", "fs.tree", "fs.read", "workspace.get",
    ]);
    window.__hotTrip = async (method) => {
      if (!routes.has(method)) return;
      const start = performance.now();
      const row = await window.__fixtureRound(method);
      if (!row) return;
      const end = performance.now();
      const record = (key, ms) => window.__hotPath.record(method + "." + key, end - ms, end);
      record("wrapper", end - start);
      record("round", row.round);
      record("frame", row.frame);
      record("wait", row.wait);
    };
  });
  await runInteractions(page, basePath, +rate, shape, collect);
}

const session = await openLayoutSession({ plugins: interactionPlugins, moduleGroups: interactionGroups });
try {
  const before = loadavg();
  const pageRun = (trip) => session.withPage((context) => run(context, trip), viewport);
  if (mode === "https" && scale === "large") {
    for (let i = 0; i < +count; i++) await withFixture(pageRun);
  } else {
    await withFixture(async (trip) => {
      for (let i = 0; i < +count; i++) await pageRun(trip);
    });
  }
  console.log(JSON.stringify({ mode, scale, rate, before, after: loadavg(), failures,
    actions: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, summarize(v)])) }));
  if (Object.keys(failures).length) process.exitCode = 1;
} finally {
  await session.close();
}
