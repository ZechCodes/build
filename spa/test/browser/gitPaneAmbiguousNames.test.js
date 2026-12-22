import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const CAFE = "caf\ufffd.txt";
const NOTICE = "More than one file displays as this name";

/** The Changes pane over a checkout holding two files that display as CAFE.
 *  `window.__clearCollision()` removes one of them. */
async function mountCollidingPane(page, basePath, theme) {
  await mountLayout(page, '<main id="stage"><div id="pane"></div></main>', {
    basePath,
    styles: "html, body { height: 100%; margin: 0; } body { display: block; } #stage { height: 100vh; max-width: none; margin: 0; padding: 0; box-sizing: border-box; } #pane { position: relative; height: 100%; overflow: hidden; }",
  });
  await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, theme);
  await loadBrowserModules(page, { pane: "src/core/gitPane.js", events: "src/core/changeEvents.js" }, basePath);
  await page.evaluate((CAFE) => {
    const { pane, events } = window.__layoutModules;
    let collides = true;
    const row = (path, contentKey) => ({
      path, staged: "none", index_status: "-", worktree_status: "M", content_key: contentKey, added: 1, deleted: 1, binary: false,
    });
    const body = (path, contentKey) => ({
      path, content_key: contentKey, truncated: false,
      patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${contentKey} body\n`,
    });
    const status = () => {
      const files = [row(CAFE, "one"), ...(collides ? [row(CAFE, "two")] : []), row("plain.txt", "plain")];
      return {
        branch: "main", path: "/repo", head: "f".repeat(40), repo_state: "clean", upstream: null, ahead: 0, behind: 0, stash_count: 0,
        files, files_truncated: false, stat: { files_changed: files.length, insertions: files.length, deletions: files.length },
        status_key: collides ? "colliding" : "clear",
      };
    };
    window.__asked = [];
    const callRpc = async (method, params) => {
      if (method === "git.status") return status();
      if (method === "git.log") return { branch: "main", commits: [], more: false };
      if (method !== "git.diff") return {};
      window.__asked.push(...params.paths);
      return { files: params.paths.map((path) => body(path, path === CAFE ? "one" : "plain")) };
    };
    window.__pane = pane.mountGitPane(document.getElementById("pane"), { scope: { project_id: "p1" }, callRpc });
    window.__clearCollision = () => { collides = false; events.refetchEverything(); };
  }, CAFE);
}

for (const theme of ["light", "dark"]) {
  it(`says which files share a displayed name, then draws the one left in ${theme} theme (#184)`, async () => {
    await withLayoutPage(async ({ page, basePath }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await mountCollidingPane(page, basePath, theme);
      const files = page.locator("#pane .file");
      const texts = () => files.evaluateAll((all) => all.map((file) => file.textContent));
      try {
        await expect.poll(async () => (await texts()).join(), { timeout: 5_000 }).toContain("plain body");
        const drawn = await texts();
        expect(drawn).toHaveLength(3);
        expect(drawn.filter((text) => text.includes(NOTICE))).toHaveLength(2);
        expect(drawn.join()).not.toContain("one body");
        expect(await page.evaluate(() => window.__asked)).toEqual(["plain.txt"]);
        const notice = page.locator("#pane .dload").first();
        expect(await notice.isVisible()).toBe(true);
        // There is no diff to expand, so nothing offers to or covers the notice.
        expect(await files.nth(0).locator(".diff-expand").isVisible()).toBe(false);
        expect(await files.nth(2).locator(".diff-expand").isVisible()).toBe(true);
        await captureLayout(page, `git-pane-ambiguous-names-${theme}.png`);

        // Folding one of the two rows leaves the other as it was.
        await files.nth(0).locator(".fhead").click();
        await expect.poll(() => files.evaluateAll((all) => all.filter((file) => file.classList.contains("collapsed")).length)).toBe(1);

        await files.nth(0).locator(".fhead").click();
        await page.evaluate(() => window.__clearCollision());
        await expect.poll(async () => (await texts()).join(), { timeout: 5_000 }).toContain("one body");
        expect((await texts()).join()).not.toContain(NOTICE);
        expect(await files.count()).toBe(2);
      } finally {
        await page.evaluate(() => window.__pane.dispose());
      }
    }, { width: 1280, height: 800 });
  }, 60_000);
}
