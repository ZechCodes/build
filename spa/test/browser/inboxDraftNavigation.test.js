import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { mountWatchedTaskInbox, disposeWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

// Exercise the real cached task list, shell and task editor together. No active
// bridge is needed to read the discussion, switch layout or keep a local draft.
it("keeps task drafts separate through a layout change and temporary width fallback", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath, { unread: true });
    await page.evaluate(() => window.__layoutModules.inbox.setInboxView("inbox"));
    const workspace = await page.evaluate(() => window.__layoutModules.app.App.route);
    const layout = page.getByRole("button", { name: /inbox layout/i }).first();
    await layout.click({ timeout: 3000 });
    await page.getByText("Two columns", { exact: true }).click();
    const list = page.locator("#inbox-list");
    const idle = list.getByRole("button", { name: /^Idle/i });
    if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
    const first = list.getByText("Quiet task", { exact: true });
    const second = list.getByText("Your next choice", { exact: true });
    const reply = page.getByPlaceholder(/reply to task/i);
    await first.click();
    await reply.fill("Keep the regression test");
    await second.click();
    expect(await reply.inputValue()).toBe("");
    await reply.fill("Compare both options");
    await page.setViewportSize({ width: 390, height: 760 });
    await list.waitFor({ state: "hidden" });
    expect(await reply.inputValue()).toBe("Compare both options");
    await page.setViewportSize({ width: 1720, height: 900 });
    await first.click();
    // The task draft is restored from IndexedDB on remount.
    await expect.poll(() => reply.inputValue()).toBe("Keep the regression test");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual(workspace);
    await disposeWatchedTaskInbox(page);
  }, { width: 1720, height: 900 });
}, 45000);

it("leaves the docked task header draggable and Back clear of the window controls", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath, { unread: true });
    await page.evaluate(() => {
      document.documentElement.dataset.windowControlsOverlay = "";
      document.documentElement.style.setProperty("--window-controls-x", "84px");
      window.__layoutModules.inbox.setInboxView("inbox");
    });
    await page.locator("#inbox-list").getByText("Quiet task", { exact: true }).click();
    const head = page.locator(".task-chat-header");
    const back = head.locator("[data-task-chat-back]");
    expect(await head.evaluate(el => getComputedStyle(el).webkitAppRegion)).toBe("drag");
    expect(await back.evaluate(el => getComputedStyle(el).webkitAppRegion)).toBe("no-drag");
    expect((await back.boundingBox()).x).toBeGreaterThanOrEqual(84);
    await disposeWatchedTaskInbox(page);
  }, { width: 1280, height: 800 });
});
