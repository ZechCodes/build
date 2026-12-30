// #236: on a phone the open Inbox takes the whole screen, as an open chat does
// (phoneChatPanelLayout.test.js): no card, no gutter, no toolbar over it. The
// header's layout button becomes an X that puts the Inbox away, and the opener
// brings it back where it was. Wider windows keep the card, the docked panel
// and the layout menu. Measured in Chromium on the production page and sheet.

import { afterAll, beforeAll, expect, it } from "vitest";
import { captureLayout, openLayoutSession } from "./layoutHarness.mjs";
import { SIDE_PANEL_AGENTS, clickInboxChatTitle, inboxChatRow, mountSidePanel, sidePanelModuleGroups } from "./sidePanelSeed.mjs";

let session;
beforeAll(async () => { session = await openLayoutSession({ moduleGroups: sidePanelModuleGroups() }); }, 30_000);
afterAll(async () => { await session?.close(); });

const PHONES = [{ width: 320, height: 640 }, { width: 390, height: 844 }];
const PHONE = PHONES[1];
const INSETS = { top: 47, bottom: 34, left: 0, right: 0 };
const CLOSE = "#inbox-header [data-panel-close]";
const LAYOUT = "#inbox-header [data-layout-menu]";
const MANY_AGENTS = [...SIDE_PANEL_AGENTS, ...Array.from({ length: 22 }, (_, index) => `worker-${index + 1}`)];

const settle = (page) => page.evaluate(() =>
  Promise.all(document.getAnimations().map((effect) => effect.finished.catch(() => {})))
    .then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))));

async function openInbox(page) {
  await page.locator("#inbox-open").click();
  await inboxChatRow(page);
  await settle(page);
}

/** Runs in the page: where the Inbox stands and what of the page shows round it. */
function readInbox() {
  const box = (selector) => {
    const { left, top, right, bottom, width, height } = document.querySelector(selector).getBoundingClientRect();
    return { left, top, right, bottom, width, height };
  };
  const inPanel = (x, y) => Boolean(document.elementFromPoint(x, y)?.closest("#side-panel"));
  const rail = getComputedStyle(document.querySelector("#inbox-rail"));
  const panel = getComputedStyle(document.querySelector("#side-panel"));
  const footer = document.querySelector("#phone-bottom-bar");
  const [right, bottom] = [innerWidth - 1, (footer.hidden ? innerHeight : box("#phone-bottom-bar").top) - 1];
  const tools = [...document.querySelectorAll("#inbox-header button")].filter((node) => node.getClientRects().length);
  return {
    open: document.body.classList.contains("panel-open"),
    face: document.body.dataset.panelFace,
    panel: box("#side-panel"), rail: box("#inbox-rail"),
    grouping: box("#inbox-header .inbox-view-toggle"),
    title: box("#inbox-header .inbox-title"),
    end: Math.max(...[...document.querySelector("#inbox-rail").children].map((part) => part.getBoundingClientRect().bottom)),
    edges: [[0, 0], [right, 0], [0, bottom], [right, bottom], [right, bottom / 2], [right / 2, 0], [right / 2, bottom]]
      .map(([x, y]) => inPanel(x, y)),
    frame: { border: panel.borderTopWidth, shadow: panel.boxShadow, panel: panel.borderRadius, rail: rail.borderRadius },
    lastTool: tools.at(-1)?.matches("[data-panel-close]") ? "close" : tools.at(-1)?.matches("[data-layout-menu]") ? "layout" : null,
    tools: tools.map((node) => { const at = node.getBoundingClientRect(); return { left: at.left, right: at.right, width: at.width, height: at.height }; }),
    viewInert: document.querySelector("#view").inert,
    controlsInert: document.querySelector("#global-controls").inert,
    overflow: document.documentElement.scrollWidth - innerWidth,
    focus: document.activeElement?.closest("#inbox-rail") ? "inbox" : document.activeElement?.closest("#conversation-host") ? "chat"
      : document.activeElement?.id || null,
  };
}

const FULL_SCREEN = { edges: Array(7).fill(true), viewInert: true, controlsInert: true, overflow: 0,
  frame: { border: "0px", shadow: "none", panel: "0px", rail: "0px" } };

for (const size of PHONES) for (const hasTouch of [true, false]) {
  it(`fills a ${size.width}px phone with the Inbox, an X where the layout button was (${hasTouch ? "touch" : "mouse"})`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountSidePanel(page, basePath);
      await openInbox(page);
      const inbox = await page.evaluate(readInbox);
      await captureLayout(page, `phone-inbox-${size.width}-${hasTouch ? "touch" : "mouse"}.png`);

      expect(inbox).toMatchObject({ open: true, face: "list", ...FULL_SCREEN });
      const panel = { left: 0, top: 0, width: size.width, height: size.height - 45 };
      expect(inbox.panel).toMatchObject(panel);
      expect(inbox.rail).toMatchObject(panel);
      expect(inbox.lastTool).toBe("close");
      expect(await page.locator(LAYOUT).isVisible()).toBe(false);
      const close = page.getByRole("button", { name: "Close Inbox" });
      expect(await close.count()).toBe(1);
      const last = inbox.tools.at(-1);
      expect(last.right).toBeLessThanOrEqual(size.width - 8);
      expect(last.right).toBeGreaterThanOrEqual(size.width - 14);
      expect(last.width).toBeGreaterThanOrEqual(hasTouch ? 34 : 28);
      expect(last.height).toBeGreaterThanOrEqual(hasTouch ? 40 : 28);
      for (const [index, tool] of inbox.tools.entries()) if (index) expect(tool.left).toBeGreaterThanOrEqual(inbox.tools[index - 1].right);
      expect(inbox.grouping.left).toBe(10);
      expect(inbox.tools).toHaveLength(6);
      const [toggle, menu] = inbox.tools;
      expect(toggle.right).toBe(inbox.grouping.right);
      expect(inbox.title.left).toBeGreaterThanOrEqual(menu.left);
      expect(inbox.title.right).toBeLessThanOrEqual(menu.right);
      expect(inbox.title.width).toBeGreaterThan(30);

      // Resting on the X opens nothing; pressing it only closes.
      await close.hover();
      await page.waitForTimeout(400);
      expect(await page.locator(".layout-menu").count()).toBe(0);
      await close[hasTouch ? "tap" : "click"]();
      await settle(page);
      expect(await page.evaluate(readInbox)).toMatchObject({ open: false, viewInert: false, controlsInert: false, focus: "inbox-open" });
      expect(await page.locator(".layout-menu").count()).toBe(0);
      expect(await page.evaluate(() => document.elementFromPoint(20, 30)?.closest("#side-panel"))).toBe(null);
    }, { ...size, hasTouch });
  });
}

for (const size of PHONES) {
  it(`reopens at ${size.width}px on the same rows, scroll and groups`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountSidePanel(page, basePath, { agentIds: MANY_AGENTS });
      await openInbox(page);
      const place = () => page.evaluate(() => ({
        scroll: document.querySelector("#inbox-list > .inbox-scroll").scrollTop,
        kept: document.querySelector("#inbox-list > .inbox-scroll").dataset.probe,
        groups: [...document.querySelectorAll("#inbox-list [data-inbox-group] > button")].map((node) => node.getAttribute("aria-expanded")),
      }));
      await page.evaluate(() => {
        const list = document.querySelector("#inbox-list > .inbox-scroll");
        list.dataset.probe = "same";
        list.scrollTop = 180;
      });
      const before = await place();
      expect(before.scroll).toBe(180);
      for (const leave of [() => page.locator(CLOSE).click(), () => page.keyboard.press("Escape")]) {
        await leave();
        await settle(page);
        expect((await page.evaluate(readInbox)).open).toBe(false);
        await page.locator("#inbox-open").click();
        await settle(page);
        expect(await page.evaluate(readInbox)).toMatchObject({ open: true, face: "list", ...FULL_SCREEN });
        // The opener is covered now, so the keyboard carries on in the Inbox.
        await expect.poll(async () => (await page.evaluate(readInbox)).focus).toBe("inbox");
        expect(await place()).toEqual(before);
      }
    }, size);
  });

  it(`stays full screen at ${size.width}px from the Inbox to a chat and back`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      await mountSidePanel(page, basePath);
      await openInbox(page);
      await clickInboxChatTitle(page);
      await page.locator("#conversation-host [data-chat-back]:visible").waitFor();
      await settle(page);
      expect(await page.evaluate(readInbox)).toMatchObject({ open: true, face: "detail", edges: FULL_SCREEN.edges, viewInert: true, focus: "chat" });

      await page.locator("#conversation-host [data-chat-back]:visible").click();
      await settle(page);
      expect(await page.evaluate(readInbox)).toMatchObject({ open: true, face: "list", ...FULL_SCREEN });
      await expect.poll(async () => (await page.evaluate(readInbox)).focus).toBe("inbox");

      // A chat asked for over the open Inbox (a notification) takes focus from it.
      await page.evaluate(() => window.__layoutModules.layout.revealFace("detail"));
      await expect.poll(async () => (await page.evaluate(readInbox)).focus).toBe("chat");
      await page.locator("#conversation-host [data-panel-close]:visible").click();
      await settle(page);
      expect(await page.evaluate(readInbox)).toMatchObject({ open: false, focus: "inbox-open", viewInert: false });
    }, size);
  });

  it(`keeps the Inbox's head and foot clear of the safe areas at ${size.width}px, its background to the edges`, async () => {
    await session.withPage(async ({ page, basePath }) => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: INSETS });
      await mountSidePanel(page, basePath, { agentIds: MANY_AGENTS });
      await openInbox(page);
      const inbox = await page.evaluate(readInbox);
      await captureLayout(page, `phone-inbox-${size.width}-safe-area.png`);
      expect(inbox).toMatchObject(FULL_SCREEN);
      expect(inbox.rail).toMatchObject({ left: 0, top: 0, width: size.width, height: size.height - 45 - INSETS.bottom });
      for (const { top } of [inbox.grouping, inbox.title]) {
        expect(top).toBeGreaterThanOrEqual(INSETS.top);
        expect(top).toBeLessThanOrEqual(INSETS.top + 24);
      }
      expect(inbox.rail.bottom - inbox.end).toBeGreaterThanOrEqual(0);
      expect(inbox.rail.bottom - inbox.end).toBeLessThanOrEqual(10);
      // The app bar clears the inset. The groups line up with the rail's foot.
      expect(await page.evaluate(() => {
        const resting = document.querySelector("#inbox-list .inbox-anchored");
        return resting ? getComputedStyle(resting).paddingBottom : "0px";
      })).toBe("0px");
    }, size);
  });
}

it("gives a phone's header no layouts, and wider windows the card, the docked panel and the layout menu", async () => {
  await session.withPage(async ({ page, basePath }) => {
    await mountSidePanel(page, basePath);
    await openInbox(page);
    await page.locator("#inbox-header .inbox-title").click({ button: "right" });
    expect(await page.locator(".layout-menu").count()).toBe(0);

    for (const { width, layout } of [{ width: 521, layout: "workspace" }, { width: 760, layout: "workspace" }, { width: 1180, layout: "one" }]) {
      await page.setViewportSize({ width, height: 840 });
      await settle(page);
      if (layout === "workspace" && !(await page.evaluate(readInbox)).open) await page.locator("#inbox-open").click();
      await settle(page);
      const wide = await page.evaluate(readInbox);
      expect(await page.evaluate(() => document.body.dataset.layout)).toBe(layout);
      expect(wide).toMatchObject({ lastTool: "layout", viewInert: false, controlsInert: false });
      expect(wide.panel.top).toBeGreaterThan(0);
      expect(wide.panel.width).toBeLessThan(width);
      expect(await page.locator(CLOSE).isVisible()).toBe(false);
      await page.locator(LAYOUT).click();
      expect(await page.locator(".layout-menu [data-layout-choice]").count()).toBe(3);
      await captureLayout(page, `inbox-layout-menu-${width}.png`);
      await page.keyboard.press("Escape");
    }
    await page.locator(LAYOUT).click();
    await page.setViewportSize({ width: 1400, height: 840 });
    await page.locator(LAYOUT).click();
    await page.locator('[data-layout-choice="two"]').click();
    await settle(page);
    expect(await page.evaluate(() => document.body.dataset.layout)).toBe("two");
    expect(await page.locator(CLOSE).isVisible()).toBe(false);
    await captureLayout(page, "inbox-two-columns-1400.png");
  }, PHONE);
});
