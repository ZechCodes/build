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
    await page.waitForFunction(() => !document.querySelector("#inbox-list")?.getClientRects().length);
    expect(await reply.inputValue()).toBe("Compare both options");
    await page.setViewportSize({ width: 1720, height: 900 });
    await first.click();
    expect(await reply.inputValue()).toBe("Keep the regression test");
    expect(await page.evaluate(() => window.__layoutModules.app.App.route)).toEqual(workspace);
    await disposeWatchedTaskInbox(page);
  }, { width: 1720, height: 900 });
}, 45000);
