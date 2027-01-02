// Change one dimension of the standard fixture at a time. Use the same
// ordered clicks and first six batches, then stop before file navigation.
import { loadavg } from "node:os";
import { openLayoutSession } from "../../spa/test/browser/layoutHarness.mjs";
import { interactionGroups, interactionPlugins, runInteractions } from "../../spa/test/browser/hotPathScenarios.mjs";
import { summarize } from "../../spa/test/browser/hotPathMetrics.mjs";

const count = Number(process.argv[2] ?? 4);
const rate = Number(process.argv[3] ?? 1);
if (!Number.isInteger(count) || count < 1 || ![1, 4].includes(rate)) throw new Error("Expected repeats and 1 or 4");
const viewport = rate === 4 ? { width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true }
  : { width: 1280, height: 840 };
const standard = { board: 24, history: 32, comments: 8, files: 16, lines: 24, streams: 1, streamBursts: 6 };
const variants = { standard: {}, board: { board: 600 }, history: { history: 400 }, streams: { streams: 32 } };
const results = {};
const done = Symbol("completed stream batches");
const session = await openLayoutSession({ plugins: interactionPlugins, moduleGroups: interactionGroups });
const before = loadavg();
try {
  for (let i = 0; i < count; i++) {
    const keys = Object.keys(variants);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[(i + j) % keys.length];
      const shape = { ...standard, ...variants[key] };
      const rows = results[key] ??= {};
      await session.withPage(async ({ page, basePath }) => {
        const origin = new URL(page.url()).origin;
        await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
        await page.routeWebSocket("**/*", (socket) => socket.close());
        let streams = 0;
        const collect = async (action, _description, measure) => {
          (rows[action] ??= []).push(await measure());
          if (action === "stream_output" && ++streams === shape.streamBursts) throw done;
        };
        try {
          await runInteractions(page, basePath, rate, shape, collect);
          throw new Error("Missing stream batches");
        } catch (error) {
          if (error !== done) throw error;
        }
      }, viewport);
    }
  }
  const data = {};
  for (const [key, rows] of Object.entries(results)) {
    data[key] = Object.fromEntries(Object.entries(rows).map(([action, values]) => [action, summarize(values)]));
  }
  console.log(JSON.stringify({ rate, count, before, after: loadavg(), data }));
} finally {
  await session.close();
}
