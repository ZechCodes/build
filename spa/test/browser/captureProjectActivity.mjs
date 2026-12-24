// #277 evidence: the project page on a phone and a desktop, in both themes,
// painted from a seeded cache. No bridge or user's browser is involved.
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { mountProjectActivityPage, TODAY } from "./projectActivitySeed.mjs";

const output = resolve(process.argv[2] || "/tmp/project-activity-277");
await mkdir(output, { recursive: true });
const session = await openLayoutSession();
try {
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      await session.withPage(async ({ page, basePath }) => {
        await mountProjectActivityPage(page, basePath, { theme, day: TODAY });
        const path = join(output, `project-${theme}-${width}.png`);
        await page.screenshot({ path, fullPage: true });
        console.log(path);
      }, { width, height: 900, hasTouch: width === 390 });
    }
  }
} finally {
  await session.close();
}
