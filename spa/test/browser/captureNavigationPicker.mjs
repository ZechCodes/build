import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { openLayoutSession } from "./layoutHarness.mjs";
import { navigationAppShim, showPanelSearch } from "./navigationBreadcrumbSeed.mjs";
import { mountNavigationPicker } from "./navigationPickerSeed.mjs";

const phase = process.argv[2] || "after";
const directory = process.argv[3] || "/tmp/navigation-picker-captures";
await mkdir(directory, { recursive: true });
const baselinePaths = ["core/toolbar.js", "core/toolbarRender.js", "core/toolbarPopup.js"];
const baselineFiles = new Map();
if (phase === "before") {
  const base = execFileSync("git", ["merge-base", "HEAD", "origin/dev"], { encoding: "utf8" }).trim();
  const fromBase = (path) => execFileSync("git", ["show", `${base}:spa/src/${path}`], { encoding: "utf8" });
  for (const path of baselinePaths) baselineFiles.set(`/src/${path}`, fromBase(path));
  // The fixture links styles.css directly. Include the original toolbar rules
  // in that response so Vite's CSS import resolver cannot read today's rules.
  const styles = fromBase("styles.css").replace('@import "./styles/toolbar.css";', "");
  baselineFiles.set("/src/styles.css", `${styles}
${fromBase("styles/toolbar.css")}`);
}
const baseline = {
  name: "navigation-picker-baseline",
  enforce: "pre",
  load(id) {
    const path = id.split("?")[0];
    for (const [suffix, source] of baselineFiles) if (path.endsWith(suffix)) return source;
    return null;
  },
};
const session = await openLayoutSession({ plugins: [navigationAppShim, baseline] });
try {
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await session.withPage(async ({ page, basePath }) => {
      await mountNavigationPicker(page, basePath, { theme });
      if (phase === "before") await page.keyboard.press("Control+k");
      else await (await showPanelSearch(page)).click();
      await page.locator(phase === "before" ? ".tbmenu-list .mi" : "[data-search-row]").first().waitFor();
      await page.screenshot({ path: `${directory}/${phase}-${width}-${theme}.png` });
    }, { width, height: width === 1280 ? 800 : 844, hasTouch: width === 390 });
  }
} finally { await session.close(); }
