// Run from spa/ with the pinned Node and system Chromium.
// node test/browser/profileHotPaths.mjs /tmp/hot-paths.json 10
import { execFileSync } from "node:child_process";
import { rename, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import { openLayoutSession } from "./layoutHarness.mjs";
import { summarize } from "./hotPathMetrics.mjs";
import { interactionGroups, interactionPlugins, runInteractions, runTerminal } from "./hotPathScenarios.mjs";
import { buildStartupAssets, runStartup } from "./hotPathStartup.mjs";

const [output, count = "5", selection = "all"] = process.argv.slice(2);
const repeats = Number(count);
const choices = ["all", "startup", "interactions", "terminal"];
if (!output || !Number.isInteger(repeats) || repeats < 1 || !choices.includes(selection)) {
  throw new Error("Usage: node test/browser/profileHotPaths.mjs OUTPUT REPEATS [all|startup|interactions|terminal]");
}

const devices = [
  { label: "desktop", cpuRate: 1, width: 1280, height: 840, deviceScaleFactor: 1, hasTouch: false },
  { label: "phone", cpuRate: 4, width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true },
];
const shapes = [
  { label: "standard", board: 24, history: 32, comments: 8, files: 16, lines: 24, streams: 1, streamBursts: 6 },
  { label: "large", board: 600, history: 400, comments: 120, files: 240, lines: 220, streams: 32, streamBursts: 12 },
];
const use = (section) => selection === "all" || selection === section;
const hostLoad = () => loadavg().map((value) => Number(value.toFixed(2)));
const save = async (data) => {
  const pending = `${output}.partial`;
  await writeFile(pending, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(pending, output);
};
const report = {
  fixture: "fresh Chromium contexts, synthetic cache and local mocked bridge inputs",
  revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  node: process.version, quantile: "nearest rank", cpuAffinityCount: availableParallelism(), repeats, devices, shapes,
  caveats: [
    "A frame is the next animation callback after the observed visible endpoint. It estimates a paint opportunity.",
    "Touch actions start at trusted pointerdown. Pointer actions start at click and terminal typing starts at keydown.",
    "Stream receipt-to-cache samples use the first committed write for the exact target sequence.",
    "Chromium layout, style and script counters bracket each measurement in the driver and include measurement overhead.",
    "IndexedDB request/transaction and mock intervals can overlap. Counts are completions within each action window.",
    "Interaction counts are controlled fixture frequencies. The phone is desktop Chromium with touch, a narrow viewport and 4x CPU slowdown.",
    "Cold startup is unpaired onboarding. Warm startup is an offline project task list. Playwright routing bypasses the HTTP cache.",
    "RPC timings are fixture service times. There is no network, bridge queue, or server CPU in the default capture.",
    "The large interaction fixture runs 31 offscreen streams while opening diffs, files, tasks, and workspaces.",
  ],
  sections: {},
};

function fail(error) {
  if (error?.name === "TimeoutError") return "timeout";
  const reasons = new Map([
    ["Endpoint was visible before action", "already-visible"],
    ["File tree was already visible", "already-visible"],
    ["Missing trusted input", "missing-input"],
    ["Missing fixture start", "missing-start"],
  ]);
  const message = String(error?.message ?? "");
  for (const [fragment, reason] of reasons) {
    if (message.includes(fragment)) return reason;
  }
  if (message.includes("strict mode violation")) return "ambiguous-selector";
  if (message.includes("Execution context was destroyed")) return "context-destroyed";
  if (message.includes("not a function")) return "missing-function";
  return "fixture-error";
}

function createSection() {
  const groups = new Map();
  const states = {};
  const collect = async (name, description, measure) => {
    if (!groups.has(name)) groups.set(name, { description, samples: [], failures: {} });
    const group = groups.get(name);
    try {
      group.samples.push(await measure());
    } catch (error) {
      const reason = fail(error);
      group.failures[reason] = (group.failures[reason] || 0) + 1;
    }
  };
  const note = (reason) => { states[reason] = (states[reason] || 0) + 1; };
  const summary = () => ({
    fixtureFailures: states,
    actions: Object.fromEntries([...groups].map(([name, group]) => [name, {
      endpoint: group.description, count: group.samples.length, failures: group.failures,
      metrics: summarize(group.samples),
    }])),
  });
  return { collect, note, summary };
}

async function isolate(page) {
  const origin = new URL(page.url()).origin;
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
  await page.routeWebSocket("**/*", (socket) => socket.close());
}

async function runSection(name, session, action, cases) {
  const section = report.sections[name] = { loadBefore: hostLoad(), cases: {} };
  for (const profile of cases) {
    const { device, shape } = profile;
    const key = [device.label, profile.label ?? shape?.label].filter(Boolean).join(".");
    if (process.env.HOT_PATH_CASE && process.env.HOT_PATH_CASE !== key) continue;
    const group = createSection();
    const loadBefore = hostLoad();
    for (let repeat = 0; repeat < repeats; repeat++) {
      try {
        await session.withPage(async ({ page, basePath }) => {
          await isolate(page);
          report.chromium ||= page.context().browser().version();
          const onError = () => group.note("uncaughtPageError");
          page.on("pageerror", onError);
          try { await action({ page, basePath, device, shape, group, warm: profile.warm }); }
          finally { page.off("pageerror", onError); }
        }, device);
      } catch (error) {
        group.note(fail(error));
      }
    }
    section.cases[key] = { loadBefore, loadAfter: hostLoad(), ...group.summary() };
    await save(report);
    const completed = Object.fromEntries(Object.entries(section.cases[key].actions).map(([action, result]) =>
      [action, { count: result.count, failures: result.failures, p50Ms: result.metrics.frame.p50Ms }]));
    console.log(JSON.stringify({ section: name, case: key, actions: completed, fixtureFailures: section.cases[key].fixtureFailures }));
  }
  section.loadAfter = hostLoad();
  await save(report);
}

async function main() {
  const matrix = devices.flatMap((device) => shapes.map((shape) => ({ device, shape })));
  if (use("interactions")) {
    const session = await openLayoutSession({ plugins: interactionPlugins, moduleGroups: interactionGroups });
    try {
      await runSection("interactions", session, ({ page, basePath, device, shape, group }) =>
        runInteractions(page, basePath, device.cpuRate, shape, group.collect), matrix);
    } finally { await session.close(); }
  }
  if (use("startup") || use("terminal")) {
    const session = await openLayoutSession();
    try {
      if (use("startup")) await startupSection(session);
      if (use("terminal")) await runSection("terminal", session, ({ page, basePath, device, group }) =>
        runTerminal(page, basePath, device.cpuRate, group.collect), devices.map((device) => ({ device })));
    } finally { await session.close(); }
  }
}

async function startupSection(session) {
  const assets = await buildStartupAssets();
  const cases = devices.flatMap((device) => [
    { device, label: "cold", warm: false },
    ...shapes.map((shape) => ({ device, shape, warm: true })),
  ]);
  await runSection("startup", session, ({ page, device, shape, group, warm }) =>
    group.collect(warm ? "warm_start" : "cold_start",
      warm ? "Navigation → first cached project task row visible" : "Navigation → unpaired onboarding heading",
      () => runStartup(page, assets, device.cpuRate, shape, warm)), cases);
}

try {
  await main();
} catch (error) {
  console.error(JSON.stringify({ fatal: fail(error) }));
  process.exitCode = 1;
}
if (Object.values(report.sections).some((section) => Object.values(section.cases).some((group) =>
  Object.keys(group.fixtureFailures).length > 0 || Object.values(group.actions).some((action) => Object.keys(action.failures).length > 0)))) {
  process.exitCode = 1;
}
