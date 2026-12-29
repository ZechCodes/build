import { expect, it } from "vitest";
import { loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

async function mountFiles(page, basePath) {
  await mountLayout(page, '<main class="task-surface"><section class="task-review" hidden><div id="diffs"></div></section></main>', {
    basePath, styles: ".task-surface{height:100vh;width:100%;overflow:auto}.task-review[hidden]{display:none}",
  });
  await loadBrowserModules(page, { changes: "src/core/taskReviewChanges.js" }, basePath);
  await page.evaluate(() => {
    window.__patchReads = [];
    const files = Array.from({ length: 100 }, (_, i) => ({
      path: `src/file${i}.js`, additions: 3, deletions: 0, content_key: `v${i}`,
    }));
    const filePatch = path => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,3 @@\n+one\n+two\n+three\n`;
    window.__changes = window.__layoutModules.changes.mountTaskReviewChanges(document.querySelector("#diffs"), {
      deviceId: "dev", projectId: "project", taskId: "task", snapshot: { id: "snapshot" }, directory: { id: "repo" },
      callRpc: async (_method, { paths }) => {
        if (!paths) return { files, stat: { files_changed: files.length, insertions: 300, deletions: 0 } };
        window.__patchReads.push(...paths);
        return { files: files.filter(file => paths.includes(file.path)), patch: paths.map(filePatch).join("") };
      },
    });
  });
  await page.locator('[data-review-path="src/file99.js"]').waitFor({ state: "attached" });
}

for (const width of [390, 768, 1440]) {
  it(`only loads open review patches near the visible Files changed viewport at ${width}px`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await mountFiles(page, basePath);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const reads = () => page.evaluate(() => window.__patchReads);
      expect(await reads()).toEqual([]);
      expect(await page.locator('[data-review-expand][aria-expanded="true"]').count()).toBe(100);

      await page.locator(".task-review").evaluate(el => { el.hidden = false; });
      const first = page.locator('[data-review-path="src/file0.js"] .task-review-diff-scroll');
      await first.waitFor();
      const tree = page.locator(".task-review-changed-tree");
      expect(await tree.isVisible()).toBe(width > 799);
      if (width <= 799) {
        const toggle = page.locator("[data-review-tree-toggle]");
        await toggle.tap();
        expect(await tree.isVisible()).toBe(true);
        await toggle.tap();
      }
      expect(await reads()).not.toContain("src/file50.js");
      expect(await reads()).not.toContain("src/file99.js");
      await first.evaluate(el => { window.__firstDiff = el; });
      await page.locator(".task-surface").evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.locator('[data-review-path="src/file99.js"] .task-review-diff-scroll').waitFor();
      expect(await reads()).toContain("src/file99.js");
      expect(await reads()).not.toContain("src/file50.js");
      expect(await first.evaluate(el => window.__firstDiff === el)).toBe(true);
      await page.evaluate(() => window.__changes.dispose());
    }, { width, height: 844, hasTouch: width <= 799 });
  }, 60_000);
}
