import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { deviceShim } from "./taskIdentityHarness.mjs";
import { MIXED, mountProgress, progressOf, progressTask } from "./taskProgressSeed.mjs";

// Pictures of the task progress rows (#577): node test/browser/captureTaskProgressRows.mjs <directory>
const output = resolve(process.argv[2] || "/tmp/task577-pictures");
await mkdir(output, { recursive: true });
const tasks = [
  progressTask(577, "Icons and colours for task progress rows", MIXED),
  progressTask(568, "Project badge for a project's own agent", {
    blockers: progressOf({ done: 5 }), subtasks: progressOf({ done: 3, open: 1 }), dependents: progressOf({ open: 1 }) }),
  progressTask(610, "Rebuild the relay", {
    blockers: progressOf({ done: 4, in_progress: 3, open: 9 }), subtasks: progressOf({ done: 26, in_progress: 3, open: 34 }),
    dependents: progressOf({ done: 6, in_review: 3, open: 9, not_a_status: 2 }) }),
];
const session = await openLayoutSession({ plugins: [deviceShim] });
try {
  for (const [view, width, height] of [["board", 320, 520], ["board", 390, 520], ["board", 1280, 520], ["dashboard", 320, 420], ["dashboard", 1280, 420]]) {
    for (const [theme, motion] of [["light", "no-preference"], ["dark", "no-preference"], ["light", "reduce"], ["dark", "reduce"]]) {
      if (motion === "reduce" && width !== 390) continue;
      await session.withPage(async ({ page, basePath }) => {
        await page.emulateMedia({ reducedMotion: motion });
        await mountProgress(page, basePath, { tasks, view, theme });
        const path = resolve(output, `${view}-${width}-${theme}${motion === "reduce" ? "-reduced-motion" : ""}.png`);
        await page.screenshot({ path });
        console.log(path);
      }, { width, height, deviceScaleFactor: 2 });
    }
  }
} finally {
  await session.close();
}
