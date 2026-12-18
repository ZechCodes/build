import { afterAll, beforeAll, expect, it } from "vitest";
import { openLayoutSession } from "./layoutHarness.mjs";
import { LAYOUT_DEVICE, disposeInboxLayout, inboxLayoutModules, mountInboxLayout, showInboxLayoutFace } from "./inboxLayoutSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: [Object.values(inboxLayoutModules)] }); });
afterAll(async () => { await session?.close(); });

// Project agent rows live on Projects only: the grouped Inbox lists each
// watched agent as its own chat row (#1610).
const face = "projects";

it("lets Tab reach a project agent and Enter open the click destination in projects", async () => {
  const origins = [];
  for (const activate of ["keyboard", "click"]) {
    await session.withPage(async ({ page, basePath }) => {
      await mountInboxLayout(page, basePath);
      await showInboxLayoutFace(page, face);
      const row = page.locator(`[data-key="project-agent:${LAYOUT_DEVICE}/live-project"]`);
      if (activate === "keyboard") {
        await row.evaluate((element) => {
          const before = document.createElement("button");
          before.textContent = "Before project row";
          element.before(before);
          before.focus();
        });
        await page.keyboard.press("Tab");
        expect(await row.evaluate((element) => document.activeElement === element)).toBe(true);
        expect(await row.getAttribute("role")).toBe("button");
        await page.keyboard.press("Enter");
      } else await row.click();
      await page.locator('#conversation-host[data-conversation="agent"][data-from-projects]').waitFor();
      origins.push(await row.getAttribute("aria-current"));
      expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual({ name: "inbox" });
      await disposeInboxLayout(page);
    }, { width: 1280, height: 960 });
  }
  expect(origins).toEqual(["true", "true"]);
}, 30_000);

it("keeps project navigation focused across a live reorder in projects", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountInboxLayout(page, basePath);
    await showInboxLayoutFace(page, face);
    const row = page.locator(`[data-key="project-agent:${LAYOUT_DEVICE}/live-project"]`);
    const routeBefore = await page.evaluate(() => window.__layoutModules.app.App.route);
    await row.focus();
    await page.evaluate(async (deviceId) => {
      window.__focusedProjectRow = document.activeElement;
      const address = { deviceId, entityId: "", kind: "workspaces" };
      const { value: rows } = await window.__layoutModules.cache.readCached(address);
      await window.__layoutModules.cache.writeCached(address, rows.map((workspace) =>
        workspace.id === "quiet-workspace" ? { ...workspace,
          session_started_ms: Date.now() - 3600_000, last_activity_ms: Date.now() } : workspace));
    }, LAYOUT_DEVICE);
    await page.waitForFunction((deviceId) =>
      document.querySelector(".inbox-project")?.dataset.project === `${deviceId}/quiet-project`, LAYOUT_DEVICE);
    expect(await row.evaluate((element) => element === window.__focusedProjectRow)).toBe(true);
    expect(await row.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual(routeBefore);
    await page.keyboard.press("Enter");
    await page.locator('#conversation-host[data-conversation="agent"][data-from-projects]').waitFor();
    expect(await row.getAttribute("aria-current")).toBe("true");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual(routeBefore);
    await disposeInboxLayout(page);
  }, { width: 1280, height: 960 });
}, 30_000);
