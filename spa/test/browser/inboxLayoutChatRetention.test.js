import { expect, it } from "vitest";
import { inboxTaskSelector } from "./inboxGrouping.mjs";
import { captureLayout, withLayoutPage } from "./layoutHarness.mjs";
import { ASK_TASK, WATCH_DEVICE, WATCH_PROJECT, mountWatchedTaskInbox, disposeWatchedTaskInbox } from "./watchedTaskInboxSeed.mjs";

const desktop = { width: 1520, height: 840 };
const narrow = { width: 390, height: 760 };
const inboxLayout = (page) => page.locator("#inbox-header [data-layout-menu]");

async function chooseLayout(page, mode, { trigger = inboxLayout(page), key = "Enter" } = {}) {
  await trigger.press(key);
  await page.getByRole("menu", { name: "Inbox layout" }).waitFor();
  await page.keyboard.press(mode === "two" ? "End" : "Home");
  if (mode === "one") await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
}

function pageIdentity(page) {
  return page.evaluate(() => ({
    route: window.__layoutModules.app.App.route, href: location.href, historyLength: history.length,
  }));
}

it.each([
  { kind: "agent", mode: "one" },
  { kind: "agent", mode: "workspace" },
  { kind: "task", mode: "one" },
  { kind: "task", mode: "workspace" },
])("keeps a $kind chat on changing from Two columns to $mode in the Inbox menu", async ({ kind, mode }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await mountWatchedTaskInbox(page, basePath, { unread: true, agentChat: true });
    const pageBefore = await pageIdentity(page);
    await chooseLayout(page, "two");
    const list = page.locator("#inbox-list");
    const host = page.locator(`#conversation-host[data-conversation="${kind}"]`);
    const row = kind === "agent" ? list.locator('.conversation-row[data-kind="chat"] button[data-conversation-key]')
      : list.locator(`${inboxTaskSelector(ASK_TASK)} button[data-conversation-key]`);
    if (!await row.isVisible()) {
      const idle = list.getByRole("button", { name: /^Idle/ });
      if (await idle.getAttribute("aria-expanded") === "false") await idle.click();
    }
    await row.press("Enter");
    const message = host.getByText(kind === "agent" ? "Agent response" : "Your next choice", { exact: true });
    await message.first().waitFor();
    const composer = host.locator("textarea:visible");
    const draft = `Keep this ${kind} draft in ${mode}`;
    await composer.fill(draft);
    const editor = await composer.elementHandle();
    const id = kind === "agent" ? "watched-project-agent" : ASK_TASK;
    const key = `${kind === "agent" ? "chat" : "task"}:${JSON.stringify([`${WATCH_DEVICE}/${WATCH_PROJECT}`, id])}`;
    expect(await row.getAttribute("data-conversation-key")).toBe(key);

    await chooseLayout(page, mode);

    expect(await page.locator("body").getAttribute("data-panel-face")).toBe("detail");
    expect(await host.getAttribute("inert")).toBeNull();
    expect(await host.evaluate(node => node.contains(document.activeElement))).toBe(true);
    expect(await row.getAttribute("aria-current")).toBe("page");
    expect(await row.getAttribute("data-conversation-key")).toBe(key);
    expect(await message.first().isVisible()).toBe(true);
    expect(await composer.inputValue()).toBe(draft);
    expect(await composer.evaluate((node, original) => node === original, editor)).toBe(true);
    expect(await pageIdentity(page)).toEqual(pageBefore);
    await captureLayout(page, `inbox-chat-${kind}-two-to-${mode}.png`);

    await composer.focus();
    await page.setViewportSize(narrow);
    await page.locator('body[data-layout="workspace"][data-panel-fills].panel-open').waitFor();
    expect(await page.locator("body").getAttribute("data-layout-pref")).toBe(mode);
    expect(await composer.inputValue()).toBe(draft);
    expect(await composer.evaluate((node, original) => node === original, editor)).toBe(true);
    if (mode === "one") await captureLayout(page, `inbox-chat-${kind}-narrow.png`);

    await host.getByRole("button", { name: "Back to Inbox" }).press("Enter");
    await expect.poll(() => row.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await row.isVisible()).toBe(true);
    expect(await pageIdentity(page)).toEqual(pageBefore);
    await row.press("Enter");
    expect(await composer.inputValue()).toBe(draft);
    await editor.dispose();
    await disposeWatchedTaskInbox(page);
  }, desktop);
}, 45_000);

it("returns focus to the chat control when choosing Workspace from the chat header", async () => {
  await withLayoutPage(async ({ page, basePath }) => {
    page.setDefaultTimeout(6000);
    await mountWatchedTaskInbox(page, basePath, { agentChat: true });
    await chooseLayout(page, "two");
    await page.locator('#inbox-list .conversation-row[data-kind="chat"] button[data-conversation-key]').press("Enter");
    const host = page.locator('#conversation-host[data-conversation="agent"]');
    await host.getByText("Agent response", { exact: true }).waitFor();
    const trigger = host.getByRole("button", { name: "Conversation menu" });
    await chooseLayout(page, "workspace", { trigger, key: "Shift+F10" });
    expect(await page.locator("body").getAttribute("data-panel-face")).toBe("detail");
    expect(await trigger.evaluate(button => button === document.activeElement)).toBe(true);
    expect(await host.getByText("Agent response", { exact: true }).isVisible()).toBe(true);
    await disposeWatchedTaskInbox(page);
  }, desktop);
}, 30_000);

it.each([
  { dismissed: false, situation: "no chat has been opened" },
  { dismissed: true, situation: "Back dismissed the chat" },
])("keeps the list when $situation", async ({ dismissed }) => {
  await withLayoutPage(async ({ page, basePath }) => {
    await mountWatchedTaskInbox(page, basePath, { agentChat: dismissed });
    if (dismissed) {
      const row = page.locator('#inbox-list .conversation-row[data-kind="chat"] button[data-conversation-key]');
      await row.press("Enter");
      await page.locator("#conversation-host textarea:visible").fill("Parked chat draft");
      await page.getByRole("button", { name: "Back to Inbox" }).press("Enter");
      await expect.poll(() => row.evaluate(button => button === document.activeElement)).toBe(true);
    }

    await chooseLayout(page, "two");
    await chooseLayout(page, "one");
    expect(await inboxLayout(page).evaluate(button => button === document.activeElement)).toBe(true);
    expect(await page.locator("body").getAttribute("data-panel-face")).toBe("list");

    await chooseLayout(page, "two");
    await chooseLayout(page, "workspace");
    const opener = page.getByRole("button", { name: "Open the inbox" });
    expect(await opener.evaluate(button => button === document.activeElement)).toBe(true);
    await opener.press("Enter");
    expect(await page.locator("body").getAttribute("data-panel-face")).toBe("list");
    expect(await page.locator("#conversation-host").getAttribute("inert")).not.toBeNull();
    if (dismissed) {
      await page.locator('#inbox-list .conversation-row[data-kind="chat"] button[data-conversation-key]').press("Enter");
      expect(await page.locator("#conversation-host textarea:visible").inputValue()).toBe("Parked chat draft");
    }
    await disposeWatchedTaskInbox(page);
  }, desktop);
}, 30_000);
