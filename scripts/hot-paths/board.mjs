// Run in spa/. Test current project snapshot publication with a real cache,
// against the same flow with a full, unpaged tasks.list fallback.
import { loadavg } from "node:os";
import { openLayoutSession } from "../../spa/test/browser/layoutHarness.mjs";
import { interactionGroups, interactionPlugins, runInteractions } from "../../spa/test/browser/hotPathScenarios.mjs";
import { summarize } from "../../spa/test/browser/hotPathMetrics.mjs";

const publish = {
  name: "profile-task-cache",
  transform(code, id) {
    if (id.endsWith("/src/core/localCache.js") && process.env.BOARD_CALLERS === "1") {
      // These callers are still on the JS stack before the asynchronous
      // transaction callback issues the individual reads.
      for (const name of ["readCachedMany", "mergeCachedRecordsTogether"]) {
        const signature = new RegExp("function " + name + "\\(addresses[^\\n]*?\\) \\{");
        if (!signature.test(code)) throw new Error("Missing cache hook");
        code = code.replace(signature, (start) => start + " window.__taskCaller?.(addresses);");
      }
      return code;
    }
    if (id.endsWith("/src/core/cacheSync.js")) return code + `
      export { createScopedTaskSyncCache } from "./scopedTaskSyncCache.js";
      export { createScopedSyncEngine } from "./scopedSyncEngine.js";
      export { projectSyncScope, registerScopedSync, deviceSyncScope } from "./scopedSyncRegistry.js";
      export { lazyViewReadsEnabled } from "./scopedSyncRuntime.js";
    `;
  },
};

async function install({ variant, legacy, board, sibling, allOpen, trace }) {
  const { tracker, cache, sync, events } = window.__layoutModules;
  const size = { done: 3700, closed: 2600, backlog: 2000, ready: 2700, in_progress: 2700 };
  const mix = (i) => i < 7 ? "in_progress" : i < 14 ? "ready"
    : i < 166 ? "backlog" : i < 239 ? "closed" : "done";
  const census = (tasks) => {
    const count = {};
    for (const task of tasks) count[task.status] = (count[task.status] ?? 0) + 1;
    return count;
  };
  const kinds = new Map();
  const seed = async (tasks, deviceId, projectId) => {
    for (const [i, task] of tasks.entries()) {
      task.project_id = projectId;
      task.number = tasks.length - i;
      const status = mix(i);
      task.status = allOpen ? "in_progress" : status;
      kinds.set(task.id, task.status);
      task.state = task.status === "closed" ? "closed" : "open";
      task.done_at = task.status === "done" ? task.updated_at : null;
      task.closed_at = task.state === "closed" ? task.updated_at : null;
      task.labels = [];
      task.priority = "normal";
      task.created_by = { kind: "user" };
      task.body = "";
      task.body = "x".repeat(size[status] - JSON.stringify(task).length);
    }
    let pages = 0;
    const start = performance.now();
    if (legacy) {
      await tracker.writeTasksRecord(deviceId, projectId, tracker.tasksRecord(tasks, []));
    } else {
      const scope = sync.projectSyncScope(projectId);
      const store = sync.createScopedTaskSyncCache({ deviceId, projectId, scope, bridgeIdentity: deviceId });
      const engine = sync.createScopedSyncEngine({
        storeFor: () => store,
        request: async (method, { limit, page }) => {
          const base = { status: "ok", incarnation: "1", watermark: "1", head: "1", cursor: "1" };
          if (method === "sync.changes") return { ...base, changes: [] };
          if (method !== "sync.snapshot" || limit !== 500) throw new Error("Unexpected recovery request");
          pages++;
          const first = Number(page ?? 0);
          const records = tasks.slice(first, first + limit).map(({ body: _body, ...row }) =>
            ({ kind: "task", key: row.id, revision: "1", row, member: true }));
          return { ...base, records, next_page: first + limit < tasks.length ? String(first + limit) : null };
        },
      });
      engine.track(scope);
      try {
        if (!await engine.catchUp(scope)) throw new Error("Task snapshot did not publish");
      } finally { engine.dispose(); }
    }
    const elapsed = performance.now() - start;
    const held = (await tracker.readTasksRecord(deviceId, projectId))?.tasks;
    const summaries = await cache.cachedSubKeys(deviceId, projectId, "tracker-summary");
    const details = await cache.cachedSubKeys(deviceId, projectId, "tracker-task");
    if (held?.length !== tasks.length || (!legacy && summaries.length !== tasks.length)) {
      throw new Error("Incomplete cached project");
    }
    return { elapsed, pages, rows: census(held), summaries: summaries.length, details: details.length,
      recordBytes: tasks.reduce((n, t) => n + JSON.stringify(t).length, 0),
      listBytes: new TextEncoder().encode(JSON.stringify(held)).length };
  };
  window.__seedTaskBoard = async (tasks, device, project) => {
    if (!legacy) {
      const rpc = window.__flowCall;
      window.__flowCall = async (...args) => {
        const answer = await rpc(...args);
        if (args[1] === "session.hello") {
          answer.api_version = "3.93.0";
          answer.capabilities.push("sync.projectTasks", "tasks.listSummaries", "tasks.listPaged");
          if (variant !== "partial") answer.capabilities.push("sync.device", "sync.task");
        }
        return answer;
      };
      await window.__flowGreet(device);
      if (variant !== "partial") {
        sync.registerScopedSync({ deviceId: device, scope: sync.deviceSyncScope() });
        if (!sync.lazyViewReadsEnabled(device)) throw new Error("Missing lazy view reads");
      }
      if (!events.bridgeCapabilities(device).sync.projectTasks) throw new Error("Missing sync capability");
    }
    const other = sibling ? await seed(tasks.slice(0, sibling).map((task, i) =>
      ({ ...task, id: "other-" + i })), device, "other") : null;
    const result = await seed(tasks, device, project);
    window.__census = { variant, lazy: sync.lazyViewReadsEnabled(device), ...result, other };
    window.__verifyBoard = async () => {
      const rows = (await tracker.readTasksRecord(device, project))?.tasks;
      if (rows?.length !== board) throw new Error("Cache membership changed");
      return census(rows);
    };
  };
  // Count issued operations during the window, independently from the
  // completion-based latency metrics. No record values or keys leave the page.
  window.__taskStacks = {};
  if (trace) window.__taskCaller = (addresses) => {
    if (!window.__boardLog) return;
    const counts = {};
    for (const { kind } of addresses) {
      if (/^(tracker-|task-|sync-task-)[a-z-]+$/.test(kind)) counts[kind] = (counts[kind] ?? 0) + 1;
    }
    if (!Object.keys(counts).length) return;
    const frames = new Error().stack.split("\n").slice(2)
      .map((line) => /^\s+at ([a-zA-Z_$][\w$.]{1,70}) \(/.exec(line)?.[1]).filter(Boolean);
    for (const [kind, n] of Object.entries(counts)) {
      const key = [window.__boardPhase, "requested", kind, ...frames].join("/");
      window.__taskStacks[key] = (window.__taskStacks[key] ?? 0) + n;
    }
  };
  for (const method of ["get", "put", "delete"]) {
    const original = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function (...args) {
      const log = window.__boardLog;
      if (log && this.name === "records") {
        const key = args[method === "put" ? 1 : 0];
        const [, project, kind, sub] = typeof key === "string" ? key.split("|") : [];
        if (/^(tracker-|task-|sync-task-)[a-z-]+$/.test(kind)) {
          const op = (project === "other" ? "other." : "") + method + "." + kind;
          log[op] = (log[op] ?? 0) + 1;
          if (trace) {
            const decoded = decodeURIComponent(sub || "");
            const id = kind === "tracker-task-reads" && decoded.startsWith("[") ? JSON.parse(decoded)[1] : decoded;
            const status = kinds.get(id);
            if (status) log[op+"."+status] = (log[op+"."+status] ?? 0) + 1;
            if (log[op] % 64 === 1) {
              const frames = new Error().stack.split("\n").slice(2)
                .map((line) => /^\s+at ([a-zA-Z_$][\w$.]{1,70}) \(/.exec(line)?.[1]).filter(Boolean);
              const name = [window.__boardPhase, op, ...frames].join("/");
              window.__taskStacks[name] = (window.__taskStacks[name] ?? 0) + 1;
            }
          }
        }
      }
      return original.apply(this, args);
    };
  }
}

const variants = {
  active: { board: 14 }, unfinished: { board: 166 }, mixed: { board: 2222 },
  open: { board: 2222, allOpen: true }, total: { board: 2222, sibling: 1378 },
  partial: { board: 2222 }, files: { board: 2222, tab: "files" }, legacy: { board: 2222, legacy: true },
};
const [cpu = "1", repeat = "1", ...cases] = process.argv.slice(2);
const rate = Number(cpu);
const viewport = rate === 4 ? { width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true }
  : { width: 1280, height: 840 };
const keys = cases.length ? cases : Object.keys(variants);
// Match the interaction matrix dimensions under lazy task reads, while
// retaining this fixture's separate immediate and later output windows.
variants.standard = { board: 24, allOpen: true };
variants.large = { board: 600, allOpen: true, history: 400, comments: 120, files: 240, lines: 220, streams: 32 };
if (![1, 4].includes(rate) || !Number.isInteger(+repeat) || +repeat < 1 || keys.some((k) => !Object.hasOwn(variants, k))) {
  throw new Error("Expected CPU rate, repeat count and board variants");
}
const session = await openLayoutSession({ plugins: [...interactionPlugins, publish], moduleGroups: interactionGroups });
const done = Symbol("end");
async function run(variant, page, basePath) {
  const shape = { history: 32, comments: 8, files: 16, lines: 24, streams: 1, streamBursts: 6, ...variants[variant] };
  const origin = new URL(page.url()).origin;
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
  await page.routeWebSocket("**/*", (socket) => socket.close());
  const samples = {}, operations = {};
  let pushes = 0;
  const begin = (name) => page.evaluate((phase) => {
    window.__boardPhase = phase;
    window.__boardLog = {};
  }, name);
  const end = async (name) => {
    const counts = await page.evaluate(() => {
      const result = window.__boardLog;
      window.__boardLog = null;
      return result;
    });
    (operations[name] ??= []).push(counts);
  };
  const collect = async (key, _label, measure) => {
    if (key === "stream_output" && pushes === 3) {
      await page.waitForTimeout(1500);
      await begin("idle");
      await page.waitForTimeout(1000);
      await end("idle");
    }
    const name = key !== "stream_output" ? key : pushes < 3 ? "immediate" : "settled";
    await begin(name);
    (samples[name] ??= []).push(await measure());
    await end(name);
    if (key === "stream_output" && ++pushes === shape.streamBursts) throw done;
  };
  try {
    await runInteractions(page, basePath, rate, shape, collect,
      { timeout: 60000, prepare: () => page.evaluate(install, { variant, ...shape, trace: process.env.BOARD_CALLERS === "1" }) });
    throw new Error("Expected stream batches");
  } catch (error) {
    if (error !== done) throw error;
  }
  const census = await page.evaluate(async () => ({ ...window.__census, final: await window.__verifyBoard() }));
  const stacks = await page.evaluate(() => window.__taskStacks);
  return { census, operations, stacks, actions: Object.fromEntries(Object.entries(samples).map(([k, rows]) => [k, summarize(rows)])) };
}
try {
  for (let i = 0; i < +repeat; i++) {
    for (let j = 0; j < keys.length; j++) {
      const variant = keys[(i + j) % keys.length];
      while (loadavg()[0] >= 7) await new Promise((resolve) => setTimeout(resolve, 5000));
      const before = loadavg();
      const result = await session.withPage(({ page, basePath }) => run(variant, page, basePath), viewport);
      console.log(JSON.stringify({ variant, rate, before, after: loadavg(), ...result }));
    }
  }
} finally {
  await session.close();
}
