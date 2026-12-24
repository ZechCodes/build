import { expect, it } from "vitest";
import { captureLayout, loadBrowserModules, mountLayout, withLayoutPage } from "./layoutHarness.mjs";

const WORKSPACE = { id: "ws-1", name: "Login work", workspaceKey: "fixture/ws-1", status: "recovery_blocked", directories: [],
  root: `/home/developer/projects/website/.build-workspace-removing-${"0123456789abcdef".repeat(4)}/checkout` };

const SHELL = `<div id="shell"><div id="view"><div id="view-body"><main id="root" class="surface"><div id="tabbody">Changes</div></main></div></div></div>
  <div id="scrim" class="scrim"><div id="sheet" class="sheet"></div></div>`;

it.each([["phone", 390], ["desktop", 1280]])("keeps the whole recovery path and its action readable on a %s", async (name, width) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, SHELL, { basePath });
    await loadBrowserModules(page, { notice: "src/core/workspaceRecoveryNotice.js" }, basePath);
    await page.evaluate((workspace) => {
      window.__layoutModules.notice.paintWorkspaceRecovery(document.querySelector("#tabbody"), workspace, { onOpenFiles() {} });
    }, WORKSPACE);
    const notice = await page.locator(".workspace-recovery").evaluate((element) => ({ width: element.clientWidth, content: element.scrollWidth, page: innerWidth, right: element.getBoundingClientRect().right }));
    await captureLayout(page, `workspace-recovery-${name}.png`);
    expect(notice.content).toBeLessThanOrEqual(notice.width);
    expect(notice.right).toBeLessThanOrEqual(notice.page);
    expect(await page.locator(".workspace-recovery code").textContent()).toBe(WORKSPACE.root);
    expect(await page.getByRole("button", { name: "Open files" }).isVisible()).toBe(true);
  }, { width, height: 800 });
});

it("leaves the settings form laid out as before while its controls are shut", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountLayout(page, SHELL, { basePath });
    await loadBrowserModules(page, { settings: "src/sheets/workspaceSettings.js" }, basePath);
    await page.evaluate((workspace) => {
      window.__layoutModules.settings.openWorkspaceSettings(workspace, { callRpc: async () => ({}), catalog: null, deviceId: "fixture" });
    }, WORKSPACE);
    const save = page.locator("#wssave");
    await save.waitFor({ state: "visible" });
    await captureLayout(page, "workspace-recovery-settings.png");
    const edges = await save.evaluate((button) => ({ save: button.getBoundingClientRect().right, row: button.closest(".row").getBoundingClientRect().right }));
    expect(Math.abs(edges.save - edges.row)).toBeLessThanOrEqual(1);
    expect(await page.locator("#wsrecovery").isVisible()).toBe(true);
    expect(await page.locator("#wslabel").isDisabled()).toBe(true);
    expect(await page.locator("#wscancel").isEnabled()).toBe(true);
  }, { width: 390, height: 800 });
});
