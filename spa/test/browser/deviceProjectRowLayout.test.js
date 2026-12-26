// A device's project row is one link as wide as its list, and what it says of
// the project stays inside it. Checked in Chromium against the production
// renderer and styles, with the panel standing on its own.
import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const PROJECTS = [
  { project_id: "proj-1", name: "Do", path: "/home/zech/Projects/Do", base_branch: "main", is_git: true,
    isolation_effective: "rift", sources: [{ id: "source-1" }, { id: "source-2" }] },
  { project_id: "proj-2", name: "Notes", path: "/n", base_branch: "main", is_git: false,
    isolation_effective: "worktree", sources: [{ id: "source-1" }] },
];

it.each([1280, 390, 320])("makes the whole row the link at %s px", async (width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, '<div id="host" class="settings-content" style="max-width:1100px;margin:0 auto;padding:0 16px"></div>', { basePath });
    await loadBrowserModules(page, { panel: "src/views/deviceProjects.js" }, basePath);
    await page.evaluate(async (projects) => {
      const { panel } = window.__layoutModules;
      const host = document.getElementById("host");
      host.innerHTML = panel.deviceProjectsPanelHtml();
      await panel.mountDeviceProjects(host, { deviceId: "laptop", callRpc: async () => ({ projects }) });
    }, PROJECTS);
    await page.waitForFunction(() => document.querySelectorAll("a.projrow").length === 2);

    const rows = await page.evaluate(() => [...document.querySelectorAll("a.projrow")].map((row) => {
      const box = row.getBoundingClientRect();
      const list = row.parentElement.getBoundingClientRect();
      const corner = document.elementFromPoint(box.right - 3, box.bottom - 3);
      return {
        height: box.height, spansList: box.left <= list.left + 1 && box.right >= list.right - 1,
        cornerIsLink: corner === row, inside: [...row.children].every((part) => part.getBoundingClientRect().right <= box.right + 0.5),
      };
    }));

    await captureLayout(page, `device-project-rows-${width}.png`);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({ spansList: true, cornerIsLink: true, inside: true });
      expect(row.height).toBeGreaterThanOrEqual(44);
    }
  }, { width, height: 800 });
});
