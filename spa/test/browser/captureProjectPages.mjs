// #410 evidence: the Assets page and a second page on a phone and a desktop, in
// both themes, on what the real bridge answered. Run it through the heavy-build
// gate, from spa/; outside vitest nothing has built the Rust probe, so Cargo does.
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openLayoutSession } from "./layoutHarness.mjs";
import { ASSETS, libraryIn, openProject, pageFrame, PROJECT } from "./projectPagesSeed.mjs";

const output = resolve(process.argv[2] || "/tmp/project-pages-410");
await mkdir(output, { recursive: true });
const { after } = libraryIn(execFileSync("cargo",
  ["test", "--lib", "project_library_wire_probe", "--", "--nocapture"],
  { cwd: resolve("../bridge"), encoding: "utf8", maxBuffer: 40 * 1024 * 1024 }));
const hero = after.library.assets.find(({ name }) => name === "Launch hero").id;
const session = await openLayoutSession();

async function capture(theme, width) {
  await session.withPage(async ({ page, basePath }) => {
    const shoot = async (name) => {
      const path = join(output, `${name}-${theme}-${width}.png`);
      await page.screenshot({ path });
      console.log(path);
    };
    await openProject(page, basePath, after, { theme, hash: ASSETS });
    const assets = pageFrame(page);
    await assets.locator(`[data-asset="${hero}"] img`).waitFor();
    await shoot("assets");
    await assets.locator(`[data-asset="${hero}"]`).click();
    await assets.locator("#stage img").waitFor();
    await shoot("asset");
    await assets.locator("#request").click();
    await page.locator("#task-new-body").waitFor();
    await shoot("request");
    await page.keyboard.press("Escape");
    await page.evaluate((hash) => { location.hash = hash; }, `${PROJECT}/page/my-page`);
    await pageFrame(page).locator("#summary", { hasText: "assets" }).waitFor();
    await shoot("second-page");
  }, { width, height: 844, hasTouch: width === 390 });
}

try {
  for (const theme of ["light", "dark"]) for (const width of [1280, 390]) await capture(theme, width);
} finally {
  await session.close();
}
