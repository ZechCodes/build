import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { expect, it } from "vitest";
import { withLayoutPage } from "./layoutHarness.mjs";
import { ASK_TASK, mountWatchedTaskInbox, disposeWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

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

it("restores the editable task draft after visiting an agent conversation", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(5000);
    await mountWatchedTaskInbox(page, basePath, { unread: true, agentChat: true });
    await page.evaluate(() => window.__layoutModules.inbox.setInboxView("inbox"));
    await page.getByRole("button", { name: /inbox layout/i }).first().click();
    await page.getByText("Two columns", { exact: true }).click();
    const idle = page.locator("#inbox-list").getByRole("button", { name: /^Idle/i });
    if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
    const task = page.locator(`#inbox-list ${inboxTaskSelector(ASK_TASK)} button[data-conversation-key]`);
    const chat = page.locator('#conversation-host[data-conversation="task"] #task-chat');
    const composer = chat.getByPlaceholder(/reply to task/i);
    const draft = "Two draft";
    await task.locator(".conversation-name").click();
    await composer.fill(draft);
    await page.locator('#inbox-list .conversation-row[data-kind="chat"] .conversation-name').click();
    await page.locator('#conversation-host[data-conversation="agent"]').getByText("Agent response", { exact: true }).waitFor();

    await task.locator(".conversation-name").click();
    await expect.poll(() => task.getAttribute("aria-current")).toBe("page");
    await chat.locator("[data-task-chat-title]").filter({ hasText: "Your next choice" }).waitFor();
    await composer.waitFor({ state: "visible" });
    expect(await composer.isEditable()).toBe(true);
    await expect.poll(() => composer.inputValue()).toBe(draft);
    await disposeWatchedTaskInbox(page);
  }, { width: 1520, height: 800 });
}, 45000);
