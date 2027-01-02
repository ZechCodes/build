// Attribute expensive fixture windows. Keep only counts and JS function labels.
// This diagnostic deliberately samples stacks and is separate from the latency runs.
import { loadavg } from "node:os";
import { openLayoutSession } from "../../spa/test/browser/layoutHarness.mjs";
import { interactionGroups, interactionPlugins, runInteractions } from "../../spa/test/browser/hotPathScenarios.mjs";

const shape = { board: 600, history: 400, comments: 120, files: 240, lines: 220, streams: 32, streamBursts: 4 };
const session = await openLayoutSession({ plugins: interactionPlugins, moduleGroups: interactionGroups });
const before = loadavg();
const samples = {};
const add = (row, key, count) => { row[key] = (row[key] ?? 0) + count; };
const top = (row) => Object.entries(row).sort((a, b) => b[1] - a[1]).slice(0, 10);

function watchReads() {
  const original = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (...args) {
    const sample = window.__calls;
    if (sample && (++sample.n % 16) === 1) {
      const labels = new Error().stack.split("\n").slice(3)
        .map((line) => /^\s+at ([a-zA-Z_$][\w$.]{1,70}) \(/.exec(line)?.[1]).filter(Boolean);
      sample.stacks.push(labels.slice(0, 3).join(" → ") || "(anonymous)");
    }
    return original.apply(this, args);
  };
}

try {
  for (let i = 0; i < 3; i++) {
    await session.withPage(async ({ page, basePath }) => {
      const origin = new URL(page.url()).origin;
      await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
      await page.routeWebSocket("**/*", (socket) => socket.close());
      const client = await page.context().newCDPSession(page);
      await client.send("Profiler.enable");
      let installed = false;
      async function collect(action, _description, measure) {
        if (!installed) {
          await page.evaluate(watchReads);
          installed = true;
        }
        await page.evaluate(() => { window.__calls = { n: 0, stacks: [] }; });
        await client.send("Profiler.start");
        await measure();
        const { profile } = await client.send("Profiler.stop");
        const { n, stacks, elements } = await page.evaluate(() => {
          const stats = { ...window.__calls, elements: document.getElementsByTagName("*").length };
          delete window.__calls;
          return stats;
        });
        const row = samples[action] ??= { windows: 0, elements: 0, reads: 0, hits: 0, callers: {}, self: {} };
        row.windows++;
        row.elements += elements;
        row.reads += n;
        for (const stack of stacks) add(row.callers, stack, 1);
        for (const { callFrame, hitCount } of profile.nodes) {
          const fn = callFrame.functionName;
          if (!hitCount || ["(root)", "(idle)"].includes(fn)) continue;
          row.hits += hitCount;
          const label = /^[a-zA-Z_$][\w$.]{1,70}$/.test(fn) || ["(program)", "(garbage collector)"].includes(fn)
            ? fn : "(anonymous)";
          add(row.self, label, hitCount);
        }
      }
      await runInteractions(page, basePath, 1, shape, collect);
    }, { width: 1280, height: 840 });
  }
  for (const row of Object.values(samples)) {
    row.self = top(row.self);
    row.callers = top(row.callers);
  }
  console.log(JSON.stringify({ before, after: loadavg(), samples }));
} finally {
  await session.close();
}
